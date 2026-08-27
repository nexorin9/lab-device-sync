"""LIS 主库替身表（LisTestResult）。

正式对接时由 LIS 主库提供 schema，本表作为可执行替身 + 单元测试靶。
每条结果保留 `run_id` FK，便于审计与回溯到具体同步 run。
"""

from __future__ import annotations

import uuid
from datetime import datetime, timezone

from sqlalchemy import Boolean, DateTime, Float, ForeignKey, Index, String
from sqlalchemy.orm import Mapped, mapped_column

from backend.app.database import Base


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _uuid_str() -> str:
    return str(uuid.uuid4())


class LisTestResult(Base):
    """LIS 替身表：解析后的每条检验结果。"""

    __tablename__ = "lis_test_result"
    __table_args__ = (
        Index("ix_result_specimen_test", "specimen_id", "test_code"),
        Index("ix_result_run", "run_id"),
        Index("ix_result_critical", "critical_flag"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid_str)
    specimen_id: Mapped[str] = mapped_column(String(64), nullable=False)
    test_code: Mapped[str] = mapped_column(String(64), nullable=False)
    value: Mapped[str] = mapped_column(String(64), nullable=False)
    numeric_value: Mapped[float | None] = mapped_column(Float, nullable=True)
    unit: Mapped[str] = mapped_column(String(32), nullable=False, default="")
    critical_flag: Mapped[bool] = mapped_column(Boolean, default=False, nullable=False)
    severity: Mapped[str] = mapped_column(String(16), nullable=False, default="")
    run_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("sync_run.id", ondelete="CASCADE"), nullable=False
    )
    channel_id: Mapped[str] = mapped_column(
        String(36), ForeignKey("device_channel.id", ondelete="CASCADE"), nullable=False
    )
    received_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)