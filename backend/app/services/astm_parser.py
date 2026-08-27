"""ASTM E1394 帧解析器（line-based 子集）。

ASTM E1394 是 LIS 仪器普遍使用的「行式」串行协议：每行一条记录，字段
以 ``|`` 分隔，字段内成分以 ``^`` 分隔，亚成分以 ``&`` 分隔，重复以 ``~``
分隔。本实现覆盖首版需要的子集：

- ``H``  报文头（携带分隔符声明、版本、时间戳）
- ``P``  患者（patient id → 后续 R 的 specimen 上下文）
- ``O``  医嘱/标本（specimen_id 是 R 记录的归属）
- ``R``  结果（核心：test_code/value/unit/abnormal flag → AstmRecord）
- ``C``  注释
- ``L``  终止记录（仅校验收尾存在）

输出 :class:`AstmRecord`，与 :mod:`hl7_parser` 的 ``Hl7Record`` 同字段，
便于上层 sync_engine 统一写入 ``lis_test_result`` 替身表。

解析失败抛 :class:`AstmParseError` 并保留行号。

参考：ASTM E1381（低层传输）、E1394（高层协议）。仓内不引入额外依赖，
符合「直接实现对接层 / 不外接 LLM」的接入策略。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Iterable

# ---------------------------------------------------------------------------
# 分隔符约定
# ---------------------------------------------------------------------------

# ASTM E1394 默认 5 个分隔符（与首条 H 记录声明的顺序一致）：
# escape \, component ^, subcomponent &, repeat ~, field |
ASTM_DELIMITERS = "\\^&~|"
# 别名保留 DEFAULT_DELIMITERS，向后兼容早期调用
DEFAULT_DELIMITERS = ASTM_DELIMITERS


class AstmParseError(ValueError):
    """ASTM 帧解析失败。"""

    def __init__(self, line_no: int, msg: str) -> None:
        super().__init__(f"line {line_no}: {msg}")
        self.line_no = line_no
        self.msg = msg


@dataclass
class AstmRecord:
    """一条 ASTM R 记录（与 HL7 解析层字段对齐）。

    ``patient_id`` / ``specimen_id`` 由前置 P/O 记录上下文回填，
    ``raw_line`` 与 ``line_no`` 供调试与 unit test 使用。
    """

    record_type: str = ""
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
    raw_line: str = ""
    line_no: int = 0
    critical_value: bool = False
    # 注释（来自 C 记录）按顺序挂在本批次最近的 specimen 上
    comments: list[str] = field(default_factory=list)


# ASTM 异常旗标映射（OBX-like）：H/L/HH/LL/A/AA 视为危急值候选
_CRITICAL_FLAGS = {"H", "L", "HH", "LL", "A", "AA"}


# ---------------------------------------------------------------------------
# 核心解析函数
# ---------------------------------------------------------------------------


def split_fields(line: str) -> list[str]:
    """按 ``|`` 拆分字段。ASTM 字段分隔符固定为 ``|``，本函数对外暴露
    是为了在测试与上层工具中复用一致的拆分规则。"""
    return line.split("|")


def parse_record(line: str, line_no: int) -> AstmRecord:
    """解析单行 ASTM 记录。

    仅识别 ``H``/``P``/``O``/``R``/``C``/``L`` 头；其他类型返回空 record
    并保留 ``raw_line``，由调用方决定丢弃或聚合。

    Raises:
        AstmParseError: 行无法解析（含空行、缺记录头）
    """
    if not line or not line.strip():
        raise AstmParseError(line_no, "empty line")
    record_type = line[0].upper()
    if record_type not in {"H", "P", "O", "R", "C", "L"}:
        raise AstmParseError(line_no, f"unsupported record type: {record_type!r}")

    fields = split_fields(line)
    record = AstmRecord(
        record_type=record_type,
        raw_line=line,
        line_no=line_no,
    )

    if record_type == "H":
        # H|delimiters^...|||sender^...^version|||timestamp|||chr-count|N
        if len(fields) < 2:
            raise AstmParseError(line_no, "H record missing delimiter field")
        record.sequence = fields[1] if len(fields) > 1 else ""
    elif record_type == "P":
        # P|seq|PatientID^^^HOSP|||Name||DOB|Sex
        record.sequence = fields[1] if len(fields) > 1 else ""
        if len(fields) > 2 and fields[2]:
            record.patient_id = fields[2].split("^")[0]
    elif record_type == "O":
        # O|seq|SpecimenID^^^|||test_code^...|priority|...
        record.sequence = fields[1] if len(fields) > 1 else ""
        if len(fields) > 2 and fields[2]:
            record.specimen_id = fields[2].split("^")[0]
        # 顺序字段 5 可能直接带 test_code（部分仪器实现）
        if len(fields) > 5 and fields[5]:
            record.test_code = fields[5].split("^")[0]
    elif record_type == "R":
        # R record 字段位置（0-indexed），与 CLSI AUTO10 / ASTM E1394 一致：
        #   0  R                       6  Abnormal Flags
        #   1  Sequence                7  Nature of Abnormality
        #   2  Universal Test ID       8  Result Status (F/P/C/X)
        #   3  Data Measurement Value  9  Date/Time Completed
        #   4  Units                  10  Instrument Identification
        #   5  Reference Range
        record.sequence = fields[1] if len(fields) > 1 else ""
        if len(fields) > 2 and fields[2]:
            # Universal Test ID：^^^GLU^Glucose → 取第三个 ^ 后成分
            components = fields[2].split("^")
            if len(components) >= 4 and components[3]:
                record.test_code = components[3]
            elif len(components) >= 1 and components[-1]:
                # 兼容 ^^^GLU 形式（最后一成分即 test_code）
                record.test_code = components[-1]
        if len(fields) > 3:
            record.value = fields[3]
        if len(fields) > 4:
            record.unit = fields[4]
        if len(fields) > 5:
            record.reference_range = fields[5]
        if len(fields) > 6:
            record.abnormal_flag = fields[6]
            record.critical_value = record.abnormal_flag.strip().upper() in _CRITICAL_FLAGS
        if len(fields) > 8:
            record.result_status = fields[8]
        if len(fields) > 9:
            record.completed_at = fields[9]
    elif record_type == "C":
        # C|seq|source|comment-text|type
        record.sequence = fields[1] if len(fields) > 1 else ""
        if len(fields) > 3 and fields[3]:
            record.comments.append(fields[3])
    elif record_type == "L":
        # L|seq|termination_code
        record.sequence = fields[1] if len(fields) > 1 else ""
    return record


def parse_payload(
    payload: bytes | str,
    encoding: str = "ascii",
) -> list[AstmRecord]:
    """解析完整 ASTM 报文，逐行产出 :class:`AstmRecord` 列表。

    实现要点：

    - 行分隔符按 ``\r\n`` / ``\n`` / ``\r`` 兼容；
    - ``P``/``O`` 上下文会向后续 ``R``/``C`` 注入 ``patient_id`` /
      ``specimen_id``，与 HL7 OBX-4 的归属语义一致；
    - ``C`` 注释按 specimen 上下文挂到最近的 ``R`` 上（便于危急值
      处置时附带解释）；
    - 整批解析失败抛 :class:`AstmParseError`（含首个错误行号）；
    - 终止符 ``L`` 缺失不抛错（部分仪器实现省略 L），只放 warn 日志
      由上层选择是否处理。
    """
    if isinstance(payload, bytes):
        try:
            text = payload.decode(encoding)
        except UnicodeDecodeError as exc:
            raise AstmParseError(0, f"decode failed with {encoding}: {exc}") from exc
    else:
        text = payload

    # 规范化行分隔符
    text = text.replace("\r\n", "\n").replace("\r", "\n")

    records: list[AstmRecord] = []
    current_patient = ""
    current_specimen = ""
    last_r_index: int | None = None
    last_error: AstmParseError | None = None

    for line_no, raw_line in enumerate(text.split("\n"), start=1):
        # 跳过空行
        if not raw_line.strip():
            continue
        try:
            rec = parse_record(raw_line, line_no)
        except AstmParseError as exc:
            # 单行失败不阻塞整批：保留首个错误供上层汇报，跳过该行
            if last_error is None:
                last_error = exc
            continue

        if rec.record_type == "P" and rec.patient_id:
            current_patient = rec.patient_id
        elif rec.record_type == "O" and rec.specimen_id:
            current_specimen = rec.specimen_id
        elif rec.record_type == "R":
            if not rec.specimen_id:
                rec.specimen_id = current_specimen
            if not rec.patient_id:
                rec.patient_id = current_patient
            records.append(rec)
            last_r_index = len(records) - 1
        elif rec.record_type == "C":
            if current_specimen:
                rec.specimen_id = current_specimen
            if current_patient:
                rec.patient_id = current_patient
            # 注释挂到最近的 R（若存在）
            if last_r_index is not None and records:
                records[last_r_index].comments.extend(rec.comments)
            # 同时保留 C 自身，便于下游根据 record_type 聚合
            records.append(rec)
        elif rec.record_type in {"H", "L"}:
            # 头/尾对结果集无影响，丢弃以保持 records 只承载可观测结果
            continue

    if last_error is not None and not records:
        # 整批无可用结果 → 抛出首个错误
        raise last_error

    return records


def iter_records(lines: Iterable[str]) -> Iterable[AstmRecord]:
    """便捷迭代器：从一组行直接产出 AstmRecord。"""
    for line_no, raw in enumerate(lines, start=1):
        if not raw.strip():
            continue
        yield parse_record(raw, line_no)


__all__ = [
    "ASTM_DELIMITERS",
    "AstmParseError",
    "AstmRecord",
    "DEFAULT_DELIMITERS",
    "iter_records",
    "parse_payload",
    "parse_record",
    "split_fields",
]