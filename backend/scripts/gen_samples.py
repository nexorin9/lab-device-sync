"""脱敏 ASTM / HL7 样例数据生成器。

目的
----

为 :func:`sync_engine.sync_channel`、契约测试（T28/T29）与端到端集成（T26）
提供 **50 条真实形态的离线样例**：

- 30 条 ASTM E1394 line-based 报文（罗氏 cobas c701 / 雅培 Architect / 西门子
  Atellica 等场景）
- 20 条 HL7 v2 ORU^R01 报文（外送 IHE 实验室 / LIS 主路由回写场景）

所有占位符采用 **显式占位字符串**（``<EXAMPLE_PATIENT>`` /
``<EXAMPLE_SPECIMEN>`` / ``<EXAMPLE_LOT>`` 等），与任务 25 的纪律「禁止
编造易被误认为真实的标识」对齐。**禁止** 把占位符替换为任何具体 ID。

数量与危急值约束
-----------------

- ASTM 30 条中 **至少 4 条**触发危急值（仪器置 abnormal_flag ∈ {H, L, HH, LL}）
- HL7 20 条中 **至少 1 条**触发危急值（OBX-8 abnormal flag 同上）
- 总危急值数 ≥ 5，满足 T6 sync_engine 端到端断言
- 字段稳定：每条报文生成时使用 ``stable_seed`` → 同一文件序号多次生成结果一致

实现取舍
--------

- ASTM 测试码覆盖常用临床化学 + 血液学 + 免疫学场景：GLU / K / Na / Cl /
  Ca / Hb / WBC / PLT / HCT / CR / BUN / ALT / AST / TROP-I / BNP / D-Dimer
- HL7 测试码同样覆盖：GLU / K / Na / Hb / WBC / CR / ALT / TROP-I / BNP /
  D-Dimer / CA-125 / TSH / FT4 / HBA1C / LDL / HDL / TG / TBIL / DBIL / PH
- 文件命名 ``sample-XXX.txt`` 用 3 位零填充，便于排序
- 协议栈选择：ASTM 行分隔符 ``\n``（仪器实现通常 ``\r\n``，但解析器已归一）；
  HL7 段分隔符 ``\r``（HL7 v2 标准）
"""

from __future__ import annotations

import argparse
import random
import sys
from pathlib import Path
from typing import Final

# 占位符集合 —— 与 spec.md 「禁止拟真数据」一致
EXAMPLE_PATIENT: Final[str] = "<EXAMPLE_PATIENT>"
EXAMPLE_SPECIMEN: Final[str] = "<EXAMPLE_SPECIMEN>"
EXAMPLE_LOT: Final[str] = "<EXAMPLE_LOT>"
EXAMPLE_ORDER: Final[str] = "<EXAMPLE_ORDER>"
EXAMPLE_TIMESTAMP: Final[str] = "<EXAMPLE_TIMESTAMP>"
EXAMPLE_INSTRUMENT: Final[str] = "<EXAMPLE_INSTRUMENT>"
EXAMPLE_SENDER: Final[str] = "<EXAMPLE_SENDER>"
EXAMPLE_RECEIVER: Final[str] = "<EXAMPLE_RECEIVER>"
EXAMPLE_HOSP: Final[str] = "<EXAMPLE_HOSP>"
EXAMPLE_DOCTOR: Final[str] = "<EXAMPLE_DOCTOR>"

# ASTM 异常旗标 → critical_value 映射（与 astm_parser._CRITICAL_FLAGS 对齐）
ASTM_CRITICAL_FLAGS: Final[frozenset[str]] = frozenset({"H", "L", "HH", "LL"})

# 测试码池（常用临床化学 + 血液学 + 免疫学）
ASTM_TEST_CODES: Final[tuple[tuple[str, str, str], ...]] = (
    # (test_code, default_unit, reference_range)
    ("GLU", "mmol/L", "3.9-6.1"),
    ("K", "mmol/L", "3.5-5.5"),
    ("Na", "mmol/L", "136-145"),
    ("Cl", "mmol/L", "98-107"),
    ("Ca", "mmol/L", "2.10-2.55"),
    ("Hb", "g/L", "120-160"),
    ("WBC", "10^9/L", "4.0-10.0"),
    ("PLT", "10^9/L", "125-350"),
    ("HCT", "%", "36-48"),
    ("CR", "umol/L", "44-133"),
    ("BUN", "mmol/L", "2.9-7.1"),
    ("ALT", "U/L", "7-40"),
    ("AST", "U/L", "13-35"),
    ("TROP-I", "ng/mL", "<0.04"),
    ("BNP", "pg/mL", "<100"),
    ("D-Dimer", "mg/L FEU", "<0.5"),
)

HL7_TEST_CODES: Final[tuple[tuple[str, str, str, str], ...]] = (
    # (test_code, text_component, default_unit, reference_range)
    # HL7 CE 数据类型 OBX-3 形如 ``code^text^coding_system``
    ("GLU", "Glucose", "mmol/L", "3.9-6.1"),
    ("K", "Potassium", "mmol/L", "3.5-5.5"),
    ("Na", "Sodium", "mmol/L", "136-145"),
    ("Hb", "Hemoglobin", "g/L", "120-160"),
    ("WBC", "Leukocytes", "10^9/L", "4.0-10.0"),
    ("CR", "Creatinine", "umol/L", "44-133"),
    ("ALT", "Alanine Aminotransferase", "U/L", "7-40"),
    ("TROP-I", "Troponin I", "ng/mL", "<0.04"),
    ("BNP", "B-type Natriuretic Peptide", "pg/mL", "<100"),
    ("D-Dimer", "D-Dimer", "mg/L FEU", "<0.5"),
    ("CA-125", "Cancer Antigen 125", "U/mL", "<35"),
    ("TSH", "Thyrotropin", "mIU/L", "0.27-4.20"),
    ("FT4", "Free Thyroxine", "pmol/L", "12.0-22.0"),
    ("HBA1C", "Glycated Hemoglobin", "%", "4.0-6.0"),
    ("LDL", "LDL Cholesterol", "mmol/L", "<3.4"),
    ("HDL", "HDL Cholesterol", "mmol/L", "1.0-2.2"),
    ("TG", "Triglycerides", "mmol/L", "<1.7"),
    ("TBIL", "Total Bilirubin", "umol/L", "5.0-21.0"),
    ("DBIL", "Direct Bilirubin", "umol/L", "<7.0"),
    ("PH", "pH", "", "7.35-7.45"),
)


# ---------------------------------------------------------------------------
# ASTM 生成
# ---------------------------------------------------------------------------


def _astm_critical_value(seed: int) -> tuple[str, str]:
    """根据种子返回 (abnormal_flag, value) 对，使生成的危急值具一定临床合理性。"""

    # 危急值示例：钾 7.2 / 钾 2.5 / 葡萄糖 28.5 / Hb 55 / WBC 32.5 / TROP-I 4.8
    presets = [
        ("HH", "7.2"),  # 高钾血症危急
        ("L", "2.5"),  # 低钾血症
        ("HH", "28.5"),  # 严重高血糖
        ("L", "55"),  # 重度贫血
        ("HH", "32.5"),  # 白细胞危急升高
        ("HH", "4.8"),  # 心肌梗死
    ]
    return presets[seed % len(presets)]


def _astm_normal_value(test_code: str, rng: random.Random) -> str:
    """根据 test_code 在参考范围内生成稳定正常值字符串。"""

    # 直接硬编码落在参考范围内的数值（保证 critical_value=False 时不会误触发）
    normals = {
        "GLU": "5.4",
        "K": "4.2",
        "Na": "141",
        "Cl": "103",
        "Ca": "2.32",
        "Hb": "138",
        "WBC": "6.8",
        "PLT": "228",
        "HCT": "42.5",
        "CR": "78",
        "BUN": "5.1",
        "ALT": "22",
        "AST": "19",
        "TROP-I": "0.012",
        "BNP": "62",
        "D-Dimer": "0.21",
    }
    return normals.get(test_code, f"{rng.uniform(1.0, 9.9):.2f}")


def build_astm_payload(seq: int, *, critical: bool = False, seed: int | None = None) -> str:
    """构造一条 ASTM E1394 报文。

    结构：H + P + O + N×R + L。H 头声明默认分隔符 ``\\^&~|``（与 astm_parser
    的 ``ASTM_DELIMITERS`` 常量一致）。``critical=True`` 时第一条 R 记录的
    abnormal_flag 与 value 取自危急值预设。
    """

    rng = random.Random(seed if seed is not None else seq)
    seed_val = seed if seed is not None else seq

    # 报告头：delimiters + sender + version + timestamp（占位符替换）
    delimiters = "\\^&~|"  # ASTM 默认五字符
    sender = EXAMPLE_INSTRUMENT
    version = "ASTM E1394-97"
    timestamp = EXAMPLE_TIMESTAMP

    # 选 3–5 条 R 记录，覆盖常用测试码
    n_results = rng.randint(3, 5)
    test_codes = rng.sample(range(len(ASTM_TEST_CODES)), n_results)
    lines: list[str] = [
        f"H|{delimiters}||{sender}|{version}|||{timestamp}|||N",
        f"P|1|{EXAMPLE_PATIENT}^^^{EXAMPLE_HOSP}||||19700101|M",
        f"O|1|{EXAMPLE_SPECIMEN}|||{EXAMPLE_ORDER}|R|||{timestamp}|||||||||{EXAMPLE_LOT}",
    ]

    for idx, code_idx in enumerate(test_codes, start=1):
        test_code, unit, ref_range = ASTM_TEST_CODES[code_idx]

        if critical and idx == 1:
            flag, value = _astm_critical_value(seed_val)
        else:
            value = _astm_normal_value(test_code, rng)
            # 不在范围 → 用 N
            flag = "N"

        # Universal Test ID 形如 ``^^^GLU^Glucose^L``（让 parser 走 components[3] 分支）
        # 字段顺序：R | seq | Universal Test ID | Value | Units | Reference Range |
        #            Abnormal Flags | Nature | Result Status | Date/Time | Instrument
        lines.append(
            f"R|{idx}|^^^GLU^Glucose^L|{value}|{unit}|{ref_range}|{flag}||F|{timestamp}|{sender}"
            .replace("GLU", test_code, 1)  # 只替换第一个 GLU
        )

    lines.append("L|1|N")
    return "\n".join(lines) + "\n"


# ---------------------------------------------------------------------------
# HL7 生成
# ---------------------------------------------------------------------------


def _hl7_critical_value(test_code: str) -> tuple[str, str]:
    """根据 test_code 返回危急 (abnormal_flag, value) 对。"""

    criticals = {
        "GLU": ("HH", "28.5"),
        "K": ("HH", "7.2"),
        "Hb": ("L", "55"),
        "WBC": ("HH", "32.5"),
        "TROP-I": ("HH", "4.8"),
        "BNP": ("HH", "1850"),
        "D-Dimer": ("HH", "8.2"),
        "Na": ("HH", "159"),
        "ALT": ("HH", "1280"),
        "CR": ("HH", "486"),
    }
    return criticals.get(test_code, ("HH", "999.9"))


def _hl7_normal_value(test_code: str) -> str:
    """参考范围内的正常值。"""

    normals = {
        "GLU": "5.4",
        "K": "4.2",
        "Na": "141",
        "Hb": "138",
        "WBC": "6.8",
        "CR": "78",
        "ALT": "22",
        "TROP-I": "0.012",
        "BNP": "62",
        "D-Dimer": "0.21",
        "CA-125": "12.4",
        "TSH": "2.18",
        "FT4": "16.5",
        "HBA1C": "5.4",
        "LDL": "2.6",
        "HDL": "1.5",
        "TG": "1.2",
        "TBIL": "12.4",
        "DBIL": "3.8",
        "PH": "7.40",
    }
    return normals.get(test_code, "0.0")


def build_hl7_payload(seq: int, *, critical: bool = False, seed: int | None = None) -> str:
    """构造一条 HL7 v2 ORU^R01 报文。

    结构：MSH + PID + OBR + N×OBX。HL7 段分隔符用 ``\\r``（与 hl7_parser
    ``_parse_with_strsplit`` 与 ``_parse_with_hl7apy`` 路径均兼容 —— 后者
    内部自动把 ``\\n`` 转 ``\\r``）。
    """

    rng = random.Random(seed if seed is not None else seq)
    timestamp = EXAMPLE_TIMESTAMP

    # 选 3–5 条 OBX，覆盖常用测试码
    n_obx = rng.randint(3, 5)
    test_codes = rng.sample(range(len(HL7_TEST_CODES)), n_obx)

    sep = "\r"
    lines: list[str] = [
        f"MSH|^~\\&|{EXAMPLE_SENDER}|LIS|{EXAMPLE_RECEIVER}|{EXAMPLE_HOSP}|{timestamp}||ORU^R01|{EXAMPLE_ORDER}|P|2.5",
        f"PID|1||{EXAMPLE_PATIENT}^^^{EXAMPLE_HOSP}^MR||DOE^EXAMPLE||19700101|M",
        f"OBR|1|{EXAMPLE_ORDER}|{EXAMPLE_ORDER}|{EXAMPLE_ORDER}^panel^L|||{timestamp}|||||||||{EXAMPLE_DOCTOR}^^^^DR",
    ]

    for idx, code_idx in enumerate(test_codes, start=1):
        test_code, text, unit, ref_range = HL7_TEST_CODES[code_idx]
        if critical and idx == 1:
            flag, value = _hl7_critical_value(test_code)
        else:
            value = _hl7_normal_value(test_code)
            flag = "N"

        lines.append(
            f"OBX|{idx}|NM|{test_code}^{text}^L||{value}|{unit}|{ref_range}|{flag}|||F|||{timestamp}"
        )

    return sep.join(lines) + sep


# ---------------------------------------------------------------------------
# 落盘
# ---------------------------------------------------------------------------


def _write_sample(path: Path, content: str) -> None:
    """写一条样例到 path；保留 ``*.txt`` 后缀便于 sync_engine 的 file:// 替身读取。"""

    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="ascii")


def generate_all(samples_root: Path, *, count_astm: int = 30, count_hl7: int = 20) -> dict[str, int]:
    """生成全部 ASTM + HL7 样例到 ``samples_root`` 下 ``astm/`` 与 ``hl7/`` 子目录。

    返回 ``{"astm_total": ..., "astm_critical": ..., "hl7_total": ..., "hl7_critical": ...}``。
    """

    astm_dir = samples_root / "astm"
    hl7_dir = samples_root / "hl7"

    astm_critical_count = 0
    hl7_critical_count = 0

    # 选前 4 条 ASTM + 第 1 条 HL7 为危急值（≥ 4 + ≥ 1 = ≥ 5 总危急值）
    astm_critical_seqs = {1, 2, 3, 4}
    hl7_critical_seqs = {1}

    for seq in range(1, count_astm + 1):
        is_critical = seq in astm_critical_seqs
        payload = build_astm_payload(seq, critical=is_critical, seed=seq)
        path = astm_dir / f"sample-{seq:03d}.txt"
        _write_sample(path, payload)
        if is_critical:
            astm_critical_count += 1

    for seq in range(1, count_hl7 + 1):
        is_critical = seq in hl7_critical_seqs
        payload = build_hl7_payload(seq, critical=is_critical, seed=seq)
        path = hl7_dir / f"sample-{seq:03d}.txt"
        _write_sample(path, payload)
        if is_critical:
            hl7_critical_count += 1

    return {
        "astm_total": count_astm,
        "astm_critical": astm_critical_count,
        "hl7_total": count_hl7,
        "hl7_critical": hl7_critical_count,
    }


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def _build_parser() -> argparse.ArgumentParser:
    """CLI 参数解析器。"""

    parser = argparse.ArgumentParser(
        description="生成脱敏 ASTM/HL7 样例数据（无真实患者/批号）。"
    )
    parser.add_argument(
        "--samples-root",
        type=Path,
        default=Path(__file__).resolve().parents[2] / "data" / "samples",
        help="样例根目录（默认 projects/round_*/lab-device-sync/data/samples）",
    )
    parser.add_argument("--astm-count", type=int, default=30, help="ASTM 样例数（默认 30）")
    parser.add_argument("--hl7-count", type=int, default=20, help="HL7 样例数（默认 20）")
    return parser


def main(argv: list[str] | None = None) -> int:
    """CLI 入口。返回 0 成功 / 非 0 失败。"""

    parser = _build_parser()
    args = parser.parse_args(argv)

    summary = generate_all(
        args.samples_root,
        count_astm=args.astm_count,
        count_hl7=args.hl7_count,
    )

    print(f"[gen_samples] ASTM: {summary['astm_total']} 条, 危急值 {summary['astm_critical']} 条")
    print(f"[gen_samples] HL7 : {summary['hl7_total']} 条, 危急值 {summary['hl7_critical']} 条")
    print(f"[gen_samples] 合计危急值 ≥ {summary['astm_critical'] + summary['hl7_critical']} (要求 ≥ 5)")
    print(f"[gen_samples] 落盘至: {args.samples_root.resolve()}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
