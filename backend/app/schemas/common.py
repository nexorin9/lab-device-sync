"""通用 schema —— 错误响应 / 分页 / 健康检查。"""

from __future__ import annotations

from datetime import datetime
from typing import Any

from pydantic import BaseModel, ConfigDict, Field


class ErrorResponse(BaseModel):
    """统一错误响应。

    :param code: 机器可读错误码（如 ``INVALID_TRANSITION`` / ``NOT_FOUND``）。
    :param message: 人类可读的错误说明。
    :param detail: 可选附加上下文（如字段级校验错误列表）。
    """

    code: str = Field(..., min_length=1, max_length=64)
    message: str = Field(..., min_length=1)
    detail: dict[str, Any] | None = None


class ValidationErrorResponse(BaseModel):
    """422 校验失败响应：FastAPI RequestValidationError 透传。"""

    code: str = Field(default="VALIDATION_ERROR")
    message: str = Field(default="请求参数校验失败")
    detail: list[dict[str, Any]] = Field(default_factory=list)


class Pagination(BaseModel):
    """分页参数 + 总数（仅出参，不参与入参校验）。"""

    model_config = ConfigDict(from_attributes=True)

    limit: int = Field(..., ge=1, le=500)
    offset: int = Field(..., ge=0)
    total: int = Field(..., ge=0)


class PaginatedRuns(BaseModel):
    """``GET /runs`` 出参包装：items + 总数 + 分页元数据。"""

    model_config = ConfigDict(from_attributes=True)

    items: list[Any] = Field(default_factory=list, description="当前页 run 列表")
    total: int = Field(..., ge=0, description="满足过滤条件的总数")
    limit: int = Field(..., ge=1, le=500)
    offset: int = Field(..., ge=0)


class HealthzResponse(BaseModel):
    """/healthz 探活响应。

    ``scheduler_running`` 与 ``db_ok`` 任一为 ``False`` 时 ``status`` 为 ``degraded``。
    """

    status: str = Field(..., description="ok | degraded")
    db_ok: bool
    scheduler_running: bool
    version: str = Field(default="0.1.0")
    server_time: datetime
