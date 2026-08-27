"""事件订阅推送（webhook_dispatcher）单元测试。

覆盖：

1. ``sign_payload`` HMAC-SHA256 稳定性 + 密钥/报文敏感性 + 验签工具；
2. 四类事件注册幂等 + 中文标签；
3. happy path：签名头、事件头、投递 ID 头、body 与签名一致；
4. 只推匹配 ``event_type`` 且 ``enabled`` 的订阅；
5. 5xx 退避重试（1s/4s/16s）后成功；
6. 三次全失败 → 死信写 changelog + ``last_dead_letter`` 更新；
7. 4xx（非 408/429）不重试，直接死信；
8. 网络异常/超时按可重试处理，不向调用方抛异常；
9. 无订阅时空报告；未知事件类型抛 ``UnknownEventType``。

投递用 ``httpx.MockTransport``（真实走 httpx 请求构造），退避 ``sleeper``
注入为记录器，测试不真的睡 21 秒。
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterator

import httpx
import pytest

# 强制测试走内存 SQLite，避免污染 data/ 目录
os.environ["DATABASE_URL"] = "sqlite:///:memory:"

from backend.app.database import Base, SessionLocal, engine  # noqa: E402
from backend.app.models import (  # noqa: E402
    ChannelEvent,
    ChannelProtocol,
    ChannelStatus,
    DeviceChannel,
    EventSubscription,
    EventType,
)
from backend.app.services.webhook_dispatcher import (  # noqa: E402
    DELIVERY_ID_HEADER,
    EVENT_TYPE_HEADER,
    MAX_ATTEMPTS,
    RETRY_BACKOFF_SECONDS,
    SIGNATURE_HEADER,
    SIGNATURE_SCHEME,
    TIMESTAMP_HEADER,
    UnknownEventType,
    dispatch,
    get_event_type_label,
    list_event_types,
    register_event_types,
    sign_payload,
    signature_header_value,
    verify_signature,
)

CRITICAL = EventType.DEVICE_CRITICAL_VALUE.value
SYNC_FAILED = EventType.DEVICE_SYNC_FAILED.value


@pytest.fixture(autouse=True)
def _reset_schema() -> Iterator[None]:
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)


class _Sleeper:
    """记录退避时长的假 sleep，避免测试真的等 1s/4s/16s。"""

    def __init__(self) -> None:
        self.calls: list[float] = []

    def __call__(self, seconds: float) -> None:
        self.calls.append(seconds)


def _make_subscription(
    url: str = "https://nurse-station.example.invalid/hook",
    event_type: str = CRITICAL,
    secret: str = "s3cr3t-nurse",
    enabled: bool = True,
) -> EventSubscription:
    return EventSubscription(
        target_url=url, event_type=event_type, secret=secret, enabled=enabled
    )


def _make_channel(serial: str = "SN-CRIT-001") -> DeviceChannel:
    return DeviceChannel(
        device_serial=serial,
        manufacturer="Roche",
        model="cobas c701",
        protocol=ChannelProtocol.ASTM.value,
        endpoint="10.0.0.9:5000",
        status=ChannelStatus.ACTIVE.value,
    )


def _payload() -> dict[str, object]:
    return {
        "specimen_id": "<EXAMPLE_SPECIMEN>",
        "test_code": "K",
        "value": "7.2",
        "unit": "mmol/L",
        "severity": "critical",
    }


def _client(handler) -> httpx.Client:
    return httpx.Client(transport=httpx.MockTransport(handler))


# ---------------------------------------------------------------------------
# 1. 签名
# ---------------------------------------------------------------------------


def test_sign_payload_is_stable_and_key_sensitive() -> None:
    body = b'{"event_type":"device.critical_value"}'
    first = sign_payload("secret-a", body)
    assert first == sign_payload("secret-a", body), "同密钥同报文签名须稳定"
    assert len(first) == 64 and first == first.lower(), "应为 64 位小写 hex"
    assert first != sign_payload("secret-b", body), "换密钥须换签名"
    assert first != sign_payload("secret-a", body + b" "), "报文差一字节须换签名"


def test_sign_payload_accepts_str_and_bytes() -> None:
    assert sign_payload("k", "abc") == sign_payload("k", b"abc")


def test_signature_header_and_verify_roundtrip() -> None:
    body = b'{"a":1}'
    header = signature_header_value("k", body)
    assert header.startswith(f"{SIGNATURE_SCHEME}=")
    assert verify_signature("k", body, header) is True
    assert verify_signature("wrong", body, header) is False
    assert verify_signature("k", b'{"a":2}', header) is False
    assert verify_signature("k", body, "") is False


# ---------------------------------------------------------------------------
# 2. 事件类型注册
# ---------------------------------------------------------------------------


def test_register_event_types_is_idempotent() -> None:
    first = register_event_types()
    second = register_event_types()
    assert len(first) == 4
    assert {s.name for s in first} == {
        CRITICAL,
        EventType.DEVICE_CONNECTED.value,
        EventType.DEVICE_DISCONNECTED.value,
        SYNC_FAILED,
    }
    assert len(second) == 4, "重复注册不得累加"
    assert {s.name for s in list_event_types()} == {s.name for s in first}


def test_get_event_type_label_returns_chinese_and_falls_back() -> None:
    assert get_event_type_label(CRITICAL) == "危急值上报"
    assert get_event_type_label(SYNC_FAILED) == "同步失败"
    assert get_event_type_label("device.unknown") == "device.unknown"


# ---------------------------------------------------------------------------
# 3. happy path：签名头与报文
# ---------------------------------------------------------------------------


def test_dispatch_signs_body_and_sets_headers() -> None:
    seen: list[httpx.Request] = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request)
        return httpx.Response(200, json={"ok": True})

    with SessionLocal() as db:
        channel = _make_channel()
        sub = _make_subscription()
        db.add_all([channel, sub])
        db.commit()
        sub_id, channel_id, secret = sub.id, channel.id, sub.secret

        report = dispatch(
            CRITICAL,
            _payload(),
            db,
            channel_id=channel_id,
            client=_client(handler),
            sleeper=_Sleeper(),
        )

        assert report.matched == 1
        assert report.delivered == 1
        assert report.dead_lettered == 0
        assert report.label == "危急值上报"
        assert report.results[0].delivered is True
        assert report.results[0].attempt_count == 1
        assert report.results[0].status_code == 200

        assert len(seen) == 1
        request = seen[0]
        body = request.content

        # 签名头必须能被接收方用同一密钥复算验证
        assert verify_signature(secret, body, request.headers[SIGNATURE_HEADER])
        assert request.headers[EVENT_TYPE_HEADER] == CRITICAL
        assert request.headers[DELIVERY_ID_HEADER] == report.delivery_id
        assert int(request.headers[TIMESTAMP_HEADER]) > 0

        # 报文信封结构
        envelope = json.loads(body)
        assert envelope["event_type"] == CRITICAL
        assert envelope["event_label"] == "危急值上报"
        assert envelope["data"]["test_code"] == "K"
        assert envelope["delivery_id"] == report.delivery_id

        # changelog 落一行成功记录
        events = db.query(ChannelEvent).all()
        assert len(events) == 1
        assert events[0].subscription_id == sub_id
        assert events[0].channel_id == channel_id
        assert events[0].status_code == 200
        assert events[0].dead_letter is False
        assert events[0].attempt == 1

        # 订阅投递状态更新
        db.refresh(sub)
        assert sub.last_delivery_status == 200
        assert sub.last_delivery_at is not None
        assert sub.last_dead_letter is None


def test_dispatch_only_matches_event_type_and_enabled() -> None:
    hits: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        hits.append(str(request.url))
        return httpx.Response(204)

    with SessionLocal() as db:
        db.add_all(
            [
                _make_subscription(url="https://a.invalid/hook", event_type=CRITICAL),
                _make_subscription(url="https://b.invalid/hook", event_type=CRITICAL),
                # 事件类型不匹配
                _make_subscription(url="https://c.invalid/hook", event_type=SYNC_FAILED),
                # 已停用
                _make_subscription(
                    url="https://d.invalid/hook", event_type=CRITICAL, enabled=False
                ),
            ]
        )
        db.commit()

        report = dispatch(
            CRITICAL, _payload(), db, client=_client(handler), sleeper=_Sleeper()
        )

    assert report.matched == 2
    assert report.delivered == 2
    assert sorted(hits) == ["https://a.invalid/hook", "https://b.invalid/hook"]


def test_each_subscription_signed_with_its_own_secret() -> None:
    captured: dict[str, tuple[bytes, str]] = {}

    def handler(request: httpx.Request) -> httpx.Response:
        captured[str(request.url)] = (request.content, request.headers[SIGNATURE_HEADER])
        return httpx.Response(200)

    with SessionLocal() as db:
        db.add_all(
            [
                _make_subscription(url="https://a.invalid/h", secret="secret-a"),
                _make_subscription(url="https://b.invalid/h", secret="secret-b"),
            ]
        )
        db.commit()
        dispatch(CRITICAL, _payload(), db, client=_client(handler), sleeper=_Sleeper())

    body_a, sig_a = captured["https://a.invalid/h"]
    body_b, sig_b = captured["https://b.invalid/h"]
    assert body_a == body_b, "同一事件报文体应一致"
    assert sig_a != sig_b, "不同订阅须用各自 secret 签名"
    assert verify_signature("secret-a", body_a, sig_a)
    assert verify_signature("secret-b", body_b, sig_b)


# ---------------------------------------------------------------------------
# 4. 退避重试
# ---------------------------------------------------------------------------


def test_dispatch_retries_with_backoff_then_succeeds() -> None:
    attempts: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        attempts.append(1)
        # 前两次 503，第三次成功
        return httpx.Response(200) if len(attempts) >= 3 else httpx.Response(503)

    sleeper = _Sleeper()
    with SessionLocal() as db:
        sub = _make_subscription()
        db.add(sub)
        db.commit()

        report = dispatch(
            CRITICAL, _payload(), db, client=_client(handler), sleeper=sleeper
        )

        assert len(attempts) == 3
        assert sleeper.calls == [RETRY_BACKOFF_SECONDS[0], RETRY_BACKOFF_SECONDS[1]]
        assert sleeper.calls == [1.0, 4.0]
        assert report.delivered == 1
        assert report.dead_lettered == 0

        result = report.results[0]
        assert result.attempt_count == 3
        assert [a.status_code for a in result.attempts] == [503, 503, 200]

        event = db.query(ChannelEvent).one()
        assert event.attempt == 3
        assert event.status_code == 200
        assert event.dead_letter is False
        logged = json.loads(event.payload)
        assert [a["status_code"] for a in logged["attempts"]] == [503, 503, 200]

        db.refresh(sub)
        assert sub.last_delivery_status == 200
        assert sub.last_dead_letter is None


def test_dispatch_dead_letters_after_max_attempts() -> None:
    attempts: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        attempts.append(1)
        return httpx.Response(500, text="boom")

    sleeper = _Sleeper()
    with SessionLocal() as db:
        sub = _make_subscription()
        db.add(sub)
        db.commit()

        report = dispatch(
            CRITICAL, _payload(), db, client=_client(handler), sleeper=sleeper
        )

        assert len(attempts) == MAX_ATTEMPTS == 3
        # 最后一次失败后不再等待
        assert sleeper.calls == [1.0, 4.0]
        assert report.delivered == 0
        assert report.dead_lettered == 1
        assert report.results[0].dead_letter is True
        assert report.results[0].last_error == "HTTP 500"

        event = db.query(ChannelEvent).one()
        assert event.dead_letter is True
        assert event.attempt == 3
        assert event.status_code == 500
        assert event.event_type == CRITICAL

        db.refresh(sub)
        assert sub.last_delivery_status == 500
        assert sub.last_dead_letter == "HTTP 500"


def test_client_error_is_not_retried() -> None:
    attempts: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        attempts.append(1)
        return httpx.Response(404, text="no such endpoint")

    sleeper = _Sleeper()
    with SessionLocal() as db:
        sub = _make_subscription()
        db.add(sub)
        db.commit()

        report = dispatch(
            CRITICAL, _payload(), db, client=_client(handler), sleeper=sleeper
        )

        assert len(attempts) == 1, "4xx 属订阅方配置错误，不重试"
        assert sleeper.calls == []
        assert report.dead_lettered == 1
        assert db.query(ChannelEvent).one().dead_letter is True
        db.refresh(sub)
        assert sub.last_dead_letter == "HTTP 404"


@pytest.mark.parametrize("status_code", [408, 429])
def test_retryable_4xx_are_retried(status_code: int) -> None:
    attempts: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        attempts.append(1)
        return httpx.Response(status_code)

    with SessionLocal() as db:
        db.add(_make_subscription())
        db.commit()
        dispatch(CRITICAL, _payload(), db, client=_client(handler), sleeper=_Sleeper())

    assert len(attempts) == MAX_ATTEMPTS, f"{status_code} 属临时状态，应重试"


def test_network_error_is_captured_not_raised() -> None:
    attempts: list[int] = []

    def handler(request: httpx.Request) -> httpx.Response:
        attempts.append(1)
        raise httpx.ConnectTimeout("nurse station unreachable")

    sleeper = _Sleeper()
    with SessionLocal() as db:
        sub = _make_subscription()
        db.add(sub)
        db.commit()

        report = dispatch(
            CRITICAL, _payload(), db, client=_client(handler), sleeper=sleeper
        )

        assert len(attempts) == MAX_ATTEMPTS
        assert sleeper.calls == [1.0, 4.0]
        assert report.dead_lettered == 1
        assert "timeout" in report.results[0].last_error.lower()

        event = db.query(ChannelEvent).one()
        assert event.dead_letter is True
        assert event.status_code is None

        db.refresh(sub)
        assert sub.last_delivery_status is None
        assert sub.last_dead_letter and "timeout" in sub.last_dead_letter.lower()


def test_one_failing_subscription_does_not_block_others() -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if "broken" in str(request.url):
            return httpx.Response(500)
        return httpx.Response(200)

    with SessionLocal() as db:
        db.add_all(
            [
                _make_subscription(url="https://broken.invalid/h"),
                _make_subscription(url="https://healthy.invalid/h"),
            ]
        )
        db.commit()

        report = dispatch(
            CRITICAL, _payload(), db, client=_client(handler), sleeper=_Sleeper()
        )

        assert report.matched == 2
        assert report.delivered == 1
        assert report.dead_lettered == 1
        assert db.query(ChannelEvent).count() == 2


# ---------------------------------------------------------------------------
# 5. 边界
# ---------------------------------------------------------------------------


def test_dispatch_without_subscriptions_returns_empty_report() -> None:
    def handler(request: httpx.Request) -> httpx.Response:  # pragma: no cover
        raise AssertionError("无订阅时不应发起请求")

    with SessionLocal() as db:
        report = dispatch(
            CRITICAL, _payload(), db, client=_client(handler), sleeper=_Sleeper()
        )
        assert report.matched == 0
        assert report.delivered == 0
        assert report.results == []
        assert db.query(ChannelEvent).count() == 0


def test_unknown_event_type_raises() -> None:
    with SessionLocal() as db:
        with pytest.raises(UnknownEventType):
            dispatch("device.exploded", _payload(), db)
