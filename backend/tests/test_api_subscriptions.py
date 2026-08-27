"""subscriptions REST API 测试。

覆盖：
- POST /subscriptions：创建一条订阅 → 201 + 默认 enabled=true
- GET /subscriptions：列出全部 / 按 event_type 过滤
- GET /subscriptions/{id}：返回详情 / 404
- PATCH /subscriptions/{id}：切换 enabled / 更新 secret
- DELETE /subscriptions/{id}：204 / 二次删除 404
- POST /subscriptions/{id}/test-push：mock httpx → 返回 DeliveryResult；
  推送失败场景 → 状态码、dead_letter 标记；
  订阅 disabled → 422 SUBSCRIPTION_DISABLED
- GET /subscriptions/{id}/deliveries：返回 ChannelEvent 列表；
  订阅不存在 → 404（即便没记录）
- OpenAPI 路径断言
"""

from __future__ import annotations

import json
import os
from collections.abc import Iterator
from typing import Any

import httpx
import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

os.environ["DATABASE_URL"] = "sqlite:///:memory:"

from backend.app.database import Base, SessionLocal, engine  # noqa: E402
from backend.app.main import app  # noqa: E402
from backend.app.models.channel_event import ChannelEvent  # noqa: E402
from backend.app.models.event_subscription import EventSubscription, EventType  # noqa: E402
from backend.app.repositories.event_subscription_repo import EventSubscriptionRepository  # noqa: E402


# ---------------------------------------------------------------------------
# 夹具
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def _reset_schema() -> Iterator[None]:
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)


@pytest.fixture
def client() -> TestClient:
    return TestClient(app)


@pytest.fixture
def repo() -> EventSubscriptionRepository:
    return EventSubscriptionRepository()


@pytest.fixture
def db_session() -> Session:
    s = SessionLocal()
    try:
        yield s
    finally:
        s.close()


@pytest.fixture
def sample_payload() -> dict[str, Any]:
    return {
        "target_url": "https://nurse-station.example.com/webhook",
        "event_type": EventType.DEVICE_CRITICAL_VALUE.value,
        "secret": "shared-secret-123",
    }


# ---------------------------------------------------------------------------
# POST /subscriptions
# ---------------------------------------------------------------------------


def test_create_subscription_returns_201_and_persists(
    client: TestClient,
    sample_payload: dict[str, Any],
) -> None:
    resp = client.post("/api/v1/subscriptions", json=sample_payload)
    assert resp.status_code == 201, resp.text
    data = resp.json()
    assert data["target_url"] == sample_payload["target_url"]
    assert data["event_type"] == sample_payload["event_type"]
    assert data["enabled"] is True
    assert data["last_delivery_at"] is None
    assert data["last_delivery_status"] is None
    assert data["last_dead_letter"] is None
    assert "id" in data
    assert "created_at" in data


def test_create_subscription_rejects_short_secret(client: TestClient) -> None:
    resp = client.post(
        "/api/v1/subscriptions",
        json={
            "target_url": "https://example.com/webhook",
            "event_type": EventType.DEVICE_CRITICAL_VALUE.value,
            "secret": "abc",  # too short
        },
    )
    assert resp.status_code == 422


def test_create_subscription_rejects_missing_target_url(
    client: TestClient,
    sample_payload: dict[str, Any],
) -> None:
    bad = dict(sample_payload)
    del bad["target_url"]
    resp = client.post("/api/v1/subscriptions", json=bad)
    assert resp.status_code == 422


def test_create_subscription_accepts_disabled_flag(
    client: TestClient,
    sample_payload: dict[str, Any],
) -> None:
    payload = dict(sample_payload)
    payload["enabled"] = False
    resp = client.post("/api/v1/subscriptions", json=payload)
    assert resp.status_code == 201
    assert resp.json()["enabled"] is False


# ---------------------------------------------------------------------------
# GET /subscriptions（list + filter）
# ---------------------------------------------------------------------------


def _seed(db: Session, repo: EventSubscriptionRepository) -> list[EventSubscription]:
    items: list[EventSubscription] = []
    for i, et in enumerate(
        [
            EventType.DEVICE_CRITICAL_VALUE.value,
            EventType.DEVICE_CRITICAL_VALUE.value,
            EventType.DEVICE_CONNECTED.value,
            EventType.DEVICE_SYNC_FAILED.value,
        ]
    ):
        items.append(
            repo.create(
                db,
                target_url=f"https://example.com/w-{i}",
                event_type=et,
                secret=f"secret-{i:04d}",
            )
        )
    return items


def test_list_subscriptions_returns_all(client: TestClient, repo: EventSubscriptionRepository) -> None:
    db = SessionLocal()
    seeded = _seed(db, repo)
    seeded_ids = [s.id for s in seeded]
    db.close()
    resp = client.get("/api/v1/subscriptions")
    assert resp.status_code == 200
    items = resp.json()
    assert {x["id"] for x in items} == set(seeded_ids)


def test_list_subscriptions_filter_by_event_type(
    client: TestClient,
    repo: EventSubscriptionRepository,
) -> None:
    db = SessionLocal()
    _seed(db, repo)
    db.close()
    resp = client.get(f"/api/v1/subscriptions?event_type={EventType.DEVICE_CRITICAL_VALUE.value}")
    assert resp.status_code == 200
    items = resp.json()
    assert len(items) == 2
    assert all(x["event_type"] == EventType.DEVICE_CRITICAL_VALUE.value for x in items)


def test_list_subscriptions_filter_by_unknown_event_type_422(client: TestClient) -> None:
    resp = client.get("/api/v1/subscriptions?event_type=bogus.event")
    assert resp.status_code == 422


# ---------------------------------------------------------------------------
# GET /subscriptions/{id}
# ---------------------------------------------------------------------------


def test_get_subscription_returns_detail(
    client: TestClient,
    repo: EventSubscriptionRepository,
    sample_payload: dict[str, Any],
) -> None:
    db = SessionLocal()
    sub = repo.create(
        db,
        target_url=sample_payload["target_url"],
        event_type=sample_payload["event_type"],
        secret=sample_payload["secret"],
    )
    db.close()
    resp = client.get(f"/api/v1/subscriptions/{sub.id}")
    assert resp.status_code == 200
    data = resp.json()
    assert data["id"] == sub.id
    assert data["target_url"] == sample_payload["target_url"]
    assert data["enabled"] is True


def test_get_subscription_returns_404(client: TestClient) -> None:
    resp = client.get("/api/v1/subscriptions/00000000-0000-0000-0000-000000000000")
    assert resp.status_code == 404
    assert resp.json()["detail"]["code"] == "NOT_FOUND"


# ---------------------------------------------------------------------------
# PATCH /subscriptions/{id}
# ---------------------------------------------------------------------------


def test_patch_subscription_disable(
    client: TestClient,
    repo: EventSubscriptionRepository,
    sample_payload: dict[str, Any],
) -> None:
    db = SessionLocal()
    sub = repo.create(
        db,
        target_url=sample_payload["target_url"],
        event_type=sample_payload["event_type"],
        secret=sample_payload["secret"],
    )
    db.close()
    resp = client.patch(
        f"/api/v1/subscriptions/{sub.id}",
        json={"enabled": False},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["enabled"] is False


def test_patch_subscription_update_secret(
    client: TestClient,
    repo: EventSubscriptionRepository,
    sample_payload: dict[str, Any],
) -> None:
    db = SessionLocal()
    sub = repo.create(
        db,
        target_url=sample_payload["target_url"],
        event_type=sample_payload["event_type"],
        secret=sample_payload["secret"],
    )
    db.close()
    new_secret = "rotated-secret-456"
    resp = client.patch(
        f"/api/v1/subscriptions/{sub.id}",
        json={"secret": new_secret},
    )
    assert resp.status_code == 200
    # 重新拉库确认持久化
    db2 = SessionLocal()
    fresh = repo.get(db2, sub.id)
    db2.close()
    assert fresh is not None
    assert fresh.secret == new_secret


def test_patch_subscription_missing_returns_404(client: TestClient) -> None:
    resp = client.patch(
        "/api/v1/subscriptions/00000000-0000-0000-0000-000000000000",
        json={"enabled": False},
    )
    assert resp.status_code == 404


# ---------------------------------------------------------------------------
# DELETE /subscriptions/{id}
# ---------------------------------------------------------------------------


def test_delete_subscription_returns_204(
    client: TestClient,
    repo: EventSubscriptionRepository,
    sample_payload: dict[str, Any],
) -> None:
    db = SessionLocal()
    sub = repo.create(
        db,
        target_url=sample_payload["target_url"],
        event_type=sample_payload["event_type"],
        secret=sample_payload["secret"],
    )
    sub_id = sub.id
    db.close()
    resp = client.delete(f"/api/v1/subscriptions/{sub_id}")
    assert resp.status_code == 204
    # 再次访问返回 404
    resp2 = client.delete(f"/api/v1/subscriptions/{sub_id}")
    assert resp2.status_code == 404


# ---------------------------------------------------------------------------
# POST /subscriptions/{id}/test-push
# ---------------------------------------------------------------------------


class _PushRecorder:
    """记录 httpx 收到的 POST 次数与 body 的最小复现器。"""

    def __init__(self, status_code: int = 200, fail_after: int | None = None) -> None:
        self.calls: list[httpx.Request] = []
        self.status_code = status_code
        self.fail_after = fail_after  # 第 N 次之后开始失败；None=始终成功

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.calls.append(request)
        idx = len(self.calls)
        if self.fail_after is not None and idx > self.fail_after:
            return httpx.Response(503, json={"err": "upstream"})
        return httpx.Response(self.status_code, json={"ok": True})


def _patch_dispatcher_with(monkeypatch: pytest.MonkeyPatch, recorder: _PushRecorder) -> None:
    """替换 :mod:`backend.app.api.subscriptions` 已导入的 ``dispatch`` 符号。

    FastAPI 路由已经把 :func:`webhook_dispatcher.dispatch` 抓进了 ``subscriptions``
    模块的局部命名空间；只覆盖 ``webhook_dispatcher.dispatch`` 不影响路由调用。
    """

    from backend.app.api import subscriptions as subscriptions_api
    from backend.app.services import webhook_dispatcher

    transport = httpx.MockTransport(recorder.handler)

    def _patched_dispatch(
        event_type: str,
        payload: dict[str, object],
        db: Session,
        *,
        channel_id: str | None = None,
        run_id: str | None = None,
        client: httpx.Client | None = None,
        sleeper=None,
        timeout: float | None = None,
    ):
        # 显式使用模块函数而非闭包里的局部变量，确保拿到的是 dispatcher 模块上的 dispatch
        return webhook_dispatcher.dispatch(
            event_type=event_type,
            payload=payload,
            db=db,
            channel_id=channel_id,
            run_id=run_id,
            client=client or httpx.Client(transport=transport, timeout=10.0),
            sleeper=sleeper if sleeper is not None else _no_sleep,
            timeout=timeout,
        )

    # 必须改 subscriptions 模块里的 dispatch 绑定，而不是 dispatcher 模块本身
    monkeypatch.setattr(subscriptions_api, "dispatch", _patched_dispatch)


def _no_sleep(_seconds: float) -> None:  # noqa: ANN401 - 桩函数
    return None


def test_test_push_happy_path(
    client: TestClient,
    repo: EventSubscriptionRepository,
    sample_payload: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = SessionLocal()
    sub = repo.create(
        db,
        target_url=sample_payload["target_url"],
        event_type=sample_payload["event_type"],
        secret=sample_payload["secret"],
    )
    db.close()
    recorder = _PushRecorder(status_code=200)
    _patch_dispatcher_with(monkeypatch, recorder)

    resp = client.post(f"/api/v1/subscriptions/{sub.id}/test-push")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["subscription_id"] == sub.id
    assert data["event_type"] == EventType.DEVICE_CRITICAL_VALUE.value
    assert data["delivered"] is True
    assert data["status_code"] == 200
    assert data["dead_letter"] is False
    assert data["error"] is None
    # 至少收到一次 POST
    assert len(recorder.calls) >= 1
    sig = recorder.calls[0].headers.get("X-LDS-Signature") or recorder.calls[0].headers.get(
        "x-lds-signature"
    )
    assert sig is not None and sig.startswith("hmac-sha256=")


def test_test_push_2xx_with_signed_body(
    client: TestClient,
    repo: EventSubscriptionRepository,
    sample_payload: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = SessionLocal()
    sub = repo.create(
        db,
        target_url=sample_payload["target_url"],
        event_type=sample_payload["event_type"],
        secret=sample_payload["secret"],
    )
    db.close()
    recorder = _PushRecorder(status_code=204)
    _patch_dispatcher_with(monkeypatch, recorder)

    resp = client.post(f"/api/v1/subscriptions/{sub.id}/test-push")
    assert resp.status_code == 200
    data = resp.json()
    assert data["delivered"] is True
    assert data["status_code"] == 204


def test_test_push_failure_returns_dead_letter(
    client: TestClient,
    repo: EventSubscriptionRepository,
    sample_payload: dict[str, Any],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    db = SessionLocal()
    sub = repo.create(
        db,
        target_url=sample_payload["target_url"],
        event_type=sample_payload["event_type"],
        secret=sample_payload["secret"],
    )
    db.close()
    # 始终返回 503 → 触发 MAX_ATTEMPTS 重试后死信
    recorder = _PushRecorder(status_code=503)
    _patch_dispatcher_with(monkeypatch, recorder)

    resp = client.post(f"/api/v1/subscriptions/{sub.id}/test-push")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["delivered"] is False
    assert data["status_code"] == 503
    assert data["dead_letter"] is True
    assert data["error"]
    # 连续失败 3 次
    assert data["attempt"] == 3


def test_test_push_disabled_subscription_returns_422(
    client: TestClient,
    repo: EventSubscriptionRepository,
    sample_payload: dict[str, Any],
) -> None:
    db = SessionLocal()
    sub = repo.create(
        db,
        target_url=sample_payload["target_url"],
        event_type=sample_payload["event_type"],
        secret=sample_payload["secret"],
        enabled=False,
    )
    db.close()
    resp = client.post(f"/api/v1/subscriptions/{sub.id}/test-push")
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "SUBSCRIPTION_DISABLED"


def test_test_push_missing_returns_404(client: TestClient) -> None:
    resp = client.post("/api/v1/subscriptions/00000000-0000-0000-0000-000000000000/test-push")
    assert resp.status_code == 404


# ---------------------------------------------------------------------------
# GET /subscriptions/{id}/deliveries
# ---------------------------------------------------------------------------


def test_list_deliveries_returns_changelog(
    client: TestClient,
    repo: EventSubscriptionRepository,
    sample_payload: dict[str, Any],
    db_session: Session,
) -> None:
    sub = repo.create(
        db_session,
        target_url=sample_payload["target_url"],
        event_type=sample_payload["event_type"],
        secret=sample_payload["secret"],
    )
    # 直接往 changelog 写两行
    body1 = json.dumps(
        {"event_type": EventType.DEVICE_CRITICAL_VALUE.value, "delivered": True, "attempts": []},
        ensure_ascii=False,
    )
    body2 = json.dumps(
        {"event_type": EventType.DEVICE_CRITICAL_VALUE.value, "dead_letter": True, "attempts": []},
        ensure_ascii=False,
    )
    db_session.add(
        ChannelEvent(
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            subscription_id=sub.id,
            payload=body1,
            attempt=1,
            status_code=200,
            dead_letter=False,
        )
    )
    db_session.add(
        ChannelEvent(
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            subscription_id=sub.id,
            payload=body2,
            attempt=3,
            status_code=503,
            dead_letter=True,
        )
    )
    db_session.commit()

    resp = client.get(f"/api/v1/subscriptions/{sub.id}/deliveries")
    assert resp.status_code == 200, resp.text
    items = resp.json()
    assert len(items) == 2
    # 按 created_at desc 排序 —— 第二条先返回
    assert items[0]["dead_letter"] is True
    assert items[0]["status_code"] == 503
    assert items[0]["attempt"] == 3
    assert items[1]["dead_letter"] is False
    assert items[1]["status_code"] == 200
    # 端点路径已声明归属订阅，响应 schema 不需冗余 subscription_id
    for item in items:
        assert item["event_type"] == EventType.DEVICE_CRITICAL_VALUE.value
        assert isinstance(item["payload"], str)


def test_list_deliveries_with_limit_caps_results(
    client: TestClient,
    repo: EventSubscriptionRepository,
    sample_payload: dict[str, Any],
    db_session: Session,
) -> None:
    sub = repo.create(
        db_session,
        target_url=sample_payload["target_url"],
        event_type=sample_payload["event_type"],
        secret=sample_payload["secret"],
    )
    for _ in range(5):
        db_session.add(
            ChannelEvent(
                event_type=EventType.DEVICE_CRITICAL_VALUE.value,
                subscription_id=sub.id,
                payload="{}",
                attempt=1,
                status_code=200,
                dead_letter=False,
            )
        )
    db_session.commit()
    resp = client.get(f"/api/v1/subscriptions/{sub.id}/deliveries?limit=2")
    assert resp.status_code == 200
    items = resp.json()
    assert len(items) == 2


def test_list_deliveries_empty_when_no_records(
    client: TestClient,
    repo: EventSubscriptionRepository,
    sample_payload: dict[str, Any],
    db_session: Session,
) -> None:
    sub = repo.create(
        db_session,
        target_url=sample_payload["target_url"],
        event_type=sample_payload["event_type"],
        secret=sample_payload["secret"],
    )
    db_session.close()
    resp = client.get(f"/api/v1/subscriptions/{sub.id}/deliveries")
    assert resp.status_code == 200
    assert resp.json() == []


def test_list_deliveries_missing_subscription_returns_404(client: TestClient) -> None:
    resp = client.get("/api/v1/subscriptions/00000000-0000-0000-0000-000000000000/deliveries")
    assert resp.status_code == 404


def test_list_deliveries_limit_out_of_range_returns_422(client: TestClient) -> None:
    resp = client.get("/api/v1/subscriptions/x/deliveries?limit=0")
    assert resp.status_code == 422
    resp = client.get("/api/v1/subscriptions/x/deliveries?limit=501")
    assert resp.status_code == 422


# ---------------------------------------------------------------------------
# OpenAPI
# ---------------------------------------------------------------------------


def test_openapi_includes_subscription_routes(client: TestClient) -> None:
    resp = client.get("/openapi.json")
    assert resp.status_code == 200
    paths = resp.json()["paths"]
    assert "/api/v1/subscriptions" in paths
    assert "/api/v1/subscriptions/{subscription_id}" in paths
    assert "/api/v1/subscriptions/{subscription_id}/test-push" in paths
    assert "/api/v1/subscriptions/{subscription_id}/deliveries" in paths
