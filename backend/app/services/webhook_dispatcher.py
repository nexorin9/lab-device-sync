"""事件订阅推送（webhook_dispatcher）。

把「危急值 / 通道接通 / 通道断开 / 同步失败」四类事件按订阅推到护士站、
HIS 工作站或院内消息网关。对应参考实现里「注册事件类型 + 订阅 URL +
签名推送」这套出站 webhook 主路径的仪器化改写：

- :func:`register_event_types` —— 启动时把四类事件登记到内置注册表
  （幂等，等价于参考实现在 FastAPI lifespan 里同步事件类型的动作）；
- :func:`dispatch` —— 查订阅 → ``httpx`` POST → HMAC-SHA256 签名头 →
  失败按 1s / 4s / 16s 退避重试 → 仍失败写死信 ``ChannelEvent``；
- :func:`sign_payload` —— 接收方按同一算法复算即可验签，避免伪造危急值。

投递语义（护士站接入方需要知道的部分）：

- ``2xx``：投递成功，停止重试；
- ``408`` / ``429`` / ``5xx`` / 连接超时 / 网络错误：可重试，走退避；
- 其余 ``4xx``：判定为订阅方配置错误（URL 写错、鉴权失败），**不重试**，
  直接进死信，避免把护士站打爆；
- 三次尝试仍未成功 → ``EventSubscription.last_dead_letter`` 记录原因，
  ``ChannelEvent.dead_letter=True`` 落 changelog 供信息科复盘。

每次 dispatch 对每条订阅只追加**一行** ``ChannelEvent``：``attempt`` 记录
实际尝试次数，逐次尝试的状态码与错误写在 ``payload.attempts`` 里，
既能复盘重试过程，又不会让 changelog 被重试刷屏。
"""

from __future__ import annotations

import hashlib
import hmac
import json
import logging
import os
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timezone

import httpx
from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.models.channel_event import ChannelEvent
from backend.app.models.event_subscription import EVENT_TYPES, EventSubscription, EventType

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 常量与配置
# ---------------------------------------------------------------------------

#: 签名头；接收方用 ``sign_payload(secret, body)`` 复算比对
SIGNATURE_HEADER = "X-LDS-Signature"
#: 签名算法前缀，头值形如 ``hmac-sha256=<hex>``
SIGNATURE_SCHEME = "hmac-sha256"
#: 事件类型头，便于接收方不解包 body 就能路由
EVENT_TYPE_HEADER = "X-LDS-Event-Type"
#: 投递 ID 头，接收方据此幂等去重（同一 delivery_id 重试多次只处理一次）
DELIVERY_ID_HEADER = "X-LDS-Delivery-Id"
#: 发送时间戳头（unix 秒）
TIMESTAMP_HEADER = "X-LDS-Timestamp"

#: 退避序列：第 1 次失败等 1s，第 2 次等 4s，第 3 次等 16s 后放弃
RETRY_BACKOFF_SECONDS: tuple[float, ...] = (1.0, 4.0, 16.0)
#: 最大尝试次数（首发 + 重试）
MAX_ATTEMPTS = 3
#: 单次请求超时（秒），可用 WEBHOOK_TIMEOUT 覆盖
DEFAULT_TIMEOUT = float(os.getenv("WEBHOOK_TIMEOUT", "10"))

#: 可重试的 4xx：请求超时与限流，属于对端临时状态
_RETRYABLE_4XX = frozenset({408, 429})
#: changelog payload 截断长度，避免超长报文撑爆 changelog
_PAYLOAD_MAX_CHARS = 8000

#: 事件类型 → 中文标签（仪表板与投递记录展示用）
EVENT_TYPE_LABELS: dict[str, str] = {
    EventType.DEVICE_CRITICAL_VALUE.value: "危急值上报",
    EventType.DEVICE_CONNECTED.value: "通道接通",
    EventType.DEVICE_DISCONNECTED.value: "通道断开",
    EventType.DEVICE_SYNC_FAILED.value: "同步失败",
}


class UnknownEventType(ValueError):
    """事件类型不在四类注册事件内。"""


class WebhookDispatchError(RuntimeError):
    """推送层异常（订阅查询、changelog 落库等非投递失败的问题）。"""


# ---------------------------------------------------------------------------
# 事件类型注册表（等价参考实现的启动期事件类型同步）
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class EventTypeSpec:
    """一类可订阅事件的说明。"""

    name: str
    label: str
    description: str


_EVENT_TYPE_SPECS: tuple[EventTypeSpec, ...] = (
    EventTypeSpec(
        name=EventType.DEVICE_CRITICAL_VALUE.value,
        label=EVENT_TYPE_LABELS[EventType.DEVICE_CRITICAL_VALUE.value],
        description="仪器结果命中危急值规则，需护士站/临床立即知晓并回读确认。",
    ),
    EventTypeSpec(
        name=EventType.DEVICE_CONNECTED.value,
        label=EVENT_TYPE_LABELS[EventType.DEVICE_CONNECTED.value],
        description="通道握手成功，状态迁移为在用（active）。",
    ),
    EventTypeSpec(
        name=EventType.DEVICE_DISCONNECTED.value,
        label=EVENT_TYPE_LABELS[EventType.DEVICE_DISCONNECTED.value],
        description="通道心跳超时或对端断开，状态迁移为断开（disconnected）。",
    ),
    EventTypeSpec(
        name=EventType.DEVICE_SYNC_FAILED.value,
        label=EVENT_TYPE_LABELS[EventType.DEVICE_SYNC_FAILED.value],
        description="一次同步 run 收为 failed，需信息科排错或重试。",
    ),
)

#: 已注册事件类型（进程内单例，register_event_types 幂等填充）
_REGISTRY: dict[str, EventTypeSpec] = {}


def register_event_types() -> tuple[EventTypeSpec, ...]:
    """登记四类可订阅事件；幂等，重复调用不会重复注册。

    FastAPI lifespan 启动时调用一次（见 T14 ``/dashboard/init-db``），
    让 ``/subscriptions`` 的 ``event_type`` 校验与仪表板下拉框有统一来源。
    """

    for spec in _EVENT_TYPE_SPECS:
        _REGISTRY[spec.name] = spec
    logger.info("register_event_types: %d 类事件已注册", len(_REGISTRY))
    return tuple(_REGISTRY.values())


def list_event_types() -> tuple[EventTypeSpec, ...]:
    """返回已注册事件类型；未注册时先自动注册（避免顺序耦合）。"""

    if not _REGISTRY:
        register_event_types()
    return tuple(_REGISTRY.values())


def get_event_type_label(event_type: str) -> str:
    """事件类型 → 中文标签；未知类型原样返回，便于前端兜底展示。"""

    return EVENT_TYPE_LABELS.get(event_type, event_type)


# ---------------------------------------------------------------------------
# 签名
# ---------------------------------------------------------------------------


def sign_payload(secret: str, body: bytes | str) -> str:
    """对报文体做 HMAC-SHA256 签名，返回小写 hex。

    ``body`` 必须是**实际发送的字节**：先序列化、再签名、再发送同一份字节，
    否则接收方复算会因键序或空白差异对不上。
    """

    raw = body.encode("utf-8") if isinstance(body, str) else body
    return hmac.new(secret.encode("utf-8"), raw, hashlib.sha256).hexdigest()


def signature_header_value(secret: str, body: bytes | str) -> str:
    """构造 ``X-LDS-Signature`` 头值：``hmac-sha256=<hex>``。"""

    return f"{SIGNATURE_SCHEME}={sign_payload(secret, body)}"


def verify_signature(secret: str, body: bytes | str, header_value: str) -> bool:
    """接收方验签工具：定时比较，避免时序侧信道。"""

    expected = signature_header_value(secret, body)
    return hmac.compare_digest(expected, header_value or "")


# ---------------------------------------------------------------------------
# 投递结果数据契约
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class DeliveryAttempt:
    """单次投递尝试的结果。"""

    attempt: int
    status_code: int | None = None
    error: str = ""
    elapsed_ms: int = 0

    @property
    def ok(self) -> bool:
        return self.status_code is not None and 200 <= self.status_code < 300


@dataclass
class DeliveryResult:
    """一条订阅的最终投递结果。"""

    subscription_id: str
    target_url: str
    event_type: str
    delivered: bool = False
    dead_letter: bool = False
    status_code: int | None = None
    last_error: str = ""
    attempts: list[DeliveryAttempt] = field(default_factory=list)

    @property
    def attempt_count(self) -> int:
        return len(self.attempts)


@dataclass
class DispatchReport:
    """一次 dispatch 的汇总，供 API / CLI / 仪表板展示。"""

    event_type: str
    delivery_id: str
    matched: int = 0
    delivered: int = 0
    dead_lettered: int = 0
    results: list[DeliveryResult] = field(default_factory=list)

    @property
    def label(self) -> str:
        return get_event_type_label(self.event_type)


# ---------------------------------------------------------------------------
# 内部工具
# ---------------------------------------------------------------------------


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def _canonical_body(envelope: dict[str, object]) -> bytes:
    """序列化为待签名 / 待发送的同一份字节。"""

    return json.dumps(
        envelope, ensure_ascii=False, separators=(",", ":"), default=str
    ).encode("utf-8")


def _is_retryable(status_code: int) -> bool:
    """5xx 与 408/429 可重试；其余 4xx 视为订阅方配置错误，直接死信。"""

    return status_code >= 500 or status_code in _RETRYABLE_4XX


def _deliver_one(
    client: httpx.Client,
    subscription: EventSubscription,
    body: bytes,
    headers: dict[str, str],
    sleeper,
) -> DeliveryResult:
    """向单条订阅投递，含退避重试；不抛异常，结果全部收进 DeliveryResult。"""

    result = DeliveryResult(
        subscription_id=subscription.id,
        target_url=subscription.target_url,
        event_type=subscription.event_type,
    )
    signed = dict(headers)
    signed[SIGNATURE_HEADER] = signature_header_value(subscription.secret, body)

    for attempt in range(1, MAX_ATTEMPTS + 1):
        started = time.monotonic()
        status_code: int | None = None
        error = ""
        retryable = True
        try:
            response = client.post(subscription.target_url, content=body, headers=signed)
            status_code = response.status_code
            if not (200 <= status_code < 300):
                error = f"HTTP {status_code}"
                retryable = _is_retryable(status_code)
        except httpx.TimeoutException as exc:
            error = f"timeout: {exc!s}" or "timeout"
        except httpx.HTTPError as exc:
            error = f"{type(exc).__name__}: {exc}"
        except Exception as exc:  # pragma: no cover - 兜底，绝不把异常抛给调用方
            error = f"{type(exc).__name__}: {exc}"

        elapsed_ms = int((time.monotonic() - started) * 1000)
        result.attempts.append(
            DeliveryAttempt(
                attempt=attempt,
                status_code=status_code,
                error=error[:500],
                elapsed_ms=elapsed_ms,
            )
        )
        result.status_code = status_code

        if not error:
            result.delivered = True
            result.last_error = ""
            return result

        result.last_error = error[:500]

        if not retryable:
            logger.warning(
                "webhook 投递失败且不可重试 sub=%s url=%s %s",
                subscription.id,
                subscription.target_url,
                error,
            )
            break
        if attempt < MAX_ATTEMPTS:
            sleeper(RETRY_BACKOFF_SECONDS[attempt - 1])

    result.dead_letter = True
    return result


def _record_delivery(
    db: Session,
    subscription: EventSubscription,
    result: DeliveryResult,
    envelope: dict[str, object],
    channel_id: str | None,
    run_id: str | None,
) -> None:
    """更新订阅投递状态 + 追加一行 changelog（含逐次尝试明细）。"""

    subscription.last_delivery_at = _utcnow()
    subscription.last_delivery_status = result.status_code
    subscription.last_dead_letter = result.last_error[:1000] if result.dead_letter else None

    changelog_payload = {
        **envelope,
        "target_url": result.target_url,
        "delivered": result.delivered,
        "dead_letter": result.dead_letter,
        "attempts": [
            {
                "attempt": a.attempt,
                "status_code": a.status_code,
                "error": a.error,
                "elapsed_ms": a.elapsed_ms,
            }
            for a in result.attempts
        ],
    }
    body_text = json.dumps(changelog_payload, ensure_ascii=False, default=str)

    db.add(
        ChannelEvent(
            channel_id=channel_id,
            run_id=run_id,
            subscription_id=subscription.id,
            event_type=result.event_type,
            payload=body_text[:_PAYLOAD_MAX_CHARS],
            attempt=result.attempt_count,
            status_code=result.status_code,
            dead_letter=result.dead_letter,
        )
    )


# ---------------------------------------------------------------------------
# 主入口
# ---------------------------------------------------------------------------


def dispatch(
    event_type: str,
    payload: dict[str, object],
    db: Session,
    *,
    channel_id: str | None = None,
    run_id: str | None = None,
    client: httpx.Client | None = None,
    sleeper=time.sleep,
    timeout: float | None = None,
) -> DispatchReport:
    """把一条事件推给所有订阅了该 ``event_type`` 的接收方。

    - ``channel_id`` / ``run_id`` 只用于 changelog 归档，不参与签名；
    - ``client`` 可由调用方注入（测试用 ``httpx.MockTransport``，
      生产可复用连接池）；未传时按 ``timeout`` 现建现关；
    - ``sleeper`` 可注入以便测试不真的睡 1s/4s/16s。

    无匹配订阅时返回 ``matched=0`` 的空报告，不报错——院区尚未接护士站时
    同步流程照常跑，只是没人订阅。
    """

    if event_type not in EVENT_TYPES:
        raise UnknownEventType(
            f"未知事件类型 {event_type!r}；可选：{', '.join(EVENT_TYPES)}"
        )

    subscriptions = list(
        db.scalars(
            select(EventSubscription)
            .where(
                EventSubscription.event_type == event_type,
                EventSubscription.enabled.is_(True),
            )
            .order_by(EventSubscription.created_at)
        )
    )

    delivery_id = str(uuid.uuid4())
    report = DispatchReport(
        event_type=event_type, delivery_id=delivery_id, matched=len(subscriptions)
    )
    if not subscriptions:
        logger.info("dispatch: 事件 %s 无启用订阅，跳过推送", event_type)
        return report

    occurred_at = _utcnow()
    envelope: dict[str, object] = {
        "event_type": event_type,
        "event_label": get_event_type_label(event_type),
        "delivery_id": delivery_id,
        "occurred_at": occurred_at.isoformat(),
        "data": payload,
    }
    body = _canonical_body(envelope)
    base_headers = {
        "Content-Type": "application/json; charset=utf-8",
        EVENT_TYPE_HEADER: event_type,
        DELIVERY_ID_HEADER: delivery_id,
        TIMESTAMP_HEADER: str(int(occurred_at.timestamp())),
    }

    owns_client = client is None
    active = client or httpx.Client(timeout=timeout or DEFAULT_TIMEOUT)
    try:
        for subscription in subscriptions:
            result = _deliver_one(active, subscription, body, base_headers, sleeper)
            _record_delivery(db, subscription, result, envelope, channel_id, run_id)
            report.results.append(result)
            if result.delivered:
                report.delivered += 1
            if result.dead_letter:
                report.dead_lettered += 1
    finally:
        if owns_client:
            active.close()

    try:
        db.commit()
    except Exception as exc:  # pragma: no cover - DB 兜底
        db.rollback()
        raise WebhookDispatchError(f"投递记录落库失败: {exc}") from exc

    logger.info(
        "dispatch %s: matched=%d delivered=%d dead_letter=%d",
        event_type,
        report.matched,
        report.delivered,
        report.dead_lettered,
    )
    return report


__all__ = [
    "DELIVERY_ID_HEADER",
    "DEFAULT_TIMEOUT",
    "EVENT_TYPE_HEADER",
    "EVENT_TYPE_LABELS",
    "MAX_ATTEMPTS",
    "RETRY_BACKOFF_SECONDS",
    "SIGNATURE_HEADER",
    "SIGNATURE_SCHEME",
    "TIMESTAMP_HEADER",
    "DeliveryAttempt",
    "DeliveryResult",
    "DispatchReport",
    "EventTypeSpec",
    "UnknownEventType",
    "WebhookDispatchError",
    "dispatch",
    "get_event_type_label",
    "list_event_types",
    "register_event_types",
    "sign_payload",
    "signature_header_value",
    "verify_signature",
]
