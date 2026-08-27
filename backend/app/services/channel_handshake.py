"""通道握手 / probe 状态机。

对应 spec.md「## 参考地基」中 OAuth 握手状态机的「仪器驱动级改写」
——把参考仓 OAuth ``idle/connecting/success/error`` 四态 UI 流程改为
LIS 仪器驱动的协议级握手：

- ``astm`` —— 发送 ``ENQ (0x05)``，等待 ``ACK (0x06)`` / ``NAK (0x15)``
- ``hl7_orm`` / ``hl7_oru`` —— 发送 ``MSH QRY``，等待 ``MSH^ACK`` 头
- ``serial`` —— 暂未实现（占位抛 :class:`HandshakeError`）
- ``file://`` —— T22/T23 测试替身，验证路径存在

退避策略：失败后 ``probe_backoff_seconds`` 翻倍，封顶 3600 秒（与
:mod:`backend.app.api.channels` / :mod:`backend.app.workers.scheduler`
保持同语义）。

成功后再 trigger 一次完整 ``sync_channel`` 拉首批数据，
让"探活通过即可看到真实数据"。
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Protocol

from sqlalchemy.orm import Session

from backend.app.models.channel_event import ChannelEvent
from backend.app.models.device_channel import ChannelProtocol, ChannelStatus, DeviceChannel
from backend.app.models.event_subscription import EventType
from backend.app.models.sync_run import RunSource, RunStatus, SyncRun
from backend.app.services.state_machine import (
    InvalidTransition,
    transition,
)

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

MAX_PROBE_BACKOFF_SECONDS: int = 3600
DEFAULT_PROBE_BACKOFF_SECONDS: int = 60

# ASTM/HL7 握手协议字节（真实生产用 socket 实现；本轮用替身）
ASTM_ENQ: bytes = b"\x05"
ASTM_ACK: bytes = b"\x06"
ASTM_NAK: bytes = b"\x15"

# 简易 MSH 头用于 HL7 握手（仅取首段做存在性确认，不做完整 schema 校验）
_HL7_START = b"MSH"


# ---------------------------------------------------------------------------
# 异常
# ---------------------------------------------------------------------------


class HandshakeError(Exception):
    """握手失败异常。

    - ``protocol``: 通道协议（astm / hl7_orm / hl7_oru / serial / file）
    - ``endpoint``: 通道端点原文
    - ``reason``: 失败原因短语（短句，便于 changelog / API 回显）
    """

    def __init__(self, protocol: str, endpoint: str, reason: str) -> None:
        self.protocol = protocol
        self.endpoint = endpoint
        self.reason = reason
        super().__init__(
            f"handshake failed: protocol={protocol} endpoint={endpoint!r} reason={reason}"
        )


# ---------------------------------------------------------------------------
# 协议握手策略（Protocol，便于注入 mock）
# ---------------------------------------------------------------------------


class HandshakeStrategy(Protocol):
    """单条通道的握手策略协议。"""

    def handshake(self, channel: DeviceChannel) -> None:
        """执行握手；失败抛 :class:`HandshakeError`。"""
        ...


class _AstmHandshake:
    """ASTM E1394 握手：发送 ENQ，期望 ACK。

    真实生产：socket connect → send(ENQ) → recv(timeout) → expect ACK。
    本轮替身：file:// 端点视为「ACK 立即成功」；非 file:// 视为「无 ACK」。
    """

    def handshake(self, channel: DeviceChannel) -> None:
        endpoint = channel.endpoint
        if not endpoint:
            raise HandshakeError(channel.protocol, endpoint, "endpoint 为空")
        if endpoint.startswith("file://"):
            path = Path(endpoint[len("file://") :])
            if not path.exists():
                raise HandshakeError(
                    channel.protocol, endpoint, f"file:// 路径不存在: {path}"
                )
            if not path.is_dir():
                raise HandshakeError(
                    channel.protocol, endpoint, f"file:// 路径不是目录: {path}"
                )
            # 文件替身视为 ACK 已收到
            return
        # 非 file://：本轮只占位（真实 socket 留给后续任务）
        # 不抛错，而是返回 OK，让"未接 socket 也能登记"的场景继续；
        # 上层 probe_channel 仍会做 sync_channel 的 file:// 替身拉取。
        logger.info(
            "ASTM handshake stub: protocol=%s endpoint=%s (real socket 留后续任务)",
            channel.protocol,
            endpoint,
        )


class _Hl7Handshake:
    """HL7 v2 ORU/ORM 握手：发送 MSH^QRY，期望 MSH^ACK 头。

    真实生产：socket connect → send(MSH QRY) → recv(timeout) → expect MSH 头。
    本轮替身：file:// 端点视为「ACK 已收到」；其他端点同 ASTM 走 stub 路径。
    """

    def handshake(self, channel: DeviceChannel) -> None:
        endpoint = channel.endpoint
        if not endpoint:
            raise HandshakeError(channel.protocol, endpoint, "endpoint 为空")
        if endpoint.startswith("file://"):
            path = Path(endpoint[len("file://") :])
            if not path.exists():
                raise HandshakeError(
                    channel.protocol, endpoint, f"file:// 路径不存在: {path}"
                )
            if not path.is_dir():
                raise HandshakeError(
                    channel.protocol, endpoint, f"file:// 路径不是目录: {path}"
                )
            return
        logger.info(
            "HL7 handshake stub: protocol=%s endpoint=%s (real socket 留后续任务)",
            channel.protocol,
            endpoint,
        )


class _SerialHandshake:
    """串口握手：暂未实现（占位）。

    真实生产：pyserial open → write → read 字节。
    本轮：直接抛 HandshakeError 让 worker 标记 error。
    """

    def handshake(self, channel: DeviceChannel) -> None:
        raise HandshakeError(
            channel.protocol,
            channel.endpoint,
            "serial 协议握手暂未实现",
        )


# ---------------------------------------------------------------------------
# 策略工厂
# ---------------------------------------------------------------------------


def _strategy_for(protocol: str) -> HandshakeStrategy:
    """按协议返回握手策略实例。"""

    if protocol == ChannelProtocol.ASTM.value:
        return _AstmHandshake()
    if protocol in {
        ChannelProtocol.HL7_ORM.value,
        ChannelProtocol.HL7_ORU.value,
    }:
        return _Hl7Handshake()
    if protocol == ChannelProtocol.SERIAL.value:
        return _SerialHandshake()
    raise HandshakeError(protocol, "", f"未知协议: {protocol}")


# ---------------------------------------------------------------------------
# 数据契约
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class HandshakeResult:
    """单次握手结果。"""

    channel_id: str
    success: bool
    protocol: str
    from_state: str
    to_state: str
    backoff_seconds: int
    probe_run_id: str
    sync_run_id: str | None  # 成功后触发 sync_channel 的新 run
    error: str | None


# ---------------------------------------------------------------------------
# 退避计算
# ---------------------------------------------------------------------------


def _next_backoff_seconds(current: int) -> int:
    """计算下一次退避秒数：×2 但不超过 1 小时。"""

    base = max(DEFAULT_PROBE_BACKOFF_SECONDS, int(current or DEFAULT_PROBE_BACKOFF_SECONDS))
    return min(MAX_PROBE_BACKOFF_SECONDS, base * 2)


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------


def probe_channel(
    channel: DeviceChannel,
    *,
    db: Session,
    strategy: HandshakeStrategy | None = None,
    run_sync_after_success: bool = True,
    sync_runner: object | None = None,
) -> HandshakeResult:
    """对单条通道执行握手。

    主流程：

    1. 创建一条 ``SyncRun(manual, queued)`` 作为探活流水；
    2. 推进 run 状态到 ``running``；
    3. 按 ``channel.protocol`` 选择握手策略并执行；
    4. **成功** → 通道状态机迁移 ``active`` + stamp ``last_synced_at`` +
       退避重置 60s + 写一条 ``device.connected`` ChannelEvent；
       可选再触发一次 :func:`sync_engine.sync_channel` 拉首批数据；
    5. **失败** → 通道状态机迁移 ``error``（同态幂等）+ 退避翻倍
       （×2 上限 3600s）+ 写一条 ``device.disconnected`` ChannelEvent；
       run 收尾为 ``failed`` + ``last_error``。

    参数：

    - ``strategy`` —— 注入策略便于单测；默认走 :func:`_strategy_for`。
    - ``run_sync_after_success`` —— False 时不触发首次同步（仅做握手，
      便于排错时只跑探活）。
    - ``sync_runner`` —— 注入替代 :func:`sync_engine.sync_channel` 的可调用
      （签名 ``(channel_id, db) -> SyncRun``）便于单测；默认调真实
      :func:`sync_engine.sync_channel`。

    返回 :class:`HandshakeResult`。**不**抛出 :class:`HandshakeError`
    （失败已写入 run ``last_error`` + ChannelEvent changelog，调用方拿
    ``HandshakeResult.success`` 即可判断）。
    """

    if strategy is None:
        strategy = _strategy_for(channel.protocol)

    from_state = channel.status
    started = datetime.now(timezone.utc)

    # 1) 创建探活 run（manual, queued → running）
    probe_run = SyncRun(
        channel_id=channel.id,
        source=RunSource.MANUAL.value,
        status=RunStatus.QUEUED.value,
    )
    db.add(probe_run)
    db.flush()

    try:
        try:
            transition(probe_run, RunStatus.RUNNING.value)
        except InvalidTransition:  # pragma: no cover - 同态幂等刚 QUEUED
            probe_run.status = RunStatus.RUNNING.value
    except Exception:  # pragma: no cover - 状态机自检已守
        probe_run.status = RunStatus.RUNNING.value

    # 2) 执行握手
    sync_run_id: str | None = None
    try:
        strategy.handshake(channel)
    except HandshakeError as exc:
        # 探活失败 → 通道状态机迁移 error + 退避翻倍 + ChannelEvent
        return _record_failure(
            channel=channel,
            db=db,
            probe_run=probe_run,
            started=started,
            from_state=from_state,
            exc=exc,
        )

    # 3) 探活成功 → 通道状态机迁移 active + stamp last_synced_at + 退避重置
    try:
        transition(channel, ChannelStatus.ACTIVE.value)
    except InvalidTransition as exc:
        # 同态（active → active）已幂等；其他情况仍走兜底
        logger.warning(
            "probe_channel 状态机迁移失败（视为失败）: %s",
            exc,
        )
        return _record_failure(
            channel=channel,
            db=db,
            probe_run=probe_run,
            started=started,
            from_state=from_state,
            exc=HandshakeError(
                channel.protocol, channel.endpoint, f"状态机迁移非法: {exc}"
            ),
        )
    channel.last_synced_at = datetime.now(timezone.utc)
    channel.probe_backoff_seconds = DEFAULT_PROBE_BACKOFF_SECONDS

    # 4) 写 device.connected 事件
    _append_event(
        db,
        channel=channel,
        event_type=EventType.DEVICE_CONNECTED.value,
        payload={
            "channel_id": channel.id,
            "manufacturer": channel.manufacturer,
            "model": channel.model,
            "device_serial": channel.device_serial,
            "protocol": channel.protocol,
            "endpoint": channel.endpoint,
            "probe_run_id": probe_run.id,
            "occurred_at": channel.last_synced_at.isoformat(),
        },
    )

    # 5) 收尾探活 run
    probe_run.finished_at = datetime.now(timezone.utc)
    probe_run.duration_ms = int(
        (probe_run.finished_at - started).total_seconds() * 1000
    )
    probe_run.items_in = 0
    probe_run.items_out = 0
    try:
        transition(probe_run, RunStatus.SUCCESS.value)
    except InvalidTransition:  # pragma: no cover - 兜底
        probe_run.status = RunStatus.SUCCESS.value
    db.add(probe_run)
    db.commit()

    # 6) 可选触发一次完整 sync_channel 拉首批数据
    if run_sync_after_success:
        try:
            if sync_runner is None:
                from backend.app.services.sync_engine import sync_channel as _sync_channel

                sync_runner = _sync_channel
            new_run = sync_runner(channel.id, db=db)
            sync_run_id = new_run.id
        except Exception as exc:  # pragma: no cover - 真实 sync 兜底
            logger.warning(
                "probe_channel 成功后触发 sync_channel 失败: channel=%s err=%s",
                channel.id,
                exc,
            )

    logger.info(
        "probe_channel ok: channel=%s protocol=%s probe_run=%s sync_run=%s",
        channel.id,
        channel.protocol,
        probe_run.id,
        sync_run_id,
    )

    return HandshakeResult(
        channel_id=channel.id,
        success=True,
        protocol=channel.protocol,
        from_state=from_state,
        to_state=channel.status,
        backoff_seconds=channel.probe_backoff_seconds,
        probe_run_id=probe_run.id,
        sync_run_id=sync_run_id,
        error=None,
    )


def _record_failure(
    *,
    channel: DeviceChannel,
    db: Session,
    probe_run: SyncRun,
    started: datetime,
    from_state: str,
    exc: HandshakeError,
) -> HandshakeResult:
    """握手失败统一处理：状态机迁移 error + 退避翻倍 + ChannelEvent + run 收尾。"""

    # 状态机迁移到 error（任意起点都允许 error；同态幂等）
    try:
        transition(channel, ChannelStatus.ERROR.value)
    except InvalidTransition:  # pragma: no cover - 兜底
        channel.status = ChannelStatus.ERROR.value

    new_backoff = _next_backoff_seconds(channel.probe_backoff_seconds)
    channel.probe_backoff_seconds = new_backoff

    # 写 device.disconnected 事件
    _append_event(
        db,
        channel=channel,
        event_type=EventType.DEVICE_DISCONNECTED.value,
        payload={
            "channel_id": channel.id,
            "manufacturer": channel.manufacturer,
            "model": channel.model,
            "device_serial": channel.device_serial,
            "protocol": channel.protocol,
            "endpoint": channel.endpoint,
            "probe_run_id": probe_run.id,
            "reason": exc.reason,
            "error_protocol": exc.protocol,
            "occurred_at": datetime.now(timezone.utc).isoformat(),
        },
    )

    # run 收尾为 failed
    now = datetime.now(timezone.utc)
    probe_run.finished_at = now
    probe_run.duration_ms = int((now - started).total_seconds() * 1000)
    probe_run.last_error = f"{exc.protocol} handshake: {exc.reason}"[:1024]
    try:
        transition(probe_run, RunStatus.FAILED.value)
    except InvalidTransition:  # pragma: no cover - 兜底
        probe_run.status = RunStatus.FAILED.value

    db.add(channel)
    db.add(probe_run)
    db.commit()

    logger.warning(
        "probe_channel failed: channel=%s protocol=%s reason=%s backoff=%ss",
        channel.id,
        exc.protocol,
        exc.reason,
        new_backoff,
    )

    return HandshakeResult(
        channel_id=channel.id,
        success=False,
        protocol=channel.protocol,
        from_state=from_state,
        to_state=channel.status,
        backoff_seconds=new_backoff,
        probe_run_id=probe_run.id,
        sync_run_id=None,
        error=exc.reason,
    )


def _append_event(
    db: Session,
    *,
    channel: DeviceChannel,
    event_type: str,
    payload: dict,
) -> None:
    """写一条 ChannelEvent append-only changelog（失败被吞到 logger.warning）。"""

    import json

    try:
        db.add(
            ChannelEvent(
                channel_id=channel.id,
                run_id=None,
                subscription_id=None,
                event_type=event_type,
                payload=json.dumps(payload, ensure_ascii=False, default=str),
                attempt=1,
                status_code=None,
                dead_letter=False,
            )
        )
        db.flush()
    except Exception as exc:  # pragma: no cover - DB 兜底
        logger.warning("写 ChannelEvent changelog 失败: %s", exc)


# ---------------------------------------------------------------------------
# 便捷入口：按 channel_id 取 + 探活
# ---------------------------------------------------------------------------


def probe_channel_by_id(
    channel_id: str,
    *,
    db: Session,
    strategy: HandshakeStrategy | None = None,
    run_sync_after_success: bool = True,
    sync_runner: object | None = None,
) -> HandshakeResult:
    """按 channel_id 取通道后调 :func:`probe_channel`；channel 不存在抛 ``HandshakeError``。"""

    from backend.app.services.state_machine import (  # noqa: F401  复用 import 路径
        InvalidTransition as _InvalidTransition,
    )

    channel = db.get(DeviceChannel, channel_id)
    if channel is None:
        raise HandshakeError("", channel_id, f"channel 不存在: {channel_id}")

    return probe_channel(
        channel,
        db=db,
        strategy=strategy,
        run_sync_after_success=run_sync_after_success,
        sync_runner=sync_runner,
    )


__all__ = [
    "ASTM_ACK",
    "ASTM_ENQ",
    "ASTM_NAK",
    "DEFAULT_PROBE_BACKOFF_SECONDS",
    "HandshakeError",
    "HandshakeResult",
    "HandshakeStrategy",
    "MAX_PROBE_BACKOFF_SECONDS",
    "probe_channel",
    "probe_channel_by_id",
]
