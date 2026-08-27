"""事件订阅（EventSubscription）模型。

对应参考仓 `outgoing_webhooks`：每条订阅注册一个 `target_url + event_type + secret`，
危急值/连接/同步失败事件按订阅推送到护士站/HIS 工作站。
"""

from __future__ import annotations

import enum
import uuid
from datetime import datetime, timezone

from sqlalchemy import DateTime, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from backend.app.database import Base


class EventType(str, enum.Enum):
    DEVICE_CRITICAL_VALUE = "device.critical_value"
    DEVICE_CONNECTED = "device.connected"
    DEVICE_DISCONNECTED = "device.disconnected"
    DEVICE_SYNC_FAILED = "device.sync_failed"


# 兼容外部调用方直接以字符串字面量匹配；保留此常量以便各模块集中引用。
EVENT_TYPES: tuple[str, ...] = tuple(e.value for e in EventType)


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _uuid_str() -> str:
    return str(uuid.uuid4())


class EventSubscription(Base):
    """出站 webhook 订阅表。"""

    __tablename__ = "event_subscription"
    __table_args__ = (
        Index("ix_subscription_event_type", "event_type"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid_str)
    target_url: Mapped[str] = mapped_column(String(512), nullable=False)
    event_type: Mapped[str] = mapped_column(String(64), nullable=False)
    secret: Mapped[str] = mapped_column(String(128), nullable=False)
    enabled: Mapped[bool] = mapped_column(default=True, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
    last_delivery_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    last_delivery_status: Mapped[int | None] = mapped_column(Integer, nullable=True)
    last_dead_letter: Mapped[str | None] = mapped_column(Text, nullable=True)