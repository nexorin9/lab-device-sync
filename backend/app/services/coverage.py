"""覆盖率聚合 service（仪表板三宫格）。

对应参考仓 `get_connections_coverage`：把"用户连接覆盖率"改写为
"LIS 仪器通道覆盖率"。聚合 SQL 走 `DeviceChannel` 表，按 status 拆分
三宫格 + 按 manufacturer 聚合 + 24h 内 `last_synced_at` 计数。

设计要点：
- 单函数单事务：仪表板每次刷新只读不写；不持有 session。
- 全程依赖传入的 :class:`sqlalchemy.orm.Session`，便于单测注入。
- 输出 dataclass，方便上层 Pydantic schema 直接 ``model_validate``。
- 不读非通道表（`SyncRun` / `LisTestResult` 等），保证聚合查询稳定且廉价。
"""

from __future__ import annotations

from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import TYPE_CHECKING

from sqlalchemy import func, select

from backend.app.models.device_channel import ChannelStatus, DeviceChannel

if TYPE_CHECKING:
    from sqlalchemy.orm import Session


#: 24 小时窗口（仪表板"近 24h 已同步"徽章用）。
RECENTLY_SYNCED_WINDOW: timedelta = timedelta(hours=24)


@dataclass(frozen=True)
class ManufacturerBucket:
    """按厂商聚合的单条记录。"""

    manufacturer: str
    count: int


@dataclass(frozen=True)
class CoverageSummary:
    """仪表板三宫格聚合结果。

    三宫格语义：
    - total_active：当前处于 ``active`` 状态的仪器通道数（健康）。
    - total_error：当前处于 ``error`` 状态的通道数（需人工介入）。
    - total_disconnected：当前处于 ``disconnected`` 状态的通道数（断线待重连）。
    - by_manufacturer：按 ``manufacturer`` 维度聚合的通道数（降序）。
    - recently_synced_24h：近 24 小时内 ``last_synced_at`` 非空的通道数。
    - total_channels：所有通道数（按 status 分组之和）。
    - generated_at：聚合时间戳（UTC，便于前端展示与缓存键）。
    """

    total_active: int = 0
    total_error: int = 0
    total_disconnected: int = 0
    total_pending: int = 0
    total_channels: int = 0
    recently_synced_24h: int = 0
    by_manufacturer: list[ManufacturerBucket] = field(default_factory=list)
    generated_at: datetime = field(default_factory=lambda: datetime.now(timezone.utc))


def get_coverage(db: "Session") -> CoverageSummary:
    """聚合通道覆盖率，返回 :class:`CoverageSummary`。

    约定：
    - 不抛异常：空库返回全 0 的 dataclass，仪表板可正常渲染。
    - 仅依赖 ``DeviceChannel`` 单表；status 之外的字段（如 ``last_synced_at``）
      仅参与 ``recently_synced_24h`` 计算。
    - 时间窗口锚定 UTC；调用方保证时钟单调。
    """

    # --- 三宫格：按 status 分组计数 --------------------------------------
    status_rows = db.execute(
        select(DeviceChannel.status, func.count(DeviceChannel.id)).group_by(
            DeviceChannel.status
        )
    ).all()
    counts_by_status: dict[str, int] = {status: 0 for status in (s.value for s in ChannelStatus)}
    for status_value, cnt in status_rows:
        counts_by_status[status_value] = cnt

    total_active = counts_by_status[ChannelStatus.ACTIVE.value]
    total_error = counts_by_status[ChannelStatus.ERROR.value]
    total_disconnected = counts_by_status[ChannelStatus.DISCONNECTED.value]
    total_pending = counts_by_status[ChannelStatus.PENDING.value]
    total_channels = sum(counts_by_status.values())

    # --- by_manufacturer：按厂商聚合（降序） ------------------------------
    manufacturer_rows = db.execute(
        select(DeviceChannel.manufacturer, func.count(DeviceChannel.id))
        .group_by(DeviceChannel.manufacturer)
        .order_by(func.count(DeviceChannel.id).desc(), DeviceChannel.manufacturer.asc())
    ).all()
    by_manufacturer = [
        ManufacturerBucket(manufacturer=name, count=cnt)
        for name, cnt in manufacturer_rows
    ]

    # --- 最近 24h 已同步 --------------------------------------------------
    cutoff = datetime.now(timezone.utc) - RECENTLY_SYNCED_WINDOW
    recently_synced_24h = db.execute(
        select(func.count(DeviceChannel.id)).where(
            DeviceChannel.last_synced_at.is_not(None),
            DeviceChannel.last_synced_at >= cutoff,
        )
    ).scalar_one()

    return CoverageSummary(
        total_active=total_active,
        total_error=total_error,
        total_disconnected=total_disconnected,
        total_pending=total_pending,
        total_channels=total_channels,
        recently_synced_24h=int(recently_synced_24h or 0),
        by_manufacturer=by_manufacturer,
        generated_at=datetime.now(timezone.utc),
    )