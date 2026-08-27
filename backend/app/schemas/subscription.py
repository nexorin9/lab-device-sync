"""事件订阅（EventSubscription）+ 投递记录（ChannelEvent）schema。"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from backend.app.models.event_subscription import EventType


#: 目标 URL：业务层只校验字符串长度；URL 协议（http/https）由路由层或
#: :class:`HttpUrl` 二次校验（避免强校验影响 file:// 替身端的接入路径）。
_TARGET_URL_STR = Annotated[
    str,
    StringConstraints(min_length=1, max_length=512, strip_whitespace=True),
]
_SECRET_STR = Annotated[
    str, StringConstraints(min_length=8, max_length=128, strip_whitespace=True)
]


class EventSubscriptionCreate(BaseModel):
    """POST /subscriptions 入参。"""

    model_config = ConfigDict(extra="forbid")

    target_url: _TARGET_URL_STR = Field(..., description="http/https 接收端点")
    event_type: EventType
    secret: _SECRET_STR = Field(..., description="HMAC-SHA256 共享密钥（≥ 8 字节）")
    enabled: bool = True


class EventSubscriptionUpdate(BaseModel):
    """PATCH /subscriptions/{id} 入参：允许切换 enabled / 改 secret。"""

    model_config = ConfigDict(extra="forbid")

    target_url: _TARGET_URL_STR | None = None
    secret: _SECRET_STR | None = None
    enabled: bool | None = None


class EventSubscriptionOut(BaseModel):
    """GET /subscriptions 出参。"""

    model_config = ConfigDict(from_attributes=True, use_enum_values=True)

    id: str
    target_url: str
    event_type: EventType | str
    enabled: bool = True
    created_at: datetime
    last_delivery_at: datetime | None = None
    last_delivery_status: int | None = None
    last_dead_letter: str | None = None


class DeliveryRecordOut(BaseModel):
    """GET /subscriptions/{id}/deliveries 单条记录。"""

    model_config = ConfigDict(from_attributes=True)

    id: str
    channel_id: str | None = None
    run_id: str | None = None
    event_type: str
    attempt: int = 1
    status_code: int | None = None
    dead_letter: bool = False
    created_at: datetime
    payload: str = Field(default="", description="JSON-as-text 投递体")


class TestPushOutcome(BaseModel):
    """POST /subscriptions/{id}/test-push 出参。

    命名避开 ``Test*`` 前缀以免 pytest 把它当成测试类收集；
    仍保留 ``Test`` 前缀以便阅读时一眼看出是 test-push 端点。
    """

    # pytest 会把 ``Test*`` 命名的类当成测试类试图收集；显式声明禁止。
    __test__ = False  # type: ignore[assignment]

    subscription_id: str
    event_type: EventType | str
    delivered: bool
    status_code: int | None = None
    attempt: int = 1
    dead_letter: bool = False
    error: str | None = None
