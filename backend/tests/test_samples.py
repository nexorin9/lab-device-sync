"""脱敏 ASTM / HL7 样例数据生成器测试（T25）。

测试目标
========

1. ``data/samples/astm/`` 含 30 个 ``sample-NNN.txt`` 文件
2. ``data/samples/hl7/`` 含 20 个 ``sample-NNN.txt`` 文件
3. 总危急值记录数 ≥ 5（ASTM ≥ 4 + HL7 ≥ 1）
4. 所有占位符保持原样，未被替换为任何「拟真」标识
5. 每条 ASTM 样例可被 :func:`astm_parser.parse_payload` 解析出至少 1 条 R 记录
6. 每条 HL7 样例可被 :func:`hl7_parser.parse_message` 解析出至少 1 条 OBX 记录
7. ``gen_samples.py`` 生成器支持确定性重新生成（同一 seq 同一输出）
8. CLI 默认参数与约束一致（30/20/危急值计数）

若 ``data/samples/{astm,hl7}/`` 不存在或文件数不足，测试用
:func:`gen_samples.generate_all` 兜底生成；这是为了 CI 环境不依赖
``scripts/gen_samples.py`` 已运行过。
"""

from __future__ import annotations

import re
from pathlib import Path

import pytest

from backend.app.services.astm_parser import parse_payload
from backend.app.services.hl7_parser import parse_message
from backend.scripts.gen_samples import (
    EXAMPLE_LOT,
    EXAMPLE_ORDER,
    EXAMPLE_PATIENT,
    EXAMPLE_SPECIMEN,
    generate_all,
)

# ---------------------------------------------------------------------------
# 路径与常量
# ---------------------------------------------------------------------------

# 测试根目录：.../lab-device-sync
PROJECT_ROOT = Path(__file__).resolve().parents[2]
ASTM_DIR = PROJECT_ROOT / "data" / "samples" / "astm"
HL7_DIR = PROJECT_ROOT / "data" / "samples" / "hl7"
SAMPLES_ROOT = PROJECT_ROOT / "data" / "samples"

ASTM_EXPECTED_COUNT = 30
HL7_EXPECTED_COUNT = 20
MIN_TOTAL_CRITICAL = 5
MIN_ASTM_CRITICAL = 4
MIN_HL7_CRITICAL = 1

# 占位符白名单 —— 这些字符串必须在样例中保持原样
PLACEHOLDER_WHITELIST = (
    EXAMPLE_PATIENT,  # <EXAMPLE_PATIENT>
    EXAMPLE_SPECIMEN,  # <EXAMPLE_SPECIMEN>
    EXAMPLE_LOT,  # <EXAMPLE_LOT>
    EXAMPLE_ORDER,  # <EXAMPLE_ORDER>
)

# 不应出现的「拟真」标识样式（带连字符的批次号 / YYYYMMDD 与时分秒拼一起 / 真实住院号格式）
FORBIDDEN_LIKE_REAL_PATTERNS = (
    re.compile(r"\bB\d{8}\b"),  # B20240115 形式
    re.compile(r"\b20\d{12}\b"),  # 20YYYYMMDDhhmm 一长串（不含占位符）
    re.compile(r"\bMRN-\d{6,}\b"),  # MRN-123456
    re.compile(r"\bSSN-\d{4}\b"),  # SSN-1234
)


# ---------------------------------------------------------------------------
# Session 级 fixture：缺样例时先 generate_all
# ---------------------------------------------------------------------------


@pytest.fixture(scope="session", autouse=True)
def ensure_samples_generated() -> None:
    """确保 ``data/samples/{astm,hl7}`` 下有 30+20 个文件。

    测试在沙箱/CI 中可能没有运行 ``gen_samples.py``；若文件不足，自动
    兜底生成。生成结果与手动执行 ``python backend/scripts/gen_samples.py``
    一致（同一 seq 同一 payload）。
    """

    astm_count = len(list(ASTM_DIR.glob("sample-*.txt"))) if ASTM_DIR.exists() else 0
    hl7_count = len(list(HL7_DIR.glob("sample-*.txt"))) if HL7_DIR.exists() else 0

    if astm_count < ASTM_EXPECTED_COUNT or hl7_count < HL7_EXPECTED_COUNT:
        generate_all(SAMPLES_ROOT, count_astm=ASTM_EXPECTED_COUNT, count_hl7=HL7_EXPECTED_COUNT)


# ---------------------------------------------------------------------------
# 文件存在性与数量
# ---------------------------------------------------------------------------


def test_astm_dir_has_30_files() -> None:
    """ASTM 目录必须有 30 个 sample-NNN.txt 文件。"""

    files = sorted(ASTM_DIR.glob("sample-*.txt"))
    assert len(files) == ASTM_EXPECTED_COUNT, (
        f"ASTM 样例应有 {ASTM_EXPECTED_COUNT} 个，实际 {len(files)}"
    )
    # 文件名严格按 sample-001.txt ~ sample-030.txt
    expected_names = {f"sample-{i:03d}.txt" for i in range(1, ASTM_EXPECTED_COUNT + 1)}
    actual_names = {p.name for p in files}
    assert actual_names == expected_names


def test_hl7_dir_has_20_files() -> None:
    """HL7 目录必须有 20 个 sample-NNN.txt 文件。"""

    files = sorted(HL7_DIR.glob("sample-*.txt"))
    assert len(files) == HL7_EXPECTED_COUNT, (
        f"HL7 样例应有 {HL7_EXPECTED_COUNT} 个，实际 {len(files)}"
    )
    expected_names = {f"sample-{i:03d}.txt" for i in range(1, HL7_EXPECTED_COUNT + 1)}
    actual_names = {p.name for p in files}
    assert actual_names == expected_names


def test_astm_files_non_empty() -> None:
    """每条 ASTM 样例必须非空。"""

    for path in sorted(ASTM_DIR.glob("sample-*.txt")):
        text = path.read_text(encoding="ascii")
        assert text.strip(), f"{path.name} 不应为空"
        # ASTM 必有 H 与 L 记录
        assert "H|" in text, f"{path.name} 缺 H 记录"
        assert "\nL|" in text, f"{path.name} 缺 L 终止记录"


def test_hl7_files_non_empty() -> None:
    """每条 HL7 样例必须非空且至少包含 MSH 段。"""

    for path in sorted(HL7_DIR.glob("sample-*.txt")):
        text = path.read_text(encoding="ascii")
        assert text.strip(), f"{path.name} 不应为空"
        assert text.startswith("MSH|"), f"{path.name} 必须以 MSH 段开头"


# ---------------------------------------------------------------------------
# 危急值计数（用既有 parser 跑）
# ---------------------------------------------------------------------------


def test_total_critical_records_meet_threshold() -> None:
    """总危急值记录数 ≥ 5。"""

    astm_crit = sum(
        1
        for path in sorted(ASTM_DIR.glob("sample-*.txt"))
        for rec in parse_payload(path.read_text(encoding="ascii"))
        if rec.critical_value
    )
    hl7_crit = sum(
        1
        for path in sorted(HL7_DIR.glob("sample-*.txt"))
        for rec in parse_message(path.read_text(encoding="ascii"))
        if rec.critical_value
    )
    total = astm_crit + hl7_crit
    assert total >= MIN_TOTAL_CRITICAL, (
        f"总危急值 ≥ {MIN_TOTAL_CRITICAL}：ASTM={astm_crit}, HL7={hl7_crit}, total={total}"
    )


def test_astm_critical_records_at_least_4() -> None:
    """ASTM 危急值记录数 ≥ 4。"""

    crit = sum(
        1
        for path in sorted(ASTM_DIR.glob("sample-*.txt"))
        for rec in parse_payload(path.read_text(encoding="ascii"))
        if rec.critical_value
    )
    assert crit >= MIN_ASTM_CRITICAL, f"ASTM 危急值 ≥ {MIN_ASTM_CRITICAL}，实际 {crit}"


def test_hl7_critical_records_at_least_1() -> None:
    """HL7 危急值记录数 ≥ 1。"""

    crit = sum(
        1
        for path in sorted(HL7_DIR.glob("sample-*.txt"))
        for rec in parse_message(path.read_text(encoding="ascii"))
        if rec.critical_value
    )
    assert crit >= MIN_HL7_CRITICAL, f"HL7 危急值 ≥ {MIN_HL7_CRITICAL}，实际 {crit}"


# ---------------------------------------------------------------------------
# 占位符纪律
# ---------------------------------------------------------------------------


@pytest.mark.parametrize("placeholder", PLACEHOLDER_WHITELIST)
def test_placeholder_present_in_samples(placeholder: str) -> None:
    """每个占位符必须至少出现在一条样例中（防止改模板时误删）。"""

    astm_has = any(placeholder in p.read_text(encoding="ascii") for p in ASTM_DIR.glob("sample-*.txt"))
    hl7_has = any(placeholder in p.read_text(encoding="ascii") for p in HL7_DIR.glob("sample-*.txt"))
    assert astm_has or hl7_has, f"占位符 {placeholder} 应至少出现在一种协议样例中"


def test_no_real_like_identifiers_in_samples() -> None:
    """禁止出现易被误认为「真实数据」的标识样式。"""

    offenders: list[tuple[str, str, str]] = []  # (filename, pattern, snippet)
    all_paths = list(ASTM_DIR.glob("sample-*.txt")) + list(HL7_DIR.glob("sample-*.txt"))
    for path in all_paths:
        text = path.read_text(encoding="ascii")
        for pattern in FORBIDDEN_LIKE_REAL_PATTERNS:
            for match in pattern.finditer(text):
                offenders.append((path.name, pattern.pattern, match.group(0)))
    assert not offenders, f"样例中出现疑似真实标识：{offenders[:5]}"


# ---------------------------------------------------------------------------
# 解析可达性
# ---------------------------------------------------------------------------


def test_every_astm_sample_parses_to_at_least_one_r_record() -> None:
    """每条 ASTM 样例解析后至少有 1 条 R 记录（满足 sync_engine 写 lis_test_result）。"""

    for path in sorted(ASTM_DIR.glob("sample-*.txt")):
        records = parse_payload(path.read_text(encoding="ascii"))
        r_records = [r for r in records if r.record_type == "R"]
        assert r_records, f"{path.name} 解析后无 R 记录"
        # 每条 R 记录必须有 test_code（被 sync_engine 用于 lis_test_result.test_code 列）
        for r in r_records:
            assert r.test_code, f"{path.name} R 记录缺 test_code: {r.raw_line!r}"


def test_every_hl7_sample_parses_to_at_least_one_obx_record() -> None:
    """每条 HL7 样例解析后至少有 1 条 OBX 记录。"""

    for path in sorted(HL7_DIR.glob("sample-*.txt")):
        records = parse_message(path.read_text(encoding="ascii"))
        assert records, f"{path.name} 解析后无 OBX 记录"
        for r in records:
            assert r.test_code, f"{path.name} OBX 记录缺 test_code: {r.raw_segment!r}"
            assert r.message_type, f"{path.name} OBX 缺 message_type"


# ---------------------------------------------------------------------------
# 生成器确定性 + 默认参数
# ---------------------------------------------------------------------------


def test_generate_all_is_deterministic() -> None:
    """同一 seq 在两次 generate_all 中产生相同 payload（稳定字段契约）。"""

    # 用临时目录避免污染正式样例
    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        from backend.scripts.gen_samples import generate_all as _gen
        from pathlib import Path as _P

        root1 = _P(tmp) / "run1"
        root2 = _P(tmp) / "run2"
        _gen(root1, count_astm=3, count_hl7=3)
        _gen(root2, count_astm=3, count_hl7=3)

        for protocol in ("astm", "hl7"):
            for i in range(1, 4):
                p1 = root1 / protocol / f"sample-{i:03d}.txt"
                p2 = root2 / protocol / f"sample-{i:03d}.txt"
                assert p1.read_text() == p2.read_text(), f"{protocol} sample-{i} 不一致"


def test_generate_all_default_counts_and_criticals() -> None:
    """``generate_all`` 默认返回正确的总数与危急值数。"""

    import tempfile

    with tempfile.TemporaryDirectory() as tmp:
        from pathlib import Path as _P

        root = _P(tmp) / "samples"
        summary = generate_all(root, count_astm=30, count_hl7=20)
        assert summary == {
            "astm_total": 30,
            "astm_critical": 4,
            "hl7_total": 20,
            "hl7_critical": 1,
        }
        # 实际落盘
        assert len(list((root / "astm").glob("sample-*.txt"))) == 30
        assert len(list((root / "hl7").glob("sample-*.txt"))) == 20


# ---------------------------------------------------------------------------
# CLI 入口冒烟
# ---------------------------------------------------------------------------


def test_cli_main_creates_expected_layout() -> None:
    """``main`` 入口跑通并产出预期目录结构。"""

    import tempfile
    from pathlib import Path as _P

    from backend.scripts.gen_samples import main

    with tempfile.TemporaryDirectory() as tmp:
        # argparse 需要 str 类型的参数值，PosixPath 会被 argparse 误判
        rc = main(["--samples-root", str(_P(tmp) / "out"), "--astm-count", "2", "--hl7-count", "2"])
        assert rc == 0
        out = _P(tmp) / "out"
        assert (out / "astm").is_dir()
        assert (out / "hl7").is_dir()
        assert len(list((out / "astm").glob("sample-*.txt"))) == 2
        assert len(list((out / "hl7").glob("sample-*.txt"))) == 2
