"""仪表板（Dashboard）schema —— 覆盖率聚合 + 规则概览。"""

from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class CoverageByManufacturer(BaseModel):
    """按厂商聚合的桶。"""

    model_config = ConfigDict(from_attributes=True)

    manufacturer: str
    count: int = Field(..., ge=0)


class DashboardCoverage(BaseModel):
    """GET /dashboard/coverage 出参。

    三宫格语义：
    - total_active：当前在用通道数。
    - total_error：当前异常通道数（需人工介入）。
    - total_disconnected：当前断线通道数（待重连）。

    ``from_attributes=True`` 允许直接 ``model_validate(coverage_service.CoverageSummary)``
    把 dataclass 转换为 schema。
    """

    model_config = ConfigDict(from_attributes=True)

    total_active: int = Field(..., ge=0)
    total_error: int = Field(..., ge=0)
    total_disconnected: int = Field(..., ge=0)
    total_pending: int = Field(..., ge=0)
    total_channels: int = Field(..., ge=0)
    recently_synced_24h: int = Field(..., ge=0)
    by_manufacturer: list[CoverageByManufacturer] = Field(default_factory=list)
    generated_at: datetime


class RulesSummary(BaseModel):
    """GET /dashboard/rules-summary 出参：按通道 / 全局聚合规则数量。"""

    global_rules: int = Field(..., ge=0)
    per_channel: dict[str, int] = Field(
        default_factory=dict, description="{channel_id: 规则数}"
    )
    total: int = Field(..., ge=0)
