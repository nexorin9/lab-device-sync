"""仪器通道（DeviceChannel）模型。

对应参考仓 `user_connection.py`：把"用户 OAuth 连接"改写为"LIS 仪器通道"。
唯一索引 `(manufacturer, model, device_serial)` 保证同一台仪器不重复登记。
"""

from __future__ import annotations

import enum
import uuid
from datetime import datetime, timezone

from sqlalchemy import DateTime, Index, String, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column

from backend.app.database import Base


class ChannelProtocol(str, enum.Enum):
    ASTM = "astm"
    HL7_ORM = "hl7_orm"
    HL7_ORU = "hl7_oru"
    SERIAL = "serial"


class ChannelStatus(str, enum.Enum):
    PENDING = "pending"
    ACTIVE = "active"
    DISCONNECTED = "disconnected"
    ERROR = "error"


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _uuid_str() -> str:
    return str(uuid.uuid4())


class DeviceChannel(Base):
    """仪器通道表。"""

    # 状态机标记 —— 与 :mod:`backend.app.services.state_machine` 对齐
    _state_kind = "DeviceChannel"

    __tablename__ = "device_channel"
    __table_args__ = (
        UniqueConstraint(
            "manufacturer", "model", "device_serial", name="uq_channel_serial_triple"
        ),
        Index("ix_channel_status", "status"),
        Index("ix_channel_manufacturer", "manufacturer"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=_uuid_str)
    device_serial: Mapped[str] = mapped_column(String(64), nullable=False)
    manufacturer: Mapped[str] = mapped_column(String(64), nullable=False)
    model: Mapped[str] = mapped_column(String(64), nullable=False)
    protocol: Mapped[str] = mapped_column(String(16), nullable=False)
    endpoint: Mapped[str] = mapped_column(String(256), nullable=False, default="")
    status: Mapped[str] = mapped_column(String(16), nullable=False, default=ChannelStatus.PENDING.value)
    last_synced_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    probe_backoff_seconds: Mapped[int] = mapped_column(default=60, nullable=False)
    timezone: Mapped[str] = mapped_column(String(64), nullable=False, default="Asia/Shanghai")
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=_utcnow, nullable=False)
    updated_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), default=_utcnow, onupdate=_utcnow, nullable=False
    )