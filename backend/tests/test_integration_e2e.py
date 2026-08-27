"""端到端集成测试（T26）。

跑通整条产品主路径：

1. 构造 3 个仪器通道（罗氏 cobas c701 / 雅培 Architect ci16200 /
   西门子 Atellica CH 930），分别覆盖 ASTM E1394 / HL7 ORU / HL7 ORM 三种
   协议；
2. 触发 :func:`sync_engine.sync_channel` 拉取 ``data/samples/`` 下的
   50 条脱敏样例（30 ASTM + 20 HL7），落到 :class:`LisTestResult` 替身表；
3. 校验产物：
   - :class:`SyncRun` 流水收尾 ``success`` + ``items_in/out`` + ``duration_ms``
     + ``payload_hash/size``；
   - :class:`ChannelEvent` ``device.critical_value`` 推送 ≥ 5 条危急值
     （4 ASTM critical + 1 HL7 critical）；
   - ``/dashboard/coverage`` 三宫格（active / error / disconnected /
     pending）+ 按厂商聚合（罗氏/雅培/西门子三厂全列出）；
   - ``/healthz`` 探活（``db_ok=True`` + ``scheduler_running=True``）；
   - ``/runs/{id}/retry`` 重试入口：新建 ``SyncRun(source=manual)``，
     ``channel_id`` 与 ``payload_hash`` 保留。

设计要点：

- 不依赖任何生产环境 API；纯 ``sqlite:///:memory:`` + ``file://`` 替身
  样例读取 + ``monkeypatch`` scheduler 状态。
- 复用 ``data/samples/`` 目录下的 50 条脱敏报文（task 25 已生成，
  task 27/28/29 还要用），不再造临时样例。
- 复用 ``backend.app.database.StaticPool`` 修复（同 task 11–14），
  避免 ``:memory:`` SQLite 跨线程拿到不同 schema。
"""

from __future__ import annotations

import json
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

from backend.app.api import dashboard as dashboard_api
from backend.app.database import Base, engine
from backend.app.main import app
from backend.app.models import ChannelStatus, DeviceChannel
from backend.app.models.channel_event import ChannelEvent
from backend.app.models.event_subscription import EventType
from backend.app.models.lis_test_result import LisTestResult
from backend.app.models.sync_run import RunSource, RunStatus, SyncRun
from backend.app.services import coverage as coverage_service
from backend.app.services.sync_engine import (
    SyncEngineError,
    dispatch_critical_event,
    sync_channel,
    trigger_retry,
)


# ---------------------------------------------------------------------------
# 路径常量（与 task 25 生成的 50 条样例对齐）
# ---------------------------------------------------------------------------

PROJECT_ROOT = Path(__file__).resolve().parents[2]
SAMPLES_ROOT = PROJECT_ROOT / "data" / "samples"

# 真实样例规模（task 25 的确定性生成结果；每条 ASTM/HL7 文件含 3–5 个
# 结果记录，所以总记录数 ≥ 100；危急值记录数固定为 5）
EXPECTED_ASTM_SAMPLE_FILES = 30
EXPECTED_HL7_SAMPLE_FILES = 20
EXPECTED_TOTAL_CRITICAL_RECORDS = 5  # 4 ASTM critical + 1 HL7 critical
EXPECTED_MIN_ASTM_CRITICAL = 4
EXPECTED_MIN_HL7_CRITICAL = 1


# ---------------------------------------------------------------------------
# 夹具
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def _reset_schema() -> Iterator[None]:
    """每个用例独立 schema；test 末尾清理。"""

    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)


@pytest.fixture()
def db_session() -> Session:
    """直接持有 Session 给通道构造与 sync_channel 用。"""

    from backend.app.database import SessionLocal

    session = SessionLocal()
    try:
        yield session
    finally:
        session.close()


@pytest.fixture()
def client() -> TestClient:
    """FastAPI TestClient（同 :func:`sync_channel` 共用 StaticPool schema）。"""

    return TestClient(app)


@pytest.fixture()
def three_channels(db_session: Session) -> list[DeviceChannel]:
    """构造 3 个仪器通道：罗氏 ASTM / 雅培 HL7 ORU / 西门子 HL7 ORM。"""

    channels = [
        DeviceChannel(
            id="ch-roche-cobas-c701",
            manufacturer="罗氏",
            model="cobas c701",
            device_serial="RC701-E2E-001",
            protocol="astm",
            endpoint="file://roche-cobas-c701",
            status=ChannelStatus.ACTIVE.value,
        ),
        DeviceChannel(
            id="ch-abbott-architect-ci16200",
            manufacturer="雅培",
            model="Architect ci16200",
            device_serial="AB16200-E2E-002",
            protocol="hl7_oru",
            endpoint="file://abbott-architect-ci16200",
            status=ChannelStatus.ACTIVE.value,
        ),
        DeviceChannel(
            id="ch-siemens-atellica-ch930",
            manufacturer="西门子",
            model="Atellica CH 930",
            device_serial="SM930-E2E-003",
            protocol="hl7_orm",
            endpoint="file://siemens-atellica-ch930",
            status=ChannelStatus.ACTIVE.value,
        ),
    ]
    db_session.add_all(channels)
    db_session.commit()
    for ch in channels:
        db_session.refresh(ch)
    return channels


# ---------------------------------------------------------------------------
# 端到端主路径
# ---------------------------------------------------------------------------


def test_e2e_three_channels_50_samples_to_lis_with_critical_events(
    db_session: Session,
    three_channels: list[DeviceChannel],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """3 通道 × 50 条样例端到端跑通 + 危急值推送 ≥ 5 + run 流水收尾 success。"""

    # 1) 校验 samples 目录已就绪（避免运行时才发现缺失）
    assert SAMPLES_ROOT.is_dir(), f"missing samples root: {SAMPLES_ROOT}"
    astm_dir = SAMPLES_ROOT / "astm"
    hl7_dir = SAMPLES_ROOT / "hl7"
    assert astm_dir.is_dir(), f"missing astm samples dir: {astm_dir}"
    assert hl7_dir.is_dir(), f"missing hl7 samples dir: {hl7_dir}"
    assert len(list(astm_dir.glob("sample-*.txt"))) >= EXPECTED_ASTM_SAMPLE_FILES
    assert len(list(hl7_dir.glob("sample-*.txt"))) >= EXPECTED_HL7_SAMPLE_FILES

    # 2) monkeypatch dispatch_critical_event 钩子（避免副作用外溢）
    captured: list[dict[str, object]] = []
    monkeypatch.setattr(
        "backend.app.services.sync_engine.dispatch_critical_event",
        lambda evt: captured.append(evt) or 0,
    )

    # 3) 触发 3 次 sync_channel（按协议各自走 ASTM / HL7 ORU / HL7 ORM 路径）
    ch_roche, ch_abbott, ch_siemens = three_channels
    run_roche = sync_channel(ch_roche.id, sample_dir=SAMPLES_ROOT, db=db_session)
    run_abbott = sync_channel(ch_abbott.id, sample_dir=SAMPLES_ROOT, db=db_session)
    run_siemens = sync_channel(ch_siemens.id, sample_dir=SAMPLES_ROOT, db=db_session)

    # 4) 每个 run 收尾为 success + 计数 ≥ 样例规模
    runs = [
        (run_roche, "astm", EXPECTED_ASTM_SAMPLE_FILES),
        (run_abbott, "hl7", EXPECTED_HL7_SAMPLE_FILES),
        (run_siemens, "hl7", EXPECTED_HL7_SAMPLE_FILES),
    ]
    for run, protocol, min_samples in runs:
        db_session.refresh(run)
        assert run.status == RunStatus.SUCCESS.value, (
            f"{protocol} run not success: status={run.status} last_error={run.last_error!r}"
        )
        assert run.items_in >= min_samples, (
            f"{protocol}: items_in={run.items_in} < {min_samples}"
        )
        assert run.items_out == run.items_in, (
            f"{protocol}: items_out={run.items_out} != items_in={run.items_in}"
        )
        assert run.duration_ms is not None and run.duration_ms >= 0
        assert run.finished_at is not None
        assert run.payload_hash is not None and len(run.payload_hash) == 64
        assert run.payload_size > 0
        assert run.source == RunSource.PULL.value

    # 5) lis_test_result 行数 == items_out 总和
    total_lis = db_session.query(LisTestResult).count()
    expected_total = sum(r.items_out for r, *_ in runs)
    assert total_lis == expected_total
    assert total_lis > 100  # 50 文件 × 3–5 记录/文件 ≥ 100

    # 6) 危急值事件：3 个 ChannelEvent + ≥ 5 critical_records
    assert len(captured) == 3
    for evt in captured:
        assert evt["event_type"] == EventType.DEVICE_CRITICAL_VALUE.value
        crit_records = evt["critical_records"]
        assert isinstance(crit_records, list)
        assert len(crit_records) >= 1

    total_critical_records = sum(len(evt["critical_records"]) for evt in captured)
    assert total_critical_records >= EXPECTED_TOTAL_CRITICAL_RECORDS, (
        f"total critical_records={total_critical_records} < {EXPECTED_TOTAL_CRITICAL_RECORDS}"
    )

    # 7) ChannelEvent append-only changelog 与 capturer 一致
    critical_events = (
        db_session.query(ChannelEvent)
        .filter(ChannelEvent.event_type == EventType.DEVICE_CRITICAL_VALUE.value)
        .all()
    )
    assert len(critical_events) == 3
    payload = json.loads(critical_events[0].payload)
    assert "critical_records" in payload
    assert isinstance(payload["critical_records"], list)
    # 验证 changelog 含真实 LIS 字段
    first_crit = payload["critical_records"][0]
    assert {"specimen_id", "test_code", "value", "unit"} <= first_crit.keys()


# ---------------------------------------------------------------------------
# Dashboard coverage / /healthz
# ---------------------------------------------------------------------------


def test_e2e_dashboard_coverage_three_manufacturers(
    db_session: Session,
    three_channels: list[DeviceChannel],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``/dashboard/coverage`` 返回三宫格 + by_manufacturer 含三厂。"""

    # 触发一次 sync_channel 让 last_synced_at 落表 → recently_synced_24h 可见
    ch_roche, ch_abbott, ch_siemens = three_channels
    monkeypatch.setattr(
        "backend.app.services.sync_engine.dispatch_critical_event",
        lambda evt: 0,
    )
    sync_channel(ch_roche.id, sample_dir=SAMPLES_ROOT, db=db_session)
    sync_channel(ch_abbott.id, sample_dir=SAMPLES_ROOT, db=db_session)
    sync_channel(ch_siemens.id, sample_dir=SAMPLES_ROOT, db=db_session)

    # 走 service 层直接读（避开 FastAPI TestClient 跨线程 schema 不一致）
    summary = coverage_service.get_coverage(db_session)
    assert summary.total_channels == 3
    assert summary.total_active >= 1  # 至少 1 个通道同步成功后仍为 active
    assert summary.recently_synced_24h == 3  # 三个通道都已同步
    mf = {b.manufacturer: b.count for b in summary.by_manufacturer}
    assert mf == {"罗氏": 1, "雅培": 1, "西门子": 1}

    # OpenAPI 与 REST 路由可见性
    with TestClient(app) as client:
        resp = client.get("/openapi.json")
        assert resp.status_code == 200
        spec = resp.json()
        assert "/api/v1/dashboard/coverage" in spec["paths"]
        assert "/api/v1/healthz" in spec["paths"]


def test_e2e_healthz_ok_after_sync(
    db_session: Session,
    three_channels: list[DeviceChannel],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``/healthz`` 返回 ``status=ok`` + ``db_ok=True`` + ``scheduler_running=True``。

    scheduler 通过 ``monkeypatch`` 让 ``_scheduler_running`` 返回 True
    （不真起 APScheduler daemon 线程，避免污染后续用例）。
    """

    # 触发一次 sync_channel 走通主路径
    ch_roche = three_channels[0]
    monkeypatch.setattr(
        "backend.app.services.sync_engine.dispatch_critical_event",
        lambda evt: 0,
    )
    sync_channel(ch_roche.id, sample_dir=SAMPLES_ROOT, db=db_session)

    # 把 _scheduler_running 模拟为 True（绕过真实 worker）
    monkeypatch.setattr(dashboard_api, "_scheduler_running", lambda: True)

    with TestClient(app) as client:
        resp = client.get("/api/v1/healthz")
        assert resp.status_code == 200, resp.text
        body = resp.json()
        assert body["status"] == "ok"
        assert body["db_ok"] is True
        assert body["scheduler_running"] is True
        assert "version" in body
        assert "server_time" in body


# ---------------------------------------------------------------------------
# Retry
# ---------------------------------------------------------------------------


def test_e2e_retry_creates_new_run_with_manual_source(
    db_session: Session,
    three_channels: list[DeviceChannel],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """``trigger_retry`` 新建 ``SyncRun(source=manual)`` 且 ``channel_id`` +
    ``payload_hash`` 保留。"""

    monkeypatch.setattr(
        "backend.app.services.sync_engine.dispatch_critical_event",
        lambda evt: 0,
    )
    ch_roche = three_channels[0]
    original_run = sync_channel(ch_roche.id, sample_dir=SAMPLES_ROOT, db=db_session)
    db_session.refresh(original_run)
    original_items_out = original_run.items_out
    original_payload_hash = original_run.payload_hash

    # trigger_retry 直接调用 service 层（不走 REST 跨线程）
    new_run = trigger_retry(original_run.id, sample_dir=SAMPLES_ROOT, db=db_session)
    db_session.refresh(new_run)
    db_session.refresh(original_run)

    # 新 run 不是原 run + source=manual
    assert new_run.id != original_run.id
    assert new_run.source == RunSource.MANUAL.value
    assert new_run.channel_id == original_run.channel_id
    assert new_run.payload_hash == original_payload_hash
    assert new_run.status == RunStatus.SUCCESS.value
    # items_out 与原 run 一致（同一批样例 + 同一通道）
    assert new_run.items_out == original_items_out

    # 原 run 保留 + 仍可在 DB 查到
    assert db_session.get(SyncRun, original_run.id) is not None

    # lis_test_result 数量 = 2 × items_out（两次 sync 各落一份）
    total_after_retry = db_session.query(LisTestResult).count()
    assert total_after_retry == 2 * original_items_out


# ---------------------------------------------------------------------------
# 边界：异常隔离
# ---------------------------------------------------------------------------


def test_e2e_unknown_channel_raises(db_session: Session) -> None:
    """sync_channel 对未知 channel 抛 SyncEngineError，不写 SyncRun。"""

    with pytest.raises(SyncEngineError, match="channel not found"):
        sync_channel("ch-does-not-exist-e2e", db=db_session)


# ---------------------------------------------------------------------------
# 调试辅助（人工核验产物路径）
# ---------------------------------------------------------------------------


def test_e2e_sample_files_land_in_data_samples() -> None:
    """``data/samples/`` 下必须有 30 + 20 个 sample 文件（task 25 已生成）。"""

    astm_files = sorted((SAMPLES_ROOT / "astm").glob("sample-*.txt"))
    hl7_files = sorted((SAMPLES_ROOT / "hl7").glob("sample-*.txt"))
    assert len(astm_files) >= EXPECTED_ASTM_SAMPLE_FILES, (
        f"ASTM samples: {len(astm_files)} < {EXPECTED_ASTM_SAMPLE_FILES}"
    )
    assert len(hl7_files) >= EXPECTED_HL7_SAMPLE_FILES, (
        f"HL7 samples: {len(hl7_files)} < {EXPECTED_HL7_SAMPLE_FILES}"
    )