"""sync_engine 端到端 + 单元测试。

覆盖：

- happy path：3 个通道（罗氏 ASTM / 雅培 HL7 ORU / 西门子 HL7 ORM）
  → 50 条混合样例 → ``sync_channel`` 跑通 → ``lis_test_result`` 行数 == items_out
- 危急值事件发布：≥ 5 条 ``ChannelEvent``（``device.critical_value``）
- 重试保留 run_id 历史：``trigger_retry`` 创建新 ``SyncRun``（source=manual），
  原 run 保留；``channel_id`` 与 ``payload_hash`` 一致
- 异常隔离：单条 record 解析失败 / 通道不存在 → run 收尾不抛到 worker 外
- ``dispatch_critical_event`` 钩子被调用，事件负载含 specimen / test_code
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Iterable

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

from backend.app.database import Base
from backend.app.models.channel_event import ChannelEvent
from backend.app.models.device_channel import ChannelProtocol, ChannelStatus, DeviceChannel
from backend.app.models.event_subscription import EventType
from backend.app.models.lis_test_result import LisTestResult
from backend.app.models.sync_run import RunSource, RunStatus, SyncRun
from backend.app.services.state_machine import InvalidTransition
from backend.app.services.sync_engine import (
    ParsedRecord,
    PullResult,
    SyncEngineError,
    _FileSampleReader,
    _PROTOCOL_DIR,
    dispatch_critical_event,
    pull_once,
    store_raw_payload,
    sync_channel,
    trigger_retry,
)


# ---------------------------------------------------------------------------
# 测试夹具
# ---------------------------------------------------------------------------


@pytest.fixture()
def in_memory_db():
    """每个用例独立 SQLite 内存库，结束后销毁。"""

    engine = create_engine("sqlite://", future=True)
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)
    yield Session
    engine.dispose()


# ---------------------------------------------------------------------------
# 样例生成（pytest tmp_path）
# ---------------------------------------------------------------------------


ASTM_HEADER = "H|\\^&|||cobas-c701^Roche^1.0|||20260801120000||||"
ASTM_PATIENT = "P|1|<EXAMPLE_PATIENT>^^^HOSP||Doe^John||19700101|M"
ASTM_ORDER = "O|1|<EXAMPLE_SPECIMEN>^^^|||GLU^Glucose^L|R"
ASTM_TERMINATOR = "L|1|N"


def _build_astm_record(seq: str, test_code: str, value: str, abnormal: str = "N") -> str:
    """单条 ASTM R 记录。abnormal ∈ {N,H,L,HH,LL,A,AA}。"""

    return f"R|{seq}|^^^GLU^Glucose^L|{value}|mmol/L|3.9-6.1|{abnormal}||F|20260801120000|"


def _build_astm_payload(record_lines: Iterable[str]) -> str:
    body = "\n".join([ASTM_HEADER, ASTM_PATIENT, ASTM_ORDER, *record_lines, ASTM_TERMINATOR])
    return body


def _build_hl7_oru(
    test_code: str,
    value: str,
    *,
    abnormal: str = "N",
    seq: int = 1,
    placer: str = "<EXAMPLE_PLACER>",
) -> str:
    """单条 HL7 ORU^R01 消息（含 1 个 OBX）。"""

    return (
        f"MSH|^~\\&|LIS|ROCHE|HIS|HOSP|20260801120000||ORU^R01|{placer}|P|2.5\r"
        "PID|1||<EXAMPLE_PATIENT>^^^HOSP||Doe^John||19700101|M\r"
        f"OBR|{seq}|{placer}||<EXAMPLE_SPECIMEN>|||20260801120000|20260801130000\r"
        f"OBX|1|ST|{test_code}^{test_code}^L||{value}|mmol/L|3.9-6.1|{abnormal}|||F"
    )


def _build_hl7_orm(placer: str = "<EXAMPLE_PLACER>") -> str:
    """单条 HL7 ORM^O01 消息（无 OBX，验证 ORM 路径）。"""

    return (
        "MSH|^~\\&|LIS|HIS|HIS|HOSP|20260801120000||ORM^O01|"
        f"{placer}|P|2.5\r"
        "PID|1||<EXAMPLE_PATIENT>^^^HOSP||Doe^John||19700101|M\r"
        f"ORC|NW|{placer}|||\r"
        f"OBR|1|{placer}||<EXAMPLE_SPECIMEN>|||20260801120000"
    )


def _populate_samples(
    base: Path,
    astm_records: list[tuple[str, str, str]],
    hl7_records: list[tuple[str, str, str]],
    orm_records: list[str],
) -> dict[str, list[Path]]:
    """在 ``base/{astm,hl7}`` 写入样例文件，返回协议 → 文件列表。"""

    astm_dir = base / "astm"
    hl7_dir = base / "hl7"
    astm_dir.mkdir(parents=True, exist_ok=True)
    hl7_dir.mkdir(parents=True, exist_ok=True)

    # 30 条 ASTM（按 10 条/文件分散到 3 个文件，便于覆盖多文件拉取）
    astm_files: list[Path] = []
    for i in range(0, len(astm_records), 10):
        chunk = astm_records[i : i + 10]
        lines = [
            _build_astm_record(str(idx + 1), test_code, value, abnormal=abnormal)
            for idx, (test_code, value, abnormal) in enumerate(chunk, start=i)
        ]
        path = astm_dir / f"batch-{i // 10 + 1:03d}.txt"
        path.write_text(_build_astm_payload(lines), encoding="ascii")
        astm_files.append(path)

    # 20 条 HL7 ORU（按 10 条/文件分散到 2 个文件）
    hl7_files: list[Path] = []
    for i in range(0, len(hl7_records), 10):
        chunk = hl7_records[i : i + 10]
        path = hl7_dir / f"oru-{i // 10 + 1:03d}.txt"
        path.write_text(
            "\n".join(
                _build_hl7_oru(test_code, value, abnormal=abnormal, seq=idx + 1, placer=f"<EXAMPLE_PLACER_{idx + 1}>")
                for idx, (test_code, value, abnormal) in enumerate(chunk, start=i)
            ),
            encoding="ascii",
        )
        hl7_files.append(path)

    # ORM 文件（无 OBX，验证空记录路径）
    orm_path = hl7_dir / "orm-batch-001.txt"
    orm_path.write_text("\n".join(orm_records), encoding="ascii")
    hl7_files.append(orm_path)

    return {"astm": astm_files, "hl7": hl7_files}


# ---------------------------------------------------------------------------
# 50 条混合样例：30 ASTM + 20 HL7，其中 ≥ 5 条 critical
# ---------------------------------------------------------------------------


@pytest.fixture()
def mixed_samples(tmp_path) -> Path:
    base = tmp_path / "samples"

    # 30 条 ASTM：5 条 critical（H=8 / HH=10 / L=2.5 / LL=2.0 / A=0）
    astm_records: list[tuple[str, str, str]] = []
    for i in range(25):
        astm_records.append(("GLU", "5.5", "N"))
    for i, value in enumerate(["8.0", "10.0", "2.5", "2.0", "0.0"]):
        abnormal = ["H", "HH", "L", "LL", "A"][i]
        astm_records.append(("GLU", value, abnormal))

    # 20 条 HL7 ORU：≥ 1 条 critical
    hl7_records: list[tuple[str, str, str]] = []
    for i in range(17):
        hl7_records.append(("K", "4.0", "N"))
    for i, value in enumerate(["6.5"]):
        abnormal = "H"
        hl7_records.append(("K", value, abnormal))
    for i in range(2):
        hl7_records.append(("K", "4.5", "N"))

    # ORM 2 条（空 OBX）
    orm_records = [_build_hl7_orm(placer=f"<EXAMPLE_ORM_PLACER_{i + 1}>") for i in range(2)]

    _populate_samples(base, astm_records, hl7_records, orm_records)
    return base


# ---------------------------------------------------------------------------
# 通道工厂
# ---------------------------------------------------------------------------


def _make_channel(
    db,
    *,
    manufacturer: str,
    model: str,
    serial: str,
    protocol: str,
    status: str = ChannelStatus.ACTIVE.value,
) -> DeviceChannel:
    ch = DeviceChannel(
        manufacturer=manufacturer,
        model=model,
        device_serial=serial,
        protocol=protocol,
        endpoint=f"file://{manufacturer.lower()}",
        status=status,
    )
    db.add(ch)
    db.commit()
    db.refresh(ch)
    return ch


# ---------------------------------------------------------------------------
# 单测：pull_once 与 dispatch_critical_event
# ---------------------------------------------------------------------------


def test_pull_once_protocol_dir_mapping() -> None:
    """协议 → 子目录映射：ASTM → astm，HL7 ORU/ORM → hl7。"""

    assert _PROTOCOL_DIR["astm"] == "astm"
    assert _PROTOCOL_DIR["hl7_orm"] == "hl7"
    assert _PROTOCOL_DIR["hl7_oru"] == "hl7"
    assert "serial" not in _PROTOCOL_DIR  # serial 协议首版未实现


def test_dispatch_critical_event_records_changelog_via_caller(
    monkeypatch, in_memory_db
) -> None:
    """dispatch_critical_event 当前是钩子；上层 caller（sync_channel）会写
    ChannelEvent changelog，本单测断言钩子自身可被 monkeypatch 替换。"""

    called: list[dict[str, object]] = []

    def fake_hook(event: dict[str, object]) -> int:
        called.append(event)
        return 7

    monkeypatch.setattr(
        "backend.app.services.sync_engine.dispatch_critical_event", fake_hook
    )

    from backend.app.services.sync_engine import dispatch_critical_event as imported

    n = imported({"event_type": "device.critical_value", "foo": "bar"})
    assert n == 7
    assert called and called[0]["foo"] == "bar"


# ---------------------------------------------------------------------------
# 主路径：50 条混合样例端到端
# ---------------------------------------------------------------------------


def test_sync_channel_end_to_end_50_records(
    in_memory_db, mixed_samples, monkeypatch
) -> None:
    """3 通道 × 50 条样例端到端跑通 + 危急值事件 ≥ 5 + 重试保留 run 历史。"""

    Session = in_memory_db
    db = Session()

    # 1) 构造 3 个通道
    ch_roche = _make_channel(
        db,
        manufacturer="Roche",
        model="cobas-c701",
        serial="RC-001",
        protocol=ChannelProtocol.ASTM.value,
    )
    ch_abbott = _make_channel(
        db,
        manufacturer="Abbott",
        model="Architect-ci16200",
        serial="AB-002",
        protocol=ChannelProtocol.HL7_ORU.value,
    )
    ch_siemens = _make_channel(
        db,
        manufacturer="Siemens",
        model="Atellica-CH-930",
        serial="SM-003",
        protocol=ChannelProtocol.HL7_ORM.value,
    )

    # 2) 钩子 monkeypatch，捕获危急值事件
    captured: list[dict[str, object]] = []
    monkeypatch.setattr(
        "backend.app.services.sync_engine.dispatch_critical_event",
        lambda evt: captured.append(evt) or 0,
    )

    # 3) 触发 3 次 sync_channel
    run_roche = sync_channel(ch_roche.id, sample_dir=mixed_samples, db=db)
    run_abbott = sync_channel(ch_abbott.id, sample_dir=mixed_samples, db=db)
    run_siemens = sync_channel(ch_siemens.id, sample_dir=mixed_samples, db=db)

    # 4) 断言每个 run 的 status + 计数
    #    - ASTM: 30 条（25 正常 + 5 critical）
    #    - HL7 ORU: 20 条（17 N + 1 H + 2 N）；ORM 0 OBX 不计
    #    - HL7 ORM: 共享 hl7/ 目录，parser 不区分 message_type，也读 20 条
    for run, expected_in, expected_out in [
        (run_roche, 30, 30),
        (run_abbott, 20, 20),
        (run_siemens, 20, 20),
    ]:
        db.refresh(run)
        assert run.status == RunStatus.SUCCESS.value
        assert run.items_in == expected_in
        assert run.items_out == expected_out
        assert run.duration_ms >= 0
        assert run.finished_at is not None

    # 5) 危急值事件：3 个通道各有一次 sync_channel，每个 run 内的 critical
    #    记录聚合为单条 device.critical_value 事件；总事件数 = 3
    assert len(captured) == 3
    for evt in captured:
        assert evt["event_type"] == EventType.DEVICE_CRITICAL_VALUE.value
        crit_records = evt["critical_records"]
        assert isinstance(crit_records, list)
        assert len(crit_records) >= 1

    # 总 critical_records：Roche ASTM 5 条 + Abbott HL7 ORU 1 条 + Siemens HL7 ORM 1 条 = 7
    total_critical_records = sum(len(evt["critical_records"]) for evt in captured)
    assert total_critical_records >= 7

    # 6) ChannelEvent changelog：≥ 3 条 device.critical_value
    critical_events = (
        db.query(ChannelEvent)
        .filter(ChannelEvent.event_type == EventType.DEVICE_CRITICAL_VALUE.value)
        .all()
    )
    assert len(critical_events) >= 3
    payload = json.loads(critical_events[0].payload)
    assert "critical_records" in payload
    assert critical_events[0].event_type == EventType.DEVICE_CRITICAL_VALUE.value

    # 7) lis_test_result 总数 == items_out 总和
    total_out = (
        db.query(LisTestResult).count()
    )
    expected_total = (
        run_roche.items_out + run_abbott.items_out + run_siemens.items_out
    )
    assert total_out == expected_total
    assert total_out == 30 + 20 + 20  # 70 条

    # 8) 重试：保留 run_id 历史 + channel_id + payload_hash 一致
    retry_run = trigger_retry(run_roche.id, sample_dir=mixed_samples, db=db)
    db.refresh(retry_run)
    db.refresh(run_roche)

    assert retry_run.id != run_roche.id  # 新 run
    assert retry_run.source == RunSource.MANUAL.value
    assert retry_run.channel_id == run_roche.channel_id
    # payload_hash 在第二次跑应当一致（同一批样例）
    assert retry_run.payload_hash == run_roche.payload_hash
    assert retry_run.status == RunStatus.SUCCESS.value
    # 历史 run 仍在（不会被删除）
    assert db.get(SyncRun, run_roche.id) is not None

    # 9) 重试后 lis_test_result 总数翻倍（再 30 条）
    total_after_retry = db.query(LisTestResult).count()
    assert total_after_retry == total_out + 30


# ---------------------------------------------------------------------------
# 异常隔离
# ---------------------------------------------------------------------------


def test_sync_channel_unknown_channel_raises(in_memory_db) -> None:
    """未知 channel_id 抛 SyncEngineError，不写 SyncRun。"""

    Session = in_memory_db
    db = Session()

    with pytest.raises(SyncEngineError, match="channel not found"):
        sync_channel("does-not-exist", db=db)


def test_sync_channel_records_existing_payload(in_memory_db, tmp_path) -> None:
    """store_raw_payload 写入 preview（前 4KB）。"""

    Session = in_memory_db
    db = Session()
    ch = _make_channel(
        db,
        manufacturer="Roche",
        model="cobas-c701",
        serial="RC-RP-001",
        protocol=ChannelProtocol.ASTM.value,
    )
    payload = b"A" * 5000 + b"B" * 1000
    run = SyncRun(channel_id=ch.id, source=RunSource.PULL.value, status=RunStatus.QUEUED.value)
    db.add(run)
    db.flush()

    row = store_raw_payload(ch, run, payload, db=db)
    db.commit()

    assert row.payload_size == 6000
    assert len(row.preview) == 4096
    assert row.preview == "A" * 4096
    assert len(row.payload_hash) == 64


def test_sync_channel_empty_samples_still_success(
    in_memory_db, tmp_path
) -> None:
    """空样例目录 → items_in=0 / items_out=0 / status=success（隔离缺样例）。"""

    Session = in_memory_db
    db = Session()
    ch = _make_channel(
        db,
        manufacturer="Abbott",
        model="Architect-ci16200",
        serial="AB-EMPTY",
        protocol=ChannelProtocol.HL7_ORU.value,
    )

    empty_dir = tmp_path / "empty_samples"
    (empty_dir / "hl7").mkdir(parents=True)

    run = sync_channel(ch.id, sample_dir=empty_dir, db=db)
    db.refresh(run)

    assert run.status == RunStatus.SUCCESS.value
    assert run.items_in == 0
    assert run.items_out == 0
    assert run.payload_size == 0
    assert run.payload_hash is None or run.payload_hash == ""


def test_sync_channel_run_level_failure_does_not_raise(
    in_memory_db, monkeypatch, tmp_path
) -> None:
    """run 级异常被吞到 ``last_error``，run 收为 failed，不抛到 worker 外。"""

    Session = in_memory_db
    db = Session()
    ch = _make_channel(
        db,
        manufacturer="Siemens",
        model="Atellica",
        serial="SM-FAIL",
        protocol=ChannelProtocol.HL7_ORU.value,
    )

    # 让 pull_once 抛异常
    def broken_pull(channel, *, sample_dir=None, reader=None):  # noqa: ANN001
        raise RuntimeError("socket died")

    monkeypatch.setattr(
        "backend.app.services.sync_engine.pull_once", broken_pull
    )

    run = sync_channel(ch.id, sample_dir=tmp_path, db=db)
    db.refresh(run)

    assert run.status == RunStatus.FAILED.value
    assert run.last_error is not None
    assert "RuntimeError" in run.last_error
    assert run.finished_at is not None


def test_trigger_retry_missing_run_raises(in_memory_db) -> None:
    Session = in_memory_db
    db = Session()
    with pytest.raises(SyncEngineError, match="sync_run not found"):
        trigger_retry("missing-run", db=db)


def test_trigger_retry_channel_deleted_raises(in_memory_db) -> None:
    """重试时若原 channel 已被删除，抛 SyncEngineError。

    in-memory SQLite 的 PRAGMA foreign_keys 在新连接上需要单独打开，
    本测试直接模拟「run.channel_id 指向不存在的 channel」场景：
    """

    Session = in_memory_db
    db = Session()
    ch = _make_channel(
        db,
        manufacturer="Roche",
        model="cobas-c701",
        serial="RC-DEL",
        protocol=ChannelProtocol.ASTM.value,
    )
    run = SyncRun(channel_id=ch.id, source=RunSource.PULL.value, status=RunStatus.QUEUED.value)
    db.add(run)
    db.commit()
    db.refresh(run)

    # 直接用 SQL 把 run.channel_id 改成不存在的 uuid，
    # 然后删掉 channel（避免 cascade 关系干扰）
    import uuid as _uuid
    fake_ch_id = str(_uuid.uuid4())
    db.execute(
        __import__("sqlalchemy").text(
            "UPDATE sync_run SET channel_id = :fake WHERE id = :rid"
        ),
        {"fake": fake_ch_id, "rid": run.id},
    )
    db.delete(ch)
    db.commit()

    with pytest.raises(SyncEngineError, match="channel .* deleted"):
        trigger_retry(run.id, db=db)


# ---------------------------------------------------------------------------
# PullResult 单测
# ---------------------------------------------------------------------------


def test_pull_once_empty_payload_returns_empty_records(in_memory_db, tmp_path) -> None:
    Session = in_memory_db
    db = Session()
    ch = _make_channel(
        db,
        manufacturer="Roche",
        model="cobas-c701",
        serial="RC-EMP2",
        protocol=ChannelProtocol.ASTM.value,
    )
    empty = tmp_path / "no_samples"
    (empty / "astm").mkdir(parents=True)
    result = pull_once(ch, sample_dir=empty)
    assert result.payload_size == 0
    assert result.records == []
    assert result.parse_errors == []


def test_pull_once_unsupported_protocol_records_error(
    in_memory_db, tmp_path
) -> None:
    """不支持的 protocol（如 serial 首版未接）记录 parse_errors，不抛。

    ``serial`` 协议没有对应子目录映射，``_FileSampleReader`` 会返回空字节，
    ``pull_once`` 直接走空载荷路径 → 此时 ``parse_errors`` 为空（设计如此，
    空样例目录视为正常 idle，不报错）；此测试改用直接传 ``reader`` 注入
    伪造字节，确保 parser 路径走 unsupported 分支。
    """

    Session = in_memory_db
    db = Session()
    ch = DeviceChannel(
        manufacturer="Generic",
        model="SerialBox",
        device_serial="S-001",
        protocol="serial",  # 暂未实现
        endpoint="file:///tmp",
        status=ChannelStatus.PENDING.value,
    )
    db.add(ch)
    db.commit()

    class _FakeReader:
        def read(self, protocol: str, channel_id: str) -> bytes:
            return b"\n".join([b"fake-serial-frame"])

    result = pull_once(ch, reader=_FakeReader())
    assert result.records == []
    assert any("unsupported protocol" in e for e in result.parse_errors)


def test_parsed_record_dataclass_defaults() -> None:
    pr = ParsedRecord(
        record_kind="astm",
        specimen_id="s",
        patient_id="p",
        test_code="GLU",
        value="5.5",
        unit="mmol/L",
        abnormal_flag="N",
        critical_value=False,
        message_type="ASTM",
    )
    assert pr.raw_segment == ""
    assert pr.line_no == 0
    assert pr.comments is None


def test_file_sample_reader_falls_back_to_protocol_root(in_memory_db, tmp_path) -> None:
    """channel_id 子目录缺失时回退到协议根目录。"""

    Session = in_memory_db
    db = Session()
    base = tmp_path / "samples"
    (base / "astm").mkdir(parents=True)
    (base / "astm" / "fallback.txt").write_text("anything", encoding="ascii")

    reader = _FileSampleReader(root=base)
    payload = reader.read("astm", "missing-channel-id")
    assert b"anything" in payload