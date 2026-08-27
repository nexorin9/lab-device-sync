"""危急值规则引擎（critical_engine）。

把 :class:`~backend.app.models.critical_rule.CriticalRule` 表转成可调用的判定
函数，让同步引擎在「仪器未置 ``critical_flag``」时仍能基于阈值规则识别危急值。

对外暴露：

- :class:`CriticalMatchResult` —— 单条规则的命中结果 dataclass；
- :func:`match_critical` —— 对一条 :class:`~backend.app.services.sync_engine.ParsedRecord`
  + 所属 :class:`~backend.app.models.device_channel.DeviceChannel`，在「通道特定
  + 全局」规则中按 ``test_code`` + ``operator`` + ``threshold`` 命中首个规则，
  返回 :class:`CriticalMatchResult`；
- :func:`assess_record` —— 综合 ``record.critical_flag`` 与规则引擎做最终判定
  （仪器已置 flag → critical；否则查规则：warn/critical 视为危急值；info 仅
  信息提示不视为危急值），返回 ``(is_critical, severity, matched_rule_id)``
  元组，便于 :func:`sync_engine.sync_channel` 直接用；
- :func:`rules_summary` —— 返回 ``{channel_id_or_global: rule_count}``，
  用于 :func:`backend.app.api.dashboard.rules_summary` API 暴露。

设计要点：

- 规则查找顺序：通道特定规则（priority 升序）→ 全局规则（priority 升序）；
  同通道同 test_code 同 priority 时按 ``created_at`` 升序兜底（由
  :meth:`CriticalRuleRepository.list_matching` 保证）。
- 数值解析失败（非数字结果如「阳性/阴性」）→ 规则引擎返回 no_match；
  仪器 flag 已置 True → 不再调用规则引擎。
- 首次命中即返回（短路），便于按 priority 顺序优先通道特定规则。
- 不引入新的"AI 判定"层；规则来自 :class:`CriticalRule` 配置表，删除某条
  规则立刻生效（运维可调）。
"""

from __future__ import annotations

import logging
from dataclasses import dataclass
from typing import TYPE_CHECKING

from backend.app.models.critical_rule import CriticalRule, RuleOperator, RuleSeverity

if TYPE_CHECKING:
    from sqlalchemy.orm import Session

    from backend.app.models.device_channel import DeviceChannel
    from backend.app.repositories.critical_rule_repo import CriticalRuleRepository
    from backend.app.services.sync_engine import ParsedRecord

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 数据契约
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class CriticalMatchResult:
    """单条规则的命中结果。

    字段含义：

    - ``matched`` —— 是否命中任意规则；
    - ``severity`` —— 命中规则的严重度（``info`` / ``warn`` / ``critical``），
      未命中时为空字符串；
    - ``rule_id`` —— 命中的规则 id（未命中为 ``None``）；
    - ``rule_channel_id`` —— 命中规则的 ``channel_id``（``None`` 表示全局规则）；
    - ``test_code`` —— 命中的 test_code（与入参 ``record.test_code`` 一致）；
    - ``operator`` / ``threshold`` / ``value`` —— 命中时具体比较信息（便于排错）；
    - ``note`` —— 命中规则的备注（运维写的中文说明，可能为空）；
    - ``priority`` —— 命中规则的 priority，便于审计；
    """

    matched: bool
    severity: str
    rule_id: str | None
    rule_channel_id: str | None
    test_code: str
    operator: str | None
    threshold: float | None
    value: float | None
    note: str
    priority: int

    @classmethod
    def no_match(cls, test_code: str = "") -> CriticalMatchResult:
        """构造一个「未命中」的占位结果。"""

        return cls(
            matched=False,
            severity="",
            rule_id=None,
            rule_channel_id=None,
            test_code=test_code,
            operator=None,
            threshold=None,
            value=None,
            note="",
            priority=0,
        )


# ---------------------------------------------------------------------------
# 数值与算子
# ---------------------------------------------------------------------------


def _to_float(value: str) -> float | None:
    """把 ``value`` 文本尝试解析为浮点数；解析失败返回 ``None``。"""

    if not value:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return None


def _apply_operator(operator: str, threshold: float, value: float) -> bool:
    """应用单条 operator 规则。

    未知 operator 视为不命中（fail-safe：避免误报危急值）。
    """

    if operator == RuleOperator.GT.value:
        return value > threshold
    if operator == RuleOperator.LT.value:
        return value < threshold
    if operator == RuleOperator.GTE.value:
        return value >= threshold
    if operator == RuleOperator.LTE.value:
        return value <= threshold
    if operator == RuleOperator.EQ.value:
        return value == threshold
    return False


# ---------------------------------------------------------------------------
# 规则匹配主流程
# ---------------------------------------------------------------------------


def _rule_matches(rule: CriticalRule, value: float) -> bool:
    """检查 ``rule`` 是否匹配给定数值。"""

    return _apply_operator(rule.operator, rule.threshold, value)


def match_critical(
    record: "ParsedRecord",
    channel: "DeviceChannel",
    db: "Session",
    *,
    repo: "CriticalRuleRepository | None" = None,
) -> CriticalMatchResult:
    """对单条解析记录做规则匹配。

    匹配顺序：

    1. 通道特定规则（``channel_id == channel.id``）按 ``priority`` 升序；
    2. 全局规则（``channel_id IS NULL``）按 ``priority`` 升序。

    命中首条即返回；非数值结果直接返回 no_match。
    """

    repo = repo or _default_repo()
    rules = repo.list_matching(db, channel_id=channel.id, test_code=record.test_code)

    value = _to_float(record.value)
    if value is None:
        return CriticalMatchResult.no_match(test_code=record.test_code)

    for rule in rules:
        if not _rule_matches(rule, value):
            continue
        return CriticalMatchResult(
            matched=True,
            severity=rule.severity,
            rule_id=rule.id,
            rule_channel_id=rule.channel_id,
            test_code=rule.test_code,
            operator=rule.operator,
            threshold=rule.threshold,
            value=value,
            note=rule.note,
            priority=rule.priority,
        )
    return CriticalMatchResult.no_match(test_code=record.test_code)


def assess_record(
    record: "ParsedRecord",
    channel: "DeviceChannel",
    db: "Session",
    *,
    repo: "CriticalRuleRepository | None" = None,
) -> tuple[bool, str | None, str | None]:
    """综合 ``record.critical_flag`` 与规则引擎做最终危急值判定。

    逻辑：

    1. 仪器已置 ``critical_flag`` → ``is_critical=True``、``severity="critical"``、
       ``rule_id=None``（直接采用仪器判定，不查规则）；
    2. 否则查规则引擎：
       - 未命中 → ``(False, None, None)``；
       - 命中且 ``severity == "critical"`` 或 ``"warn"`` → 视为危急值；
       - 命中且 ``severity == "info"`` → 不视为危急值（仅信息提示），但
         ``severity`` 与 ``rule_id`` 仍透传，便于排错时记录「曾被规则提示
         但未触发危急值事件」。

    返回 ``(is_critical, severity, matched_rule_id)``。
    """

    if record.critical_value:
        return True, RuleSeverity.CRITICAL.value, None

    match = match_critical(record, channel, db, repo=repo)
    if not match.matched:
        return False, None, None
    if match.severity == RuleSeverity.INFO.value:
        return False, match.severity, match.rule_id
    return True, match.severity, match.rule_id


def rules_summary(db: "Session") -> dict[str, int]:
    """返回 ``{channel_id_or_global: rule_count}``。

    - key 为 ``channel_id``（仪器通道 id）时表示该通道的规则数；
    - key 为 ``"__global__"`` 时表示全局规则数（与
      :meth:`CriticalRuleRepository.count_per_channel` 约定一致）。

    用于 :func:`backend.app.api.dashboard.rules_summary` API 暴露 + 仪表板
    「规则概览」卡片。
    """

    repo = _default_repo()
    return repo.count_per_channel(db)


# ---------------------------------------------------------------------------
# 内部辅助
# ---------------------------------------------------------------------------


def _default_repo() -> "CriticalRuleRepository":
    """构造默认的 :class:`CriticalRuleRepository` 实例。

    延迟导入避免与 :mod:`backend.app.repositories` 形成循环 import。
    """

    from backend.app.repositories.critical_rule_repo import CriticalRuleRepository

    return CriticalRuleRepository()


__all__ = [
    "CriticalMatchResult",
    "assess_record",
    "match_critical",
    "rules_summary",
]
