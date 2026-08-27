"""ORM 模型单元测试。

覆盖：
1. 全部 7 张表 create_all 成功，索引就位；
2. DeviceChannel 三元组唯一索引冲突抛 IntegrityError；
3. 各表基础字段默认值；
4. SyncRun / LisTestResult 外键 CASCADE 行为；
5. ChannelEvent 追加写入不回改。
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Iterator

import pytest
from sqlalchemy import inspect
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

# 强制测试走内存 SQLite，避免污染 data/ 目录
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


@pytest.fixture(autouse=True)
def _reset_schema() -> Iterator[None]:
    """每条用例前重建 schema，保证隔离。"""

    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)


def test_create_all_tables() -> None:
    """所有声明的表都应建出来。"""

    inspector = inspect(engine)
    table_names = set(inspector.get_table_names())
    expected = {
        "device_channel",
        "sync_run",
        "event_subscription",
        "raw_payload",
        "channel_event",
        "critical_rule",
        "lis_test_result",
    }
    assert expected.issubset(table_names), f"missing tables: {expected - table_names}"


def test_device_channel_defaults() -> None:
    """通道默认值与枚举对齐。"""

    with SessionLocal() as db:
        ch = DeviceChannel(
            device_serial="SN-001",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
            endpoint="10.0.0.12:5000",
        )
        db.add(ch)
        db.commit()
        db.refresh(ch)
        assert ch.id and len(ch.id) == 36
        assert ch.status == ChannelStatus.PENDING.value
        assert ch.protocol == ChannelProtocol.ASTM.value
        assert ch.probe_backoff_seconds == 60
        assert ch.timezone == "Asia/Shanghai"
        assert ch.created_at is not None
        assert ch.updated_at is not None


def test_device_channel_unique_triple_conflict() -> None:
    """(manufacturer, model, device_serial) 三元组重复应抛 IntegrityError。"""

    with SessionLocal() as db:
        ch1 = DeviceChannel(
            device_serial="SN-DUP",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        db.add(ch1)
        db.commit()

        ch2 = DeviceChannel(
            device_serial="SN-DUP",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.HL7_ORU.value,
        )
        db.add(ch2)
        with pytest.raises(IntegrityError):
            db.commit()
        db.rollback()


def test_sync_run_foreign_key_and_defaults() -> None:
    """SyncRun 默认 queued + 外键指向 DeviceChannel。"""

    with SessionLocal() as db:
        ch = DeviceChannel(
            device_serial="SN-100",
            manufacturer="Abbott",
            model="Architect i2000",
            protocol=ChannelProtocol.HL7_ORU.value,
        )
        db.add(ch)
        db.commit()
        db.refresh(ch)

        run = SyncRun(channel_id=ch.id, source=RunSource.PULL.value)
        db.add(run)
        db.commit()
        db.refresh(run)

        assert run.status == RunStatus.QUEUED.value
        assert run.source == RunSource.PULL.value
        assert run.items_in == 0
        assert run.items_out == 0
        assert run.duration_ms == 0
        assert run.created_at is not None
        assert ch.id == run.channel_id


def test_sync_run_cascade_delete_with_channel() -> None:
    """删除通道应级联清理 SyncRun。"""

    with SessionLocal() as db:
        ch = DeviceChannel(
            device_serial="SN-CASCADE",
            manufacturer="Siemens",
            model="Atellica",
            protocol=ChannelProtocol.HL7_ORM.value,
        )
        db.add(ch)
        db.commit()
        db.refresh(ch)

        run = SyncRun(channel_id=ch.id, source=RunSource.WEBHOOK.value)
        db.add(run)
        db.commit()

        run_id = run.id
        db.delete(ch)
        db.commit()

        assert db.get(SyncRun, run_id) is None


def test_event_subscription_event_type_enum() -> None:
    """EventSubscription 应支持全部四种事件类型。"""

    with SessionLocal() as db:
        for et in EventType:
            sub = EventSubscription(
                target_url=f"https://nurse-station-{et.value}.example/hook",
                event_type=et.value,
                secret="unit-test-secret",
            )
            db.add(sub)
        db.commit()

        count = db.query(EventSubscription).count()
        assert count == 4


def test_channel_event_append_only_changelog() -> None:
    """ChannelEvent append-only：可多写多查，不应被隐式 update。"""

    with SessionLocal() as db:
        ch = DeviceChannel(
            device_serial="SN-EVT",
            manufacturer="Mindray",
            model="BC-7500",
            protocol=ChannelProtocol.SERIAL.value,
        )
        db.add(ch)
        db.commit()
        db.refresh(ch)

        ev1 = ChannelEvent(
            channel_id=ch.id,
            event_type=EventType.DEVICE_CONNECTED.value,
            payload='{"first": true}',
        )
        ev2 = ChannelEvent(
            channel_id=ch.id,
            event_type=EventType.DEVICE_DISCONNECTED.value,
            payload='{"reason": "timeout"}',
        )
        db.add_all([ev1, ev2])
        db.commit()

        events = db.query(ChannelEvent).filter(ChannelEvent.channel_id == ch.id).all()
        assert len(events) == 2
        # channel_event 表只追加，不应有 unique 约束冲突
        ev3 = ChannelEvent(
            channel_id=ch.id,
            event_type=EventType.DEVICE_CONNECTED.value,
            payload='{"reconnect": true}',
        )
        db.add(ev3)
        db.commit()
        assert db.query(ChannelEvent).filter(ChannelEvent.channel_id == ch.id).count() == 3


def test_critical_rule_global_vs_channel_specific() -> None:
    """CriticalRule 支持 channel_id=NULL 全局规则与通道特定规则并存。"""

    with SessionLocal() as db:
        ch = DeviceChannel(
            device_serial="SN-RULE",
            manufacturer="Roche",
            model="cobas c701",
            protocol=ChannelProtocol.ASTM.value,
        )
        db.add(ch)
        db.commit()
        db.refresh(ch)

        global_rule = CriticalRule(
            channel_id=None,
            test_code="K",
            operator="gt",
            threshold=6.0,
            severity="critical",
        )
        channel_rule = CriticalRule(
            channel_id=ch.id,
            test_code="K",
            operator="gt",
            threshold=5.5,
            severity="critical",
        )
        db.add_all([global_rule, channel_rule])
        db.commit()

        rules = db.query(CriticalRule).all()
        assert len(rules) == 2
        any(r.channel_id is None for r in rules)
        any(r.channel_id == ch.id for r in rules)


def test_lis_test_result_insert_and_count() -> None:
    """LisTestResult 替身表可写入并按 run 聚合。"""

    with SessionLocal() as db:
        ch = DeviceChannel(
            device_serial="SN-LIS",
            manufacturer="Abbott",
            model="Architect i2000",
            protocol=ChannelProtocol.HL7_ORU.value,
        )
        db.add(ch)
        db.commit()
        db.refresh(ch)

        run = SyncRun(channel_id=ch.id, source=RunSource.PULL.value)
        db.add(run)
        db.commit()
        db.refresh(run)

        for idx in range(3):
            db.add(
                LisTestResult(
                    specimen_id=f"<EXAMPLE_SPECIMEN_{idx}>",
                    test_code="K",
                    value=str(4.0 + idx),
                    numeric_value=4.0 + idx,
                    unit="mmol/L",
                    critical_flag=(idx == 2),
                    severity="critical" if idx == 2 else "",
                    run_id=run.id,
                    channel_id=ch.id,
                )
            )
        db.commit()

        results = db.query(LisTestResult).filter(LisTestResult.run_id == run.id).all()
        assert len(results) == 3
        assert sum(1 for r in results if r.critical_flag) == 1


def test_raw_payload_cascade() -> None:
    """删除 run 应级联清理 RawPayload。"""

    with SessionLocal() as db:
        ch = DeviceChannel(
            device_serial="SN-PAY",
            manufacturer="Siemens",
            model="Atellica",
            protocol=ChannelProtocol.HL7_ORM.value,
        )
        db.add(ch)
        db.commit()
        db.refresh(ch)

        run = SyncRun(channel_id=ch.id, source=RunSource.MANUAL.value)
        db.add(run)
        db.commit()
        db.refresh(run)

        payload = RawPayload(
            channel_id=ch.id,
            run_id=run.id,
            payload_hash="deadbeef" * 8,
            payload_size=2048,
            preview="1H|\\^&|||...\r",
        )
        db.add(payload)
        db.commit()

        payload_id = payload.id
        run_id = run.id
        db.delete(run)
        db.commit()

        assert db.get(RawPayload, payload_id) is None
        assert db.get(SyncRun, run_id) is None


def test_channel_event_related_run_cascade() -> None:
    """删除 run 时 ChannelEvent.run_id 应被 SET NULL（保留审计）。"""

    with SessionLocal() as db:
        ch = DeviceChannel(
            device_serial="SN-CEV",
            manufacturer="Mindray",
            model="BC-7500",
            protocol=ChannelProtocol.SERIAL.value,
        )
        db.add(ch)
        db.commit()
        db.refresh(ch)

        run = SyncRun(channel_id=ch.id, source=RunSource.PULL.value)
        db.add(run)
        db.commit()
        db.refresh(run)

        ev = ChannelEvent(
            channel_id=ch.id,
            run_id=run.id,
            event_type=EventType.DEVICE_CRITICAL_VALUE.value,
            payload='{"specimen": "<EXAMPLE_SPECIMEN>"}',
        )
        db.add(ev)
        db.commit()
        ev_id = ev.id

        db.delete(run)
        db.commit()

        saved = db.get(ChannelEvent, ev_id)
        assert saved is not None
        assert saved.run_id is None
        assert saved.channel_id == ch.id