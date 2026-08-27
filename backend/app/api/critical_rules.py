"""危急值规则（CriticalRule）REST API。

路径前缀 ``/api/v1/critical-rules``，由 :mod:`backend.app.main` 一次性挂载。

设计要点（对应 spec.md「## 参考地基」中『阈值规则匹配』路径）：

- **CRUD**：POST /critical-rules 创建 / GET /critical-rules 列表（可选按
  channel_id 过滤；``channel_id=null`` 表示查全局规则）/ GET /critical-rules/{id} /
  PATCH /critical-rules/{id}（enabled / priority / note 切换）/ DELETE
- **优先级**：通道特定规则 > 全局规则（T24 critical_engine 按此顺序匹配）

异常映射：

- CriticalRule 不存在 → 404 ``NOT_FOUND``
- channel_id 引用不存在的通道 → 422 ``CHANNEL_NOT_FOUND``
- 非法 enum（operator / severity）→ FastAPI 422 校验
"""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from backend.app.database import get_session
from backend.app.repositories.critical_rule_repo import CriticalRuleRepository
from backend.app.repositories.device_channel_repo import DeviceChannelRepository
from backend.app.schemas.common import ErrorResponse
from backend.app.schemas.critical_rule import (
    CriticalRuleCreate,
    CriticalRuleOut,
    CriticalRuleUpdate,
)

router = APIRouter(prefix="/critical-rules", tags=["critical-rules"])
logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# 依赖注入
# ---------------------------------------------------------------------------

_SessionDep = Annotated[Session, Depends(get_session)]


def _repo() -> CriticalRuleRepository:
    return CriticalRuleRepository()


def _channel_repo() -> DeviceChannelRepository:
    return DeviceChannelRepository()


def _rule_or_404(db: Session, rule_id: str):
    rule = _repo().get(db, rule_id)
    if rule is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "NOT_FOUND", "message": f"critical_rule {rule_id} 不存在"},
        )
    return rule


def _coerce_enum(value: object) -> str:
    """Pydantic 把 enum 拆成值或保留 enum，统一取底层字符串。"""

    if value is None:
        return ""
    return value.value if hasattr(value, "value") else str(value)


# ---------------------------------------------------------------------------
# CRUD
# ---------------------------------------------------------------------------


@router.post(
    "",
    response_model=CriticalRuleOut,
    status_code=status.HTTP_201_CREATED,
    summary="登记一条危急值规则（channel_id 空=全局规则）",
    responses={
        422: {"model": ErrorResponse, "description": "channel_id 引用不存在的通道"},
    },
)
def create_rule(payload: CriticalRuleCreate, db: _SessionDep) -> CriticalRuleOut:
    channel_id = payload.channel_id
    if channel_id is not None:
        # 通道必须存在 —— 防止创建指向不存在通道的悬挂规则
        ch = _channel_repo().get(db, channel_id)
        if ch is None:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail={
                    "code": "CHANNEL_NOT_FOUND",
                    "message": f"channel {channel_id} 不存在，无法创建通道特定规则",
                },
            )

    rule = _repo().create(
        db,
        test_code=payload.test_code,
        operator=_coerce_enum(payload.operator) or payload.operator,
        threshold=payload.threshold,
        severity=_coerce_enum(payload.severity) or payload.severity,
        channel_id=channel_id,
        enabled=payload.enabled,
        priority=payload.priority,
        note=payload.note,
    )
    logger.info(
        "critical_rule.create id=%s channel_id=%s test_code=%s operator=%s threshold=%s severity=%s",
        rule.id,
        rule.channel_id,
        rule.test_code,
        rule.operator,
        rule.threshold,
        rule.severity,
    )
    return CriticalRuleOut.model_validate(rule)


@router.get(
    "",
    response_model=list[CriticalRuleOut],
    summary="列出危急值规则（可选 channel_id 过滤；空字符串=仅全局）",
)
def list_rules(
    db: _SessionDep,
    channel_id: Annotated[
        str | None,
        Query(
            description="按 channel_id 过滤；'__global__' 查全局规则（channel_id IS NULL）；不传则全部",
        ),
    ] = None,
) -> list[CriticalRuleOut]:
    repo = _repo()
    if channel_id == "__global__":
        rows = repo.list_global(db)
    elif channel_id is not None:
        rows = repo.list_by_channel(db, channel_id)
    else:
        rows = repo.list_all(db)
    return [CriticalRuleOut.model_validate(r) for r in rows]


@router.get(
    "/{rule_id}",
    response_model=CriticalRuleOut,
    summary="按主键获取单条危急值规则",
    responses={404: {"model": ErrorResponse, "description": "rule 不存在"}},
)
def get_rule(rule_id: str, db: _SessionDep) -> CriticalRuleOut:
    rule = _rule_or_404(db, rule_id)
    return CriticalRuleOut.model_validate(rule)


@router.patch(
    "/{rule_id}",
    response_model=CriticalRuleOut,
    summary="修改危急值规则（enabled / priority / note / severity 切换；threshold 不可改）",
    responses={404: {"model": ErrorResponse, "description": "rule 不存在"}},
)
def update_rule(
    rule_id: str,
    payload: CriticalRuleUpdate,
    db: _SessionDep,
) -> CriticalRuleOut:
    repo = _repo()
    _rule_or_404(db, rule_id)
    fields = payload.model_dump(exclude_unset=True)
    # severity 显式从 enum 拆值
    if "severity" in fields and fields["severity"] is not None:
        fields["severity"] = _coerce_enum(fields["severity"]) or fields["severity"]
    if not fields:
        rule = repo.get(db, rule_id)
    else:
        rule = repo.update_fields(db, rule_id, **fields)
    if rule is None:  # pragma: no cover - _rule_or_404 已守住
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "NOT_FOUND", "message": f"critical_rule {rule_id} 不存在"},
        )
    logger.info("critical_rule.update id=%s fields=%s", rule_id, ",".join(sorted(fields.keys())))
    return CriticalRuleOut.model_validate(rule)


@router.delete(
    "/{rule_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="删除危急值规则（物理删除）",
    responses={404: {"model": ErrorResponse, "description": "rule 不存在"}},
)
def delete_rule(rule_id: str, db: _SessionDep) -> None:
    ok = _repo().delete(db, rule_id)
    if not ok:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "NOT_FOUND", "message": f"critical_rule {rule_id} 不存在"},
        )


__all__ = ["router"]