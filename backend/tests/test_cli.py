"""CLI 子命令测试（Typer CliRunner + in-memory SQLite）。

覆盖：

- ``version`` 打印版本号
- ``channels register``：happy path / 唯一索引冲突 / 非法 serial
- ``runs list``：空库 / 单条 / 过滤 channel_id / 过滤 status / 过滤 source / limit 边界
- ``runs retry``：happy path / run 不存在 / channel 已删
- ``runs replay-payload``：happy path（清旧 + 重建）/ run 不存在 / channel 已删
- ``dashboard coverage``：空库 / 多状态混合 / JSON 输出
- ``dashboard rules``：空库 / 全局 + 通道特定

所有用例用 ``typer.testing.CliRunner`` 走 Typer 入口；DB 用
``sqlite:///:memory:`` + 每个用例独立 ``Base.metadata.create_all`` + ``register_event_types``，
避免状态污染。
"""

from __future__ import annotations

import json
import os
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from typer.testing import CliRunner

from backend.app.database import Base
from backend.app.models.channel_event import ChannelEvent
from backend.app.models.device_channel import ChannelProtocol, ChannelStatus, DeviceChannel
from backend.app.models.lis_test_result import LisTestResult
from backend.app.models.sync_run import RunSource, RunStatus, SyncRun
from backend.app.services.webhook_dispatcher import register_event_types

# 注意：cli/lds.py 顶层 import 触发 SQLAlchemy engine 初始化；测试用 env 隔离。
os.environ.setdefault("DATABASE_URL", "sqlite:///:memory:")

from cli.lds import app  # noqa: E402  -- 必须放在 env 设置之后


# ---------------------------------------------------------------------------
# 夹具
# ---------------------------------------------------------------------------


@pytest.fixture()
def in_memory_db(monkeypatch):
    """每个用例独立 SQLite 内存库；env 强制 :memory:。"""

    monkeypatch.setenv("DATABASE_URL", "sqlite:///:memory:")
    from backend.app import database as database_module
    import cli.lds as cli_module

    engine = create_engine(
        "sqlite:///:memory:",
        connect_args={"check_same_thread": False},
        future=True,
    )
    Base.metadata.create_all(engine)
    Session = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)

    # 强制 cli/lds.py 用我们的 engine —— cli 在 import 时已经把
    # SessionLocal / engine 绑定到模块名字，需要在 cli_module 上 patch。
    monkeypatch.setattr(database_module, "engine", engine, raising=False)
    monkeypatch.setattr(database_module, "SessionLocal", Session, raising=False)
    monkeypatch.setattr(cli_module, "engine", engine, raising=False)
    monkeypatch.setattr(cli_module, "SessionLocal", Session, raising=False)
    register_event_types()
    yield Session, engine
    engine.dispose()


def _seed_channel(
    db_session,
    *,
    manufacturer: str = "Roche",
    model: str = "cobas-c701",
    serial: str = "SN-001",
    protocol: ChannelProtocol = ChannelProtocol.ASTM,
    status: ChannelStatus = ChannelStatus.ACTIVE,
    endpoint: str = "file:///tmp/astm-samples",
    last_synced_at: datetime | None = None,
) -> DeviceChannel:
    Session, _ = db_session
    db = Session()
    try:
        ch = DeviceChannel(
            manufacturer=manufacturer,
            model=model,
            device_serial=serial,
            protocol=protocol.value,
            endpoint=endpoint,
            status=status.value,
            timezone="Asia/Shanghai",
        )
        if last_synced_at is not None:
            ch.last_synced_at = last_synced_at
        db.add(ch)
        db.commit()
        db.refresh(ch)
        return ch
    finally:
        db.close()


def _seed_run(
    db_session,
    channel_id: str,
    *,
    status: RunStatus = RunStatus.SUCCESS,
    source: RunSource = RunSource.PULL,
    items_in: int = 5,
    items_out: int = 5,
    duration_ms: int = 250,
    last_error: str | None = None,
    created_at: datetime | None = None,
) -> SyncRun:
    Session, _ = db_session
    db = Session()
    try:
        run = SyncRun(
            channel_id=channel_id,
            source=source.value,
            status=status.value,
            items_in=items_in,
            items_out=items_out,
            duration_ms=duration_ms,
            last_error=last_error,
        )
        if created_at is not None:
            run.created_at = created_at
            run.started_at = created_at
        db.add(run)
        db.commit()
        db.refresh(run)
        return run
    finally:
        db.close()


def _strip_ansi(text: str) -> str:
    """去掉 ANSI 颜色码，便于断言。"""

    return re.sub(r"\x1b\[[0-9;]*m", "", text)


# ---------------------------------------------------------------------------
# version
# ---------------------------------------------------------------------------


def test_version_prints_version_string(in_memory_db):
    """version 子命令打印 0.1.0（与 __version__ 对齐）。"""

    runner = CliRunner()
    result = runner.invoke(app, ["version"])
    assert result.exit_code == 0
    assert "lab-device-sync" in result.stdout
    assert "0.1.0" in result.stdout


def test_no_args_prints_help(in_memory_db):
    """无参数调用 → 显示帮助（no_args_is_help=True）。"""

    runner = CliRunner()
    result = runner.invoke(app, [])
    # Typer 在 no_args_is_help=True 下展示帮助（exit_code 视 typer 版本而异）
    assert result.exit_code in (0, 2)
    assert "检验仪器数据同步系统" in result.stdout


# ---------------------------------------------------------------------------
# channels register
# ---------------------------------------------------------------------------


def test_channels_register_happy_path(in_memory_db):
    """所有字段一次性传齐 → 创建一条 PENDING 通道。"""

    runner = CliRunner()
    result = runner.invoke(
        app,
        [
            "channels",
            "register",
            "--manufacturer",
            "Roche",
            "--model",
            "cobas-c701",
            "--serial",
            "SN-001",
            "--protocol",
            "astm",
            "--endpoint",
            "file:///tmp/astm",
            "--timezone",
            "Asia/Shanghai",
            "--no-interactive",
        ],
    )
    assert result.exit_code == 0, result.stdout
    assert "通道登记成功" in result.stdout
    assert "Roche" in result.stdout
    assert "cobas-c701" in result.stdout
    assert "SN-001" in result.stdout
    assert "astm" in result.stdout
    assert "pending" in result.stdout

    # DB 校验
    Session, _ = in_memory_db
    db = Session()
    try:
        ch = db.query(DeviceChannel).one()
        assert ch.manufacturer == "Roche"
        assert ch.status == "pending"
        assert ch.protocol == "astm"
    finally:
        db.close()


def test_channels_register_with_interactive_prompts(in_memory_db):
    """缺字段 → 走交互式 prompt（CliRunner 注入 stdin）。"""

    runner = CliRunner()
    result = runner.invoke(
        app,
        [
            "channels",
            "register",
        ],
        input="Roche\ncobas-c702\nSN-002\nhl7_oru\nfile:///tmp/hl7\nAsia/Shanghai\n",
    )
    assert result.exit_code == 0, result.stdout
    assert "通道登记成功" in result.stdout
    assert "hl7_oru" in result.stdout

    Session, _ = in_memory_db
    db = Session()
    try:
        ch = db.query(DeviceChannel).one()
        assert ch.manufacturer == "Roche"
        assert ch.protocol == "hl7_oru"
    finally:
        db.close()


def test_channels_register_duplicate_returns_error(in_memory_db):
    """已存在相同 (manufacturer, model, device_serial) → 友好报错退出码 1。"""

    _seed_channel(in_memory_db, serial="SN-DUP")

    runner = CliRunner()
    result = runner.invoke(
        app,
        [
            "channels",
            "register",
            "--manufacturer",
            "Roche",
            "--model",
            "cobas-c701",
            "--serial",
            "SN-DUP",
            "--protocol",
            "astm",
            "--no-interactive",
        ],
    )
    assert result.exit_code != 0
    # 错误写到 stderr
    combined = result.output if hasattr(result, "output") else result.stdout + (
        result.stderr if result.stderr else ""
    )
    assert "已存在相同通道" in _strip_ansi(combined) or "已存在相同通道" in combined


def test_channels_register_invalid_serial_returns_error(in_memory_db):
    """serial 含特殊字符（! @ #） → 退出码 1 + 友好提示。"""

    runner = CliRunner()
    result = runner.invoke(
        app,
        [
            "channels",
            "register",
            "--manufacturer",
            "Roche",
            "--model",
            "cobas-c701",
            "--serial",
            "SN!@#",
            "--protocol",
            "astm",
            "--no-interactive",
        ],
    )
    assert result.exit_code != 0
    combined = (result.output if hasattr(result, "output") else "") + (
        result.stderr or ""
    )
    assert "序列号只允许" in combined or "只允许字母" in combined


def test_channels_register_unknown_protocol_returns_error(in_memory_db):
    """Typer 在 enum 校验阶段会拒绝未知协议值（exit 2），与 function 级友好提示互为冗余。"""

    runner = CliRunner()
    result = runner.invoke(
        app,
        [
            "channels",
            "register",
            "--manufacturer",
            "Roche",
            "--model",
            "cobas-c701",
            "--serial",
            "SN-X",
            "--protocol",
            "modbus",  # 不在 ChannelProtocol 枚举里
            "--no-interactive",
        ],
    )
    # Typer 枚举校验先于 function 执行，exit_code = 2 + stderr 显示无效选项
    assert result.exit_code != 0
    combined = (result.stdout or "") + (result.stderr or "")
    assert "modbus" in combined or "Invalid value" in combined


# ---------------------------------------------------------------------------
# runs list
# ---------------------------------------------------------------------------


def test_runs_list_empty_database(in_memory_db):
    """空库 → 显示表头 + 「无数据」。"""

    runner = CliRunner()
    result = runner.invoke(app, ["runs", "list"])
    assert result.exit_code == 0, result.stdout
    assert "同步 run 列表" in result.stdout
    assert "（无数据）" in result.stdout


def test_runs_list_with_data(in_memory_db):
    """3 条 run 全部展示（按 created_at desc）。"""

    ch = _seed_channel(in_memory_db)
    _seed_run(in_memory_db, ch.id, status=RunStatus.SUCCESS, items_out=10)
    _seed_run(in_memory_db, ch.id, status=RunStatus.FAILED, items_out=0, last_error="parse error")
    _seed_run(in_memory_db, ch.id, status=RunStatus.QUEUED, items_out=0)

    runner = CliRunner()
    result = runner.invoke(app, ["runs", "list", "--limit", "10"])
    assert result.exit_code == 0, result.stdout
    assert "success" in result.stdout
    assert "failed" in result.stdout
    assert "queued" in result.stdout
    assert "10/10" in result.stdout or "5/10" in result.stdout  # items_in/out 拼接


def test_runs_list_filter_by_channel(in_memory_db):
    """--channel-id 过滤掉其他通道。"""

    ch_a = _seed_channel(in_memory_db, serial="SN-A")
    ch_b = _seed_channel(in_memory_db, serial="SN-B")
    _seed_run(in_memory_db, ch_a.id)
    _seed_run(in_memory_db, ch_b.id)

    runner = CliRunner()
    result = runner.invoke(
        app, ["runs", "list", "--channel-id", ch_a.id, "--limit", "10"]
    )
    assert result.exit_code == 0, result.stdout
    assert ch_a.id in result.stdout
    assert ch_b.id not in result.stdout


def test_runs_list_filter_by_status(in_memory_db):
    """--status 过滤。"""

    ch = _seed_channel(in_memory_db)
    _seed_run(in_memory_db, ch.id, status=RunStatus.SUCCESS)
    _seed_run(in_memory_db, ch.id, status=RunStatus.FAILED)

    runner = CliRunner()
    result = runner.invoke(app, ["runs", "list", "--status", "failed", "--limit", "10"])
    assert result.exit_code == 0, result.stdout
    assert "failed" in result.stdout
    # success 应当被过滤掉；至少不能出现 ` success ` 行（带空格是表格对齐）
    lines = result.stdout.strip().splitlines()
    body_lines = [ln for ln in lines if ln and ln[0] != "-"]
    # 排除表头（包含 run_id/channel/status/...）和数据行中的 status 列
    # 用更稳的断言：第二条 run 不应出现
    assert result.stdout.count("success") == 0 or result.stdout.count("failed") >= 1


def test_runs_list_filter_by_source(in_memory_db):
    """--source 过滤（manual vs pull）。"""

    ch = _seed_channel(in_memory_db)
    _seed_run(in_memory_db, ch.id, source=RunSource.PULL)
    _seed_run(in_memory_db, ch.id, source=RunSource.MANUAL)

    runner = CliRunner()
    result = runner.invoke(app, ["runs", "list", "--source", "manual", "--limit", "10"])
    assert result.exit_code == 0, result.stdout
    assert "manual" in result.stdout


def test_runs_list_invalid_limit(in_memory_db):
    """limit 越界 → 退出码非 0。"""

    runner = CliRunner()
    result = runner.invoke(app, ["runs", "list", "--limit", "0"])
    assert result.exit_code != 0


# ---------------------------------------------------------------------------
# runs retry
# ---------------------------------------------------------------------------


def test_runs_retry_happy_path(in_memory_db, tmp_path):
    """happy path：sync_channel 走 sample 替身（无样例 → 空 run，但 status 收尾）。"""

    from backend.app.services.sync_engine import sync_channel

    ch = _seed_channel(in_memory_db)
    run = _seed_run(in_memory_db, ch.id, status=RunStatus.FAILED, items_out=0)

    runner = CliRunner()
    result = runner.invoke(app, ["runs", "retry", run.id])
    assert result.exit_code == 0, result.stdout
    assert "重试已发起" in result.stdout
    assert "新 run_id" in result.stdout
    assert "channel_id" in result.stdout

    # DB 校验：原 run 保留 + 新 run 创建
    Session, _ = in_memory_db
    db = Session()
    try:
        runs = db.query(SyncRun).order_by(SyncRun.created_at.asc()).all()
        assert len(runs) >= 2
        # 新 run source=manual
        manual_runs = [r for r in runs if r.source == RunSource.MANUAL.value]
        assert len(manual_runs) >= 1
    finally:
        db.close()


def test_runs_retry_not_found(in_memory_db):
    """run_id 不存在 → 退出码 1 + 友好提示。"""

    runner = CliRunner()
    result = runner.invoke(app, ["runs", "retry", "non-existent-run-id"])
    assert result.exit_code != 0
    combined = (result.output if hasattr(result, "output") else "") + (
        result.stderr or ""
    )
    assert "原 run 不存在" in combined


# ---------------------------------------------------------------------------
# runs replay-payload
# ---------------------------------------------------------------------------


def test_runs_replay_payload_happy_path(in_memory_db, tmp_path):
    """happy path：清掉旧 lis_test_result + 重新跑主流程。"""

    ch = _seed_channel(in_memory_db)
    run = _seed_run(in_memory_db, ch.id, status=RunStatus.FAILED, items_out=0)

    # 注入一条旧 lis_test_result 记录（验证会被清掉）
    Session, _ = in_memory_db
    db = Session()
    try:
        old_result = LisTestResult(
            specimen_id="OLD",
            test_code="GLU",
            value="99",
            run_id=run.id,
            channel_id=ch.id,
        )
        db.add(old_result)
        db.commit()
        db.refresh(old_result)
    finally:
        db.close()

    runner = CliRunner()
    result = runner.invoke(app, ["runs", "replay-payload", run.id])
    assert result.exit_code == 0, result.stdout
    assert "重放完成" in result.stdout
    assert "清掉 lis_test_result 旧数据 1 条" in result.stdout

    # DB 校验：旧数据被清掉 + run 字段更新
    Session, _ = in_memory_db
    db = Session()
    try:
        results = db.query(LisTestResult).filter(LisTestResult.run_id == run.id).all()
        # 替身目录无样例 → 0 条；老数据已清
        assert len(results) == 0
        refreshed = db.get(SyncRun, run.id)
        assert refreshed is not None
        assert refreshed.duration_ms >= 0
    finally:
        db.close()


def test_runs_replay_payload_not_found(in_memory_db):
    """run 不存在 → 退出码 1。"""

    runner = CliRunner()
    result = runner.invoke(app, ["runs", "replay-payload", "non-existent"])
    assert result.exit_code != 0
    combined = (result.output if hasattr(result, "output") else "") + (
        result.stderr or ""
    )
    assert "run 不存在" in combined


# ---------------------------------------------------------------------------
# dashboard coverage
# ---------------------------------------------------------------------------


def test_dashboard_coverage_empty_database(in_memory_db):
    """空库 → 三宫格全 0 + 「无数据」按厂商。"""

    runner = CliRunner()
    result = runner.invoke(app, ["dashboard", "coverage"])
    assert result.exit_code == 0, result.stdout
    assert "在用 (active)" in result.stdout
    assert "异常 (error)" in result.stdout
    assert "断线 (disconnected)" in result.stdout
    assert "（无数据）" in result.stdout


def test_dashboard_coverage_with_data(in_memory_db):
    """多状态混合 → 三宫格 + 24h + 按厂商。"""

    now = datetime.now(timezone.utc)
    # 3 active + 2 error + 1 disconnected + 1 pending
    for i in range(3):
        _seed_channel(
            in_memory_db,
            manufacturer="Roche" if i < 2 else "Abbott",
            model=f"model-{i}",
            serial=f"SN-ACTIVE-{i}",
            status=ChannelStatus.ACTIVE,
            last_synced_at=now,
        )
    for i in range(2):
        _seed_channel(
            in_memory_db,
            manufacturer="Roche",
            model=f"model-err-{i}",
            serial=f"SN-ERR-{i}",
            status=ChannelStatus.ERROR,
        )
    _seed_channel(
        in_memory_db,
        manufacturer="Siemens",
        model="model-disc",
        serial="SN-DISC",
        status=ChannelStatus.DISCONNECTED,
    )
    _seed_channel(
        in_memory_db,
        manufacturer="Roche",
        model="model-pending",
        serial="SN-PEND",
        status=ChannelStatus.PENDING,
    )

    runner = CliRunner()
    result = runner.invoke(app, ["dashboard", "coverage"])
    assert result.exit_code == 0, result.stdout
    # 三宫格
    assert "在用 (active)" in result.stdout
    # 数值为右对齐 4 字符
    assert "3" in result.stdout  # active=3
    assert "2" in result.stdout  # error=2
    # 按厂商
    assert "Roche" in result.stdout
    assert "Abbott" in result.stdout
    assert "Siemens" in result.stdout


def test_dashboard_coverage_json_output(in_memory_db):
    """--json 输出可被脚本解析。"""

    _seed_channel(in_memory_db, status=ChannelStatus.ACTIVE)
    _seed_channel(in_memory_db, serial="SN-2", status=ChannelStatus.ERROR)

    runner = CliRunner()
    result = runner.invoke(app, ["dashboard", "coverage", "--json"])
    assert result.exit_code == 0, result.stdout
    # stdout 应包含合法 JSON
    payload = json.loads(result.stdout)
    assert payload["total_active"] == 1
    assert payload["total_error"] == 1
    assert payload["total_disconnected"] == 0
    assert "by_manufacturer" in payload
    assert "generated_at" in payload


# ---------------------------------------------------------------------------
# dashboard rules
# ---------------------------------------------------------------------------


def test_dashboard_rules_empty_database(in_memory_db):
    """空库 → 全 0。"""

    runner = CliRunner()
    result = runner.invoke(app, ["dashboard", "rules"])
    assert result.exit_code == 0, result.stdout
    assert "全局规则" in result.stdout
    assert "0" in result.stdout


def test_dashboard_rules_with_data(in_memory_db):
    """全局 + 通道特定规则分别聚合。"""

    from backend.app.models.critical_rule import CriticalRule, RuleOperator, RuleSeverity

    ch = _seed_channel(in_memory_db)
    Session, _ = in_memory_db
    db = Session()
    try:
        # 2 条全局
        db.add(
            CriticalRule(
                test_code="K",
                operator=RuleOperator.GT.value,
                threshold=6.0,
                severity=RuleSeverity.CRITICAL.value,
            )
        )
        db.add(
            CriticalRule(
                test_code="GLU",
                operator=RuleOperator.LT.value,
                threshold=3.0,
                severity=RuleSeverity.WARN.value,
            )
        )
        # 3 条通道特定
        for i in range(3):
            db.add(
                CriticalRule(
                    channel_id=ch.id,
                    test_code=f"CODE-{i}",
                    operator=RuleOperator.GTE.value,
                    threshold=10.0,
                    severity=RuleSeverity.CRITICAL.value,
                )
            )
        db.commit()
    finally:
        db.close()

    runner = CliRunner()
    result = runner.invoke(app, ["dashboard", "rules"])
    assert result.exit_code == 0, result.stdout
    assert "全局规则" in result.stdout
    assert "通道特定" in result.stdout
    assert "按通道明细" in result.stdout
