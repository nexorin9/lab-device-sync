"""Pydantic v2 schemas —— REST API 入参出参。

设计原则：
- 与 ORM 模型字段严格对齐；时间戳统一 ISO 8601（带时区）。
- 入参（Create/Update）与 ORM 解耦：API 层只暴露必要字段，避免内部细节外泄。
- 出参（*Out）提供 ``model_validate`` ORM 适配，便于 repository 直接 ``.model_validate(row)``。
- 枚举字段用 ``str + Enum`` 双继承，与 ORM 端 ``enum.Enum`` 等价字符串互通。
"""

from __future__ import annotations

from backend.app.schemas.channel import (
    DeviceChannelCreate,
    DeviceChannelOut,
    DeviceChannelUpdate,
)
from backend.app.schemas.common import (
    ErrorResponse,
    HealthzResponse,
    Pagination,
    ValidationErrorResponse,
)
from backend.app.schemas.critical_rule import (
    CriticalRuleCreate,
    CriticalRuleOut,
    CriticalRuleUpdate,
)
from backend.app.schemas.dashboard import (
    CoverageByManufacturer,
    DashboardCoverage,
    RulesSummary,
)
from backend.app.schemas.run import (
    RawPayloadOut,
    SyncRunOut,
    SyncRunRetryOut,
)
from backend.app.schemas.subscription import (
    DeliveryRecordOut,
    EventSubscriptionCreate,
    EventSubscriptionOut,
    EventSubscriptionUpdate,
    TestPushOutcome,
)

__all__ = [
    # channel
    "DeviceChannelCreate",
    "DeviceChannelUpdate",
    "DeviceChannelOut",
    # run
    "SyncRunOut",
    "SyncRunRetryOut",
    "RawPayloadOut",
    # subscription
    "EventSubscriptionCreate",
    "EventSubscriptionUpdate",
    "EventSubscriptionOut",
    "DeliveryRecordOut",
    "TestPushResult",
    # critical rule
    "CriticalRuleCreate",
    "CriticalRuleUpdate",
    "CriticalRuleOut",
    # dashboard
    "DashboardCoverage",
    "CoverageByManufacturer",
    "RulesSummary",
    # common
    "ErrorResponse",
    "ValidationErrorResponse",
    "HealthzResponse",
    "Pagination",
]
