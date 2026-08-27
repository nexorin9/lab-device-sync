"""仪器通道（DeviceChannel）schema。"""

from __future__ import annotations

from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field, StringConstraints

from backend.app.models.device_channel import ChannelProtocol, ChannelStatus


#: 厂商/型号允许的字符：中文 / 英文 / 数字 / 空格 / 短横线 / 点 / 括号。
_MANUFACTURER_RE = Annotated[
    str, StringConstraints(min_length=1, max_length=64, strip_whitespace=True)
]
_MODEL_RE = Annotated[
    str, StringConstraints(min_length=1, max_length=64, strip_whitespace=True)
]
#: 设备序列号：字母数字加短横线（罗氏 cobas、雅培 Architect 等常见格式）。
_SERIAL_RE = Annotated[
    str,
    StringConstraints(
        min_length=1, max_length=64, strip_whitespace=True, pattern=r"^[A-Za-z0-9\-_.]+$"
    ),
]
#: 端点：file://、tcp://host:port、serial:///dev/ttyUSB0 等。
_ENDPOINT_RE = Annotated[
    str, StringConstraints(min_length=1, max_length=256, strip_whitespace=True)
]
#: 时区：IANA 名（如 ``Asia/Shanghai``）。
_TIMEZONE_RE = Annotated[
    str, StringConstraints(min_length=1, max_length=64, strip_whitespace=True)
]


class DeviceChannelCreate(BaseModel):
    """POST /channels 入参。"""

    model_config = ConfigDict(extra="forbid")

    manufacturer: _MANUFACTURER_RE
    model: _MODEL_RE
    device_serial: _SERIAL_RE
    protocol: ChannelProtocol
    endpoint: _ENDPOINT_RE = Field(default="file://", description="默认 file:// 替身路径")
    timezone: _TIMEZONE_RE = Field(default="Asia/Shanghai")


class DeviceChannelUpdate(BaseModel):
    """PATCH /channels/{id} 入参：仅允许修改可调字段，serial 不可改。

    改 ``endpoint`` / ``timezone`` 通常需要先把通道 ``reset_to_pending`` 再探活。
    """

    model_config = ConfigDict(extra="forbid")

    endpoint: _ENDPOINT_RE | None = None
    timezone: _TIMEZONE_RE | None = None
    status: ChannelStatus | None = Field(
        default=None, description="显式迁移目标；非法迁移由 service 层返回 422"
    )


class DeviceChannelOut(BaseModel):
    """GET /channels 出参。"""

    model_config = ConfigDict(from_attributes=True, use_enum_values=True)

    id: str
    manufacturer: str
    model: str
    device_serial: str
    protocol: ChannelProtocol | str
    endpoint: str
    status: ChannelStatus | str
    last_synced_at: datetime | None = None
    probe_backoff_seconds: int = 60
    timezone: str = "Asia/Shanghai"
    created_at: datetime
    updated_at: datetime
