"""channel_handshake 单元测试。

覆盖：

- 协议策略工厂按 protocol 派发（Astm / Hl7 / Serial / 未知）
- ``probe_channel`` happy path：mock 策略成功 → channel→active + last_synced_at +
  退避重置 60s + ChannelEvent(``device.connected``) + 触发 sync_channel
- ``probe_channel`` 失败：mock 抛 ``HandshakeError`` → channel→error + 退避翻倍
  （60 → 120 → 240 → … → 3600 封顶）+ ChannelEvent(``device.disconnected``) +
  run 收尾 failed + last_error
- ``run_sync_after_success=False`` 不触发 sync_channel
- ``probe_channel_by_id`` 找不到 channel 抛 ``HandshakeError``
- ASTM file:// 替身：路径不存在 → ``HandshakeError``；存在且为目录 → 成功
- serial 协议握手未实现 → ``HandshakeError(reason="serial 协议握手暂未实现")``
- 退避计算（``_next_backoff_seconds``）边界：0/负数兜底为 60；×2 上限 3600
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

# 强制测试走内存 SQLite
os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")

from backend.app.database import Base  # noqa: E402
from backend.app.models.channel_event import ChannelEvent  # noqa: E402
from backend.app.models.device_channel import ChannelProtocol, ChannelStatus, DeviceChannel  # noqa: E402
from backend.app.models.event_subscription import EventType  # noqa: E402
from backend.app.models.sync_run import RunSource, RunStatus  # noqa: E402
from backend.app.services.channel_handshake import (  # noqa: E402
    DEFAULT_PROBE_BACKOFF_SECONDS,
    MAX_PROBE_BACKOFF_SECONDS,
    HandshakeError,
    HandshakeResult,
    HandshakeStrategy,
    _AstmHandshake,
    _Hl7Handshake,
    _SerialHandshake,
    _next_backoff_seconds,
    _strategy_for,
    probe_channel,
    probe_channel_by_id,
)


# ---------------------------------------------------------------------------
# Fixtures
# ---------------------------------------------------------------------------


@pytest.fixture()
def in_memory_db():
    engine = create_engine("sqlite://", future=True)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)
    yield Session
    engine.dispose()


@pytest.fixture()
def db_session(in_memory_db):
    session = in_memory_db()
    try:
        yield session
    finally:
        session.close()


def _make_channel(
    db,
    *,
    channel_id: str = "ch-test-001",
    serial: str = "SN-1",
    manufacturer: str = "Roche",
    model: str = "cobas",
    protocol: str = ChannelProtocol.ASTM.value,
    endpoint: str = "file:///tmp/nonexistent",
    status_value: str = ChannelStatus.PENDING.value,
    backoff: int = DEFAULT_PROBE_BACKOFF_SECONDS,
) -> DeviceChannel:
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
    if db is not None:
        db.add(ch)
        db.commit()
        db.refresh(ch)
    return ch


class _OkStrategy:
    """测试用：握手总是成功的策略。"""

    def __init__(self) -> None:
        self.calls: list[DeviceChannel] = []

    def handshake(self, channel: DeviceChannel) -> None:
        self.calls.append(channel)


class _FailStrategy:
    """测试用：握手总是抛 HandshakeError 的策略。"""

    def __init__(self, reason: str = "mock handshake fail") -> None:
        self.calls: list[DeviceChannel] = []
        self.reason = reason

    def handshake(self, channel: DeviceChannel) -> None:
        self.calls.append(channel)
        raise HandshakeError(channel.protocol, channel.endpoint, self.reason)


# ---------------------------------------------------------------------------
# 退避计算（纯函数）
# ---------------------------------------------------------------------------


def test_next_backoff_doubles_from_default():
    assert _next_backoff_seconds(DEFAULT_PROBE_BACKOFF_SECONDS) == 120


def test_next_backoff_doubles_progressively():
    assert _next_backoff_seconds(120) == 240
    assert _next_backoff_seconds(240) == 480
    assert _next_backoff_seconds(480) == 960
    assert _next_backoff_seconds(960) == 1920
    assert _next_backoff_seconds(1920) == MAX_PROBE_BACKOFF_SECONDS


def test_next_backoff_caps_at_one_hour():
    assert _next_backoff_seconds(MAX_PROBE_BACKOFF_SECONDS) == MAX_PROBE_BACKOFF_SECONDS
    assert _next_backoff_seconds(MAX_PROBE_BACKOFF_SECONDS * 2) == MAX_PROBE_BACKOFF_SECONDS


def test_next_backoff_floors_at_default_for_zero_or_negative():
    assert _next_backoff_seconds(0) == DEFAULT_PROBE_BACKOFF_SECONDS * 2
    assert _next_backoff_seconds(-30) == DEFAULT_PROBE_BACKOFF_SECONDS * 2


# ---------------------------------------------------------------------------
# 策略工厂
# ---------------------------------------------------------------------------


def test_strategy_for_astm():
    s = _strategy_for(ChannelProtocol.ASTM.value)
    assert isinstance(s, _AstmHandshake)


def test_strategy_for_hl7_orm():
    s = _strategy_for(ChannelProtocol.HL7_ORM.value)
    assert isinstance(s, _Hl7Handshake)


def test_strategy_for_hl7_oru():
    s = _strategy_for(ChannelProtocol.HL7_ORU.value)
    assert isinstance(s, _Hl7Handshake)


def test_strategy_for_serial():
    s = _strategy_for(ChannelProtocol.SERIAL.value)
    assert isinstance(s, _SerialHandshake)


def test_strategy_for_unknown_protocol_raises():
    with pytest.raises(HandshakeError, match="未知协议"):
        _strategy_for("invalid-protocol")


# ---------------------------------------------------------------------------
# ASTM file:// 替身（真实策略）
# ---------------------------------------------------------------------------


def test_astm_handshake_file_url_missing_path_raises(tmp_path):
    ch = _make_channel(
        None,
        endpoint=f"file://{tmp_path / 'does-not-exist'}",
    )
    s = _AstmHandshake()
    with pytest.raises(HandshakeError, match="路径不存在"):
        s.handshake(ch)


def test_astm_handshake_file_url_not_directory_raises(tmp_path):
    file = tmp_path / "a.txt"
    file.write_text("not a dir", encoding="utf-8")
    ch = _make_channel(None, endpoint=f"file://{file}")
    s = _AstmHandshake()
    with pytest.raises(HandshakeError, match="不是目录"):
        s.handshake(ch)


def test_astm_handshake_file_url_directory_ok(tmp_path):
    ch = _make_channel(None, endpoint=f"file://{tmp_path}")
    s = _AstmHandshake()
    s.handshake(ch)  # 不抛


def test_hl7_handshake_file_url_directory_ok(tmp_path):
    ch = _make_channel(
        None,
        protocol=ChannelProtocol.HL7_ORU.value,
        endpoint=f"file://{tmp_path}",
    )
    s = _Hl7Handshake()
    s.handshake(ch)  # 不抛


def test_hl7_handshake_missing_endpoint_raises():
    ch = _make_channel(None, endpoint="")
    s = _Hl7Handshake()
    with pytest.raises(HandshakeError, match="endpoint 为空"):
        s.handshake(ch)


def test_serial_handshake_raises_not_implemented(tmp_path):
    ch = _make_channel(
        None,
        protocol=ChannelProtocol.SERIAL.value,
        endpoint=f"file://{tmp_path}",
    )
    s = _SerialHandshake()
    with pytest.raises(HandshakeError, match="暂未实现"):
        s.handshake(ch)


# ---------------------------------------------------------------------------
# probe_channel — happy path
# ---------------------------------------------------------------------------


def test_probe_channel_active_migration_and_stamp(db_session, tmp_path):
    endpoint = f"file://{tmp_path}"
    ch = _make_channel(
        db_session,
        endpoint=endpoint,
        status_value=ChannelStatus.PENDING.value,
        backoff=180,  # 已有退避；成功应被重置
    )
    strat = _OkStrategy()

    result = probe_channel(
        ch,
        db=db_session,
        strategy=strat,
        run_sync_after_success=False,
    )

    assert isinstance(result, HandshakeResult)
    assert result.success is True
    assert result.protocol == ChannelProtocol.ASTM.value
    assert result.from_state == ChannelStatus.PENDING.value
    assert result.to_state == ChannelStatus.ACTIVE.value
    assert result.backoff_seconds == DEFAULT_PROBE_BACKOFF_SECONDS
    assert result.error is None
    assert result.probe_run_id
    assert result.sync_run_id is None  # run_sync_after_success=False

    db_session.refresh(ch)
    assert ch.status == ChannelStatus.ACTIVE.value
    assert ch.last_synced_at is not None
    assert ch.probe_backoff_seconds == DEFAULT_PROBE_BACKOFF_SECONDS  # 复位

    # 通过 run_id 找回 run
    from backend.app.models.sync_run import SyncRun

    runs = db_session.query(SyncRun).filter(SyncRun.channel_id == ch.id).all()
    assert len(runs) == 1
    assert runs[0].source == RunSource.MANUAL.value
    assert runs[0].status == RunStatus.SUCCESS.value
    assert runs[0].finished_at is not None
    assert runs[0].duration_ms >= 0

    # ChannelEvent(connected) changelog
    events = (
        db_session.query(ChannelEvent)
        .filter(ChannelEvent.channel_id == ch.id)
        .all()
    )
    assert len(events) == 1
    assert events[0].event_type == EventType.DEVICE_CONNECTED.value
    payload = json.loads(events[0].payload)
    assert payload["channel_id"] == ch.id
    assert payload["manufacturer"] == ch.manufacturer
    assert payload["probe_run_id"] == result.probe_run_id

    # 握手策略被调用一次
    assert strat.calls == [ch]


def test_probe_channel_triggers_sync_channel_after_success(db_session, tmp_path):
    """成功后默认触发 sync_channel 拉首批数据。"""

    endpoint = f"file://{tmp_path}"
    ch = _make_channel(
        db_session,
        endpoint=endpoint,
        protocol=ChannelProtocol.ASTM.value,
    )

    sync_calls: list[str] = []

    def fake_sync_runner(channel_id: str, *, db):
        from backend.app.models.sync_run import SyncRun

        sync_calls.append(channel_id)
        new_run = SyncRun(channel_id=channel_id, source=RunSource.PULL.value)
        db.add(new_run)
        db.commit()
        db.refresh(new_run)
        return new_run

    result = probe_channel(
        ch,
        db=db_session,
        strategy=_OkStrategy(),
        sync_runner=fake_sync_runner,
    )

    assert result.success is True
    assert sync_calls == [ch.id]
    assert result.sync_run_id is not None


def test_probe_channel_no_sync_when_disabled(db_session, tmp_path):
    ch = _make_channel(db_session, endpoint=f"file://{tmp_path}")
    sync_calls: list[str] = []

    def fake_sync(channel_id: str, *, db):
        sync_calls.append(channel_id)
        raise AssertionError("should not be called")

    probe_channel(
        ch,
        db=db_session,
        strategy=_OkStrategy(),
        run_sync_after_success=False,
        sync_runner=fake_sync,
    )
    assert sync_calls == []


def test_probe_channel_active_idempotent_from_active(db_session, tmp_path):
    """active → active 是同态幂等（不应抛 InvalidTransition）。"""

    ch = _make_channel(
        db_session,
        endpoint=f"file://{tmp_path}",
        status_value=ChannelStatus.ACTIVE.value,
    )

    result = probe_channel(
        ch,
        db=db_session,
        strategy=_OkStrategy(),
        run_sync_after_success=False,
    )
    assert result.success is True
    assert result.from_state == ChannelStatus.ACTIVE.value
    assert result.to_state == ChannelStatus.ACTIVE.value
    db_session.refresh(ch)
    assert ch.status == ChannelStatus.ACTIVE.value


def test_probe_channel_active_from_error(db_session, tmp_path):
    """error → active 走状态机合法迁移。"""

    ch = _make_channel(
        db_session,
        endpoint=f"file://{tmp_path}",
        status_value=ChannelStatus.ERROR.value,
    )

    result = probe_channel(
        ch,
        db=db_session,
        strategy=_OkStrategy(),
        run_sync_after_success=False,
    )
    assert result.success is True
    assert result.from_state == ChannelStatus.ERROR.value
    assert result.to_state == ChannelStatus.ACTIVE.value
    db_session.refresh(ch)
    assert ch.status == ChannelStatus.ACTIVE.value


# ---------------------------------------------------------------------------
# probe_channel — failure path
# ---------------------------------------------------------------------------


def test_probe_channel_failure_marks_error_and_doubles_backoff(db_session):
    ch = _make_channel(
        db_session,
        endpoint="file:///nonexistent-path-xyz-12345",
        status_value=ChannelStatus.ACTIVE.value,
        backoff=60,
    )

    result = probe_channel(
        ch,
        db=db_session,
        strategy=_FailStrategy("endpoint unreachable"),
        run_sync_after_success=False,
    )

    assert result.success is False
    assert result.protocol == ChannelProtocol.ASTM.value
    assert result.from_state == ChannelStatus.ACTIVE.value
    assert result.to_state == ChannelStatus.ERROR.value
    assert result.backoff_seconds == 120  # 60 × 2
    assert result.error == "endpoint unreachable"
    assert result.sync_run_id is None

    db_session.refresh(ch)
    assert ch.status == ChannelStatus.ERROR.value
    assert ch.probe_backoff_seconds == 120

    # run 收尾 failed + last_error
    from backend.app.models.sync_run import SyncRun

    runs = db_session.query(SyncRun).filter(SyncRun.channel_id == ch.id).all()
    assert len(runs) == 1
    assert runs[0].source == RunSource.MANUAL.value
    assert runs[0].status == RunStatus.FAILED.value
    assert runs[0].last_error
    assert "endpoint unreachable" in runs[0].last_error
    assert runs[0].finished_at is not None

    # ChannelEvent(disconnected) changelog
    events = (
        db_session.query(ChannelEvent)
        .filter(ChannelEvent.channel_id == ch.id)
        .all()
    )
    assert len(events) == 1
    assert events[0].event_type == EventType.DEVICE_DISCONNECTED.value
    payload = json.loads(events[0].payload)
    assert payload["reason"] == "endpoint unreachable"
    assert payload["probe_run_id"] == result.probe_run_id


def test_probe_channel_backoff_progresses_through_three_failures(db_session):
    """三次连续失败后 backoff 递增并最终封顶到 3600s。"""

    ch = _make_channel(
        db_session,
        endpoint="file:///nonexistent-path-xyz-12345",
        status_value=ChannelStatus.ACTIVE.value,
        backoff=60,
    )

    backoffs: list[int] = []
    for _ in range(6):
        result = probe_channel(
            ch,
            db=db_session,
            strategy=_FailStrategy("flaky"),
            run_sync_after_success=False,
        )
        assert result.success is False
        backoffs.append(result.backoff_seconds)
        db_session.refresh(ch)
        assert ch.status == ChannelStatus.ERROR.value

    assert backoffs == [120, 240, 480, 960, 1920, 3600]
    assert ch.probe_backoff_seconds == 3600


def test_probe_channel_failure_does_not_trigger_sync(db_session):
    ch = _make_channel(
        db_session,
        endpoint="file:///nonexistent-path-xyz-12345",
    )

    sync_calls: list[str] = []

    def fake_sync(channel_id: str, *, db):
        sync_calls.append(channel_id)
        raise AssertionError("should not be called on failure")

    probe_channel(
        ch,
        db=db_session,
        strategy=_FailStrategy(),
        sync_runner=fake_sync,
    )
    assert sync_calls == []


def test_probe_channel_error_idempotent_from_error(db_session):
    """error → error 同态幂等（不应抛 InvalidTransition）。"""

    ch = _make_channel(
        db_session,
        endpoint="file:///nonexistent-path-xyz-12345",
        status_value=ChannelStatus.ERROR.value,
        backoff=120,
    )

    result = probe_channel(
        ch,
        db=db_session,
        strategy=_FailStrategy("still down"),
        run_sync_after_success=False,
    )
    assert result.success is False
    assert result.from_state == ChannelStatus.ERROR.value
    assert result.to_state == ChannelStatus.ERROR.value
    db_session.refresh(ch)
    assert ch.status == ChannelStatus.ERROR.value
    assert ch.probe_backoff_seconds == 240  # 120 × 2


# ---------------------------------------------------------------------------
# probe_channel_by_id
# ---------------------------------------------------------------------------


def test_probe_channel_by_id_happy_path(db_session, tmp_path):
    ch = _make_channel(
        db_session,
        channel_id="ch-lookup-1",
        endpoint=f"file://{tmp_path}",
    )

    result = probe_channel_by_id(
        ch.id,
        db=db_session,
        strategy=_OkStrategy(),
        run_sync_after_success=False,
    )
    assert result.success is True
    assert result.channel_id == ch.id


def test_probe_channel_by_id_missing_channel_raises(db_session):
    with pytest.raises(HandshakeError, match="channel 不存在"):
        probe_channel_by_id(
            "ch-nonexistent",
            db=db_session,
            strategy=_OkStrategy(),
        )


# ---------------------------------------------------------------------------
# HandshakeError 数据契约
# ---------------------------------------------------------------------------


def test_handshake_error_message_includes_protocol_endpoint_reason():
    exc = HandshakeError("astm", "10.0.0.12:5000", "timeout")
    assert exc.protocol == "astm"
    assert exc.endpoint == "10.0.0.12:5000"
    assert exc.reason == "timeout"
    msg = str(exc)
    assert "astm" in msg
    assert "timeout" in msg
    assert "10.0.0.12:5000" in msg


# ---------------------------------------------------------------------------
# HandshakeResult dataclass frozen
# ---------------------------------------------------------------------------


def test_handshake_result_is_frozen():
    from dataclasses import FrozenInstanceError

    r = HandshakeResult(
        channel_id="x",
        success=True,
        protocol="astm",
        from_state="pending",
        to_state="active",
        backoff_seconds=60,
        probe_run_id="r1",
        sync_run_id=None,
        error=None,
    )
    with pytest.raises(FrozenInstanceError):
        r.success = False  # type: ignore[misc]


# ---------------------------------------------------------------------------
# 协议策略 stub 集成（验证协议派发真正走 file:// 替身）
# ---------------------------------------------------------------------------


def test_probe_channel_uses_file_url_strategy_integration(db_session, tmp_path):
    """不注入 strategy：走 _strategy_for(channel.protocol) 自动派发。"""

    # 真实存在且为目录的 file:// 端点 → ASTM 替身视为 ACK
    ch = _make_channel(
        db_session,
        endpoint=f"file://{tmp_path}",
        protocol=ChannelProtocol.ASTM.value,
    )

    result = probe_channel(
        ch,
        db=db_session,
        run_sync_after_success=False,
    )
    assert result.success is True
    assert ch.status == ChannelStatus.ACTIVE.value


def test_probe_channel_serial_protocol_always_fails(db_session):
    """serial 协议握手未实现 → 必失败。"""

    ch = _make_channel(
        db_session,
        protocol=ChannelProtocol.SERIAL.value,
        endpoint="",
        status_value=ChannelStatus.PENDING.value,
    )

    result = probe_channel(
        ch,
        db=db_session,
        run_sync_after_success=False,
    )
    assert result.success is False
    assert "暂未实现" in (result.error or "")
    db_session.refresh(ch)
    assert ch.status == ChannelStatus.ERROR.value
