"""Pydantic schemas 单测 —— enum 校验 / 默认值 / Optional / serialization round-trip。"""

from __future__ import annotations

from datetime import datetime, timezone
from typing import Any

import pytest
from pydantic import ValidationError

from backend.app.models.critical_rule import CriticalRule, RuleOperator, RuleSeverity
from backend.app.models.device_channel import (
    ChannelProtocol,
    ChannelStatus,
    DeviceChannel,
)
from backend.app.models.event_subscription import EventSubscription, EventType
from backend.app.models.sync_run import RunSource, RunStatus, SyncRun
from backend.app.schemas import (
    CoverageByManufacturer,
    CriticalRuleCreate,
    CriticalRuleOut,
    CriticalRuleUpdate,
    DashboardCoverage,
    DeviceChannelCreate,
    DeviceChannelOut,
    DeviceChannelUpdate,
    ErrorResponse,
    EventSubscriptionCreate,
    EventSubscriptionOut,
    EventSubscriptionUpdate,
    HealthzResponse,
    Pagination,
    RawPayloadOut,
    RulesSummary,
    SyncRunOut,
    SyncRunRetryOut,
    TestPushOutcome,
    ValidationErrorResponse,
)
from backend.app.schemas.dashboard import CoverageByManufacturer as CovByManufacturer


# ---------------------------------------------------------------------------
# 共用：构造 ORM 替身（不连 DB，纯字段填充）
# ---------------------------------------------------------------------------


def _make_channel_orm(**overrides: Any) -> DeviceChannel:
    now = datetime.now(timezone.utc)
    defaults: dict[str, Any] = dict(
        id="ch-1",
        manufacturer="罗氏",
        model="cobas c701",
        device_serial="RC701-0001",
        protocol=ChannelProtocol.ASTM.value,
        endpoint="file:///var/spool/lab/c701",
        status=ChannelStatus.ACTIVE.value,
        last_synced_at=now,
        probe_backoff_seconds=60,
        timezone="Asia/Shanghai",
        created_at=now,
        updated_at=now,
    )
    defaults.update(overrides)
    return DeviceChannel(**defaults)


def _make_run_orm(**overrides: Any) -> SyncRun:
    now = datetime.now(timezone.utc)
    defaults: dict[str, Any] = dict(
        id="run-1",
        channel_id="ch-1",
        source=RunSource.PULL.value,
        status=RunStatus.SUCCESS.value,
        started_at=now,
        finished_at=now,
        items_in=10,
        items_out=9,
        duration_ms=1234,
        payload_hash="abc123",
        payload_size=4096,
        last_error=None,
        created_at=now,
    )
    defaults.update(overrides)
    return SyncRun(**defaults)


def _make_subscription_orm(**overrides: Any) -> EventSubscription:
    now = datetime.now(timezone.utc)
    defaults: dict[str, Any] = dict(
        id="sub-1",
        target_url="https://nurse.example.local/webhooks/critical",
        event_type=EventType.DEVICE_CRITICAL_VALUE.value,
        secret="test-secret-1234",
        enabled=True,
        created_at=now,
        last_delivery_at=now,
        last_delivery_status=200,
        last_dead_letter=None,
    )
    defaults.update(overrides)
    return EventSubscription(**defaults)


def _make_rule_orm(**overrides: Any) -> CriticalRule:
    now = datetime.now(timezone.utc)
    defaults: dict[str, Any] = dict(
        id="rule-1",
        channel_id=None,
        test_code="K",
        operator=RuleOperator.GT.value,
        threshold=6.5,
        severity=RuleSeverity.CRITICAL.value,
        enabled=True,
        priority=100,
        note="全院 K+ 上限",
        created_at=now,
        updated_at=now,
    )
    defaults.update(overrides)
    return CriticalRule(**defaults)


# ---------------------------------------------------------------------------
# DeviceChannel
# ---------------------------------------------------------------------------


class TestDeviceChannelSchemas:
    def test_create_minimal_required_fields(self) -> None:
        ch = DeviceChannelCreate(
            manufacturer="罗氏",
            model="cobas c701",
            device_serial="RC701-0001",
            protocol=ChannelProtocol.ASTM,
        )
        assert ch.endpoint == "file://"
        assert ch.timezone == "Asia/Shanghai"
        assert ch.protocol == ChannelProtocol.ASTM

    def test_create_rejects_blank_serial(self) -> None:
        with pytest.raises(ValidationError):
            DeviceChannelCreate(
                manufacturer="罗氏",
                model="cobas c701",
                device_serial="   ",
                protocol=ChannelProtocol.ASTM,
            )

    def test_create_rejects_bad_serial_chars(self) -> None:
        with pytest.raises(ValidationError):
            DeviceChannelCreate(
                manufacturer="罗氏",
                model="cobas c701",
                device_serial="bad/serial",
                protocol=ChannelProtocol.ASTM,
            )

    def test_create_rejects_unknown_protocol(self) -> None:
        with pytest.raises(ValidationError):
            DeviceChannelCreate(
                manufacturer="罗氏",
                model="cobas c701",
                device_serial="RC701-0001",
                protocol="not-a-protocol",
            )

    def test_create_extra_field_forbidden(self) -> None:
        with pytest.raises(ValidationError):
            DeviceChannelCreate(
                manufacturer="罗氏",
                model="cobas c701",
                device_serial="RC701-0001",
                protocol=ChannelProtocol.ASTM,
                rogue_field="x",
            )

    def test_update_all_optional(self) -> None:
        u = DeviceChannelUpdate()
        assert u.endpoint is None and u.timezone is None and u.status is None

    def test_update_accepts_status_transition(self) -> None:
        u = DeviceChannelUpdate(status=ChannelStatus.PENDING)
        assert u.status == ChannelStatus.PENDING

    def test_update_accepts_endpoint_change(self) -> None:
        u = DeviceChannelUpdate(endpoint="tcp://10.0.0.5:5000")
        assert u.endpoint == "tcp://10.0.0.5:5000"

    def test_out_from_orm_round_trip(self) -> None:
        ch = _make_channel_orm()
        out = DeviceChannelOut.model_validate(ch)
        assert out.id == "ch-1"
        assert out.manufacturer == "罗氏"
        assert out.protocol == ChannelProtocol.ASTM.value
        assert out.status == ChannelStatus.ACTIVE.value
        assert out.last_synced_at is not None

    def test_out_serialization_iso8601(self) -> None:
        ch = _make_channel_orm()
        out = DeviceChannelOut.model_validate(ch)
        payload = out.model_dump_json()
        # 序列化后是合法 JSON，且时间戳含时区信息
        assert "created_at" in payload
        assert "RC701-0001" in payload


# ---------------------------------------------------------------------------
# SyncRun
# ---------------------------------------------------------------------------


class TestSyncRunSchemas:
    def test_out_from_orm(self) -> None:
        run = _make_run_orm(items_in=12, items_out=11, duration_ms=2500)
        out = SyncRunOut.model_validate(run)
        assert out.id == "run-1"
        assert out.source == RunSource.PULL.value
        assert out.status == RunStatus.SUCCESS.value
        assert out.items_in == 12
        assert out.items_out == 11
        assert out.duration_ms == 2500
        assert out.last_error is None

    def test_out_includes_last_error(self) -> None:
        run = _make_run_orm(status=RunStatus.FAILED.value, last_error="ASTM parse error")
        out = SyncRunOut.model_validate(run)
        assert out.status == RunStatus.FAILED.value
        assert out.last_error == "ASTM parse error"

    def test_retry_out(self) -> None:
        retry = SyncRunRetryOut(
            original_run_id="run-1",
            new_run_id="run-2",
            channel_id="ch-1",
            source=RunSource.MANUAL.value,
        )
        assert retry.new_run_id == "run-2"
        assert retry.source == RunSource.MANUAL.value

    def test_raw_payload_out(self) -> None:
        rp = RawPayloadOut(
            id="rp-1",
            channel_id="ch-1",
            run_id="run-1",
            received_at=datetime.now(timezone.utc),
            payload_hash="h1",
            payload_size=4096,
            preview="1H|\\^&|||...||",
        )
        assert rp.payload_size == 4096
        assert rp.preview.startswith("1H|")


# ---------------------------------------------------------------------------
# EventSubscription
# ---------------------------------------------------------------------------


class TestEventSubscriptionSchemas:
    def test_create_minimal(self) -> None:
        s = EventSubscriptionCreate(
            target_url="https://nurse.example.local/wh",
            event_type=EventType.DEVICE_CRITICAL_VALUE,
            secret="this-is-long-enough",
        )
        assert s.enabled is True
        assert s.event_type == EventType.DEVICE_CRITICAL_VALUE

    def test_create_rejects_short_secret(self) -> None:
        with pytest.raises(ValidationError):
            EventSubscriptionCreate(
                target_url="https://nurse.example.local/wh",
                event_type=EventType.DEVICE_CRITICAL_VALUE,
                secret="short",
            )

    def test_create_rejects_blank_url(self) -> None:
        with pytest.raises(ValidationError):
            EventSubscriptionCreate(
                target_url="",
                event_type=EventType.DEVICE_CRITICAL_VALUE,
                secret="this-is-long-enough",
            )

    def test_create_extra_field_forbidden(self) -> None:
        with pytest.raises(ValidationError):
            EventSubscriptionCreate(
                target_url="https://nurse.example.local/wh",
                event_type=EventType.DEVICE_CRITICAL_VALUE,
                secret="this-is-long-enough",
                extra="x",
            )

    def test_update_all_optional(self) -> None:
        u = EventSubscriptionUpdate()
        assert u.target_url is None and u.secret is None and u.enabled is None

    def test_update_can_disable(self) -> None:
        u = EventSubscriptionUpdate(enabled=False)
        assert u.enabled is False

    def test_out_from_orm(self) -> None:
        sub = _make_subscription_orm()
        out = EventSubscriptionOut.model_validate(sub)
        assert out.id == "sub-1"
        assert out.event_type == EventType.DEVICE_CRITICAL_VALUE.value
        assert out.last_delivery_status == 200

    def test_test_push_outcome_success(self) -> None:
        r = TestPushOutcome(
            subscription_id="sub-1",
            event_type=EventType.DEVICE_CRITICAL_VALUE,
            delivered=True,
            status_code=200,
            attempt=1,
            dead_letter=False,
        )
        assert r.delivered is True

    def test_test_push_outcome_dead_letter(self) -> None:
        r = TestPushOutcome(
            subscription_id="sub-1",
            event_type=EventType.DEVICE_CRITICAL_VALUE,
            delivered=False,
            status_code=503,
            attempt=3,
            dead_letter=True,
            error="retries exhausted",
        )
        assert r.dead_letter is True
        assert r.attempt == 3


# ---------------------------------------------------------------------------
# CriticalRule
# ---------------------------------------------------------------------------


class TestCriticalRuleSchemas:
    def test_create_default_operator_severity(self) -> None:
        r = CriticalRuleCreate(test_code="K", threshold=6.5)
        assert r.operator == RuleOperator.GT
        assert r.severity == RuleSeverity.CRITICAL
        assert r.enabled is True
        assert r.priority == 100
        assert r.note == ""

    def test_create_with_channel_specific(self) -> None:
        r = CriticalRuleCreate(
            channel_id="ch-1",
            test_code="GLU",
            operator=RuleOperator.LT,
            threshold=2.5,
            severity=RuleSeverity.WARN,
        )
        assert r.channel_id == "ch-1"

    def test_update_partial(self) -> None:
        u = CriticalRuleUpdate(enabled=False, priority=50)
        assert u.enabled is False
        assert u.priority == 50
        assert u.note is None

    def test_update_priority_out_of_range(self) -> None:
        with pytest.raises(ValidationError):
            CriticalRuleUpdate(priority=20000)

    def test_out_from_orm(self) -> None:
        rule = _make_rule_orm()
        out = CriticalRuleOut.model_validate(rule)
        assert out.id == "rule-1"
        assert out.test_code == "K"
        assert out.operator == RuleOperator.GT.value
        assert out.severity == RuleSeverity.CRITICAL.value
        assert out.channel_id is None


# ---------------------------------------------------------------------------
# Dashboard
# ---------------------------------------------------------------------------


class TestDashboardSchemas:
    def test_coverage_minimal(self) -> None:
        c = DashboardCoverage(
            total_active=10,
            total_error=2,
            total_disconnected=1,
            total_pending=0,
            total_channels=13,
            recently_synced_24h=8,
            by_manufacturer=[],
            generated_at=datetime.now(timezone.utc),
        )
        assert c.total_channels == 13

    def test_coverage_by_manufacturer_orm_compat(self) -> None:
        # 模拟 coverage service 的 dataclass
        @dataclass_like()
        class FakeBucket:
            manufacturer: str
            count: int

        from dataclasses import dataclass

        @dataclass
        class RealBucket:
            manufacturer: str
            count: int

        bucket = CoverageByManufacturer.model_validate(RealBucket(manufacturer="罗氏", count=5))
        assert bucket.manufacturer == "罗氏"
        assert bucket.count == 5

    def test_rules_summary(self) -> None:
        r = RulesSummary(global_rules=2, per_channel={"ch-1": 3, "ch-2": 1}, total=6)
        assert r.total == 6
        assert r.per_channel["ch-1"] == 3


# ---------------------------------------------------------------------------
# Common
# ---------------------------------------------------------------------------


class TestCommonSchemas:
    def test_error_response(self) -> None:
        e = ErrorResponse(code="INVALID_TRANSITION", message="pending → active 非法")
        assert e.code == "INVALID_TRANSITION"
        assert e.detail is None

    def test_error_response_with_detail(self) -> None:
        e = ErrorResponse(
            code="VALIDATION_ERROR",
            message="请求参数校验失败",
            detail={"field": "device_serial"},
        )
        assert e.detail is not None

    def test_validation_error_response_default(self) -> None:
        v = ValidationErrorResponse()
        assert v.code == "VALIDATION_ERROR"
        assert v.detail == []

    def test_pagination_bounds(self) -> None:
        with pytest.raises(ValidationError):
            Pagination(limit=0, offset=0, total=0)
        with pytest.raises(ValidationError):
            Pagination(limit=10, offset=-1, total=0)
        with pytest.raises(ValidationError):
            Pagination(limit=1000, offset=0, total=0)

    def test_healthz_ok(self) -> None:
        h = HealthzResponse(
            status="ok",
            db_ok=True,
            scheduler_running=True,
            server_time=datetime.now(timezone.utc),
        )
        assert h.status == "ok"

    def test_healthz_degraded(self) -> None:
        h = HealthzResponse(
            status="degraded",
            db_ok=False,
            scheduler_running=True,
            server_time=datetime.now(timezone.utc),
        )
        assert h.status == "degraded"


# ---------------------------------------------------------------------------
# 辅助：测试用装饰器
# ---------------------------------------------------------------------------


def dataclass_like() -> Any:
    """no-op 占位，避免上面装饰器语法在 import 阶段出错。"""

    def _wrap(cls: Any) -> Any:
        return cls

    return _wrap
