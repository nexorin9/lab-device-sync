"""HL7 v2 ORU/ORM 协议兼容性 / 契约测试。

目的
----

守住 ``backend.app.services.hl7_parser.parse_message`` 在 **20 条脱敏样例**
上的字段语义稳定 —— 这些样例覆盖 HIS/LIS 仪器发送 ORU^R01 观察结果和
ORM^O01 医嘱消息的子集，任一字段的解析行为发生意外变更（段索引偏移、
CE 数据类型成分错位、OBX-8 abnormal flag 映射错位）都应被立即捕获。

测试机制
--------

- **snapshot 路径**：``backend/tests/snapshots/hl7_expected.json``
- **snapshot 形态**：``{filename: [{specimen_id, test_code, value, unit,
  critical_flag, patient_id, message_type}, ...]}``，只保留 ``Hl7Record``
  的稳态业务字段，不含 ``raw_segment`` / ``line_no`` / ``comments`` /
  ``sequence`` / ``reference_range`` / ``result_status`` / ``completed_at``
  等调试或仪器实现差异字段
- **首次 / 更新**：通过 ``--update-snapshots`` CLI 选项或环境变量
  ``UPDATE_HL7_SNAPSHOTS=1`` 重写 snapshot
- **常规**：snapshot 存在时逐文件比对，差异即失败

对齐
----

- 对应 :mod:`backend.app.services.hl7_parser` 的稳定 API 边界
- 对应 ``spec.md`` ## 参考地基 中「入站协议适配」的能力承诺
- 不与任何上游 repo 名字耦合；仅依赖 HL7 v2.5 ORU^R01 / ORM^O01
  字段定义与 CE/CWE 数据类型语义

脱敏保证
--------

所有样例的 ``patient_id`` / ``specimen_id`` / 时间戳等均由
``backend/scripts/gen_samples.py`` 写为 ``<EXAMPLE_*>`` 占位符，**不会**
被本测试替换为真实 ID；snapshot 也保留占位符原貌，便于下游阅读。
"""

from __future__ import annotations

import json
import os
from pathlib import Path

import pytest

from backend.app.services.hl7_parser import Hl7Record, parse_message

# ---------------------------------------------------------------------------
# 路径
# ---------------------------------------------------------------------------

# 项目根目录 = backend/ 的上一级
PROJECT_ROOT = Path(__file__).resolve().parents[2]
HL7_SAMPLES_DIR = PROJECT_ROOT / "data" / "samples" / "hl7"
SNAPSHOT_PATH = Path(__file__).resolve().parent / "snapshots" / "hl7_expected.json"

# 期望的样例数量（与 backend/scripts/gen_samples.py 默认对齐）
EXPECTED_HL7_SAMPLE_COUNT = 20


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------


def _should_update_snapshots(config: pytest.Config) -> bool:
    """判断本次运行是否需要重写 HL7 snapshot。

    优先级：CLI ``--update-snapshots`` > 环境变量 ``UPDATE_HL7_SNAPSHOTS=1``。
    """

    if config.getoption("--update-snapshots"):
        return True
    return os.environ.get("UPDATE_HL7_SNAPSHOTS") == "1"


def _record_to_snapshot(rec: Hl7Record) -> dict:
    """将 Hl7Record 转换为 snapshot dict（只保留稳态业务字段）。

    字段选择原则：
    - ``specimen_id`` / ``patient_id``：经 ``parse_message`` 上下文回填后
      的值，是下游 LIS 主表的主键依赖，必须稳定
    - ``test_code`` / ``value`` / ``unit``：业务主字段
    - ``critical_flag``：原 OBX-8 abnormal flag，HL7 仪器原值
    - ``critical_value``：布尔派生字段（abnormal_flag ∈ {H,L,HH,LL,A,AA}）
    - ``message_type``：ORU^R01 / ORM^O01 区分消息族，便于上游按类型路由
    - 不含 ``record_type`` / ``sequence`` / ``raw_segment`` / ``line_no`` /
      ``comments`` / ``reference_range`` / ``result_status`` / ``completed_at``
      等调试或仪器实现差异字段
    """

    return {
        "specimen_id": rec.specimen_id,
        "patient_id": rec.patient_id,
        "test_code": rec.test_code,
        "value": rec.value,
        "unit": rec.unit,
        "critical_flag": rec.abnormal_flag,
        "critical_value": rec.critical_value,
        "message_type": rec.message_type,
    }


def _build_snapshot() -> dict[str, list[dict]]:
    """遍历 20 条 HL7 样例 → snapshot dict。"""

    snapshot: dict[str, list[dict]] = {}
    for path in sorted(HL7_SAMPLES_DIR.glob("sample-*.txt")):
        text = path.read_text(encoding="ascii")
        records = parse_message(text)
        # parse_message 直接返回 OBX 记录列表
        snapshot[path.name] = [_record_to_snapshot(r) for r in records]
    return snapshot


def _write_snapshot(snapshot: dict[str, list[dict]]) -> None:
    """把 snapshot 写入磁盘，文件按 JSON pretty-print 落盘便于 review。"""

    SNAPSHOT_PATH.parent.mkdir(parents=True, exist_ok=True)
    SNAPSHOT_PATH.write_text(
        json.dumps(snapshot, indent=2, ensure_ascii=False, sort_keys=True) + "\n",
        encoding="utf-8",
    )


def _read_snapshot() -> dict[str, list[dict]]:
    """从磁盘读取 snapshot。snapshot 不存在时返回空 dict（触发首次生成）。"""

    if not SNAPSHOT_PATH.exists():
        return {}
    return json.loads(SNAPSHOT_PATH.read_text(encoding="utf-8"))


# ---------------------------------------------------------------------------
# Pre-conditions（保证有 20 条样例可解析）
# ---------------------------------------------------------------------------


def test_hl7_samples_directory_has_expected_count():
    """data/samples/hl7/ 必须存在且样本数 == EXPECTED_HL7_SAMPLE_COUNT。

    若数量不对（gen_samples 未运行 / 文件被删），本测试先失败并给出明确
    提示，避免下游快照测试静默通过空集。
    """

    assert HL7_SAMPLES_DIR.is_dir(), f"样例目录不存在: {HL7_SAMPLES_DIR}"
    files = sorted(HL7_SAMPLES_DIR.glob("sample-*.txt"))
    assert len(files) == EXPECTED_HL7_SAMPLE_COUNT, (
        f"期望 {EXPECTED_HL7_SAMPLE_COUNT} 条 HL7 样例，实际 {len(files)}。"
        "请先运行：python backend/scripts/gen_samples.py"
    )


def test_each_sample_yields_at_least_one_obx_record():
    """每条 HL7 样例至少解析出 1 条 OBX 记录（保证 sync_engine 端到端有数据）。"""

    for path in sorted(HL7_SAMPLES_DIR.glob("sample-*.txt")):
        text = path.read_text(encoding="ascii")
        records = parse_message(text)
        assert records, f"{path.name} 没有 OBX 记录"
        # 每条 OBX 都有 test_code 与 value
        for r in records:
            assert r.test_code, f"{path.name} 中存在缺 test_code 的 OBX 记录"
            assert r.value, f"{path.name} 中存在缺 value 的 OBX 记录"
        # message_type 必须非空（区分 ORU/ORM 路由）
        for r in records:
            assert r.message_type, f"{path.name} 中存在缺 message_type 的 OBX 记录"


def test_hl7_samples_have_patient_and_specimen_context():
    """每条样例解析的 OBX 都应继承 OBR/PID 的 specimen_id / patient_id 上下文。

    若 OBR/PID 解析发生回归（段顺序 / 字段索引变更），本断言会立即失败，
    对应 ``sync_engine`` 写入 ``lis_test_result`` 时的关联键丢失。
    """

    for path in sorted(HL7_SAMPLES_DIR.glob("sample-*.txt")):
        text = path.read_text(encoding="ascii")
        records = parse_message(text)
        for r in records:
            assert r.specimen_id, f"{path.name} 有 OBX 未继承 specimen_id"
            assert r.patient_id, f"{path.name} 有 OBX 未继承 patient_id"


# ---------------------------------------------------------------------------
# Snapshot 契约测试
# ---------------------------------------------------------------------------


def test_hl7_snapshot_parity(pytestconfig: pytest.Config):
    """20 条 HL7 样例的解析结果与 snapshot 完全一致。

    - 首次运行 / ``--update-snapshots``：生成 snapshot 后跳过比对
    - 常规运行：snapshot 存在 → 逐文件比对
    """

    snapshot = _build_snapshot()

    if _should_update_snapshots(pytestconfig) or not SNAPSHOT_PATH.exists():
        _write_snapshot(snapshot)
        pytest.skip(
            "已生成 HL7 snapshot ("
            f"{SNAPSHOT_PATH.relative_to(PROJECT_ROOT)}"
            ")，下次运行将开始逐字段比对"
        )

    expected = _read_snapshot()
    assert expected, (
        "snapshot 文件为空或缺失；请先以 --update-snapshots 生成基线"
    )

    # 文件级：20 条样例都应在 snapshot 内（防止样例被删导致快照泄漏）
    assert set(expected.keys()) == set(snapshot.keys()), (
        "样例文件集合与 snapshot 不一致：\n"
        f"  missing in snapshot: {set(snapshot.keys()) - set(expected.keys())}\n"
        f"  extra in snapshot  : {set(expected.keys()) - set(snapshot.keys())}"
    )

    # 字段级：逐文件比对解析结果
    for filename, actual_records in snapshot.items():
        expected_records = expected[filename]
        assert actual_records == expected_records, (
            f"{filename} 解析结果与 snapshot 不一致：\n"
            f"  expected: {expected_records}\n"
            f"  actual  : {actual_records}\n"
            "如确认本次变更为预期，请用 --update-snapshots 重写基线"
        )


def test_hl7_snapshot_critical_value_distribution():
    """snapshot 中危急值分布应满足 gen_samples 的契约（≥ 1 条 critical）。

    此断言独立于 snapshot 比对，专门守住「OBX-8 abnormal flag →
    critical_value 派生关系」行为稳定；即使其它字段语义变化，
    critical_value 派生关系应保持稳定。
    """

    snapshot = _build_snapshot()
    total_critical = sum(
        1 for recs in snapshot.values() for rec in recs if rec["critical_value"]
    )
    # HL7 子集：≥ 1 条 critical（与 gen_samples HL7 样本契约对齐）
    assert total_critical >= 1, (
        f"snapshot 中 HL7 危急值 {total_critical} 条 < 1，"
        "请检查 OBX-8 abnormal flag → critical_value 映射或 gen_samples 配置"
    )


def test_hl7_snapshot_uses_placeholder_identifiers():
    """snapshot 内的 specimen_id / patient_id 应保持 ``<EXAMPLE_*>`` 占位符。

    防回归：若未来有人手贱把样例生成器改成写入「看起来真实」的标识，
    本断言可立即暴露。
    """

    snapshot = _build_snapshot()
    for filename, recs in snapshot.items():
        for rec in recs:
            assert rec["specimen_id"].startswith("<EXAMPLE_"), (
                f"{filename} specimen_id 非占位符: {rec['specimen_id']!r}"
            )
            assert rec["patient_id"].startswith("<EXAMPLE_"), (
                f"{filename} patient_id 非占位符: {rec['patient_id']!r}"
            )


def test_hl7_snapshot_test_code_known_pool():
    """snapshot 内的 test_code 必须落在 gen_samples 已知的 HL7 测试码池内。

    OBX-3 CE 类型取第二个成分（text）即 HL7_TEST_CODES 的第二项。
    防回归：未来若有人扩展测试码池或倒换 components，须同步更新本断言。
    """

    from backend.scripts.gen_samples import HL7_TEST_CODES

    known_text_components = {text for _, text, _, _ in HL7_TEST_CODES}
    snapshot = _build_snapshot()
    for filename, recs in snapshot.items():
        for rec in recs:
            assert rec["test_code"] in known_text_components, (
                f"{filename} 解析出未知 test_code（CE 第二成分）: "
                f"{rec['test_code']!r}；已知池={sorted(known_text_components)}"
            )


def test_hl7_snapshot_message_type_known_set():
    """snapshot 内每条 OBX 的 message_type 必须落在已知 ORU/ORM 集合。

    防回归：未来若 MSH-9 解析变更（例如破坏 CE 段解析），本断言会暴露。
    """

    snapshot = _build_snapshot()
    known_types = {"ORU^R01", "ORM^O01"}
    for filename, recs in snapshot.items():
        for rec in recs:
            assert rec["message_type"] in known_types, (
                f"{filename} 解析出未知 message_type: {rec['message_type']!r}；"
                f"已知={sorted(known_types)}"
            )
