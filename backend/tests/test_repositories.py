"""Repository 层单元测试。

覆盖 7 个 repository 的核心方法：
1. create / get / list_* / update_* / delete
2. 唯一索引冲突抛 IntegrityError
3. CASCADE / SET NULL 行为
4. 领域方法（list_active / list_matching / count_by_status / list_enabled 等）
"""

from __future__ import annotations

import os
from collections.abc import Iterator

import pytest
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

# 强制测试走内存 SQLite
os.environ["DATABASE_URL"] = "sqlite:///:memory:"

from backend.app.database import Base, SessionLocal, engine  # noqa: E402
from backend.app.models import (  # noqa: E402
    ChannelEvent,
    ChannelProtocol,
    ChannelStatus,
    CriticalRule,
    DeviceChannel,
    EventSubscription,
    EventType,
    LisTestResult,
    RawPayload,
    RunSource,
    RunStatus,
    SyncRun,
)
from backend.app.repositories import (  # noqa: E402
    ChannelEventRepository,
    CriticalRuleRepository,
    DeviceChannelRepository,
    EventSubscriptionRepository,
    LisTestResultRepository,
    RawPayloadRepository,
    SyncRunRepository,
)


@pytest.fixture(autouse=True)
def _reset_schema() -> Iterator[None]:
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)


# ============================================================
# DeviceChannelRepository
# ============================================================


def test_device_channel_create_get() -> None:
    repo = DeviceChannelRepository()
    with SessionLocal() as db:
        ch = repo.create(
            db,
            device_serial="SN-001",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
            endpoint="10.0.0.12:5000",
        )
        fetched = repo.get(db, ch.id)
        assert fetched is not None
        assert fetched.device_serial == "SN-001"
        assert fetched.status == ChannelStatus.PENDING.value


def test_device_channel_unique_triple_conflict() -> None:
    repo = DeviceChannelRepository()
    with SessionLocal() as db:
        repo.create(
            db,
            device_serial="SN-DUP",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        with pytest.raises(IntegrityError):
            repo.create(
                db,
                device_serial="SN-DUP",
                manufacturer="Roche",
                model="cobas c701",
                protocol=ChannelProtocol.HL7_ORU.value,
            )
        SessionLocal().rollback()


def test_device_channel_get_by_serial() -> None:
    repo = DeviceChannelRepository()
    with SessionLocal() as db:
        repo.create(
            db,
            device_serial="SN-LOKUP",
            manufacturer="Abbott",
            model="Architect i2000",
            protocol=ChannelProtocol.HL7_ORU.value,
        )
        found = repo.get_by_serial(
            db,
            manufacturer="Abbott",
            model="Architect i2000",
            device_serial="SN-LOKUP",
        )
        assert found is not None
        assert found.manufacturer == "Abbott"


def test_device_channel_get_by_serial_missing() -> None:
    repo = DeviceChannelRepository()
    with SessionLocal() as db:
        assert repo.get_by_serial(
            db,
            manufacturer="NoOne",
            model="Ghost",
            device_serial="SN-MISSING",
        ) is None


def test_device_channel_list_active_and_by_status() -> None:
    repo = DeviceChannelRepository()
    with SessionLocal() as db:
        for idx in range(5):
            repo.create(
                db,
                device_serial=f"SN-ACT-{idx}",
                manufacturer="Roche",
                model="cobas c701",
                protocol=ChannelProtocol.ASTM.value,
            )
            ch = repo.list_all(db)[-1]
            repo.update_status(db, ch.id, ChannelStatus.ACTIVE.value)
        for idx in range(3):
            repo.create(
                db,
                device_serial=f"SN-ERR-{idx}",
                manufacturer="Abbott",
                model="Architect i2000",
                protocol=ChannelProtocol.HL7_ORU.value,
            )
            ch = repo.list_all(db)[-1]
            repo.update_status(db, ch.id, ChannelStatus.ERROR.value)

        actives = repo.list_active(db)
        errors = repo.list_by_status(db, ChannelStatus.ERROR.value)
        assert len(actives) == 5
        assert len(errors) == 3


def test_device_channel_update_endpoint_and_probe_backoff() -> None:
    repo = DeviceChannelRepository()
    with SessionLocal() as db:
        ch = repo.create(
            db,
            device_serial="SN-UPD",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        repo.update_endpoint(db, ch.id, "10.0.0.99:6000")
        repo.update_probe_backoff(db, ch.id, 120)
        ch = repo.get(db, ch.id)
        assert ch is not None
        assert ch.endpoint == "10.0.0.99:6000"
        assert ch.probe_backoff_seconds == 120


def test_device_channel_stamp_last_synced_at_marks_active() -> None:
    repo = DeviceChannelRepository()
    with SessionLocal() as db:
        ch = repo.create(
            db,
            device_serial="SN-SYNC",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        repo.stamp_last_synced_at(db, ch.id)
        ch = repo.get(db, ch.id)
        assert ch is not None
        assert ch.status == ChannelStatus.ACTIVE.value
        assert ch.last_synced_at is not None


def test_device_channel_delete_cascades() -> None:
    repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = repo.create(
            db,
            device_serial="SN-CASC",
            manufacturer="Siemens",
            model="Atellica",
            protocol=ChannelProtocol.HL7_ORM.value,
        )
        run = run_repo.create(db, channel_id=ch.id)
        run_id = run.id

        assert repo.delete(db, ch.id) is True
        assert db.get(SyncRun, run_id) is None


def test_device_channel_list_manufacturers_and_count_by_status() -> None:
    repo = DeviceChannelRepository()
    with SessionLocal() as db:
        fixtures = [
            ("Roche", "Roche", "SN-RC-1"),
            ("Roche", "Roche", "SN-RC-2"),
            ("Abbott", "Abbott", "SN-AB-1"),
            ("Abbott", "Abbott", "SN-AB-2"),
            ("Abbott", "Abbott", "SN-AB-3"),
            ("Siemens", "Siemens", "SN-SI-1"),
        ]
        for manufacturer, model, serial in fixtures:
            repo.create(
                db,
                device_serial=serial,
                manufacturer=manufacturer,
                model=model,
                protocol=ChannelProtocol.HL7_ORU.value,
            )

        manufacturers = repo.list_manufacturers(db)
        assert manufacturers == ["Abbott", "Roche", "Siemens"]

        counts = repo.count_by_status(db)
        assert counts == {ChannelStatus.PENDING.value: 6}


# ============================================================
# SyncRunRepository
# ============================================================


def test_sync_run_create_and_default_status() -> None:
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-RUN",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        run = run_repo.create(db, channel_id=ch.id)
        assert run.status == RunStatus.QUEUED.value
        assert run.source == RunSource.PULL.value
        assert run.items_in == 0
        assert run.items_out == 0


def test_sync_run_list_by_channel_and_status() -> None:
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch1 = ch_repo.create(
            db,
            device_serial="SN-RUN-1",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        ch2 = ch_repo.create(
            db,
            device_serial="SN-RUN-2",
            manufacturer="Abbott",
            model="Architect i2000",
            protocol=ChannelProtocol.HL7_ORU.value,
        )
        for _ in range(3):
            run_repo.create(db, channel_id=ch1.id)
        for _ in range(2):
            run_repo.create(db, channel_id=ch2.id, source=RunSource.MANUAL.value)

        c1_runs = run_repo.list_by_channel(db, ch1.id)
        c2_runs = run_repo.list_by_channel(db, ch2.id)
        assert len(c1_runs) == 3
        assert len(c2_runs) == 2

        manual_runs = run_repo.list_by_status(db, RunStatus.QUEUED.value, limit=10)
        assert len(manual_runs) == 5


def test_sync_run_filtered_with_pagination() -> None:
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-PAG",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        for _ in range(7):
            run_repo.create(db, channel_id=ch.id)

        page1, total = run_repo.list_filtered(db, channel_id=ch.id, limit=3, offset=0)
        page2, _ = run_repo.list_filtered(db, channel_id=ch.id, limit=3, offset=3)
        page3, _ = run_repo.list_filtered(db, channel_id=ch.id, limit=3, offset=6)
        assert total == 7
        assert len(page1) == 3
        assert len(page2) == 3
        assert len(page3) == 1


def test_sync_run_mark_started_and_finished() -> None:
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-FIN",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        run = run_repo.create(db, channel_id=ch.id)
        run_repo.mark_started(db, run.id)
        run_repo.mark_finished(
            db,
            run.id,
            success=True,
            items_in=10,
            items_out=8,
            duration_ms=1234,
        )
        run = run_repo.get(db, run.id)
        assert run is not None
        assert run.status == RunStatus.SUCCESS.value
        assert run.started_at is not None
        assert run.finished_at is not None
        assert run.items_out == 8
        assert run.duration_ms == 1234


def test_sync_run_update_status_extra_fields_rejected() -> None:
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-BAD",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        run = run_repo.create(db, channel_id=ch.id)
        with pytest.raises(AttributeError):
            run_repo.update_status(db, run.id, RunStatus.RUNNING.value, nonexistent_field=1)


def test_sync_run_count_since() -> None:
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-CNT",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        for _ in range(4):
            run_repo.create(db, channel_id=ch.id)

        from datetime import datetime, timedelta, timezone

        since = datetime.now(timezone.utc) - timedelta(hours=1)
        assert run_repo.count_since(db, since) == 4

        future = datetime.now(timezone.utc) + timedelta(hours=1)
        assert run_repo.count_since(db, future) == 0


def test_sync_run_latest_by_channel() -> None:
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-LAT",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        first = run_repo.create(db, channel_id=ch.id)
        second = run_repo.create(db, channel_id=ch.id)

        latest = run_repo.latest_by_channel(db, ch.id)
        assert latest is not None
        assert latest.id == second.id
        assert latest.id != first.id


# ============================================================
# EventSubscriptionRepository
# ============================================================


def test_event_subscription_create_and_get() -> None:
    repo = EventSubscriptionRepository()
    with SessionLocal() as db:
        sub = repo.create(
            db,
            target_url="https://nurse-station.example/hook",
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            secret="super-secret-1234",
        )
        fetched = repo.get(db, sub.id)
        assert fetched is not None
        assert fetched.target_url == "https://nurse-station.example/hook"
        assert fetched.secret == "super-secret-1234"
        assert fetched.enabled is True


def test_event_subscription_list_by_event_type() -> None:
    repo = EventSubscriptionRepository()
    with SessionLocal() as db:
        repo.create(
            db,
            target_url="https://nurse.example/hook",
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            secret="secret-a",
        )
        repo.create(
            db,
            target_url="https://nurse2.example/hook",
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            secret="secret-b",
        )
        repo.create(
            db,
            target_url="https://admin.example/hook",
            event_type=EventType.DEVICE_SYNC_FAILED.value,
            secret="secret-c",
        )
        critical_subs = repo.list_by_event_type(
            db, EventType.DEVICE_CRITICAL_VALUE.value
        )
        sync_failed_subs = repo.list_by_event_type(
            db, EventType.DEVICE_SYNC_FAILED.value
        )
        assert len(critical_subs) == 2
        assert len(sync_failed_subs) == 1


def test_event_subscription_list_enabled_excludes_disabled() -> None:
    repo = EventSubscriptionRepository()
    with SessionLocal() as db:
        sub1 = repo.create(
            db,
            target_url="https://a.example/hook",
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            secret="x-secret-1234",
        )
        sub2 = repo.create(
            db,
            target_url="https://b.example/hook",
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            secret="y-secret-5678",
        )
        repo.set_enabled(db, sub2.id, False)

        enabled = repo.list_enabled(db)
        assert len(enabled) == 1
        assert enabled[0].id == sub1.id


def test_event_subscription_update_delivery() -> None:
    repo = EventSubscriptionRepository()
    with SessionLocal() as db:
        sub = repo.create(
            db,
            target_url="https://nurse.example/hook",
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            secret="deliver-test-secret",
        )
        from datetime import datetime, timezone

        now = datetime.now(timezone.utc)
        repo.update_delivery(
            db,
            sub.id,
            last_delivery_at=now,
            last_delivery_status=200,
        )
        fetched = repo.get(db, sub.id)
        assert fetched is not None
        assert fetched.last_delivery_status == 200
        # SQLite drops tzinfo on round-trip; compare wall-clock timestamp
        assert fetched.last_delivery_at is not None
        assert fetched.last_delivery_at.replace(tzinfo=timezone.utc) == now


def test_event_subscription_get_by_target_url() -> None:
    repo = EventSubscriptionRepository()
    with SessionLocal() as db:
        repo.create(
            db,
            target_url="https://dedup.example/hook",
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            secret="dup-test-secret",
        )
        found = repo.get_by_target_url(
            db,
            target_url="https://dedup.example/hook",
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
        )
        assert found is not None


def test_event_subscription_validate_event_type() -> None:
    assert EventSubscriptionRepository.validate_event_type("device.critical_value") is True
    assert EventSubscriptionRepository.validate_event_type("device.unknown") is False


def test_event_subscription_delete() -> None:
    repo = EventSubscriptionRepository()
    with SessionLocal() as db:
        sub = repo.create(
            db,
            target_url="https://del.example/hook",
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            secret="del-test-secret",
        )
        assert repo.delete(db, sub.id) is True
        assert repo.delete(db, sub.id) is False  # already gone


# ============================================================
# RawPayloadRepository
# ============================================================


def test_raw_payload_create_truncates_preview() -> None:
    repo = RawPayloadRepository()
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-PAY",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        run = run_repo.create(db, channel_id=ch.id)
        big_preview = "X" * 8000
        payload = repo.create(
            db,
            channel_id=ch.id,
            run_id=run.id,
            payload_hash="abc123" * 10 + "abcdef",
            payload_size=8000,
            preview=big_preview,
        )
        assert len(payload.preview) == 4096


def test_raw_payload_get_by_run() -> None:
    repo = RawPayloadRepository()
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-PL",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        run = run_repo.create(db, channel_id=ch.id)
        for idx in range(3):
            repo.create(
                db,
                channel_id=ch.id,
                run_id=run.id,
                payload_hash=f"hash-{idx}",
                payload_size=100,
                preview=f"preview-{idx}",
            )

        payloads = repo.get_by_run(db, run.id)
        assert len(payloads) == 3
        assert repo.count_by_run(db, run.id) == 3


def test_raw_payload_get_latest_by_channel() -> None:
    repo = RawPayloadRepository()
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-LP",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        run1 = run_repo.create(db, channel_id=ch.id)
        run2 = run_repo.create(db, channel_id=ch.id)
        repo.create(
            db,
            channel_id=ch.id,
            run_id=run1.id,
            payload_hash="h1",
            payload_size=10,
            preview="older",
        )
        repo.create(
            db,
            channel_id=ch.id,
            run_id=run2.id,
            payload_hash="h2",
            payload_size=10,
            preview="newest",
        )

        latest = repo.get_latest_by_channel(db, ch.id)
        assert latest is not None
        assert latest.preview == "newest"


# ============================================================
# ChannelEventRepository
# ============================================================


def test_channel_event_append_and_list_by_channel() -> None:
    repo = ChannelEventRepository()
    ch_repo = DeviceChannelRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-EV",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        for idx in range(3):
            repo.append(
                db,
                event_type=EventType.DEVICE_CRITICAL_VALUE.value,
                payload=f'{{"seq": {idx}}}',
                channel_id=ch.id,
            )

        events = repo.list_by_channel(db, ch.id)
        assert len(events) == 3
        assert repo.count_by_type(db, EventType.DEVICE_CRITICAL_VALUE.value) == 3


def test_channel_event_list_by_subscription() -> None:
    repo = ChannelEventRepository()
    sub_repo = EventSubscriptionRepository()
    with SessionLocal() as db:
        sub = sub_repo.create(
            db,
            target_url="https://deliveries.example/hook",
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            secret="delivery-test-secret",
        )
        for idx in range(5):
            repo.append(
                db,
                event_type=EventType.DEVICE_CRITICAL_VALUE.value,
                payload=f'{{"attempt": {idx}}}',
                subscription_id=sub.id,
                attempt=idx + 1,
                status_code=200 if idx % 2 == 0 else 500,
                dead_letter=(idx == 4),
            )

        events = repo.list_by_subscription(db, sub.id)
        assert len(events) == 5
        assert repo.count_dead_letters(db, subscription_id=sub.id) == 1


def test_channel_event_run_set_null_on_delete() -> None:
    repo = ChannelEventRepository()
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-RS",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        run = run_repo.create(db, channel_id=ch.id)
        ev = repo.append(
            db,
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            payload='{"trace": 1}',
            channel_id=ch.id,
            run_id=run.id,
        )
        ev_id = ev.id

        db.delete(run)
        db.commit()
        saved = db.get(ChannelEvent, ev_id)
        assert saved is not None
        assert saved.run_id is None
        assert saved.channel_id == ch.id


# ============================================================
# CriticalRuleRepository
# ============================================================


def test_critical_rule_create_and_list_matching() -> None:
    repo = CriticalRuleRepository()
    ch_repo = DeviceChannelRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-RL",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        repo.create(
            db,
            channel_id=ch.id,
            test_code="K",
            operator="gt",
            threshold=5.5,
            priority=10,
        )
        repo.create(
            db,
            channel_id=None,
            test_code="K",
            operator="gt",
            threshold=6.0,
            priority=100,
        )
        repo.create(
            db,
            channel_id=None,
            test_code="GLU",
            operator="gt",
            threshold=10.0,
            priority=100,
        )

        matching = repo.list_matching(db, channel_id=ch.id, test_code="K")
        assert len(matching) == 2
        # 通道特定规则 priority=10 排在全局 priority=100 之前
        assert matching[0].priority == 10
        assert matching[1].priority == 100

        # 查 GLU：只命中全局规则
        glu_rules = repo.list_matching(db, channel_id=ch.id, test_code="GLU")
        assert len(glu_rules) == 1
        assert glu_rules[0].channel_id is None


def test_critical_rule_enable_disable() -> None:
    repo = CriticalRuleRepository()
    with SessionLocal() as db:
        rule = repo.create(
            db,
            channel_id=None,
            test_code="K",
            operator="gt",
            threshold=6.0,
        )
        assert rule.enabled is True

        repo.disable(db, rule.id)
        rule = repo.get(db, rule.id)
        assert rule is not None
        assert rule.enabled is False

        repo.enable(db, rule.id)
        rule = repo.get(db, rule.id)
        assert rule is not None
        assert rule.enabled is True


def test_critical_rule_count_per_channel() -> None:
    repo = CriticalRuleRepository()
    ch_repo = DeviceChannelRepository()
    with SessionLocal() as db:
        ch1 = ch_repo.create(
            db,
            device_serial="SN-RC1",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        ch2 = ch_repo.create(
            db,
            device_serial="SN-RC2",
            manufacturer="Abbott",
            model="Architect i2000",
            protocol=ChannelProtocol.HL7_ORU.value,
        )
        repo.create(
            db,
            channel_id=None,
            test_code="K",
            operator="gt",
            threshold=6.0,
        )
        repo.create(
            db,
            channel_id=None,
            test_code="GLU",
            operator="gt",
            threshold=10.0,
        )
        repo.create(
            db,
            channel_id=ch1.id,
            test_code="K",
            operator="gt",
            threshold=5.5,
        )
        repo.create(
            db,
            channel_id=ch2.id,
            test_code="K",
            operator="gt",
            threshold=6.5,
        )

        counts = repo.count_per_channel(db)
        assert counts["__global__"] == 2
        assert counts[ch1.id] == 1
        assert counts[ch2.id] == 1


# ============================================================
# LisTestResultRepository
# ============================================================


def test_lis_test_result_insert_and_count_by_run() -> None:
    repo = LisTestResultRepository()
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-LIS",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        run = run_repo.create(db, channel_id=ch.id)

        for idx in range(4):
            repo.insert(
                db,
                specimen_id=f"<EXAMPLE_SPECIMEN_{idx}>",
                test_code="K",
                value=str(4.0 + idx),
                numeric_value=4.0 + idx,
                unit="mmol/L",
                critical_flag=(idx >= 3),
                severity="critical" if idx >= 3 else "",
                run_id=run.id,
                channel_id=ch.id,
            )

        assert repo.count_by_run(db, run.id) == 4
        assert repo.count_critical_by_run(db, run.id) == 1
        critical = repo.list_critical_by_run(db, run.id)
        assert len(critical) == 1
        assert critical[0].test_code == "K"


def test_lis_test_result_delete_by_run() -> None:
    repo = LisTestResultRepository()
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-LDR",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        run = run_repo.create(db, channel_id=ch.id)
        for idx in range(3):
            repo.insert(
                db,
                specimen_id=f"<EXAMPLE_SPECIMEN_D_{idx}>",
                test_code="K",
                value=str(idx),
                run_id=run.id,
                channel_id=ch.id,
            )

        assert repo.delete_by_run(db, run.id) == 3
        assert repo.count_by_run(db, run.id) == 0


def test_lis_test_result_bulk_insert() -> None:
    repo = LisTestResultRepository()
    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-BLK",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        run = run_repo.create(db, channel_id=ch.id)
        repo.bulk_insert(
            db,
            [
                {
                    "specimen_id": "<EXAMPLE_SPECIMEN_BULK_0>",
                    "test_code": "K",
                    "value": "4.0",
                    "run_id": run.id,
                    "channel_id": ch.id,
                },
                {
                    "specimen_id": "<EXAMPLE_SPECIMEN_BULK_1>",
                    "test_code": "GLU",
                    "value": "5.5",
                    "run_id": run.id,
                    "channel_id": ch.id,
                },
            ],
        )
        assert repo.count_by_run(db, run.id) == 2


# ============================================================
# 跨 repository 协同
# ============================================================


def test_repositories_cascade_channel_delete_clears_all() -> None:
    """删除通道应级联清理 SyncRun / RawPayload / LisTestResult，ChannelEvent 保留为审计。"""

    ch_repo = DeviceChannelRepository()
    run_repo = SyncRunRepository()
    payload_repo = RawPayloadRepository()
    lis_repo = LisTestResultRepository()
    ev_repo = ChannelEventRepository()

    with SessionLocal() as db:
        ch = ch_repo.create(
            db,
            device_serial="SN-CROSS",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        run = run_repo.create(db, channel_id=ch.id)
        payload_repo.create(
            db,
            channel_id=ch.id,
            run_id=run.id,
            payload_hash="h-cross",
            payload_size=10,
            preview="x",
        )
        lis_repo.insert(
            db,
            specimen_id="<EXAMPLE_SPECIMEN_CROSS>",
            test_code="K",
            value="4.0",
            run_id=run.id,
            channel_id=ch.id,
        )
        ev_repo.append(
            db,
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            payload='{"x": 1}',
            channel_id=ch.id,
            run_id=run.id,
        )

        ch_id = ch.id
        ch_repo.delete(db, ch_id)

        # SyncRun / RawPayload / LisTestResult 全部级联清除
        assert db.query(SyncRun).count() == 0
        assert db.query(RawPayload).count() == 0
        assert db.query(LisTestResult).count() == 0
        # ChannelEvent 因 ON DELETE SET NULL 而保留（审计）
        assert db.query(ChannelEvent).count() == 1
        saved_ev = db.query(ChannelEvent).first()
        assert saved_ev is not None
        assert saved_ev.channel_id is None
        assert saved_ev.run_id is None
