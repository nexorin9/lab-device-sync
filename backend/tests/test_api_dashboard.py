"""dashboard + critical_rules + healthz REST API 测试。

覆盖：

- /dashboard/coverage —— 三宫格聚合
- /dashboard/rules-summary —— 规则概览
- /dashboard/init-db —— 手动建表 + 注册事件类型
- /healthz —— 探活端点
- /critical-rules —— CRUD + channel_id 过滤 + 通道特定 / 全局区分
"""

from __future__ import annotations

import os
from collections.abc import Iterator

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

os.environ["DATABASE_URL"] = "sqlite:///:memory:"

from backend.app.api import dashboard as dashboard_api  # noqa: E402
from backend.app.database import Base, engine  # noqa: E402
from backend.app.main import app  # noqa: E402
from backend.app.models import (  # noqa: E402
    ChannelStatus,
    CriticalRule,
    DeviceChannel,
    RuleOperator,
    RuleSeverity,
)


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
def seed_channels(db_session: Session) -> list[DeviceChannel]:
    """构造 6 条不同状态的通道（2 active + 1 error + 1 disconnected + 2 pending）。"""

    db_session.add_all([
        DeviceChannel(
            id="ch-1",
            manufacturer="Roche",
            model="cobas c701",
            device_serial="RC701-001",
            protocol="astm",
            status=ChannelStatus.ACTIVE.value,
        ),
        DeviceChannel(
            id="ch-2",
            manufacturer="Roche",
            model="cobas c701",
            device_serial="RC701-002",
            protocol="astm",
            status=ChannelStatus.ACTIVE.value,
        ),
        DeviceChannel(
            id="ch-3",
            manufacturer="Abbott",
            model="Architect ci8200",
            device_serial="AB8200-001",
            protocol="hl7_oru",
            status=ChannelStatus.ERROR.value,
        ),
        DeviceChannel(
            id="ch-4",
            manufacturer="Abbott",
            model="Architect ci8200",
            device_serial="AB8200-002",
            protocol="hl7_oru",
            status=ChannelStatus.DISCONNECTED.value,
        ),
        DeviceChannel(
            id="ch-5",
            manufacturer="Siemens",
            model="ADVIA Centaur",
            device_serial="SMAC-001",
            protocol="hl7_orm",
            status=ChannelStatus.PENDING.value,
        ),
        DeviceChannel(
            id="ch-6",
            manufacturer="Siemens",
            model="ADVIA Centaur",
            device_serial="SMAC-002",
            protocol="hl7_orm",
            status=ChannelStatus.PENDING.value,
        ),
    ])
    db_session.commit()
    return db_session.query(DeviceChannel).all()


@pytest.fixture
def db_session() -> Session:
    """直接持有 Session 给 seed_channels 用（与 TestClient 解耦）。"""

    from backend.app.database import SessionLocal

    session = SessionLocal()
    try:
        yield session
    finally:
        session.close()


@pytest.fixture
def seed_rules(db_session: Session, seed_channels: list[DeviceChannel]) -> list[CriticalRule]:
    """构造 4 条规则：2 条全局 + 2 条通道特定（ch-1）。

    依赖 ``seed_channels`` 以满足 critical_rule.channel_id → device_channel.id 外键。
    """

    db_session.add_all([
        CriticalRule(
            id="rule-global-1",
            test_code="K",
            operator=RuleOperator.GT.value,
            threshold=6.0,
            severity=RuleSeverity.CRITICAL.value,
            priority=100,
        ),
        CriticalRule(
            id="rule-global-2",
            test_code="GLU",
            operator=RuleOperator.LT.value,
            threshold=2.5,
            severity=RuleSeverity.WARN.value,
            priority=200,
        ),
        CriticalRule(
            id="rule-ch1-1",
            channel_id="ch-1",
            test_code="NA",
            operator=RuleOperator.LT.value,
            threshold=120.0,
            severity=RuleSeverity.CRITICAL.value,
            priority=50,
        ),
        CriticalRule(
            id="rule-ch1-2",
            channel_id="ch-1",
            test_code="K",
            operator=RuleOperator.GT.value,
            threshold=5.5,
            severity=RuleSeverity.WARN.value,
            priority=80,
            enabled=False,
        ),
    ])
    db_session.commit()
    return db_session.query(CriticalRule).all()


# ---------------------------------------------------------------------------
# /dashboard/coverage
# ---------------------------------------------------------------------------


def test_coverage_empty_db_returns_zero_summary(client: TestClient) -> None:
    resp = client.get("/api/v1/dashboard/coverage")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["total_active"] == 0
    assert data["total_error"] == 0
    assert data["total_disconnected"] == 0
    assert data["total_pending"] == 0
    assert data["total_channels"] == 0
    assert data["recently_synced_24h"] == 0
    assert data["by_manufacturer"] == []
    assert "generated_at" in data


def test_coverage_returns_three_grid_with_manufacturer_breakdown(
    client: TestClient, seed_channels: list[DeviceChannel]
) -> None:
    resp = client.get("/api/v1/dashboard/coverage")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["total_active"] == 2
    assert data["total_error"] == 1
    assert data["total_disconnected"] == 1
    assert data["total_pending"] == 2
    assert data["total_channels"] == 6

    # by_manufacturer：按 count desc 排序；并列按 name asc
    mf = {row["manufacturer"]: row["count"] for row in data["by_manufacturer"]}
    assert mf == {"Roche": 2, "Abbott": 2, "Siemens": 2}


def test_coverage_recently_synced_24h_counts_only_recent(
    client: TestClient, db_session: Session
) -> None:
    """构造 1h 前 + 25h 前两条已同步通道，只 1h 前计入。"""

    from datetime import datetime, timedelta, timezone

    db_session.add_all([
        DeviceChannel(
            id="ch-fresh",
            manufacturer="Roche",
            model="cobas c701",
            device_serial="RC701-FRESH",
            protocol="astm",
            status=ChannelStatus.ACTIVE.value,
            last_synced_at=datetime.now(timezone.utc) - timedelta(hours=1),
        ),
        DeviceChannel(
            id="ch-stale",
            manufacturer="Roche",
            model="cobas c701",
            device_serial="RC701-STALE",
            protocol="astm",
            status=ChannelStatus.ACTIVE.value,
            last_synced_at=datetime.now(timezone.utc) - timedelta(hours=25),
        ),
    ])
    db_session.commit()
    resp = client.get("/api/v1/dashboard/coverage")
    assert resp.status_code == 200
    assert resp.json()["recently_synced_24h"] == 1


# ---------------------------------------------------------------------------
# /dashboard/rules-summary
# ---------------------------------------------------------------------------


def test_rules_summary_empty(client: TestClient) -> None:
    resp = client.get("/api/v1/dashboard/rules-summary")
    assert resp.status_code == 200
    data = resp.json()
    assert data["global_rules"] == 0
    assert data["per_channel"] == {}
    assert data["total"] == 0


def test_rules_summary_splits_global_and_per_channel(
    client: TestClient, seed_channels: list[DeviceChannel], seed_rules: list[CriticalRule]
) -> None:
    resp = client.get("/api/v1/dashboard/rules-summary")
    assert resp.status_code == 200
    data = resp.json()
    assert data["global_rules"] == 2
    assert data["per_channel"] == {"ch-1": 2}
    assert data["total"] == 4


# ---------------------------------------------------------------------------
# /dashboard/init-db
# ---------------------------------------------------------------------------


def test_init_db_returns_tables_list(client: TestClient) -> None:
    resp = client.post("/api/v1/dashboard/init-db")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["status"] == "ok"
    assert isinstance(data["tables"], list)
    # 7 张表必须都在
    expected = {
        "device_channel",
        "sync_run",
        "event_subscription",
        "raw_payload",
        "channel_event",
        "critical_rule",
        "lis_test_result",
    }
    assert set(data["tables"]) == expected


def test_init_db_is_idempotent(client: TestClient) -> None:
    resp1 = client.post("/api/v1/dashboard/init-db")
    resp2 = client.post("/api/v1/dashboard/init-db")
    assert resp1.status_code == 200
    assert resp2.status_code == 200
    assert resp1.json()["tables"] == resp2.json()["tables"]


# ---------------------------------------------------------------------------
# /healthz
# ---------------------------------------------------------------------------


def test_healthz_returns_ok_with_db_and_scheduler_when_both_available(
    client: TestClient, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(dashboard_api, "_scheduler_running", lambda: True)
    resp = client.get("/api/v1/healthz")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["status"] == "ok"
    assert data["db_ok"] is True
    assert data["scheduler_running"] is True
    assert "version" in data
    assert "server_time" in data


def test_healthz_returns_degraded_when_scheduler_not_running(
    client: TestClient
) -> None:
    """T22 worker 之前 scheduler 未启动，应返回 degraded + scheduler_running=False。"""

    resp = client.get("/api/v1/healthz")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["db_ok"] is True
    assert data["scheduler_running"] is False
    assert data["status"] == "degraded"


def test_healthz_path_visible_in_openapi(client: TestClient) -> None:
    resp = client.get("/openapi.json")
    assert resp.status_code == 200
    spec = resp.json()
    assert "/api/v1/healthz" in spec["paths"]
    assert "/api/v1/dashboard/coverage" in spec["paths"]
    assert "/api/v1/dashboard/init-db" in spec["paths"]
    assert "/api/v1/dashboard/rules-summary" in spec["paths"]


# ---------------------------------------------------------------------------
# /critical-rules CRUD
# ---------------------------------------------------------------------------


def test_create_rule_with_global_scope(client: TestClient) -> None:
    resp = client.post(
        "/api/v1/critical-rules",
        json={
            "test_code": "K",
            "operator": "gt",
            "threshold": 6.0,
            "severity": "critical",
        },
    )
    assert resp.status_code == 201, resp.text
    data = resp.json()
    assert data["channel_id"] is None
    assert data["test_code"] == "K"
    assert data["operator"] == "gt"
    assert data["threshold"] == 6.0
    assert data["severity"] == "critical"
    assert data["enabled"] is True
    assert data["priority"] == 100


def test_create_rule_with_channel_specific_scope(
    client: TestClient, seed_channels: list[DeviceChannel]
) -> None:
    resp = client.post(
        "/api/v1/critical-rules",
        json={
            "channel_id": "ch-1",
            "test_code": "NA",
            "operator": "lt",
            "threshold": 120.0,
        },
    )
    assert resp.status_code == 201, resp.text
    assert resp.json()["channel_id"] == "ch-1"


def test_create_rule_rejects_nonexistent_channel(client: TestClient) -> None:
    resp = client.post(
        "/api/v1/critical-rules",
        json={
            "channel_id": "ch-does-not-exist",
            "test_code": "K",
            "operator": "gt",
            "threshold": 6.0,
        },
    )
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "CHANNEL_NOT_FOUND"


def test_create_rule_rejects_invalid_operator(client: TestClient) -> None:
    resp = client.post(
        "/api/v1/critical-rules",
        json={
            "test_code": "K",
            "operator": "noop",
            "threshold": 6.0,
        },
    )
    assert resp.status_code == 422


def test_create_rule_rejects_extra_fields(client: TestClient) -> None:
    resp = client.post(
        "/api/v1/critical-rules",
        json={
            "test_code": "K",
            "operator": "gt",
            "threshold": 6.0,
            "extra_field": "should be rejected",
        },
    )
    assert resp.status_code == 422


def test_list_rules_returns_all_by_default(client: TestClient, seed_rules: list[CriticalRule]) -> None:
    resp = client.get("/api/v1/critical-rules")
    assert resp.status_code == 200
    assert len(resp.json()) == 4


def test_list_rules_filter_by_channel_id(
    client: TestClient, seed_rules: list[CriticalRule]
) -> None:
    resp = client.get("/api/v1/critical-rules", params={"channel_id": "ch-1"})
    assert resp.status_code == 200
    rules = resp.json()
    assert len(rules) == 2
    assert all(r["channel_id"] == "ch-1" for r in rules)


def test_list_rules_filter_by_global_keyword(
    client: TestClient, seed_rules: list[CriticalRule]
) -> None:
    resp = client.get("/api/v1/critical-rules", params={"channel_id": "__global__"})
    assert resp.status_code == 200
    rules = resp.json()
    assert len(rules) == 2
    assert all(r["channel_id"] is None for r in rules)


def test_get_rule_returns_detail(client: TestClient, seed_rules: list[CriticalRule]) -> None:
    resp = client.get("/api/v1/critical-rules/rule-global-1")
    assert resp.status_code == 200
    data = resp.json()
    assert data["id"] == "rule-global-1"
    assert data["test_code"] == "K"
    assert data["threshold"] == 6.0


def test_get_rule_returns_404_for_missing(client: TestClient) -> None:
    resp = client.get("/api/v1/critical-rules/rule-missing")
    assert resp.status_code == 404
    assert resp.json()["detail"]["code"] == "NOT_FOUND"


def test_patch_rule_disable(
    client: TestClient, seed_rules: list[CriticalRule]
) -> None:
    resp = client.patch(
        "/api/v1/critical-rules/rule-global-1",
        json={"enabled": False},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["enabled"] is False


def test_patch_rule_update_severity(
    client: TestClient, seed_rules: list[CriticalRule]
) -> None:
    resp = client.patch(
        "/api/v1/critical-rules/rule-global-1",
        json={"severity": "warn"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["severity"] == "warn"


def test_patch_rule_update_priority_within_bounds(
    client: TestClient, seed_rules: list[CriticalRule]
) -> None:
    resp = client.patch(
        "/api/v1/critical-rules/rule-global-1",
        json={"priority": 50},
    )
    assert resp.status_code == 200
    assert resp.json()["priority"] == 50


def test_patch_rule_rejects_priority_overflow(
    client: TestClient, seed_rules: list[CriticalRule]
) -> None:
    resp = client.patch(
        "/api/v1/critical-rules/rule-global-1",
        json={"priority": 99999},
    )
    assert resp.status_code == 422


def test_patch_rule_returns_404_for_missing(client: TestClient) -> None:
    resp = client.patch(
        "/api/v1/critical-rules/rule-missing",
        json={"enabled": False},
    )
    assert resp.status_code == 404


def test_delete_rule_returns_204_and_404_on_second(
    client: TestClient, seed_rules: list[CriticalRule]
) -> None:
    resp = client.delete("/api/v1/critical-rules/rule-global-2")
    assert resp.status_code == 204

    resp2 = client.get("/api/v1/critical-rules/rule-global-2")
    assert resp2.status_code == 404


def test_delete_rule_returns_404_for_missing(client: TestClient) -> None:
    resp = client.delete("/api/v1/critical-rules/rule-missing")
    assert resp.status_code == 404


def test_critical_rules_paths_visible_in_openapi(client: TestClient) -> None:
    resp = client.get("/openapi.json")
    spec = resp.json()
    paths = spec["paths"]
    assert "/api/v1/critical-rules" in paths
    assert "/api/v1/critical-rules/{rule_id}" in paths


# ---------------------------------------------------------------------------
# 跨场景：先建规则再用 rules-summary 查
# ---------------------------------------------------------------------------


def test_create_rule_then_rules_summary_reflects_change(
    client: TestClient, seed_channels: list[DeviceChannel]
) -> None:
    """建 1 条全局规则 → rules-summary 应有 1 条全局。"""

    client.post(
        "/api/v1/critical-rules",
        json={"test_code": "K", "operator": "gt", "threshold": 6.0},
    )
    client.post(
        "/api/v1/critical-rules",
        json={"channel_id": "ch-2", "test_code": "K", "operator": "gt", "threshold": 7.0},
    )

    resp = client.get("/api/v1/dashboard/rules-summary")
    assert resp.status_code == 200
    data = resp.json()
    assert data["global_rules"] == 1
    assert data["per_channel"] == {"ch-2": 1}
    assert data["total"] == 2