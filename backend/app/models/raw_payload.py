"""原始报文（RawPayload）模型。

每条 SyncRun 解析的原始字节按行入库；`preview` 保留前 4 KB 用于工程师排错，
完整报文落到外部对象存储或文件目录（不在本表存全量，避免 SQLite 膨胀）。
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import DateTime, ForeignKey, Index, Integer, String, Text
from sqlalchemy.orm import Mapped, mapped_column

from backend.app.database import Base

PREVIEW_BYTES = 4096


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _uuid_str() -> str:
    return str(uuid.uuid4())


class RawPayload(Base):
    """原始报文元数据表。"""

    __tablename__ = "raw_payload"
    __table_args__ = (
        Index("ix_payload_channel_run", "channel_id", "run_id"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid_str)
    channel_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("device_channel.id", ondelete="CASCADE"), nullable=False
    )
    run_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("sync_run.id", ondelete="CASCADE"), nullable=False
    )
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
    payload_hash: Mapped[str] = mapped_column(String(64), nullable=False)
    payload_size: Mapped[int] = mapped_column(Integer, nullable=False, default=0)
    preview: Mapped[str] = mapped_column(Text, nullable=False, default="")