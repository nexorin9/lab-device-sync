"""APScheduler 后台 worker 单测。

覆盖：

- list_scheduled_channels / add_channel_job / remove_channel_job / list_jobs
- probe_active_channels (file:// 替身 + 退避翻倍 + 封顶 1h)
- start_scheduler / stop_scheduler 生命周期 + 幂等性
- _sync_channel_job / _probe_active_channels_job 回调派发
- FastAPI lifespan 启动后 /healthz 可见 ``scheduler_running=True``
"""
from __future__ import annotations

import logging
from unittest.mock import patch

import pytest
from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.schedulers.base import BaseScheduler
from fastapi.testclient import TestClient

from backend.app.database import Base, SessionLocal, engine
from backend.app.main import app
from backend.app.models.device_channel import ChannelStatus
from backend.app.workers import scheduler as scheduler_module
from backend.app.workers.scheduler import (
    DEFAULT_PROBE_INTERVAL_SECONDS,
    DEFAULT_SYNC_INTERVAL_SECONDS,
    SchedulerState,
    _job_id_for_channel,
    _probe_job_id,
    add_channel_job,
    list_jobs,
    list_scheduled_channels,
    probe_active_channels,
    remove_channel_job,
    scheduler_state,
    start_scheduler,
    stop_scheduler,
)


def _safe_shutdown(sch: BaseScheduler) -> None:
    """BackgroundScheduler 在未 start() 时调用 shutdown() 会抛 SchedulerNotRunningError。

    测试构造的"裸"scheduler 多用于 add/remove 路径，不一定 start。
    这里把 shutdown 包成幂等，便于 teardown / 显式清理。
    """

    from apscheduler.schedulers import SchedulerNotRunningError

    try:
        sch.shutdown(wait=False)
    except SchedulerNotRunningError:
        pass


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def _reset_scheduler_state():
    """每个测试前重置 scheduler_state 与 DB schema；后收尾。"""

    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    scheduler_state.scheduler = None
    scheduler_state.running = False
    scheduler_state.started_at = None
    scheduler_state.sync_jobs = []
    scheduler_state.probe_job_id = None
    try:
        yield
    finally:
        # 测试中可能构造了未启动的 BackgroundScheduler（验证 add/remove），
        # 这种 scheduler.shutdown 会抛 SchedulerNotRunningError；幂等吞掉。
        if scheduler_state.running:
            stop_scheduler()
        scheduler_state.scheduler = None
        scheduler_state.running = False
        scheduler_state.started_at = None
        scheduler_state.sync_jobs = []
        scheduler_state.probe_job_id = None
        Base.metadata.drop_all(bind=engine)


@pytest.fixture
def db_session():
    s = SessionLocal()
    try:
        yield s
    finally:
        s.close()


def _make_channel(
    db,
    *,
    channel_id: str = "ch-test-001",
    serial: str = "SN-1",
    manufacturer: str = "Roche",
    model: str = "cobas",
    protocol: str = "astm",
    endpoint: str = "file:///tmp/nonexistent",
    status_value: str = ChannelStatus.ACTIVE.value,
    backoff: int = 60,
):
    from backend.app.models.device_channel import DeviceChannel

    ch = DeviceChannel(
        id=channel_id,
        device_serial=serial,
        manufacturer=manufacturer,
        model=model,
        protocol=protocol,
        endpoint=endpoint,
        timezone="Asia/Shanghai",
        status=status_value,
        probe_backoff_seconds=backoff,
    )
    db.add(ch)
    db.commit()
    db.refresh(ch)
    return ch


# ---------------------------------------------------------------------------
# Job ID helpers
# ---------------------------------------------------------------------------


def test_job_id_for_channel_format():
    assert _job_id_for_channel("ch-1") == "sync::ch-1"


def test_probe_job_id_format():
    assert _probe_job_id() == "probe::active-channels"


def test_default_constants_positive():
    assert DEFAULT_SYNC_INTERVAL_SECONDS >= 1
    assert DEFAULT_PROBE_INTERVAL_SECONDS >= 1


# ---------------------------------------------------------------------------
# list_scheduled_channels
# ---------------------------------------------------------------------------


def test_list_scheduled_channels_returns_only_active(db_session):
    _make_channel(db_session, serial="A1", status_value=ChannelStatus.ACTIVE.value)
    _make_channel(
        db_session,
        channel_id="ch-2",
        serial="P1",
        status_value=ChannelStatus.PENDING.value,
    )
    _make_channel(
        db_session,
        channel_id="ch-3",
        serial="E1",
        status_value=ChannelStatus.ERROR.value,
    )

    result = list_scheduled_channels(db_session)
    assert len(result) == 1
    assert result[0].device_serial == "A1"


def test_list_scheduled_channels_empty_when_no_active(db_session):
    _make_channel(
        db_session, serial="P1", status_value=ChannelStatus.PENDING.value
    )
    assert list_scheduled_channels(db_session) == []


# ---------------------------------------------------------------------------
# add_channel_job / remove_channel_job / list_jobs
# ---------------------------------------------------------------------------


def test_add_channel_job_registers_interval_job():
    sch = BackgroundScheduler(daemon=True, timezone="UTC")
    try:
        job_id = add_channel_job(sch, "ch-1", interval_seconds=30)
        assert job_id == "sync::ch-1"
        jobs = list_jobs(sch)
        assert len(jobs) == 1
        assert jobs[0]["id"] == "sync::ch-1"
        assert scheduler_state.sync_jobs == ["sync::ch-1"]
    finally:
        _safe_shutdown(sch)


def test_add_channel_job_rejects_invalid_interval():
    sch = BackgroundScheduler(daemon=True, timezone="UTC")
    try:
        with pytest.raises(ValueError, match="interval_seconds"):
            add_channel_job(sch, "ch-1", interval_seconds=0)
    finally:
        _safe_shutdown(sch)


def test_add_channel_job_replaces_existing():
    """APScheduler 在 stop 状态下 add_job 是「tentative」追加，启动时才真正合并。

    验证启动后两条同 id 的 job 被合并为 1 条（``replace_existing=True``）。
    """

    sch = BackgroundScheduler(daemon=True, timezone="UTC")
    try:
        add_channel_job(sch, "ch-1", interval_seconds=30)
        add_channel_job(sch, "ch-1", interval_seconds=60)
        sch.start()
        jobs = list_jobs(sch)
        assert len(jobs) == 1
        assert jobs[0]["id"] == "sync::ch-1"
        assert "sync::ch-1" in scheduler_state.sync_jobs
    finally:
        _safe_shutdown(sch)


def test_remove_channel_job_removes_existing():
    sch = BackgroundScheduler(daemon=True, timezone="UTC")
    try:
        add_channel_job(sch, "ch-1")
        assert remove_channel_job(sch, "ch-1") is True
        assert list_jobs(sch) == []
        assert scheduler_state.sync_jobs == []
    finally:
        _safe_shutdown(sch)


def test_remove_channel_job_returns_false_when_missing():
    sch = BackgroundScheduler(daemon=True, timezone="UTC")
    try:
        assert remove_channel_job(sch, "nope") is False
    finally:
        _safe_shutdown(sch)


def test_list_jobs_empty_when_no_scheduler():
    assert list_jobs(None) == []


def test_list_jobs_empty_before_scheduler_started():
    sch = BackgroundScheduler(daemon=True, timezone="UTC")
    try:
        assert list_jobs(sch) == []
    finally:
        _safe_shutdown(sch)


# ---------------------------------------------------------------------------
# probe_active_channels
# ---------------------------------------------------------------------------


def test_probe_active_channels_stamps_last_synced_on_success(db_session, tmp_path):
    endpoint = f"file://{tmp_path}"
    ch = _make_channel(db_session, endpoint=endpoint)

    results = probe_active_channels(db=db_session)

    assert results == {ch.id: "active"}
    db_session.refresh(ch)
    assert ch.last_synced_at is not None
    assert ch.status == ChannelStatus.ACTIVE.value
    assert ch.probe_backoff_seconds == 60


def test_probe_active_channels_marks_error_and_doubles_backoff_on_missing(
    db_session,
):
    ch = _make_channel(
        db_session, endpoint="file:///nonexistent-path-xyz-12345"
    )
    results = probe_active_channels(db=db_session)

    assert results == {ch.id: "error"}
    db_session.refresh(ch)
    assert ch.status == ChannelStatus.ERROR.value
    assert ch.probe_backoff_seconds == 120  # 60 × 2


def test_probe_active_channels_caps_backoff_at_one_hour(db_session):
    ch = _make_channel(
        db_session,
        endpoint="file:///nonexistent-path-abc",
        backoff=1800,
    )
    results = probe_active_channels(db=db_session)

    assert results == {ch.id: "error"}
    db_session.refresh(ch)
    assert ch.probe_backoff_seconds == 3600


def test_probe_active_channels_skips_non_active(db_session, tmp_path):
    endpoint = f"file://{tmp_path}"
    _make_channel(
        db_session,
        channel_id="ch-pending",
        serial="P1",
        status_value=ChannelStatus.PENDING.value,
        endpoint=endpoint,
    )
    _make_channel(
        db_session,
        channel_id="ch-error",
        serial="E1",
        status_value=ChannelStatus.ERROR.value,
        endpoint=endpoint,
    )
    _make_channel(
        db_session,
        channel_id="ch-disc",
        serial="D1",
        status_value=ChannelStatus.DISCONNECTED.value,
        endpoint=endpoint,
    )

    results = probe_active_channels(db=db_session)

    assert results == {}


def test_probe_active_channels_mixed_per_channel_result(db_session, tmp_path):
    endpoint_ok = f"file://{tmp_path}"
    ch_ok = _make_channel(
        db_session,
        channel_id="ch-ok",
        serial="OK1",
        endpoint=endpoint_ok,
    )
    ch_bad = _make_channel(
        db_session,
        channel_id="ch-bad",
        serial="BAD1",
        endpoint="file:///nonexistent-bad-path",
    )

    results = probe_active_channels(db=db_session)

    assert results[ch_ok.id] == "active"
    assert results[ch_bad.id] == "error"


def test_probe_active_channels_empty_endpoint_treated_as_failure(db_session):
    """空 endpoint（未填）按失败处理；防止静默 stamp last_synced_at。"""

    ch = _make_channel(db_session, endpoint="")
    results = probe_active_channels(db=db_session)

    assert results == {ch.id: "error"}


def test_probe_active_channels_non_file_endpoint_assumed_ok(db_session):
    """T22 替身：socket / serial 等非 file:// 端点按"假设正常"返回 True。"""

    ch = _make_channel(
        db_session, endpoint="tcp://10.0.0.12:5000"
    )
    results = probe_active_channels(db=db_session)

    assert results == {ch.id: "active"}


# ---------------------------------------------------------------------------
# start_scheduler / stop_scheduler 生命周期
# ---------------------------------------------------------------------------


def test_start_scheduler_loads_active_channels_and_registers_jobs(db_session):
    _make_channel(
        db_session, channel_id="ch-a", serial="A1"
    )
    _make_channel(
        db_session,
        channel_id="ch-p",
        serial="P1",
        status_value=ChannelStatus.PENDING.value,
    )

    sch = start_scheduler(probe_interval_seconds=3600)
    try:
        assert scheduler_state.running is True
        assert scheduler_state.started_at is not None
        assert scheduler_state.probe_job_id == "probe::active-channels"
        assert "sync::ch-a" in scheduler_state.sync_jobs
        assert "sync::ch-p" not in scheduler_state.sync_jobs

        jobs = list_jobs(sch)
        job_ids = [j["id"] for j in jobs]
        assert "sync::ch-a" in job_ids
        assert "probe::active-channels" in job_ids
        assert len(job_ids) == 2
    finally:
        stop_scheduler(scheduler=sch)


def test_start_scheduler_idempotent():
    sch1 = start_scheduler(probe_interval_seconds=3600)
    sch2 = start_scheduler(probe_interval_seconds=3600)  # 第二次 no-op
    assert sch1 is sch2
    stop_scheduler(scheduler=sch1)


def test_start_scheduler_rejects_invalid_probe_interval():
    sch = BackgroundScheduler(daemon=True, timezone="UTC")
    try:
        with pytest.raises(ValueError, match="probe_interval_seconds"):
            start_scheduler(probe_interval_seconds=0, scheduler=sch)
    finally:
        _safe_shutdown(sch)


def test_stop_scheduler_idempotent():
    sch = start_scheduler(probe_interval_seconds=3600)
    assert scheduler_state.running is True
    stop_scheduler(scheduler=sch)
    assert scheduler_state.running is False
    stop_scheduler(scheduler=sch)  # 不抛


def test_stop_scheduler_with_no_scheduler_is_noop():
    stop_scheduler(scheduler=None)
    assert scheduler_state.running is False


def test_start_scheduler_registers_sync_channel_job(db_session):
    """start_scheduler 给每条 ACTIVE 通道注册 sync job，func 指向 _sync_channel_job。"""

    _make_channel(db_session, channel_id="ch-x", serial="X1")

    sch = start_scheduler(probe_interval_seconds=3600, sync_interval_seconds=3600)
    try:
        job = sch.get_job("sync::ch-x")
        assert job is not None
        assert job.func is scheduler_module._sync_channel_job
        assert job.args == ("ch-x",)
        assert job.kwargs == {}
    finally:
        stop_scheduler(scheduler=sch)


def test_start_scheduler_registers_probe_job(db_session):
    """start_scheduler 注册心跳 probe job，func 指向 _probe_active_channels_job。"""

    sch = start_scheduler(probe_interval_seconds=3600, sync_interval_seconds=3600)
    try:
        job = sch.get_job("probe::active-channels")
        assert job is not None
        assert job.func is scheduler_module._probe_active_channels_job
    finally:
        stop_scheduler(scheduler=sch)


def test_sync_channel_job_callback_calls_sync_channel(db_session, monkeypatch):
    """直接调 _sync_channel_job(channel_id) 验证其内部调 sync_channel。"""

    captured: dict[str, str] = {}

    def _fake_sync(channel_id, *, db):
        captured["channel_id"] = channel_id
        # 返回一个空 SyncRun（mock 替代）；sync_engine.sync_channel 不应被本测触发
        from backend.app.models.sync_run import RunStatus, SyncRun

        return SyncRun(id="run-fake", channel_id=channel_id, status=RunStatus.SUCCESS.value)

    monkeypatch.setattr("backend.app.services.sync_engine.sync_channel", _fake_sync)

    scheduler_module._sync_channel_job("ch-test-cb")

    assert captured == {"channel_id": "ch-test-cb"}


def test_probe_active_channels_job_callback_runs_probe(db_session, monkeypatch):
    """直接调 _probe_active_channels_job 验证其内部调 probe_active_channels。"""

    captured: dict[str, bool] = {"called": False}

    def _fake_probe(*, db):
        captured["called"] = True
        return {}

    monkeypatch.setattr(
        "backend.app.workers.scheduler.probe_active_channels", _fake_probe
    )

    scheduler_module._probe_active_channels_job()

    assert captured["called"] is True


# ---------------------------------------------------------------------------
# FastAPI lifespan 集成 → /healthz 可见
# ---------------------------------------------------------------------------


def test_healthz_reports_scheduler_running_after_lifespan_start(
    caplog, monkeypatch
):
    """TestClient 触发 lifespan start；/healthz 返回 ``scheduler_running=True``。"""

    monkeypatch.setenv("LDS_PROBE_INTERVAL_SECONDS", "3600")
    monkeypatch.setenv("LDS_SYNC_INTERVAL_SECONDS", "3600")

    client = TestClient(app)
    with caplog.at_level(logging.INFO):
        with client:
            r = client.get("/api/v1/healthz")
            assert r.status_code == 200
            body = r.json()
            assert body["scheduler_running"] is True
            assert body["status"] == "ok"
    # 退出 client 上下文后 lifespan 应已 stop
    assert scheduler_state.running is False


def test_healthz_scheduler_state_exposed_to_dashboard_module(db_session):
    """scheduler_state 单例可直接被 api.dashboard 软引用读取（防回归）。"""

    from backend.app.api import dashboard as dashboard_api

    # 默认未启动
    assert dashboard_api._scheduler_running() is False

    sch = start_scheduler(probe_interval_seconds=3600)
    try:
        assert dashboard_api._scheduler_running() is True
    finally:
        stop_scheduler(scheduler=sch)

    # stop 后 running=False 但 scheduler 实例仍在（保留最后一次状态供排错）
    assert scheduler_state.running is False
    assert dashboard_api._scheduler_running() is False


def test_healthz_degraded_when_scheduler_fails_to_start(
    monkeypatch, caplog
):
    """start_scheduler 抛错 → lifespan 不中断 → /healthz 标记 degraded。"""

    def _explode(*_a, **_k):
        raise RuntimeError("scheduler boom")

    monkeypatch.setattr(
        "backend.app.main.scheduler_worker.start_scheduler", _explode
    )

    client = TestClient(app)
    with caplog.at_level(logging.INFO):
        with client:
            r = client.get("/api/v1/healthz")
            assert r.status_code == 200
            body = r.json()
            assert body["scheduler_running"] is False
            assert body["status"] == "degraded"
            assert body["db_ok"] is True


# ---------------------------------------------------------------------------
# SchedulerState dataclass
# ---------------------------------------------------------------------------


def test_scheduler_state_dataclass_defaults():
    """SchedulerState 默认字段，便于 /healthz 优雅处理。"""

    state = SchedulerState()
    assert state.scheduler is None
    assert state.running is False
    assert state.started_at is None
    assert state.sync_jobs == []
    assert state.probe_job_id is None
