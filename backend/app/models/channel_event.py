"""通道事件 changelog（ChannelEvent）模型。

append-only：任何通道状态变更、推送投递、重试、死信都追加一行，
不再做 UPDATE/DELETE，便于审计与回溯。
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import DateTime, ForeignKey, Index, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from backend.app.database import Base


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _uuid_str() -> str:
    return str(uuid.uuid4())


class ChannelEvent(Base):
    """通道事件 changelog（append-only）。"""

    __tablename__ = "channel_event"
    __table_args__ = (
        Index("ix_event_channel_created", "channel_id", "created_at"),
        Index("ix_event_type", "event_type"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid_str)
    channel_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("device_channel.id", ondelete="SET NULL"), nullable=True
    )
    run_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("sync_run.id", ondelete="SET NULL"), nullable=True
    )
    subscription_id: Mapped[str | None] = mapped_column(
        String(36), ForeignKey("event_subscription.id", ondelete="SET NULL"), nullable=True
    )
    event_type: Mapped[str] = mapped_column(String(64), nullable=False)
    payload: Mapped[str] = mapped_column(Text, nullable=False, default="")  # JSON-as-text
    attempt: Mapped[int] = mapped_column(default=1, nullable=False)
    status_code: Mapped[int | None] = mapped_column(nullable=True)
    dead_letter: Mapped[bool] = mapped_column(default=False, nullable=False)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)