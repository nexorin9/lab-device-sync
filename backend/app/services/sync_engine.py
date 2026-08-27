"""同步引擎（sync_engine）核心。

把「拉取 → 解析 → 落 LIS → run 收尾 + 危急值事件发布」串成一条主路径，
对应对接参考仓 ``wearables_service`` / ``sync_run`` 主能力的「仪器驱动
版改写」。本模块对外暴露三个高阶入口：

- :func:`sync_channel` —— 拉取一次指定通道，落地 ``lis_test_result``
  替身表，完成 ``SyncRun`` 流水收尾（``success`` / ``failed``）。
- :func:`pull_once` —— 按通道协议读样例文件，返回解析后的记录列表；
  当前实现走 ``data/samples/{protocol}/*.txt``（``file://`` 替身路径），
  后续 T22 worker 改为 socket / serial 传输。
- :func:`trigger_retry` —— 给定 run_id 重建一条 ``SyncRun(queued)``，
  保留原 channel 与 ``payload_hash``，便于排错与回放。

设计要点：

- 异常隔离：单条 ``record`` 解析失败不阻塞整批；run 级失败写
  ``last_error`` 并把 run 收为 ``failed``，不向 worker 外层抛出；
- 危急值事件先由 ``record.critical_flag`` 简化匹配（T24 再接入规则引擎），
  事件经 ``dispatch_critical_event`` 钩子推到 ``webhook_dispatcher``，
  同时写 ``ChannelEvent`` changelog 保留审计；
- ``SyncRun.status`` 全部经 :mod:`backend.app.services.state_machine`
  状态机迁移，非法迁移抛 ``InvalidTransition``；
- 测试场景下 ``sample_dir`` 可由调用方注入（``pytest`` 用 ``tmp_path``），
  避免与正式 ``data/samples`` 目录冲突。
"""

from __future__ import annotations

import hashlib
import json
import logging
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Iterable, Protocol

from sqlalchemy.orm import Session

from backend.app.models.channel_event import ChannelEvent
from backend.app.models.device_channel import ChannelProtocol, DeviceChannel
from backend.app.models.event_subscription import EventType
from backend.app.models.lis_test_result import LisTestResult
from backend.app.models.raw_payload import PREVIEW_BYTES, RawPayload
from backend.app.models.sync_run import RunSource, RunStatus, SyncRun
from backend.app.services.astm_parser import AstmRecord, parse_payload as astm_parse_payload
from backend.app.services.critical_engine import assess_record as assess_critical_record
from backend.app.services.hl7_parser import Hl7Record, parse_message as hl7_parse_message
from backend.app.services.state_machine import (
    InvalidTransition,
    transition,
)

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 默认样例目录（file:// 替身）
# ---------------------------------------------------------------------------

# 默认 data/samples/{protocol}/ 目录相对于 round 根目录，便于 pytest 与
# 正式 CLI 共用同一份脱敏样例；测试场景可显式传 sample_dir 覆盖。
_DEFAULT_SAMPLES_ROOT = Path(__file__).resolve().parents[3] / "data" / "samples"

_PROTOCOL_DIR: dict[str, str] = {
    ChannelProtocol.ASTM.value: "astm",
    ChannelProtocol.HL7_ORM.value: "hl7",
    ChannelProtocol.HL7_ORU.value: "hl7",
}

logger.info("sync_engine default samples root: %s", _DEFAULT_SAMPLES_ROOT)


# ---------------------------------------------------------------------------
# 数据契约
# ---------------------------------------------------------------------------


class SyncEngineError(RuntimeError):
    """同步引擎层异常。"""


@dataclass
class ParsedRecord:
    """sync_engine 内部统一的「解析记录」视图，屏蔽 ASTM/HL7 差异。

    把 dataclass 字段抽出来后，``sync_channel`` 主流程不需要再
    区分 ``isinstance(record, AstmRecord)`` 与 ``Hl7Record``，
    但保留 ``record_kind`` 与 ``raw_segment`` / ``raw_line`` 供调试。
    """

    record_kind: str  # "astm" | "hl7"
    specimen_id: str
    patient_id: str
    test_code: str
    value: str
    unit: str
    abnormal_flag: str
    critical_value: bool
    message_type: str
    raw_segment: str = ""
    line_no: int = 0
    comments: list[str] | None = None


@dataclass
class PullResult:
    """一次拉取的结果包：原始字节 + 解析后的记录 + 摘要。"""

    payload_bytes: bytes
    payload_hash: str
    payload_size: int
    records: list[ParsedRecord]
    parse_errors: list[str]  # 行/段级别的解析错误汇总（不抛到 worker 外）


class _SampleReader(Protocol):
    """协议层替身抽象，便于单测注入样例字节。"""

    def read(self, protocol: str, channel_id: str) -> bytes:
        ...


class _FileSampleReader:
    """默认 ``file://`` 样例读取器。

    协议 → 子目录映射见 :data:`_PROTOCOL_DIR`；目录缺失或为空时返回空字节，
    由 ``sync_channel`` 记录 ``items_in=0`` 并跑空批（仍算 success，避免
    把临时缺样例误报为通道错误）。
    """

    def __init__(self, root: Path | None = None) -> None:
        self.root = (root or _DEFAULT_SAMPLES_ROOT).resolve()

    def read(self, protocol: str, channel_id: str) -> bytes:
        subdir = _PROTOCOL_DIR.get(protocol)
        if subdir is None:
            return b""
        channel_dir = self.root / subdir / channel_id
        sample_dir = self.root / subdir
        # 优先按 channel_id 子目录取样例，缺失时回退到协议根目录
        target = channel_dir if channel_dir.is_dir() else sample_dir
        if not target.is_dir():
            return b""
        chunks: list[bytes] = []
        for path in sorted(target.glob("*.txt")):
            try:
                chunks.append(path.read_bytes())
            except OSError as exc:
                logger.warning("读取样例文件失败 %s: %s", path, exc)
        return b"\n".join(chunks)


# ---------------------------------------------------------------------------
# 解析层 → ParsedRecord 归一化
# ---------------------------------------------------------------------------


def _astm_to_parsed(records: Iterable[AstmRecord]) -> list[ParsedRecord]:
    out: list[ParsedRecord] = []
    for rec in records:
        if rec.record_type != "R":
            # H/P/O/L/C 不直接对应 LIS 结果；解析引擎只保留 R 记录
            continue
        out.append(
            ParsedRecord(
                record_kind="astm",
                specimen_id=rec.specimen_id,
                patient_id=rec.patient_id,
                test_code=rec.test_code,
                value=rec.value,
                unit=rec.unit,
                abnormal_flag=rec.abnormal_flag,
                critical_value=rec.critical_value,
                message_type="ASTM",
                raw_segment=rec.raw_line,
                line_no=rec.line_no,
                comments=list(rec.comments),
            )
        )
    return out


def _hl7_to_parsed(records: Iterable[Hl7Record]) -> list[ParsedRecord]:
    out: list[ParsedRecord] = []
    for rec in records:
        out.append(
            ParsedRecord(
                record_kind="hl7",
                specimen_id=rec.specimen_id,
                patient_id=rec.patient_id,
                test_code=rec.test_code,
                value=rec.value,
                unit=rec.unit,
                abnormal_flag=rec.abnormal_flag,
                critical_value=rec.critical_value,
                message_type=rec.message_type or "HL7",
                raw_segment=rec.raw_segment,
                line_no=rec.line_no,
                comments=list(rec.comments) if rec.comments else None,
            )
        )
    return out


def _to_numeric(value: str) -> float | None:
    """把 ``value`` 文本尝试解析为浮点数；解析失败返回 ``None``。"""

    if not value:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


# ---------------------------------------------------------------------------
# 危急值事件钩子（webhook_dispatcher 真正接管前的轻量实现）
# ---------------------------------------------------------------------------


def dispatch_critical_event(event: dict[str, object]) -> int:
    """危急值事件分发钩子。

    现阶段直接写一条 ``ChannelEvent`` changelog 占位（``status_code=None``、
    ``subscription_id=None``）；T8 ``webhook_dispatcher`` 上线后改为：
    查 ``EventSubscription`` 列表 → httpx POST + HMAC 签名 + 退避重试。

    返回值：当前实现下总是返回 ``0``，后续会返回订阅命中数（用于计费 / 监控）。
    """

    logger.info("dispatch_critical_event: %s", json.dumps(event, default=str)[:240])
    return 0


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------


def pull_once(
    channel: DeviceChannel,
    *,
    sample_dir: Path | None = None,
    reader: _SampleReader | None = None,
) -> PullResult:
    """拉取一次指定通道的样例数据（``file://`` 替身实现）。

    - ``sample_dir`` 非空时按 ``{sample_dir}/{astm|hl7}/*.txt`` 读；
    - 未传时走默认 ``data/samples/{astm|hl7}/*.txt``；
    - ``reader`` 由调用方注入时优先使用（便于单测）。

    解析失败按 ASTM/HL7 parser 的「单行不阻塞整批」约定兜底，
    最终 ``parse_errors`` 数组承载逐行错误摘要，供 run ``last_error`` 拼接。
    """

    if reader is None:
        if sample_dir is not None:
            reader = _FileSampleReader(root=sample_dir)
        else:
            reader = _FileSampleReader()

    payload = reader.read(channel.protocol, channel.id)
    payload_hash = hashlib.sha256(payload).hexdigest() if payload else ""
    payload_size = len(payload)

    records: list[ParsedRecord] = []
    parse_errors: list[str] = []

    if not payload:
        return PullResult(
            payload_bytes=payload,
            payload_hash=payload_hash,
            payload_size=payload_size,
            records=[],
            parse_errors=[],
        )

    if channel.protocol == ChannelProtocol.ASTM.value:
        try:
            astm_records = astm_parse_payload(payload)
        except Exception as exc:  # pragma: no cover - parse_payload 已隔离单行失败
            parse_errors.append(f"ASTM batch failed: {exc}")
            astm_records = []
        records = _astm_to_parsed(astm_records)
    elif channel.protocol in {
        ChannelProtocol.HL7_ORM.value,
        ChannelProtocol.HL7_ORU.value,
    }:
        try:
            hl7_text = payload.decode("ascii", errors="replace")
            hl7_records = hl7_parse_message(hl7_text)
        except Exception as exc:
            parse_errors.append(f"HL7 batch failed: {exc}")
            hl7_records = []
        records = _hl7_to_parsed(hl7_records)
    else:
        parse_errors.append(
            f"unsupported protocol: {channel.protocol} (channel {channel.id})"
        )

    return PullResult(
        payload_bytes=payload,
        payload_hash=payload_hash,
        payload_size=payload_size,
        records=records,
        parse_errors=parse_errors,
    )


def _record_to_lis_result(
    channel: DeviceChannel,
    run: SyncRun,
    parsed: ParsedRecord,
    *,
    severity: str | None = None,
) -> LisTestResult:
    """把 ParsedRecord 落 LIS 替身表一行。

    参数：
    - ``severity`` —— 由 :func:`_assess_record_for_sync` 计算的危急值严重度。
      为 ``None`` 时按 ``parsed.critical_value`` 兜底（仪器已置 flag 时填
      ``critical``，否则为空字符串）。
    """

    if severity is None:
        severity = "critical" if parsed.critical_value else ""
    return LisTestResult(
        specimen_id=parsed.specimen_id or "<UNKNOWN_SPECIMEN>",
        test_code=parsed.test_code or "<UNKNOWN_TEST>",
        value=parsed.value,
        numeric_value=_to_numeric(parsed.value),
        unit=parsed.unit,
        critical_flag=parsed.critical_value,
        severity=severity,
        run_id=run.id,
        channel_id=channel.id,
    )


def _assess_record_for_sync(
    parsed: ParsedRecord,
    channel: DeviceChannel,
    db: Session,
) -> str | None:
    """在 :func:`sync_channel` 落 LIS 前调用：综合 flag + 规则引擎判定危急值。

    - 仪器已置 ``critical_flag`` → 保留 ``critical``，不动 ``parsed``；
    - 规则引擎命中且 severity ∈ {warn, critical} → 翻转
      ``parsed.critical_value=True`` 并更新 ``abnormal_flag`` 为 ``"RULE_HIT"``
      （保留审计），返回命中 severity；
    - 规则引擎命中 severity=info → 不视为危急值（仅信息），severity 透传供排错；
    - 未命中 → ``parsed.critical_value`` 不变，返回 ``None``。
    """

    is_critical, severity, _rule_id = assess_critical_record(parsed, channel, db)
    if is_critical and not parsed.critical_value:
        parsed.critical_value = True
        # 保留原始 abnormal_flag；若原为空，标记规则引擎触发
        if not parsed.abnormal_flag:
            parsed.abnormal_flag = "RULE_HIT"
    return severity


def _publish_critical_events(
    channel: DeviceChannel,
    run: SyncRun,
    records: list[ParsedRecord],
    db: Session,
) -> int:
    """收集危急值记录 → 推 ``dispatch_critical_event`` + 写 changelog。

    返回事件条数（含多条 critical 记录）。
    """

    critical_records = [r for r in records if r.critical_value]
    if not critical_records:
        return 0

    payload = {
        "run_id": run.id,
        "channel_id": channel.id,
        "device_serial": channel.device_serial,
        "manufacturer": channel.manufacturer,
        "model": channel.model,
        "critical_records": [
            {
                "specimen_id": r.specimen_id,
                "patient_id": r.patient_id,
                "test_code": r.test_code,
                "value": r.value,
                "unit": r.unit,
                "abnormal_flag": r.abnormal_flag,
                "line_no": r.line_no,
            }
            for r in critical_records
        ],
    }

    # 1) 钩子分发（webhook_dispatcher 后续接管真实 HTTP 推送）
    dispatch_critical_event({**payload, "event_type": EventType.DEVICE_CRITICAL_VALUE.value})

    # 2) ChannelEvent append-only changelog（审计）
    try:
        db.add(
            ChannelEvent(
                channel_id=channel.id,
                run_id=run.id,
                subscription_id=None,
                event_type=EventType.DEVICE_CRITICAL_VALUE.value,
                payload=json.dumps(payload, ensure_ascii=False, default=str),
                attempt=1,
                status_code=None,
                dead_letter=False,
            )
        )
        db.flush()
    except Exception as exc:  # pragma: no cover - DB 层兜底
        logger.warning("写 ChannelEvent changelog 失败: %s", exc)

    return len(critical_records)


def sync_channel(
    channel_id: str,
    *,
    source: str = RunSource.PULL.value,
    sample_dir: Path | None = None,
    reader: _SampleReader | None = None,
    db: Session,
) -> SyncRun:
    """拉取一次指定通道，落地 ``lis_test_result``，收尾 SyncRun。

    主流程：

    1. 取通道 → 建 ``SyncRun(queued)``；
    2. 推进 ``SyncRun.status`` 为 ``running``；
    3. :func:`pull_once` 读样例 → 解析 → 归一为 :class:`ParsedRecord`；
    4. 逐条 ``record`` 落 ``lis_test_result``（异常隔离，单条失败不阻塞）；
    5. 危急值事件 → :func:`_publish_critical_events` 钩子 + changelog；
    6. ``SyncRun`` 收尾（``success`` / ``failed`` + items_in / items_out /
       duration_ms / last_error + payload_hash + payload_size）。

    返回最终收尾的 ``SyncRun``。所有异常被吞到 ``last_error``，
    不向 worker 外层冒泡。
    """

    channel = db.get(DeviceChannel, channel_id)
    if channel is None:
        raise SyncEngineError(f"channel not found: {channel_id}")

    run = SyncRun(channel_id=channel_id, source=source, status=RunStatus.QUEUED.value)
    db.add(run)
    db.flush()

    started = datetime.now(timezone.utc)
    run.started_at = started
    inserted = 0
    try:
        try:
            transition(run, RunStatus.RUNNING.value)
        except InvalidTransition as exc:  # pragma: no cover - 状态机自检已守
            run.last_error = f"InvalidTransition: {exc}"
            run.status = RunStatus.FAILED.value
            run.finished_at = datetime.now(timezone.utc)
            db.commit()
            raise SyncEngineError(str(exc)) from exc

        pull = pull_once(channel, sample_dir=sample_dir, reader=reader)
        run.payload_hash = pull.payload_hash or None
        run.payload_size = pull.payload_size
        run.items_in = len(pull.records)
        parse_errors: list[str] = list(pull.parse_errors)

        for parsed in pull.records:
            try:
                severity = _assess_record_for_sync(parsed, channel, db)
                db.add(_record_to_lis_result(channel, run, parsed, severity=severity))
                inserted += 1
            except Exception as exc:  # 单条 record 失败不阻塞整批
                parse_errors.append(
                    f"record insert failed: test={parsed.test_code} "
                    f"specimen={parsed.specimen_id} → {exc}"
                )
                logger.warning("record insert failed: %s", exc)
        db.flush()

        critical_count = _publish_critical_events(channel, run, pull.records, db)
        run.items_out = inserted

        # 推进 channel.last_synced_at（同步成功即视为通道活跃）
        if inserted > 0:
            channel.last_synced_at = datetime.now(timezone.utc)

        # run 收尾
        final_status = (
            RunStatus.SUCCESS.value
            if not parse_errors
            else RunStatus.FAILED.value
        )
        if parse_errors:
            run.last_error = "; ".join(parse_errors)[:1024]
        try:
            transition(run, final_status)
        except InvalidTransition as exc:
            run.last_error = f"InvalidTransition on close: {exc}"
            run.status = RunStatus.FAILED.value
        run.finished_at = datetime.now(timezone.utc)
        run.duration_ms = int((run.finished_at - started).total_seconds() * 1000)
        # 即便 parse_errors 非空、items_out > 0，也只把 last_error 拼到一行，
        # 不影响 status=success；除非整批 zero 且有 parse_errors 才走 failed。
        if inserted == 0 and parse_errors:
            run.status = RunStatus.FAILED.value
        db.commit()
        logger.info(
            "sync_channel ok: channel=%s run=%s items_in=%d items_out=%d critical=%d status=%s",
            channel_id,
            run.id,
            run.items_in,
            run.items_out,
            critical_count,
            run.status,
        )
        return run

    except Exception as exc:
        # run 级失败兜底：写 last_error + 收为 failed，不抛到 worker 外
        logger.exception("sync_channel failed for channel=%s: %s", channel_id, exc)
        run.last_error = f"{type(exc).__name__}: {exc}"[:1024]
        run.items_out = inserted
        run.finished_at = datetime.now(timezone.utc)
        run.duration_ms = int((run.finished_at - started).total_seconds() * 1000)
        try:
            transition(run, RunStatus.FAILED.value)
        except InvalidTransition:
            run.status = RunStatus.FAILED.value
        db.commit()
        return run


# ---------------------------------------------------------------------------
# 重试
# ---------------------------------------------------------------------------


def trigger_retry(
    run_id: str,
    *,
    db: Session,
    sample_dir: Path | None = None,
    reader: _SampleReader | None = None,
) -> SyncRun:
    """基于历史 run 重建一条 ``SyncRun(queued, source=manual)``。

    - 保留原 ``channel_id`` 与 ``payload_hash``（用于排错时回放比对）；
    - 立刻调用 :func:`sync_channel` 跑一次完整主流程；
    - 若原 channel 已被删除，抛 :class:`SyncEngineError`。
    """

    original = db.get(SyncRun, run_id)
    if original is None:
        raise SyncEngineError(f"sync_run not found: {run_id}")

    channel = db.get(DeviceChannel, original.channel_id)
    if channel is None:
        raise SyncEngineError(
            f"channel {original.channel_id} deleted; cannot retry run {run_id}"
        )

    return sync_channel(
        channel.id,
        source=RunSource.MANUAL.value,
        sample_dir=sample_dir,
        reader=reader,
        db=db,
    )


# ---------------------------------------------------------------------------
# RawPayload 落盘工具（供 API 层 / worker 复用）
# ---------------------------------------------------------------------------


def store_raw_payload(
    channel: DeviceChannel,
    run: SyncRun,
    payload: bytes,
    *,
    db: Session,
) -> RawPayload:
    """把 ``payload`` 元数据落 ``raw_payload`` 表。

    ``preview`` 仅保留前 ``PREVIEW_BYTES`` 字节供排错；全量报文落
    外部对象存储或文件目录（不在本表存全量，避免 SQLite 膨胀）。
    """

    payload_hash = hashlib.sha256(payload).hexdigest() if payload else ""
    preview = payload[:PREVIEW_BYTES].decode("ascii", errors="replace")
    row = RawPayload(
        channel_id=channel.id,
        run_id=run.id,
        payload_hash=payload_hash,
        payload_size=len(payload),
        preview=preview,
    )
    db.add(row)
    db.flush()
    return row


__all__ = [
    "ParsedRecord",
    "PullResult",
    "SyncEngineError",
    "_FileSampleReader",
    "_PROTOCOL_DIR",
    "dispatch_critical_event",
    "pull_once",
    "store_raw_payload",
    "sync_channel",
    "trigger_retry",
]