"""危急值规则（CriticalRule）schema。"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from backend.app.models.critical_rule import RuleOperator, RuleSeverity


_TEST_CODE = Annotated[
    str, StringConstraints(min_length=1, max_length=64, strip_whitespace=True)
]
_NOTE = Annotated[
    str, StringConstraints(min_length=0, max_length=256, strip_whitespace=True)
]


class CriticalRuleCreate(BaseModel):
    """POST /critical-rules 入参。

    ``channel_id`` 为空时表示全局规则；通道特定规则优先级高于全局。
    """

    model_config = ConfigDict(extra="forbid")

    channel_id: str | None = Field(default=None, description="空=全局规则")
    test_code: _TEST_CODE
    operator: RuleOperator = RuleOperator.GT
    threshold: float = Field(..., description="阈值")
    severity: RuleSeverity = RuleSeverity.CRITICAL
    enabled: bool = True
    priority: int = Field(default=100, ge=0, le=10000)
    note: _NOTE = ""


class CriticalRuleUpdate(BaseModel):
    """PATCH /critical-rules/{id} 入参：enabled / priority / note 切换。"""

    model_config = ConfigDict(extra="forbid")

    enabled: bool | None = None
    priority: int | None = Field(default=None, ge=0, le=10000)
    note: _NOTE | None = None
    severity: RuleSeverity | None = None


class CriticalRuleOut(BaseModel):
    """GET /critical-rules 出参。"""

    model_config = ConfigDict(from_attributes=True, use_enum_values=True)

    id: str
    channel_id: str | None = None
    test_code: str
    operator: RuleOperator | str
    threshold: float
    severity: RuleSeverity | str
    enabled: bool = True
    priority: int = 100
    note: str = ""
    created_at: datetime
    updated_at: datetime
