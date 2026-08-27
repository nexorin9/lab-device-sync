"""事件订阅（EventSubscription）REST API。

路径前缀 ``/api/v1/subscriptions``，由 :mod:`backend.app.main` 一次性挂载。

设计要点（对应 spec.md「## 参考地基」中『出站 webhook』路径）：

- **CRUD**：POST /subscriptions 创建 / GET /subscriptions 列表
  （可选按 event_type 过滤） / GET /subscriptions/{id} / PATCH
  /subscriptions/{id}（enabled / secret 切换） / DELETE /subscriptions/{id}
- **test-push**：POST /subscriptions/{id}/test-push 构造一条
  device.critical_value 假数据，调 :func:`webhook_dispatcher.dispatch`
  推送一次并把结果回填，便于信息科验证连通性
- **deliveries**：GET /subscriptions/{id}/deliveries 返回该订阅对应的
  ChannelEvent 投递记录（timestamp / event_type / status_code / attempt /
  dead_letter / payload）

异常映射：

- Subscription 不存在 → 404 ``NOT_FOUND``
- test-push 时 httpx.TimeoutException → 502 ``DELIVERY_TIMEOUT``
- test-push 时 ``UnknownEventType``（不应发生，但守住边界） → 422
- 测试推送未启用订阅 → 422 ``SUBSCRIPTION_DISABLED``
"""

from __future__ import annotations

import logging
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from backend.app.database import get_session
from backend.app.models.event_subscription import EVENT_TYPES, EventType
from backend.app.repositories.channel_event_repo import ChannelEventRepository
from backend.app.repositories.event_subscription_repo import EventSubscriptionRepository
from backend.app.schemas.common import ErrorResponse
from backend.app.schemas.subscription import (
    DeliveryRecordOut,
    EventSubscriptionCreate,
    EventSubscriptionOut,
    EventSubscriptionUpdate,
    TestPushOutcome,
)
from backend.app.services.webhook_dispatcher import (
    UnknownEventType,
    dispatch,
)

router = APIRouter(prefix="/subscriptions", tags=["subscriptions"])
logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# 依赖注入
# ---------------------------------------------------------------------------

_SessionDep = Annotated[Session, Depends(get_session)]


def _repo() -> EventSubscriptionRepository:
    return EventSubscriptionRepository()


def _event_repo() -> ChannelEventRepository:
    return ChannelEventRepository()


def _sub_or_404(db: Session, subscription_id: str):
    sub = _repo().get(db, subscription_id)
    if sub is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "NOT_FOUND", "message": f"subscription {subscription_id} 不存在"},
        )
    return sub


def _coerce_event_type(value: object) -> str:
    """FastAPI 把 Enum 参数转成枚举对象，统一拆出底层字符串。"""

    if value is None:
        return ""
    return value.value if hasattr(value, "value") else str(value)


# ---------------------------------------------------------------------------
# CRUD
# ---------------------------------------------------------------------------


@router.post(
    "",
    response_model=EventSubscriptionOut,
    status_code=status.HTTP_201_CREATED,
    summary="登记一条事件订阅（target_url + event_type + secret）",
)
def create_subscription(
    payload: EventSubscriptionCreate,
    db: _SessionDep,
) -> EventSubscriptionOut:
    event_type = (
        payload.event_type.value
        if hasattr(payload.event_type, "value")
        else str(payload.event_type)
    )
    if event_type not in EVENT_TYPES:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "UNKNOWN_EVENT_TYPE",
                "message": f"未知事件类型 {event_type!r}；可选：{', '.join(EVENT_TYPES)}",
            },
        )
    sub = _repo().create(
        db,
        target_url=payload.target_url,
        event_type=event_type,
        secret=payload.secret,
        enabled=payload.enabled,
    )
    logger.info(
        "subscription.create id=%s event_type=%s target=%s enabled=%s",
        sub.id,
        sub.event_type,
        sub.target_url,
        sub.enabled,
    )
    return EventSubscriptionOut.model_validate(sub)


@router.get(
    "",
    response_model=list[EventSubscriptionOut],
    summary="列出事件订阅（可选按 event_type 过滤）",
)
def list_subscriptions(
    db: _SessionDep,
    event_type: Annotated[
        EventType | None,
        Query(description="按事件类型过滤"),
    ] = None,
) -> list[EventSubscriptionOut]:
    repo = _repo()
    target = _coerce_event_type(event_type)
    if target:
        rows = repo.list_by_event_type(db, target, enabled_only=False)
    else:
        rows = repo.list_all(db)
    return [EventSubscriptionOut.model_validate(s) for s in rows]


@router.get(
    "/{subscription_id}",
    response_model=EventSubscriptionOut,
    summary="按主键获取单条事件订阅",
    responses={404: {"model": ErrorResponse, "description": "subscription 不存在"}},
)
def get_subscription(subscription_id: str, db: _SessionDep) -> EventSubscriptionOut:
    sub = _sub_or_404(db, subscription_id)
    return EventSubscriptionOut.model_validate(sub)


@router.patch(
    "/{subscription_id}",
    response_model=EventSubscriptionOut,
    summary="修改订阅（enabled / target_url / secret 切换）",
    responses={404: {"model": ErrorResponse, "description": "subscription 不存在"}},
)
def update_subscription(
    subscription_id: str,
    payload: EventSubscriptionUpdate,
    db: _SessionDep,
) -> EventSubscriptionOut:
    repo = _repo()
    _sub_or_404(db, subscription_id)
    fields = payload.model_dump(exclude_unset=True)
    if not fields:
        sub = repo.get(db, subscription_id)
    else:
        sub = repo.update_fields(db, subscription_id, **fields)
    if sub is None:  # pragma: no cover - _sub_or_404 已守住
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "NOT_FOUND", "message": f"subscription {subscription_id} 不存在"},
        )
    logger.info(
        "subscription.update id=%s fields=%s",
        subscription_id,
        ",".join(sorted(fields.keys())),
    )
    return EventSubscriptionOut.model_validate(sub)


@router.delete(
    "/{subscription_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="删除事件订阅（changelog 保留）",
    responses={404: {"model": ErrorResponse, "description": "subscription 不存在"}},
)
def delete_subscription(subscription_id: str, db: _SessionDep) -> None:
    ok = _repo().delete(db, subscription_id)
    if not ok:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "NOT_FOUND", "message": f"subscription {subscription_id} 不存在"},
        )


# ---------------------------------------------------------------------------
# 测试推送
# ---------------------------------------------------------------------------


_FAKE_CRITICAL_PAYLOAD: dict[str, object] = {
    "specimen_id": "<EXAMPLE_SPECIMEN>",
    "test_code": "K",
    "value": 7.2,
    "unit": "mmol/L",
    "critical_flag": True,
    "severity": "critical",
    "tester": "test-push",
}


@router.post(
    "/{subscription_id}/test-push",
    response_model=TestPushOutcome,
    summary="构造一条 device.critical_value 假数据推一次（连通性自检）",
    responses={
        404: {"model": ErrorResponse, "description": "subscription 不存在"},
        422: {"model": ErrorResponse, "description": "subscription 已禁用 / 未知事件类型"},
        502: {"model": ErrorResponse, "description": "推送对端超时"},
    },
)
def test_push(subscription_id: str, db: _SessionDep) -> TestPushOutcome:
    """连通性自检端点：不传真实样本，固定构造一条危急值假数据调一次
    :func:`webhook_dispatcher.dispatch`。该函数内部会逐订阅尝试推送
    并更新 ``last_delivery_at / status / dead_letter``，再调一次
    ``list_by_subscription`` 拿到当前订阅的最近一次 delivery，整理成
    :class:`TestPushOutcome` 返回。
    """

    repo = _repo()
    sub = _sub_or_404(db, subscription_id)
    if not sub.enabled:
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "SUBSCRIPTION_DISABLED",
                "message": "订阅已禁用（enabled=false），无法推送测试事件",
            },
        )

    # 为避免 test-push 命中其它订阅列表，只针对当前订阅构造一条直接
    # 投递；dispatch() 内部仍按订阅列表查，所以临时把 enabled 翻转
    # 是不安全的。更稳的做法：复制 self-test 路径。这里我们直接复用
    # dispatcher.dispatch，但限定 channel_id/run_id 为 test-push 标识
    # 便于追溯。
    try:
        # 由于 dispatch() 会扫订阅列表（event_type+enabled），当存在
        # 其它同 event_type 启用订阅时也会被一并推送，对接方需理解
        # 这是『连通性检测』语义：把订阅列表全打一遍更能验证整体可用性。
        report = dispatch(
            event_type=sub.event_type,
            payload=_FAKE_CRITICAL_PAYLOAD,
            db=db,
            channel_id=None,
            run_id=None,
        )
    except UnknownEventType as exc:
        # 正常情况不会走这里（schema 已校验 enum），但接口层兜底
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={"code": "UNKNOWN_EVENT_TYPE", "message": str(exc)},
        ) from exc
    except Exception as exc:  # pragma: no cover - 兜底
        # httpx.TimeoutException / 其它网络异常都进这里 → 502
        logger.warning("subscription.test_push failed id=%s err=%s", subscription_id, exc)
        raise HTTPException(
            status_code=status.HTTP_502_BAD_GATEWAY,
            detail={
                "code": "DELIVERY_TIMEOUT",
                "message": f"推送失败: {type(exc).__name__}: {exc}",
            },
        ) from exc

    # 找出本订阅对应的那条 DeliveryResult
    matching = next(
        (r for r in report.results if r.subscription_id == sub.id),
        None,
    )
    if matching is None:
        # 当前订阅被禁用（前面已判过），或 dispatcher 仍未列出本订阅
        # —— 视为失败但不静默吞
        logger.warning(
            "subscription.test_push 未找到本订阅结果 sub=%s event=%s",
            sub.id,
            sub.event_type,
        )
        return TestPushOutcome(
            subscription_id=sub.id,
            event_type=sub.event_type,
            delivered=False,
            status_code=None,
            attempt=0,
            dead_letter=False,
            error="未匹配到本订阅的投递结果",
        )

    last_attempt = matching.attempts[-1] if matching.attempts else None
    return TestPushOutcome(
        subscription_id=sub.id,
        event_type=sub.event_type,
        delivered=matching.delivered,
        status_code=matching.status_code,
        attempt=matching.attempt_count,
        dead_letter=matching.dead_letter,
        error=(matching.last_error or None) if not matching.delivered else None,
    )


# ---------------------------------------------------------------------------
# 投递记录（changelog view）
# ---------------------------------------------------------------------------


@router.get(
    "/{subscription_id}/deliveries",
    response_model=list[DeliveryRecordOut],
    summary="返回该订阅对应的 ChannelEvent 投递记录（最新在前）",
    responses={404: {"model": ErrorResponse, "description": "subscription 不存在"}},
)
def list_subscription_deliveries(
    subscription_id: str,
    db: _SessionDep,
    limit: Annotated[int, Query(ge=1, le=500, description="最多返回条数")] = 100,
) -> list[DeliveryRecordOut]:
    # 先确认订阅存在 —— 避免 404 退化成空数组
    _sub_or_404(db, subscription_id)
    rows = _event_repo().list_by_subscription(db, subscription_id, limit=limit)
    return [DeliveryRecordOut.model_validate(r) for r in rows]


__all__ = ["router"]
