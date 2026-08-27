"""危急值规则引擎（critical_engine）单测。

覆盖：

- 4 种 operator（gt / lt / gte / lte）+ 1 种 eq 边界用例；
- 8 条 record（含仪器已置 flag / 规则引擎命中 / 未命中 / 非数值 / 多通道命中）；
- 通道特定规则 vs 全局规则优先级（通道特定 wins）；
- ``assess_record`` 与 ``sync_engine`` 集成（仪器 flag 优先 + 规则引擎兜底）；
- ``rules_summary`` 全局 vs 通道特定计数；
- ``CriticalMatchResult.no_match`` / frozen 行为。
"""

from __future__ import annotations

import os
from collections.abc import Iterator

import pytest

# 强制测试走内存 SQLite，避免污染 data/ 目录
os.environ["DATABASE_URL"] = "sqlite:///:memory:"

from backend.app.database import Base, SessionLocal, engine  # noqa: E402
from backend.app.models import (  # noqa: E402
    ChannelProtocol,
    ChannelStatus,
    CriticalRule,
    DeviceChannel,
    RuleOperator,
    RuleSeverity,
)
from backend.app.repositories.critical_rule_repo import CriticalRuleRepository  # noqa: E402
from backend.app.services.critical_engine import (  # noqa: E402
    CriticalMatchResult,
    _apply_operator,
    _to_float,
    assess_record,
    match_critical,
    rules_summary,
)
from backend.app.services.sync_engine import (  # noqa: E402
    ParsedRecord,
    _assess_record_for_sync,
    sync_channel,
)
from backend.app.models.sync_run import RunStatus  # noqa: E402


# ---------------------------------------------------------------------------
# 测试夹具
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def _reset_schema() -> Iterator[None]:
    """每条用例前重建 schema，保证隔离。"""

    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)


def _make_channel(
    db,
    *,
    serial: str,
    manufacturer: str = "Roche",
    model: str = "cobas-c701",
    protocol: str = ChannelProtocol.ASTM.value,
    status: str = ChannelStatus.ACTIVE.value,
) -> DeviceChannel:
    ch = DeviceChannel(
        device_serial=serial,
        manufacturer=manufacturer,
        model=model,
        protocol=protocol,
        endpoint=f"file://{serial}",
        status=status,
    )
    db.add(ch)
    db.commit()
    db.refresh(ch)
    return ch


def _make_rule(
    db,
    *,
    test_code: str,
    operator: str,
    threshold: float,
    severity: str = RuleSeverity.CRITICAL.value,
    channel_id: str | None = None,
    priority: int = 100,
    note: str = "",
    enabled: bool = True,
) -> CriticalRule:
    repo = CriticalRuleRepository()
    return repo.create(
        db,
        test_code=test_code,
        operator=operator,
        threshold=threshold,
        severity=severity,
        channel_id=channel_id,
        enabled=enabled,
        priority=priority,
        note=note,
    )


def _make_record(
    *,
    test_code: str = "K",
    value: str = "4.0",
    specimen_id: str = "<EXAMPLE_SPECIMEN>",
    patient_id: str = "<EXAMPLE_PATIENT>",
    critical_value: bool = False,
    abnormal_flag: str = "N",
    record_kind: str = "hl7",
) -> ParsedRecord:
    return ParsedRecord(
        record_kind=record_kind,
        specimen_id=specimen_id,
        patient_id=patient_id,
        test_code=test_code,
        value=value,
        unit="mmol/L",
        abnormal_flag=abnormal_flag,
        critical_value=critical_value,
        message_type="HL7",
        raw_segment="",
        line_no=0,
        comments=None,
    )


# ---------------------------------------------------------------------------
# 数值与算子辅助
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "operator, threshold, value, expected",
    [
        (RuleOperator.GT.value, 6.0, 6.5, True),
        (RuleOperator.GT.value, 6.0, 6.0, False),
        (RuleOperator.GT.value, 6.0, 5.5, False),
        (RuleOperator.LT.value, 3.0, 2.5, True),
        (RuleOperator.LT.value, 3.0, 3.0, False),
        (RuleOperator.GTE.value, 6.0, 6.0, True),
        (RuleOperator.GTE.value, 6.0, 5.999, False),
        (RuleOperator.LTE.value, 3.0, 3.0, True),
        (RuleOperator.LTE.value, 3.0, 3.001, False),
        (RuleOperator.EQ.value, 4.0, 4.0, True),
        (RuleOperator.EQ.value, 4.0, 4.001, False),
        ("unknown", 1.0, 5.0, False),  # 未知 operator fail-safe
    ],
)
def test_apply_operator_table(operator: str, threshold: float, value: float, expected: bool) -> None:
    """operator 应用表（gt/lt/gte/lte/eq + 边界 + 未知）。"""

    assert _apply_operator(operator, threshold, value) is expected


@pytest.mark.parametrize(
    "value, expected",
    [
        ("4.0", 4.0),
        ("-1.5", -1.5),
        ("0", 0.0),
        ("", None),
        ("阳性", None),
        ("abc", None),
        (None, None),
    ],
)
def test_to_float_handles_inputs(value: str | None, expected: float | None) -> None:
    assert _to_float(value if value is not None else "") == expected


# ---------------------------------------------------------------------------
# match_critical 主流程
# ---------------------------------------------------------------------------


def test_match_critical_no_rules_returns_no_match() -> None:
    """库内无规则 → no_match。"""

    with SessionLocal() as db:
        ch = _make_channel(db, serial="CH-001")
        record = _make_record(test_code="K", value="2.5")

        result = match_critical(record, ch, db)

    assert isinstance(result, CriticalMatchResult)
    assert result.matched is False
    assert result.severity == ""
    assert result.rule_id is None
    assert result.rule_channel_id is None
    assert result.test_code == "K"


def test_match_critical_non_numeric_value_returns_no_match() -> None:
    """非数值（如定性结果）→ no_match，避免误报。"""

    with SessionLocal() as db:
        ch = _make_channel(db, serial="CH-001")
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.LT.value,
            threshold=10.0,
        )
        record = _make_record(test_code="K", value="阳性")

        result = match_critical(record, ch, db)

    assert result.matched is False


def test_match_critical_channel_specific_lt_critical() -> None:
    """通道 A 特定 lt 3.0 → K=2.5 命中 critical。"""

    with SessionLocal() as db:
        ch_a = _make_channel(db, serial="CH-A")
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.LT.value,
            threshold=3.0,
            severity=RuleSeverity.CRITICAL.value,
            channel_id=ch_a.id,
            priority=10,
            note="低钾危急值",
        )

        record = _make_record(test_code="K", value="2.5")
        result = match_critical(record, ch_a, db)

    assert result.matched is True
    assert result.severity == RuleSeverity.CRITICAL.value
    assert result.rule_channel_id == ch_a.id
    assert result.operator == RuleOperator.LT.value
    assert result.threshold == 3.0
    assert result.value == 2.5
    assert result.note == "低钾危急值"
    assert result.priority == 10


def test_match_critical_channel_specific_gt_warn() -> None:
    """通道 A 特定 gt 6.0 → K=6.5 命中 warn。"""

    with SessionLocal() as db:
        ch_a = _make_channel(db, serial="CH-A")
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.GT.value,
            threshold=6.0,
            severity=RuleSeverity.WARN.value,
            channel_id=ch_a.id,
            priority=20,
        )

        record = _make_record(test_code="K", value="6.5")
        result = match_critical(record, ch_a, db)

    assert result.matched is True
    assert result.severity == RuleSeverity.WARN.value
    assert result.threshold == 6.0


def test_match_critical_global_lt_critical_falls_back_when_no_channel_rule() -> None:
    """通道 B 无特定规则时，落到全局 lt 10.0 critical。"""

    with SessionLocal() as db:
        ch_a = _make_channel(db, serial="CH-A")
        ch_b = _make_channel(db, serial="CH-B")
        # 全局规则：K < 10 → critical
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.LT.value,
            threshold=10.0,
            severity=RuleSeverity.CRITICAL.value,
            channel_id=None,
            priority=100,
        )
        # 通道 A 特定规则：K < 3 → critical（priority=10，优先匹配）
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.LT.value,
            threshold=3.0,
            severity=RuleSeverity.CRITICAL.value,
            channel_id=ch_a.id,
            priority=10,
        )

        # K=2.5 在通道 A 上 → 应命中通道特定规则（priority=10）
        record_a = _make_record(test_code="K", value="2.5")
        result_a = match_critical(record_a, ch_a, db)

        # K=4.5 在通道 A 上：通道特定不命中，落到全局规则
        record_a2 = _make_record(test_code="K", value="4.5")
        result_a2 = match_critical(record_a2, ch_a, db)

        # K=4.5 在通道 B 上：只有全局规则
        record_b = _make_record(test_code="K", value="4.5")
        result_b = match_critical(record_b, ch_b, db)

    assert result_a.matched is True
    assert result_a.rule_channel_id == ch_a.id  # 通道特定
    assert result_a.priority == 10

    assert result_a2.matched is True
    assert result_a2.rule_channel_id is None  # 全局兜底
    assert result_a2.priority == 100

    assert result_b.matched is True
    assert result_b.rule_channel_id is None
    assert result_b.severity == RuleSeverity.CRITICAL.value


def test_match_critical_channel_specific_priority_over_global() -> None:
    """通道特定规则（priority=10）排在全局规则（priority=100）前。
    即使全局规则也匹配，首个命中仍是通道特定。
    """

    with SessionLocal() as db:
        ch_a = _make_channel(db, serial="CH-A")
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.LT.value,
            threshold=10.0,
            severity=RuleSeverity.CRITICAL.value,
            channel_id=None,  # 全局
            priority=100,
        )
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.LT.value,
            threshold=10.0,
            severity=RuleSeverity.WARN.value,  # 不同 severity
            channel_id=ch_a.id,
            priority=10,
        )

        record = _make_record(test_code="K", value="5.0")
        result = match_critical(record, ch_a, db)

    assert result.matched is True
    assert result.rule_channel_id == ch_a.id  # 通道特定优先
    assert result.severity == RuleSeverity.WARN.value
    assert result.priority == 10


def test_match_critical_disabled_rule_skipped() -> None:
    """enabled=False 的规则被跳过。"""

    with SessionLocal() as db:
        ch = _make_channel(db, serial="CH-DIS")
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.LT.value,
            threshold=10.0,
            channel_id=ch.id,
            priority=10,
            enabled=False,
        )

        record = _make_record(test_code="K", value="5.0")
        result = match_critical(record, ch, db)

    assert result.matched is False


def test_match_critical_no_matching_test_code() -> None:
    """test_code 不匹配任何规则 → no_match。"""

    with SessionLocal() as db:
        ch = _make_channel(db, serial="CH-NA")
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.GT.value,
            threshold=6.0,
        )

        record = _make_record(test_code="NA", value="999.0")
        result = match_critical(record, ch, db)

    assert result.matched is False
    assert result.test_code == "NA"


# ---------------------------------------------------------------------------
# assess_record 综合判定
# ---------------------------------------------------------------------------


def test_assess_record_instrument_flag_wins_over_rules() -> None:
    """仪器已置 critical_flag → 直接 critical，不再查规则。"""

    with SessionLocal() as db:
        ch = _make_channel(db, serial="CH-INST")
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.LT.value,
            threshold=10.0,
            severity=RuleSeverity.WARN.value,
        )

        record = _make_record(test_code="K", value="5.0", critical_value=True)
        is_critical, severity, rule_id = assess_record(record, ch, db)

    assert is_critical is True
    assert severity == RuleSeverity.CRITICAL.value
    assert rule_id is None  # 仪器判定，未走规则


def test_assess_record_rule_engine_fires_warn() -> None:
    """仪器未置 flag，规则命中 warn → 视为危急值。"""

    with SessionLocal() as db:
        ch = _make_channel(db, serial="CH-WARN")
        rule = _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.GT.value,
            threshold=6.0,
            severity=RuleSeverity.WARN.value,
        )

        record = _make_record(test_code="K", value="6.5", critical_value=False)
        is_critical, severity, rule_id = assess_record(record, ch, db)

    assert is_critical is True
    assert severity == RuleSeverity.WARN.value
    assert rule_id == rule.id


def test_assess_record_rule_engine_info_only_not_critical() -> None:
    """规则命中 severity=info → 不视为危急值，但 severity 透传。"""

    with SessionLocal() as db:
        ch = _make_channel(db, serial="CH-INFO")
        rule = _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.GT.value,
            threshold=100.0,
            severity=RuleSeverity.INFO.value,
        )

        record = _make_record(test_code="K", value="150.0", critical_value=False)
        is_critical, severity, rule_id = assess_record(record, ch, db)

    assert is_critical is False
    assert severity == RuleSeverity.INFO.value
    assert rule_id == rule.id


def test_assess_record_no_match_returns_none() -> None:
    """无规则匹配 → (False, None, None)。"""

    with SessionLocal() as db:
        ch = _make_channel(db, serial="CH-NONE")
        record = _make_record(test_code="K", value="4.5")

        is_critical, severity, rule_id = assess_record(record, ch, db)

    assert is_critical is False
    assert severity is None
    assert rule_id is None


# ---------------------------------------------------------------------------
# CriticalMatchResult 数据契约
# ---------------------------------------------------------------------------


def test_critical_match_result_no_match_helper() -> None:
    """no_match helper 构造安全的占位结果。"""

    result = CriticalMatchResult.no_match(test_code="K")

    assert result.matched is False
    assert result.severity == ""
    assert result.rule_id is None
    assert result.test_code == "K"


def test_critical_match_result_is_frozen() -> None:
    """CriticalMatchResult frozen，防被意外覆盖。"""

    result = CriticalMatchResult(
        matched=True,
        severity=RuleSeverity.CRITICAL.value,
        rule_id="rule-1",
        rule_channel_id="ch-1",
        test_code="K",
        operator=RuleOperator.LT.value,
        threshold=3.0,
        value=2.5,
        note="note",
        priority=10,
    )
    with pytest.raises(Exception):
        result.matched = False  # type: ignore[misc]


# ---------------------------------------------------------------------------
# rules_summary
# ---------------------------------------------------------------------------


def test_rules_summary_distinguishes_global_and_channel_specific() -> None:
    """rules_summary：全局 vs 通道特定分类计数。"""

    with SessionLocal() as db:
        ch_a = _make_channel(db, serial="CH-A")
        ch_b = _make_channel(db, serial="CH-B")
        # 2 条全局规则
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.LT.value,
            threshold=3.0,
            channel_id=None,
        )
        _make_rule(
            db,
            test_code="NA",
            operator=RuleOperator.GT.value,
            threshold=150.0,
            channel_id=None,
        )
        # 1 条通道 A 规则
        _make_rule(
            db,
            test_code="GLU",
            operator=RuleOperator.GT.value,
            threshold=11.0,
            channel_id=ch_a.id,
        )
        # 3 条通道 B 规则
        for i in range(3):
            _make_rule(
                db,
                test_code=f"B{i}",
                operator=RuleOperator.GT.value,
                threshold=1.0,
                channel_id=ch_b.id,
            )

        summary = rules_summary(db)

        ch_a_id = ch_a.id
        ch_b_id = ch_b.id

    assert summary["__global__"] == 2
    assert summary[ch_a_id] == 1
    assert summary[ch_b_id] == 3


def test_rules_summary_empty_database() -> None:
    """空库 → 空 dict，不抛异常。"""

    with SessionLocal() as db:
        summary = rules_summary(db)

    assert summary == {}


# ---------------------------------------------------------------------------
# 与 sync_engine 集成：_assess_record_for_sync
# ---------------------------------------------------------------------------


def test_assess_record_for_sync_mutates_parsed_when_rule_hits() -> None:
    """规则引擎命中时翻转 parsed.critical_value=True，severity 透传。"""

    with SessionLocal() as db:
        ch = _make_channel(db, serial="CH-INT")
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.LT.value,
            threshold=10.0,
            severity=RuleSeverity.CRITICAL.value,
        )

        record = _make_record(test_code="K", value="2.5", critical_value=False)
        severity = _assess_record_for_sync(record, ch, db)

    assert record.critical_value is True
    assert severity == RuleSeverity.CRITICAL.value


def test_assess_record_for_sync_preserves_instrument_flag() -> None:
    """仪器已置 flag 时不查规则，不修改 parsed。"""

    with SessionLocal() as db:
        ch = _make_channel(db, serial="CH-INST-2")
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.LT.value,
            threshold=3.0,
            severity=RuleSeverity.WARN.value,
        )

        record = _make_record(test_code="K", value="5.0", critical_value=True)
        severity = _assess_record_for_sync(record, ch, db)

    assert record.critical_value is True
    assert severity == RuleSeverity.CRITICAL.value


def test_assess_record_for_sync_no_match_returns_none() -> None:
    """无规则匹配 → 不修改 parsed，返回 None。"""

    with SessionLocal() as db:
        ch = _make_channel(db, serial="CH-NOOP")

        record = _make_record(test_code="NA", value="5.0", critical_value=False)
        severity = _assess_record_for_sync(record, ch, db)

    assert record.critical_value is False
    assert severity is None


# ---------------------------------------------------------------------------
# 端到端集成：sync_channel 走规则引擎
# ---------------------------------------------------------------------------


def _build_astm_record(seq: str, test_code: str, value: str, abnormal: str = "N") -> str:
    return f"R|{seq}|^^^{test_code}^{test_code}^L|{value}|mmol/L|3.5-5.0|{abnormal}||F|20260801120000|"


def _build_astm_payload(record_lines: list[str]) -> str:
    header = "H|\\^&|||cobas-c701^Roche^1.0|||20260801120000||||"
    patient = "P|1|<EXAMPLE_PATIENT>^^^HOSP||Doe^John||19700101|M"
    order = "O|1|<EXAMPLE_SPECIMEN>^^^|||GLU^Glucose^L|R"
    terminator = "L|1|N"
    return "\n".join([header, patient, order, *record_lines, terminator])


def test_sync_channel_rule_engine_promotes_to_critical(tmp_path) -> None:
    """规则引擎命中 → sync_channel 把 record 升级为 critical + 写 ChannelEvent。"""

    import json

    from backend.app.models.channel_event import ChannelEvent
    from backend.app.models.event_subscription import EventType
    from backend.app.models.lis_test_result import LisTestResult

    samples_dir = tmp_path / "samples"
    astm_dir = samples_dir / "astm"
    astm_dir.mkdir(parents=True)

    # 1 条 K=2.5（abnormal=N），仪器未置 critical_flag
    # 1 条 K=4.0（abnormal=N，正常）
    records = [
        _build_astm_record("1", "K", "2.5", abnormal="N"),
        _build_astm_record("2", "K", "4.0", abnormal="N"),
    ]
    (astm_dir / "batch-001.txt").write_text(_build_astm_payload(records), encoding="ascii")

    with SessionLocal() as db:
        ch = _make_channel(db, serial="CH-E2E")
        # 全局规则：K < 3 → critical
        _make_rule(
            db,
            test_code="K",
            operator=RuleOperator.LT.value,
            threshold=3.0,
            severity=RuleSeverity.CRITICAL.value,
            channel_id=None,
        )

        # 替换 dispatch_critical_event 钩子，避免依赖 webhook dispatcher
        captured: list[dict[str, object]] = []
        import backend.app.services.sync_engine as sync_module

        original_dispatch = sync_module.dispatch_critical_event

        def fake_dispatch(event: dict[str, object]) -> int:
            captured.append(event)
            return 0

        sync_module.dispatch_critical_event = fake_dispatch
        try:
            run = sync_channel(ch.id, sample_dir=samples_dir, db=db)
        finally:
            sync_module.dispatch_critical_event = original_dispatch

        db.refresh(run)

        # 断言：run success
        assert run.status == RunStatus.SUCCESS.value
        assert run.items_in == 2
        assert run.items_out == 2

        # 断言：K=2.5 被升级为 critical（lis_test_result.critical_flag=True）
        results = db.query(LisTestResult).filter(LisTestResult.run_id == run.id).all()
        assert len(results) == 2
        k_low = next(r for r in results if r.value == "2.5")
        k_normal = next(r for r in results if r.value == "4.0")
        assert k_low.critical_flag is True
        assert k_low.severity == RuleSeverity.CRITICAL.value
        assert k_normal.critical_flag is False
        assert k_normal.severity == ""

        # 断言：危急值事件被发布
        assert len(captured) == 1
        crit_records = captured[0]["critical_records"]
        assert isinstance(crit_records, list)
        assert len(crit_records) == 1
        assert crit_records[0]["value"] == "2.5"

        # 断言：ChannelEvent changelog 写了一条 device.critical_value
        critical_events = (
            db.query(ChannelEvent)
            .filter(ChannelEvent.event_type == EventType.DEVICE_CRITICAL_VALUE.value)
            .all()
        )
        assert len(critical_events) == 1
        payload = json.loads(critical_events[0].payload)
        assert len(payload["critical_records"]) == 1
