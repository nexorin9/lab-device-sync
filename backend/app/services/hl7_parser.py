"""HL7 v2 解析器（ORU/ORM 子集）。

HL7 v2 是 LIS 与 HIS/PACS 互通的「段式」协议：消息由若干段（Segment）组成，
每段由若干字段（Field）组成，字段以 ``|`` 分隔，字段内成分以 ``^`` 分隔。
本实现覆盖首版需要的子集：

- ``MSH``  报文头（携带分隔符声明、发送/接收方、消息类型、时间戳）
- ``PID``  患者（patient id → 后续 OBX 的归属上下文）
- ``OBR``  医嘱/观察请求（placer/filler order number → specimen 关联键）
- ``OBX``  观察结果（核心：test_code / value / unit / abnormal flag）
- ``ORC``  医嘱公共段（仅 ORM）

输出 :class:`Hl7Record`，字段与 :mod:`astm_parser` 的 ``AstmRecord` 同字段
对齐，便于 ``sync_engine`` 统一写入 ``lis_test_result`` 替身表。

``message_type`` 字段额外保留 ORU^R01 / ORM^O01 区分消息族，便于上游按类型
路由（ORM 触发新增医嘱，ORU 触发结果回写）。

解析失败抛 :class:`Hl7ParseError` 并保留出错段名。

参考：HL7 v2.5 Chapter 7（Observation Reporting），CE/CWE 数据类型定义。
底层依赖 ``hl7apy``（院内通行的 HL7 v2 解析库）；在 ``hl7apy`` 不可用时
降级为「原始字符串拆分」以便离线样例测试。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterable

try:  # hl7apy 可选依赖；缺失时降级为字符串解析
    from hl7apy.parser import parse_message as _hl7apy_parse_message
    from hl7apy.exceptions import HL7apyException

    _HAS_HL7APY = True
except ImportError:  # pragma: no cover - 保护：环境未装 hl7apy 时仍可单测
    _hl7apy_parse_message = None  # type: ignore[assignment]
    HL7apyException = Exception  # type: ignore[assignment, misc]
    _HAS_HL7APY = False


# ---------------------------------------------------------------------------
# 异常与数据契约
# ---------------------------------------------------------------------------


class Hl7ParseError(ValueError):
    """HL7 v2 解析失败。"""

    def __init__(self, segment: str, msg: str) -> None:
        super().__init__(f"segment {segment!r}: {msg}")
        self.segment = segment
        self.msg = msg


@dataclass
class Hl7Record:
    """一条 HL7 OBX 记录（与 ASTM 解析层字段对齐）。

    ``patient_id`` / ``specimen_id`` 由前置 PID/OBR 上下文回填，
    ``message_type`` 区分 ORU/ORM 消息族；``raw_segment`` 与 ``line_no``
    供调试与单元测试使用。
    """

    record_type: str = "OBX"  # 与 AstmRecord 对齐，记录类型固定为 OBX
    sequence: str = ""
    specimen_id: str = ""
    patient_id: str = ""
    test_code: str = ""
    value: str = ""
    unit: str = ""
    reference_range: str = ""
    abnormal_flag: str = ""
    result_status: str = ""
    completed_at: str = ""
    raw_segment: str = ""
    line_no: int = 0
    critical_value: bool = False
    message_type: str = ""  # ORU^R01 / ORM^O01
    comments: list[str] = field(default_factory=list)


# HL7 OBX-8 abnormal flag → critical_value 映射，与 ASTM R.abnormal_flag 对齐
_CRITICAL_FLAGS = {"H", "L", "HH", "LL", "A", "AA"}
# 段名集合：仅识别首版需要的段，其他段透传或忽略
_KNOWN_SEGMENTS = {"MSH", "PID", "OBR", "OBX", "ORC"}


# ---------------------------------------------------------------------------
# 内部工具
# ---------------------------------------------------------------------------


def _split_component(value: str | None, index: int) -> str:
    """安全取 HL7 CE/CWE 字段的第 ``index`` 个成分。"""

    if not value:
        return ""
    parts = value.split("^")
    if index < 0:
        return ""
    return parts[index] if index < len(parts) else ""


def _is_critical(flag: str) -> bool:
    """OBX-8 abnormal flag → critical 判定。"""

    return flag.strip().upper() in _CRITICAL_FLAGS


def _normalise_text(text: str) -> str:
    """归一化行分隔符。"""

    return text.replace("\r\n", "\n").replace("\r", "\n")


def _segment_kind(segment: str) -> str:
    """取段名（段首 3 个字符）。"""

    return segment[:3].upper() if segment else ""


# ---------------------------------------------------------------------------
# 核心解析函数
# ---------------------------------------------------------------------------


def parse_message(text: str) -> list[Hl7Record]:
    """解析完整 HL7 v2 消息，产出 :class:`Hl7Record` 列表。

    实现要点：

    - 自动识别 ORU^R01 / ORM^O01 消息类型并写入每条 ``Hl7Record.message_type``；
    - PID-3 patient id → 后续 OBX 的 patient_id 上下文；
    - OBR-2/OBR-3 placer/filler order number → specimen_id 关联键；
    - OBX-3 test_code 取 CE 数据类型第二个成分（Text）以与 ASTM R 的
      Universal Test ID 行为一致，缺失时回退到第一个成分（Identifier）；
    - OBX-8 abnormal flag → ``critical_value`` 判定（H/L/HH/LL/A/AA）；
    - 整批解析失败抛 :class:`Hl7ParseError`；单条 OBX 解析失败仅记录
      ``last_error`` 并跳过该 OBX，不阻塞整批。
    """

    text = _normalise_text(text)
    if not text.strip():
        raise Hl7ParseError("MSH", "empty payload")

    # 优先用 hl7apy 解析；缺失时降级为字符串拆分
    if _HAS_HL7APY:
        # hl7apy 期望 HL7 标准段分隔符 ``\r``；将 ``\n`` 归一为 ``\r``
        # 以避免 ``2.5\nPID...`` 被当作版本号的一部分
        hl7_text = text.replace("\n", "\r")
        try:
            return _parse_with_hl7apy(hl7_text)
        except Hl7ParseError:
            # hl7apy 解析失败时降级到字符串拆分（兼容边界输入）
            return _parse_with_strsplit(text)
    return _parse_with_strsplit(text)


def _parse_with_hl7apy(text: str) -> list[Hl7Record]:
    """通过 hl7apy 解析 ORU/ORM 消息。"""

    assert _hl7apy_parse_message is not None
    try:
        msg = _hl7apy_parse_message(text, find_groups=False, validation_level=2)
    except HL7apyException as exc:  # type: ignore[misc]
        raise Hl7ParseError("MSH", f"hl7apy parse failed: {exc}") from exc

    # 提取消息类型（MSH-9，例如 ORU^R01 / ORM^O01）
    message_type = ""
    try:
        msh9 = msg.msh.msh_9
        message_type = f"{msh9.msh_9_1.value or ''}^{msh9.msh_9_2.value or ''}".strip("^")
    except (AttributeError, KeyError):
        message_type = ""

    # 提取 PID-3 patient id（保留所有 PID-3 重复段）
    patient_id = ""
    try:
        if hasattr(msg, "pid") and msg.pid:
            ids: list[str] = []
            for pid in msg.pid:
                if pid.pid_3.value:
                    # PID-3 CX 数据类型，第 1 个成分是 ID 号
                    ids.append(pid.pid_3.value.split("^")[0])
            patient_id = ids[0] if ids else ""
    except (AttributeError, KeyError):
        patient_id = ""

    # 提取 OBR-2/OBR-3 作为 specimen_id（placer / filler order number）
    specimen_id = ""
    try:
        if hasattr(msg, "obr") and msg.obr:
            obr = msg.obr[0]
            candidates = [obr.obr_2.value or "", obr.obr_3.value or ""]
            specimen_id = next((c for c in candidates if c), "")
    except (AttributeError, KeyError):
        specimen_id = ""

    records: list[Hl7Record] = []
    last_error: Hl7ParseError | None = None
    line_no = 0

    obx_list = msg.obx if hasattr(msg, "obx") else []
    for obx in obx_list:
        line_no += 1
        try:
            # OBX-3 test_code：CE 数据类型，取第二个成分（Text）
            obx3 = obx.obx_3.value if obx.obx_3.value else ""
            test_code = _split_component(obx3, 1) or _split_component(obx3, 0)

            # OBX-5 value
            value = obx.obx_5.value if obx.obx_5.value else ""

            # OBX-6 unit
            unit = obx.obx_6.value if obx.obx_6.value else ""

            # OBX-7 reference range
            reference_range = obx.obx_7.value if obx.obx_7.value else ""

            # OBX-8 abnormal flag
            flag = obx.obx_8.value if obx.obx_8.value else ""
            critical = _is_critical(flag)

            # OBX-11 result status
            result_status = obx.obx_11.value if obx.obx_11.value else ""

            # OBX-14 date/time of observation
            completed_at = obx.obx_14.value if obx.obx_14.value else ""

            # OBX-1 sequence number
            sequence = obx.obx_1.value if obx.obx_1.value else ""

            rec = Hl7Record(
                record_type="OBX",
                sequence=sequence,
                specimen_id=specimen_id,
                patient_id=patient_id,
                test_code=test_code,
                value=value,
                unit=unit,
                reference_range=reference_range,
                abnormal_flag=flag,
                result_status=result_status,
                completed_at=completed_at,
                raw_segment=str(obx.to_er7()),
                line_no=line_no,
                critical_value=critical,
                message_type=message_type,
            )
            records.append(rec)
        except (AttributeError, KeyError) as exc:
            if last_error is None:
                last_error = Hl7ParseError("OBX", str(exc))
            continue

    if last_error is not None and not records:
        # 整批无可用结果 → 抛出首个错误
        raise last_error

    return records


def _parse_with_strsplit(text: str) -> list[Hl7Record]:
    """降级路径：当 hl7apy 不可用时按 ``|`` 与 ``^`` 拆段解析。

    仅支持首版字段（MSH/PID/OBR/OBX），覆盖 ``backend/tests`` 的本地
    单测与 ``data/samples/hl7/*.txt`` 离线样例。
    """

    # 兼容 ``\n`` / ``\r`` 两种段分隔符（HL7 v2 标准为 ``\r``，但很多
    # 院内仪器实现用 ``\n`` 或 ``\r\n``）
    for sep in ("\n", "\r"):
        if sep in text:
            lines = [seg for seg in text.split(sep) if seg.strip()]
            break
    else:
        # 无任何段分隔符：单段消息
        lines = [text.strip()] if text.strip() else []

    # MSH 段特殊：分隔符在 MSH-1 第 2 个字符起 4 个字符；这里假定默认 ^~\&
    message_type = ""
    patient_id = ""
    specimen_id = ""
    records: list[Hl7Record] = []
    last_error: Hl7ParseError | None = None
    obx_index = 0

    for line_no, raw in enumerate(lines, start=1):
        kind = _segment_kind(raw)
        if kind not in _KNOWN_SEGMENTS:
            continue
        fields = raw.split("|")
        if kind == "MSH":
            # MSH|^~\&|sender|...|message_type|...
            if len(fields) > 8:
                # MSH-9 = 第 9 段（含 MSH| 自身）
                msh9 = fields[8]
                # CE 类型，第二成分是 trigger event
                comps = msh9.split("^")
                if len(comps) >= 2:
                    message_type = f"{comps[0]}^{comps[1]}"
                else:
                    message_type = msh9
        elif kind == "PID":
            if len(fields) > 3:
                patient_id = fields[3].split("^")[0]
        elif kind == "OBR":
            # OBR|1|placer|filler|...
            placer = fields[2] if len(fields) > 2 else ""
            filler = fields[3] if len(fields) > 3 else ""
            specimen_id = placer or filler
        elif kind == "OBX":
            obx_index += 1
            try:
                # OBX|seq|code|...|value|unit|range|flag|...|status|...|datetime
                if len(fields) < 6:
                    raise Hl7ParseError("OBX", f"insufficient fields ({len(fields)})")
                obx3 = fields[3] if len(fields) > 3 else ""
                test_code = _split_component(obx3, 1) or _split_component(obx3, 0)
                value = fields[5] if len(fields) > 5 else ""
                unit = fields[6] if len(fields) > 6 else ""
                reference_range = fields[7] if len(fields) > 7 else ""
                flag = fields[8] if len(fields) > 8 else ""
                result_status = fields[11] if len(fields) > 11 else ""
                completed_at = fields[14] if len(fields) > 14 else ""
                sequence = fields[1] if len(fields) > 1 else str(obx_index)
                rec = Hl7Record(
                    record_type="OBX",
                    sequence=sequence,
                    specimen_id=specimen_id,
                    patient_id=patient_id,
                    test_code=test_code,
                    value=value,
                    unit=unit,
                    reference_range=reference_range,
                    abnormal_flag=flag,
                    result_status=result_status,
                    completed_at=completed_at,
                    raw_segment=raw,
                    line_no=line_no,
                    critical_value=_is_critical(flag),
                    message_type=message_type,
                )
                records.append(rec)
            except Hl7ParseError as exc:
                if last_error is None:
                    last_error = exc
                continue

    if last_error is not None and not records:
        raise last_error

    return records


def parse_segment(segment: str) -> Hl7Record:
    """解析单条 OBX 段，便于单测与增量同步场景。

    Raises:
        Hl7ParseError: 段无法解析
    """

    if not segment or not segment.strip():
        raise Hl7ParseError("OBX", "empty segment")
    kind = _segment_kind(segment)
    if kind != "OBX":
        raise Hl7ParseError(kind, f"expected OBX segment, got {kind!r}")

    fields = segment.split("|")
    if len(fields) < 6:
        raise Hl7ParseError("OBX", f"insufficient fields ({len(fields)})")

    obx3 = fields[3] if len(fields) > 3 else ""
    return Hl7Record(
        record_type="OBX",
        sequence=fields[1] if len(fields) > 1 else "",
        specimen_id="",  # parse_segment 单段无上下文
        patient_id="",
        test_code=_split_component(obx3, 1) or _split_component(obx3, 0),
        value=fields[5] if len(fields) > 5 else "",
        unit=fields[6] if len(fields) > 6 else "",
        reference_range=fields[7] if len(fields) > 7 else "",
        abnormal_flag=fields[8] if len(fields) > 8 else "",
        result_status=fields[11] if len(fields) > 11 else "",
        completed_at=fields[14] if len(fields) > 14 else "",
        raw_segment=segment,
        line_no=1,
        critical_value=_is_critical(fields[8] if len(fields) > 8 else ""),
        message_type="",
    )


def iter_messages(text: str) -> Iterable[Hl7Record]:
    """便捷迭代器：从一条 HL7 消息文本直接产出 Hl7Record 列表。"""

    yield from parse_message(text)


__all__ = [
    "Hl7ParseError",
    "Hl7Record",
    "iter_messages",
    "parse_message",
    "parse_segment",
]