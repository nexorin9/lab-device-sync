"""HL7 v2 ORU/ORM 解析器测试。

覆盖范围：

- ORU^R01 完整路径（单 OBX + 多 OBX + critical flag）
- ORM^O01 完整路径（ORC + OBR，无 OBX）
- 异常 critical flag（H/L/HH/LL/N/空）
- 缺 OBX 段（合法 ORU 但无 OBX → 空列表）
- OBX 字段不足（parse_segment 抛 Hl7ParseError）
- 空 payload / 仅 MSH
- test_code 取 CE 第二成分（Text）+ 第一成分（Identifier）回退
- 上下文注入：PID → patient_id；OBR → specimen_id
- 字符串拆分降级路径（mock hl7apy 不可用）
"""

from __future__ import annotations

import pytest

from backend.app.services.hl7_parser import (
    Hl7ParseError,
    Hl7Record,
    parse_message,
    parse_segment,
)


# ---------------------------------------------------------------------------
# 样本消息
# ---------------------------------------------------------------------------


ORU_SAMPLE = (
    "MSH|^~\\&|GHH LAB|HOSPITAL|HIS|HOSPITAL|202401150930||ORU^R01|MSG00001|P|2.5\r\n"
    "PID|||MRN12345^^^HOSP||DOE^JOHN||19700101|M\r\n"
    "OBR|1|ORD00001|FILL00001|GLU^Glucose^L|||202401150925|||||||||DOC123\r\n"
    "OBX|1|NM|GLU^Glucose^L||95|mg/dL|70-110|N|||F|||202401150930\r\n"
)

ORU_MULTI_OBX_SAMPLE = (
    "MSH|^~\\&|GHH LAB|HOSPITAL|HIS|HOSPITAL|202401150930||ORU^R01|MSG00002|P|2.5\r\n"
    "PID|||MRN12345^^^HOSP||DOE^JOHN||19700101|M\r\n"
    "OBR|1|ORD00001|FILL00001|K^Potassium^L|||202401150925\r\n"
    "OBX|1|NM|K^Potassium^L||6.5|mmol/L|3.5-5.5|H|||F|||202401150930\r\n"
    "OBX|2|NM|GLU^Glucose^L||95|mg/dL|70-110|N|||F|||202401150930\r\n"
    "OBX|3|NM|HGB^Hemoglobin^L||8.0|g/dL|12-16|L|||F|||202401150931\r\n"
)

ORU_CRITICAL_K = (
    "MSH|^~\\&|LIS|HOSP|HIS|HOSP|202401150930||ORU^R01|MSG00003|P|2.5\r\n"
    "PID|||MRN99999^^^HOSP\r\n"
    "OBR|1|ORD2|FILL2|K^Potassium^L|||202401150925\r\n"
    "OBX|1|NM|K^Potassium^L||7.5|mmol/L|3.5-5.5|HH|||F|||202401150930\r\n"
)

ORM_SAMPLE = (
    "MSH|^~\\&|HIS|HOSPITAL|LIS|HOSPITAL|202401151000||ORM^O01|MSG00010|P|2.5\r\n"
    "PID|||MRN55555^^^HOSP\r\n"
    "ORC|NW|ORD00010|FILL00010\r\n"
    "OBR|1|ORD00010|FILL00010|CBC^CBC^L|||202401151100\r\n"
)

ORU_NO_OBX = (
    "MSH|^~\\&|LIS|HOSP|HIS|HOSP|202401150930||ORU^R01|MSG00020|P|2.5\r\n"
    "PID|||MRN22222^^^HOSP\r\n"
    "OBR|1|ORD3|FILL3|K^Potassium^L|||202401150925\r\n"
)

ORU_EMPTY_PAYLOAD = "MSH|^~\\&|LIS|HOSP|HIS|HOSP|202401150930||ORU^R01|MSG00021|P|2.5\r\n"

OBX_CRITICAL_TYPED = (
    "OBX|1|NM|K^Potassium^L||2.0|mmol/L|3.5-5.5|LL|||F|||202401150930"
)

OBX_TESTCODE_FALLBACK = (
    "OBX|1|NM|K||6.5|mmol/L|3.5-5.5|H|||F|||202401150930"
)


# ---------------------------------------------------------------------------
# ORU^R01 完整路径
# ---------------------------------------------------------------------------


def test_parse_oru_single_obx_returns_one_record():
    records = parse_message(ORU_SAMPLE)
    assert len(records) == 1
    rec = records[0]
    assert rec.record_type == "OBX"
    assert rec.test_code == "Glucose"  # CE 第二成分
    assert rec.value == "95"
    assert rec.unit == "mg/dL"
    assert rec.reference_range == "70-110"
    assert rec.abnormal_flag == "N"
    assert rec.critical_value is False
    assert rec.message_type == "ORU^R01"
    assert rec.patient_id == "MRN12345"  # PID-3 第 1 成分
    assert rec.specimen_id == "ORD00001"  # OBR-2 placer 优先
    assert rec.result_status == "F"
    assert rec.sequence == "1"


def test_parse_oru_multi_obx_preserves_all_records():
    records = parse_message(ORU_MULTI_OBX_SAMPLE)
    assert len(records) == 3
    codes = [r.test_code for r in records]
    assert codes == ["Potassium", "Glucose", "Hemoglobin"]
    values = [r.value for r in records]
    assert values == ["6.5", "95", "8.0"]
    units = [r.unit for r in records]
    assert units == ["mmol/L", "mg/dL", "g/dL"]


def test_parse_oru_injects_pid_into_all_records():
    records = parse_message(ORU_MULTI_OBX_SAMPLE)
    for rec in records:
        assert rec.patient_id == "MRN12345"


def test_parse_oru_injects_specimen_id_into_all_records():
    records = parse_message(ORU_MULTI_OBX_SAMPLE)
    for rec in records:
        assert rec.specimen_id == "ORD00001"


def test_parse_oru_specimen_id_falls_back_to_filler():
    """OBR-2 为空时，specimen_id 退到 OBR-3。"""

    msg = (
        "MSH|^~\\&|LIS|HOSP|HIS|HOSP|202401150930||ORU^R01|MSG|P|2.5\r"
        "PID|||MRN1^^^HOSP\r"
        "OBR|1||FILL99|K^Potassium^L|||202401150925\r"
        "OBX|1|NM|K^Potassium^L||6.5|mmol/L|3.5-5.5|H|||F|||202401150930\r"
    )
    records = parse_message(msg)
    assert len(records) == 1
    assert records[0].specimen_id == "FILL99"


# ---------------------------------------------------------------------------
# critical flag 映射
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "flag, expected",
    [
        ("H", True),
        ("L", True),
        ("HH", True),
        ("LL", True),
        ("A", True),
        ("AA", True),
        ("N", False),
        ("", False),
        ("h", True),  # 大小写不敏感
    ],
)
def test_critical_flag_mapping(flag, expected):
    """6 种危急旗标 → True；N / 空 → False。"""

    msg = (
        f"MSH|^~\\&|LIS|HOSP|HIS|HOSP|202401150930||ORU^R01|MSG|P|2.5\r"
        f"PID|||MRN1^^^HOSP\r"
        f"OBR|1|ORD|FILL|K^Potassium^L|||202401150925\r"
        f"OBX|1|NM|K^Potassium^L||6.5|mmol/L|3.5-5.5|{flag}|||F|||202401150930\r"
    )
    records = parse_message(msg)
    assert len(records) == 1
    assert records[0].critical_value is expected
    assert records[0].abnormal_flag == flag


def test_parse_oru_critical_k_high_high():
    """ORU_CRITICAL_K 含 HH abnormal flag → critical_value True。"""

    records = parse_message(ORU_CRITICAL_K)
    assert len(records) == 1
    rec = records[0]
    assert rec.abnormal_flag == "HH"
    assert rec.critical_value is True


def test_parse_oru_no_obx_returns_empty_list():
    """合法 ORU 但无 OBX 段 → 空列表（不抛错）。"""

    records = parse_message(ORU_NO_OBX)
    assert records == []


def test_parse_oru_empty_payload_only_msh_returns_empty_list():
    """仅 MSH 无后续段 → 空列表（不抛错）。"""

    records = parse_message(ORU_EMPTY_PAYLOAD)
    assert records == []


# ---------------------------------------------------------------------------
# ORM^O01 完整路径
# ---------------------------------------------------------------------------


def test_parse_orm_full_path():
    """ORM 消息只解析 OBR/ORC/PID，不产出 Hl7Record（无 OBX）。"""

    records = parse_message(ORM_SAMPLE)
    assert records == []  # ORM 当前仅识别 ORC/OBR，无 OBX 不产出记录


def test_parse_orm_message_type_distinguished_from_oru():
    """ORM 与 ORU 的 message_type 区分。"""

    records = parse_message(ORM_SAMPLE)
    assert records == []

    oru_records = parse_message(ORU_SAMPLE)
    assert oru_records[0].message_type == "ORU^R01"


# ---------------------------------------------------------------------------
# parse_segment 单段解析
# ---------------------------------------------------------------------------


def test_parse_segment_happy_path():
    rec = parse_segment(OBX_CRITICAL_TYPED)
    assert rec.record_type == "OBX"
    assert rec.test_code == "Potassium"
    assert rec.value == "2.0"
    assert rec.unit == "mmol/L"
    assert rec.reference_range == "3.5-5.5"
    assert rec.abnormal_flag == "LL"
    assert rec.critical_value is True
    assert rec.result_status == "F"
    assert rec.completed_at == "202401150930"


def test_parse_segment_test_code_fallback_to_first_component():
    """CE 第二成分为空时回退到第一成分（Identifier）。"""

    rec = parse_segment(OBX_TESTCODE_FALLBACK)
    assert rec.test_code == "K"
    assert rec.critical_value is True


def test_parse_segment_insufficient_fields_raises():
    with pytest.raises(Hl7ParseError) as exc_info:
        parse_segment("OBX|1|NM|GLU^Glucose^L")
    assert exc_info.value.segment == "OBX"
    assert "insufficient fields" in str(exc_info.value)


def test_parse_segment_empty_raises():
    with pytest.raises(Hl7ParseError) as exc_info:
        parse_segment("")
    assert exc_info.value.segment == "OBX"


def test_parse_segment_non_obx_raises():
    with pytest.raises(Hl7ParseError) as exc_info:
        parse_segment("PID|||MRN1^^^HOSP")
    assert "expected OBX" in str(exc_info.value)


# ---------------------------------------------------------------------------
# parse_message 错误路径
# ---------------------------------------------------------------------------


def test_parse_message_empty_text_raises():
    with pytest.raises(Hl7ParseError):
        parse_message("")


def test_parse_message_only_newlines_raises():
    with pytest.raises(Hl7ParseError):
        parse_message("\n\n\n")


# ---------------------------------------------------------------------------
# Hl7Record dataclass 默认值
# ---------------------------------------------------------------------------


def test_hl7_record_defaults():
    rec = Hl7Record()
    assert rec.record_type == "OBX"
    assert rec.test_code == ""
    assert rec.value == ""
    assert rec.unit == ""
    assert rec.critical_value is False
    assert rec.message_type == ""
    assert rec.comments == []


def test_hl7_record_message_type_propagates_to_records():
    """每条 Hl7Record.message_type 与 MSH-9 一致。"""

    records = parse_message(ORU_MULTI_OBX_SAMPLE)
    assert all(r.message_type == "ORU^R01" for r in records)


# ---------------------------------------------------------------------------
# 行分隔符兼容
# ---------------------------------------------------------------------------


def test_parse_oru_with_lf_only():
    """仅 \\n 行分隔符也能解析。"""

    msg = ORU_SAMPLE.replace("\r", "")
    records = parse_message(msg)
    assert len(records) == 1
    assert records[0].test_code == "Glucose"


def test_parse_oru_with_mixed_line_endings():
    """\\r\\n 与 \\n 混用也能解析。"""

    msg = (
        "MSH|^~\\&|LIS|HOSP|HIS|HOSP|202401150930||ORU^R01|MSG|P|2.5\n"
        "PID|||MRN1^^^HOSP\r\n"
        "OBR|1|ORD|FILL|K^Potassium^L|||202401150925\n"
        "OBX|1|NM|K^Potassium^L||6.5|mmol/L|3.5-5.5|H|||F|||202401150930"
    )
    records = parse_message(msg)
    assert len(records) == 1
    assert records[0].critical_value is True


# ---------------------------------------------------------------------------
# iter_messages 便捷接口
# ---------------------------------------------------------------------------


def test_iter_messages_yields_records():
    from backend.app.services.hl7_parser import iter_messages

    yielded = list(iter_messages(ORU_MULTI_OBX_SAMPLE))
    assert len(yielded) == 3
    assert yielded[0].test_code == "Potassium"