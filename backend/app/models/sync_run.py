"""同步 run（SyncRun）模型。

每一次拉取/重试/手动触发的同步动作是一条 SyncRun 流水，承载状态机四态。
"""

from __future__ import annotations

import enum
import uuid
from datetime import datetime, timezone

from sqlalchemy import DateTime, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from backend.app.database import Base


class RunSource(str, enum.Enum):
    PULL = "pull"
    WEBHOOK = "webhook"
    MANUAL = "manual"
    BACKFILL = "backfill"


class RunStatus(str, enum.Enum):
    QUEUED = "queued"
    RUNNING = "running"
    SUCCESS = "success"
    FAILED = "failed"


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _uuid_str() -> str:
    return str(uuid.uuid4())


class SyncRun(Base):
    """同步流水表。"""

    # 状态机标记 —— 与 :mod:`backend.app.services.state_machine` 对齐
    _state_kind = "SyncRun"

    __tablename__ = "sync_run"
    __table_args__ = (
        Index("ix_run_channel_started", "channel_id", "started_at"),
        Index("ix_run_status", "status"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid_str)
    channel_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("device_channel.id", ondelete="CASCADE"), nullable=False
    )
    source: Mapped[str] = mapped_column(String(16), nullable=False, default=RunSource.PULL.value)
    status: Mapped[str] = mapped_column(String(16), nullable=False, default=RunStatus.QUEUED.value)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    finished_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    items_in: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    items_out: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    duration_ms: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    payload_hash: Mapped[str | None] = mapped_column(String(64), nullable=True)
    payload_size: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    last_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)