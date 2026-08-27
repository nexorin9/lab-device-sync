"""ASTM E1394 帧解析器 pytest 用例。

覆盖范围：
- H/P/O/R/C/L 单记录 happy path
- R 记录 abnormal flag → critical_value 映射（H/L/HH/LL/A/AA → True，
  N / 缺省 → False）
- P/O 上下文回填到后续 R（C 注释挂到最近 R）
- 多结果批 + 异常行 + 空 payload + bytes 输入 + 缺终止符 L
"""

from __future__ import annotations

import pytest

from backend.app.services.astm_parser import (
    ASTM_DELIMITERS,
    DEFAULT_DELIMITERS,
    AstmParseError,
    AstmRecord,
    parse_payload,
    parse_record,
    split_fields,
)


# ---------------------------------------------------------------------------
# split_fields / parse_record 单行测试
# ---------------------------------------------------------------------------


def test_split_fields_basic():
    assert split_fields("H|\\^&|||host^app^version|||timestamp") == [
        "H",
        "\\^&",
        "",
        "",
        "host^app^version",
        "",
        "",
        "timestamp",
    ]


def test_split_fields_empty():
    assert split_fields("") == [""]


def test_parse_record_h():
    line = "H|\\^&|||psn^app^1.0|||20240101120000"
    rec = parse_record(line, line_no=1)
    assert rec.record_type == "H"
    assert rec.raw_line == line
    assert rec.line_no == 1


def test_parse_record_p_extracts_patient_id():
    line = "P|1|PID123^^^HOSP|||Smith^John||19800101|M"
    rec = parse_record(line, line_no=2)
    assert rec.record_type == "P"
    assert rec.patient_id == "PID123"
    assert rec.sequence == "1"


def test_parse_record_o_extracts_specimen_id():
    line = "O|1|SPEC001^^^LIS|||GLU^Glucose|R|20240101120000"
    rec = parse_record(line, line_no=3)
    assert rec.record_type == "O"
    assert rec.specimen_id == "SPEC001"
    assert rec.test_code == "GLU"  # 顺序字段 5 直接含 test_code


def test_parse_record_r_basic_no_flag():
    # CLSI AUTO10 / ASTM E1394 R record layout (0-indexed fields):
    # 0:R  1:seq  2:UTI  3:val  4:unit  5:range  6:flag  7:nature  8:status  9:completed
    line = "R|1|^^^GLU|120|mg/dL|70-110|N||F|20240101120000"
    rec = parse_record(line, line_no=4)
    assert rec.record_type == "R"
    assert rec.test_code == "GLU"
    assert rec.value == "120"
    assert rec.unit == "mg/dL"
    assert rec.reference_range == "70-110"
    assert rec.abnormal_flag == "N"
    assert rec.critical_value is False
    assert rec.result_status == "F"
    assert rec.completed_at == "20240101120000"


def test_parse_record_r_test_code_in_third_component():
    # ^^^GLU 形式：第 4 个 ^ 后即 test_code
    line = "R|1|^^^K+|5.2|mmol/L|3.5-5.0|H||F|20240101120001"
    rec = parse_record(line, line_no=5)
    assert rec.test_code == "K+"
    assert rec.value == "5.2"
    assert rec.critical_value is True  # H 旗标


def test_parse_record_r_critical_flags():
    for flag in ["H", "L", "HH", "LL", "A", "AA"]:
        line = f"R|1|^^^X|1|u|U|{flag}|||F"
        rec = parse_record(line, line_no=1)
        assert rec.critical_value is True, f"flag={flag} should be critical"


def test_parse_record_r_normal_flag_not_critical():
    line = "R|1|^^^X|1|u|U|N|||F"
    rec = parse_record(line, line_no=1)
    assert rec.critical_value is False


def test_parse_record_r_blank_flag_not_critical():
    line = "R|1|^^^X|1|u|U||||F"
    rec = parse_record(line, line_no=1)
    assert rec.abnormal_flag == ""
    assert rec.critical_value is False


def test_parse_record_c():
    line = "C|1|I|recheck recommended|N"
    rec = parse_record(line, line_no=10)
    assert rec.record_type == "C"
    assert rec.sequence == "1"
    assert rec.comments == ["recheck recommended"]


def test_parse_record_l():
    line = "L|1|N"
    rec = parse_record(line, line_no=11)
    assert rec.record_type == "L"
    assert rec.sequence == "1"


# ---------------------------------------------------------------------------
# 错误路径
# ---------------------------------------------------------------------------


def test_parse_record_empty_line_raises():
    with pytest.raises(AstmParseError) as exc_info:
        parse_record("", line_no=1)
    assert exc_info.value.line_no == 1


def test_parse_record_whitespace_only_raises():
    with pytest.raises(AstmParseError):
        parse_record("   ", line_no=2)


def test_parse_record_unsupported_type_raises():
    with pytest.raises(AstmParseError) as exc_info:
        parse_record("Z|garbage", line_no=3)
    assert "unsupported" in exc_info.value.msg.lower()
    assert exc_info.value.line_no == 3


def test_parse_record_h_missing_delimiter_raises():
    with pytest.raises(AstmParseError) as exc_info:
        parse_record("H", line_no=4)
    assert "delimiter" in exc_info.value.msg.lower()


# ---------------------------------------------------------------------------
# parse_payload 整批测试
# ---------------------------------------------------------------------------


SAMPLE_BATCH = """\
H|\\^&|||psn^app^1.0|||20240101120000|||P|1
P|1|PID001^^^HOSP|||Doe^Jane||19800101|F
O|1|SPEC001^^^LIS|||GLU|R|20240101120000
R|1|^^^GLU|120|mg/dL|70-110|N||F|20240101120000
R|2|^^^K+|5.2|mmol/L|3.5-5.0|H||F|20240101120001
C|1|I|recheck K+ next morning|N
R|3|^^^NA+|140|mmol/L|135-145|N||F|20240101120002
R|4|^^^HGB|8.5|g/dL|12-16|L||F|20240101120003
L|1|N
"""


def test_parse_payload_full_batch_returns_4_r_records():
    records = parse_payload(SAMPLE_BATCH)
    # 4 条 R + 1 条 C（R 之外的 C 也保留在 records）
    assert len(records) == 5
    r_records = [r for r in records if r.record_type == "R"]
    assert len(r_records) == 4
    assert {r.test_code for r in r_records} == {"GLU", "K+", "NA+", "HGB"}


def test_parse_payload_injects_patient_and_specimen_context():
    records = parse_payload(SAMPLE_BATCH)
    for rec in records:
        if rec.record_type == "R":
            assert rec.patient_id == "PID001"
            assert rec.specimen_id == "SPEC001"


def test_parse_payload_collects_critical_flags():
    records = parse_payload(SAMPLE_BATCH)
    r_records = [r for r in records if r.record_type == "R"]
    # K+ (H) + HGB (L) = 2 条危急值
    critical = [r for r in r_records if r.critical_value]
    assert len(critical) == 2
    assert {r.test_code for r in critical} == {"K+", "HGB"}


def test_parse_payload_attaches_comment_to_nearest_r():
    records = parse_payload(SAMPLE_BATCH)
    # C 注释应挂到最近的 R（K+）
    k_rec = next(r for r in records if r.record_type == "R" and r.test_code == "K+")
    assert "recheck K+ next morning" in k_rec.comments


def test_parse_payload_c_record_also_in_list():
    records = parse_payload(SAMPLE_BATCH)
    c_records = [r for r in records if r.record_type == "C"]
    assert len(c_records) == 1
    assert "recheck K+ next morning" in c_records[0].comments


def test_parse_payload_handles_crlf_and_cr_line_endings():
    crlf = SAMPLE_BATCH.replace("\n", "\r\n")
    records = parse_payload(crlf)
    assert len([r for r in records if r.record_type == "R"]) == 4


def test_parse_payload_accepts_bytes_with_default_encoding():
    records = parse_payload(SAMPLE_BATCH.encode("ascii"))
    assert len([r for r in records if r.record_type == "R"]) == 4


def test_parse_payload_without_terminator_l_still_returns_results():
    no_l = """\
H|\\^&|||psn^app^1.0|||20240101120000
P|1|PID001|||Name
R|1|^^^GLU|120|mg/dL|70-110|N||F|20240101120000
"""
    records = parse_payload(no_l)
    assert len([r for r in records if r.record_type == "R"]) == 1


def test_parse_payload_empty_returns_empty():
    assert parse_payload("") == []


def test_parse_payload_only_header_no_results():
    only_h = "H|\\^&|||psn^app^1.0|||20240101120000|||P|1\nL|1|N\n"
    assert parse_payload(only_h) == []


def test_parse_payload_skips_bad_lines_keeps_good_ones():
    mixed = """\
H|\\^&|||psn^app^1.0|||20240101120000
P|1|PID001|||Name
Z|garbage|line
R|1|^^^GLU|120|mg/dL|70-110|N||F|20240101120000
"""
    records = parse_payload(mixed)
    # 跳过 Z 行，保留 1 条 R
    assert len([r for r in records if r.record_type == "R"]) == 1


def test_parse_payload_all_lines_bad_raises():
    only_bad = "Z|garbage\nY|stuff\n"
    with pytest.raises(AstmParseError):
        parse_payload(only_bad)


def test_parse_payload_two_patients_two_specimens():
    two = """\
H|\\^&|||psn^app^1.0|||20240101120000
P|1|PID_A|||A
O|1|SPEC_A
R|1|^^^GLU|120|mg/dL|N||F|20240101120000
P|2|PID_B|||B
O|2|SPEC_B
R|2|^^^GLU|130|mg/dL|N||F|20240101120001
"""
    records = parse_payload(two)
    r_records = [r for r in records if r.record_type == "R"]
    assert r_records[0].patient_id == "PID_A"
    assert r_records[0].specimen_id == "SPEC_A"
    assert r_records[1].patient_id == "PID_B"
    assert r_records[1].specimen_id == "SPEC_B"


def test_default_delimiters_constant():
    assert DEFAULT_DELIMITERS == "\\^&~|"


def test_astm_delimiters_alias_matches_default():
    assert ASTM_DELIMITERS == DEFAULT_DELIMITERS


def test_astm_record_default_critical_false():
    rec = AstmRecord()
    assert rec.critical_value is False
    assert rec.comments == []
    assert rec.line_no == 0


def test_astm_parse_error_carries_line_no():
    err = AstmParseError(42, "boom")
    assert err.line_no == 42
    assert "boom" in str(err)
    assert "line 42" in str(err)