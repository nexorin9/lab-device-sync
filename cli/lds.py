"""CLI 入口（Typer）。

为信息科工程师、检验技师、医保办等业务岗位提供终端排查工具；命令直接
读写 ``backend.app.database`` 指向的 SQLite/Postgres 数据库，不需要启
FastAPI 服务。

子命令：

- ``version``                    打印版本号
- ``register-channel``           交互式登记一台仪器通道
- ``list-runs``                  按 channel_id / status 过滤打印同步流水
- ``retry``                      按 run_id 触发重试（建新 SyncRun）
- ``replay-payload``             按 run_id 重新解析并落 LIS 替身表
- ``coverage``                   打印仪表板三宫格 + 按厂商聚合

``register-channel`` / ``retry`` / ``replay-payload`` 写 DB；
``list-runs`` / ``coverage`` 只读。错误处理：DB 不可用 → 提示退出码非 0；
唯一索引冲突 → 友好报错并提示重复键。

设计纪律：

- 不调用 FastAPI HTTP —— 工程师排错时往往服务没启 / 端口被占；
- 直接走 SQLAlchemy Session + 既有 repositories / services，与产品主路径同源；
- ``replay-payload`` 不新建 run，复用原 run_id（``update_status`` 不变 status，只更新字段）；
- ``register-channel`` 不自动 probe（probe 走 ``/channels/{id}/probe`` 或 Web 界面）。
"""

from __future__ import annotations

import json
from datetime import datetime
from pathlib import Path
from typing import Annotated, Optional

import typer
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.app import __version__
from backend.app.database import Base, SessionLocal, engine
from backend.app.models.channel_event import ChannelEvent
from backend.app.models.device_channel import ChannelProtocol, ChannelStatus
from backend.app.models.event_subscription import EventType
from backend.app.models.lis_test_result import LisTestResult
from backend.app.models.sync_run import RunSource, RunStatus, SyncRun
from backend.app.repositories.lis_test_result_repo import LisTestResultRepository
from backend.app.repositories.raw_payload_repo import RawPayloadRepository
from backend.app.repositories.sync_run_repo import SyncRunRepository
from backend.app.services import coverage as coverage_service
from backend.app.services.state_machine import InvalidTransition, transition
from backend.app.services.sync_engine import (
    SyncEngineError,
    sync_channel,
    trigger_retry,
)
from backend.app.services.webhook_dispatcher import register_event_types

app = typer.Typer(
    name="lab-device-sync",
    help="检验仪器数据同步系统命令行工具。",
    no_args_is_help=True,
    add_completion=False,
)

# 通道相关子命令分组
channels_app = typer.Typer(help="仪器通道登记与管理。", no_args_is_help=True)
runs_app = typer.Typer(help="同步 run 流水查询与重放。", no_args_is_help=True)
dashboard_app = typer.Typer(help="仪表板聚合查询。", no_args_is_help=True)

app.add_typer(channels_app, name="channels")
app.add_typer(runs_app, name="runs")
app.add_typer(dashboard_app, name="dashboard")


# ---------------------------------------------------------------------------
# 共享工具
# ---------------------------------------------------------------------------


def _open_session() -> Session:
    """开一个 Session，调用方负责关闭。"""

    return SessionLocal()


def _ensure_schema() -> None:
    """首次启动 CLI 前确保表结构已建（lifespan 不在 CLI 路径里运行）。"""

    Base.metadata.create_all(bind=engine)
    register_event_types()


def _echo_error(message: str, *, code: int = 1) -> None:
    """统一错误输出 + 非零退出码。"""

    typer.echo(f"[ERROR] {message}", err=True)
    raise typer.Exit(code=code)


def _format_dt(value: datetime | None) -> str:
    """时间戳 → 短字符串（控制台表格更紧凑）。"""

    if value is None:
        return "-"
    return value.strftime("%Y-%m-%d %H:%M:%S")


def _truncate(text: str, max_len: int = 60) -> str:
    """字符串截断（控制台表格单元，避免溢出）。"""

    if not text:
        return ""
    if len(text) <= max_len:
        return text
    return text[: max_len - 1] + "…"


# ---------------------------------------------------------------------------
# version
# ---------------------------------------------------------------------------


@app.command()
def version() -> None:
    """打印版本号。"""

    typer.echo(f"lab-device-sync {__version__}")


# ---------------------------------------------------------------------------
# channels register-channel
# ---------------------------------------------------------------------------


@channels_app.command("register")
def register_channel(
    manufacturer: Annotated[
        Optional[str],
        typer.Option("--manufacturer", "-m", help="厂商（如 罗氏 / 雅培 / 西门子）"),
    ] = None,
    model: Annotated[
        Optional[str], typer.Option("--model", help="仪器型号（如 cobas c701）")
    ] = None,
    serial: Annotated[
        Optional[str], typer.Option("--serial", "-s", help="设备序列号（字母数字短横线下划线点）")
    ] = None,
    protocol: Annotated[
        Optional[ChannelProtocol],
        typer.Option(
            "--protocol",
            "-p",
            help="通信协议：astm / hl7_orm / hl7_oru / serial",
        ),
    ] = None,
    endpoint: Annotated[
        Optional[str],
        typer.Option(
            "--endpoint",
            "-e",
            help="端点：file://...（默认）/ tcp://host:port / serial:///dev/ttyUSB0",
        ),
    ] = None,
    timezone: Annotated[
        Optional[str], typer.Option("--timezone", "-tz", help="IANA 时区名")
    ] = None,
    interactive: Annotated[
        bool,
        typer.Option(
            "--interactive/--no-interactive",
            help="缺字段时进入交互式 prompt（默认 on）",
        ),
    ] = True,
) -> None:
    """登记一台仪器通道（默认 status=PENDING）。

    - 缺字段时进入交互 prompt（除非显式 ``--no-interactive``）；
    - 唯一索引 (manufacturer, model, device_serial) 冲突 → 友好报错并提示；
    - 不自动 probe；探活走 ``POST /channels/{id}/probe`` 或 Web 仪表板。
    """

    _ensure_schema()

    # 缺字段时交互补齐
    if interactive:
        if not manufacturer:
            manufacturer = typer.prompt("厂商（如 罗氏）")
        if not model:
            model = typer.prompt("仪器型号（如 cobas c701）")
        if not serial:
            serial = typer.prompt("设备序列号")
        if not protocol:
            protocol = typer.prompt(
                "协议 (astm / hl7_orm / hl7_oru / serial)",
                default="astm",
            )  # type: ignore[assignment]
        if not endpoint:
            endpoint = typer.prompt(
                "端点（默认 file:// 替身）",
                default="file://",
            )
        if not timezone:
            timezone = typer.prompt("时区（IANA 名）", default="Asia/Shanghai")

    # 兜底默认值
    manufacturer = manufacturer or ""
    model = model or ""
    serial = serial or ""
    endpoint = endpoint or "file://"
    timezone = timezone or "Asia/Shanghai"

    # protocol 标准化
    if isinstance(protocol, str):
        try:
            protocol_enum = ChannelProtocol(protocol)
        except ValueError:
            _echo_error(
                f"未知协议 {protocol!r}；可选 {', '.join(p.value for p in ChannelProtocol)}"
            )
    else:
        protocol_enum = protocol  # 已是 enum

    # serial 字符校验（与 schema 对齐）
    import re

    if not re.match(r"^[A-Za-z0-9\-_.]+$", serial):
        _echo_error("设备序列号只允许字母数字短横线下划线点（如 SN-001 / cobas.123）")

    db = _open_session()
    try:
        try:
            channel = DeviceChannel_create_in_session(
                db,
                manufacturer=manufacturer,
                model=model,
                device_serial=serial,
                protocol=protocol_enum.value,  # type: ignore[union-attr]
                endpoint=endpoint,
                timezone=timezone,
            )
        except IntegrityError:
            db.rollback()
            _echo_error(
                f"已存在相同通道 (manufacturer={manufacturer!r}, model={model!r}, "
                f"serial={serial!r})；请先 ``list-runs`` 核对或使用 Web 仪表板。"
            )
        except Exception as exc:
            db.rollback()
            _echo_error(f"登记失败：{exc}")

        typer.echo("✓ 通道登记成功")
        typer.echo(f"  id            : {channel.id}")
        typer.echo(f"  厂商           : {channel.manufacturer}")
        typer.echo(f"  型号           : {channel.model}")
        typer.echo(f"  序列号         : {channel.device_serial}")
        typer.echo(f"  协议           : {channel.protocol}")
        typer.echo(f"  端点           : {channel.endpoint}")
        typer.echo(f"  状态           : {channel.status} (PENDING)")
        typer.echo(f"  时区           : {channel.timezone}")
        typer.echo("")
        typer.echo(
            "下一步：用 Web 仪表板 / REST ``POST /channels/{id}/probe`` 触发握手，"
            "或等待 scheduler 自动探活。"
        )
    finally:
        db.close()


def DeviceChannel_create_in_session(
    db: Session,
    *,
    manufacturer: str,
    model: str,
    device_serial: str,
    protocol: str,
    endpoint: str,
    timezone: str,
):
    """在 CLI 内创建通道的薄壳函数；与 REST POST /channels 同源。"""

    from backend.app.models.device_channel import DeviceChannel

    channel = DeviceChannel(
        manufacturer=manufacturer,
        model=model,
        device_serial=device_serial,
        protocol=protocol,
        endpoint=endpoint,
        timezone=timezone,
        status=ChannelStatus.PENDING.value,
    )
    db.add(channel)
    db.commit()
    db.refresh(channel)
    return channel


# ---------------------------------------------------------------------------
# runs list-runs
# ---------------------------------------------------------------------------


@runs_app.command("list")
def list_runs(
    channel_id: Annotated[
        Optional[str], typer.Option("--channel-id", "-c", help="按通道 ID 过滤")
    ] = None,
    status: Annotated[
        Optional[RunStatus],
        typer.Option(
            "--status",
            "-s",
            help="按 run 状态过滤（queued / running / success / failed）",
        ),
    ] = None,
    source: Annotated[
        Optional[RunSource],
        typer.Option("--source", help="按 run 来源过滤（pull / webhook / manual / backfill）"),
    ] = None,
    limit: Annotated[int, typer.Option("--limit", "-n", help="返回行数（1-500）")] = 20,
) -> None:
    """列出最近 N 条同步 run（按 created_at desc）。"""

    _ensure_schema()
    if limit < 1 or limit > 500:
        _echo_error("limit 必须在 1-500 之间")

    db = _open_session()
    try:
        repo = SyncRunRepository()
        rows, total = repo.list_filtered(
            db,
            channel_id=channel_id,
            status=status.value if status else None,
            source=source.value if source else None,
            limit=limit,
            offset=0,
        )

        typer.echo(
            f"同步 run 列表（{len(rows)} / {total} 条；过滤 channel_id={channel_id or '-'} "
            f"status={status.value if status else '-'} source={source.value if source else '-'}）"
        )
        if not rows:
            typer.echo("（无数据）")
            return

        # 表头
        typer.echo(
            f"{'run_id':<36}  {'channel':<24}  {'status':<10}  {'source':<10}  "
            f"{'started_at':<19}  {'items_in/out':<12}  {'duration_ms':<11}  last_error"
        )
        typer.echo("-" * 140)
        for run in rows:
            typer.echo(
                f"{run.id:<36}  {_truncate(run.channel_id, 24):<24}  "
                f"{run.status:<10}  {run.source:<10}  "
                f"{_format_dt(run.started_at):<19}  "
                f"{run.items_in}/{run.items_out:<10}  "
                f"{run.duration_ms:<11}  "
                f"{_truncate(run.last_error or '', 60)}"
            )
    finally:
        db.close()


# ---------------------------------------------------------------------------
# runs retry
# ---------------------------------------------------------------------------


@runs_app.command("retry")
def retry_run(
    run_id: Annotated[str, typer.Argument(help="要重试的原 run_id")],
) -> None:
    """基于历史 run 重建 SyncRun(source=manual) 并立即跑一次主流程。

    - 新 run 与原 run 共享 channel_id + payload_hash；
    - 立即同步执行（不重排调度，调度入口在 Web 仪表板）；
    - 原 channel 已删除 → 报错退出码非 0。
    """

    _ensure_schema()

    db = _open_session()
    try:
        try:
            new_run = trigger_retry(run_id, db=db)
        except SyncEngineError as exc:
            msg = str(exc)
            if "not found" in msg:
                _echo_error(f"原 run 不存在：{run_id}")
            if "deleted" in msg:
                _echo_error(f"原 channel 已删除，无法重试 run：{run_id}")
            _echo_error(f"重试失败：{exc}")

        typer.echo("✓ 重试已发起（同步执行完成）")
        typer.echo(f"  原 run_id      : {run_id}")
        typer.echo(f"  新 run_id      : {new_run.id}")
        typer.echo(f"  channel_id     : {new_run.channel_id}")
        typer.echo(f"  source         : {new_run.source} (MANUAL)")
        typer.echo(f"  status         : {new_run.status}")
        typer.echo(f"  items_in/out   : {new_run.items_in}/{new_run.items_out}")
        typer.echo(f"  duration_ms    : {new_run.duration_ms}")
        if new_run.last_error:
            typer.echo(f"  last_error     : {_truncate(new_run.last_error, 200)}")
        typer.echo("")
        typer.echo(
            f"查看新 run 详情：``list-runs --channel-id {new_run.channel_id}``"
        )
    finally:
        db.close()


# ---------------------------------------------------------------------------
# runs replay-payload
# ---------------------------------------------------------------------------


@runs_app.command("replay-payload")
def replay_payload(
    run_id: Annotated[str, typer.Argument(help="要重放的原 run_id")],
) -> None:
    """按 run_id 重新解析并落 LIS 替身表（不复用 run_id，新建一条 manual run）。

    与 ``retry`` 区别：

    - ``retry``：建新 SyncRun(source=manual)，重跑主流程，保留原 run 历史；
    - ``replay-payload``：**清掉该 run_id 在 lis_test_result 的旧数据**，重新跑主流程；
      适用于 parser bug fix 后核对某条历史 run 的解析结果是否变化。

    实际实现：

    1. 取 run 与 channel；
    2. 删除该 run_id 在 lis_test_result 替身表的旧数据；
    3. 走 sync_channel 重建 run 字段（items_in/out / last_error / duration_ms），
       status 保留原状态或置为 SUCCESS；
    4. 不重建 run 流水（保留 audit run_id 不变），便于对照原始 raw_payload preview。
    """

    _ensure_schema()

    db = _open_session()
    try:
        original = db.get(SyncRun, run_id)
        if original is None:
            _echo_error(f"run 不存在：{run_id}")

        from backend.app.models.device_channel import DeviceChannel

        channel = db.get(DeviceChannel, original.channel_id)
        if channel is None:
            _echo_error(
                f"channel {original.channel_id} 已删除；无法重放 run {run_id}"
            )

        typer.echo(
            f"开始重放 run {run_id}（channel={channel.id} protocol={channel.protocol}）..."
        )

        # 1) 清掉 lis_test_result 替身表旧数据
        lis_repo = LisTestResultRepository()
        deleted = lis_repo.delete_by_run(db, run_id)
        typer.echo(f"  清掉 lis_test_result 旧数据 {deleted} 条")

        # 2) 重新跑一次主流程（共享 db session）
        from datetime import datetime, timezone

        started = datetime.now(timezone.utc)
        try:
            # 状态机走 queued → running → success/failed
            original.status = RunStatus.QUEUED.value
            try:
                transition(original, RunStatus.RUNNING.value)
            except InvalidTransition:
                # 即便非法也兜底强写
                original.status = RunStatus.RUNNING.value
            db.commit()

            from backend.app.services.sync_engine import pull_once

            # 从 channel.endpoint 解析 file:// 替身目录，让重放走与原始 sync 一致的样例
            endpoint = (channel.endpoint or "").strip()
            sample_dir = None
            if endpoint.startswith("file://"):
                path_str = endpoint[len("file://") :]
                if path_str:
                    sample_dir = Path(path_str)

            pull = pull_once(channel, sample_dir=sample_dir)
            original.payload_hash = pull.payload_hash or None
            original.payload_size = pull.payload_size
            original.items_in = len(pull.records)

            inserted = 0
            parse_errors: list[str] = list(pull.parse_errors)
            from backend.app.services.sync_engine import (
                _publish_critical_events,
                _record_to_lis_result,
            )

            for parsed in pull.records:
                try:
                    db.add(_record_to_lis_result(channel, original, parsed))
                    inserted += 1
                except Exception as exc:
                    parse_errors.append(
                        f"record insert failed: test={parsed.test_code} → {exc}"
                    )
            db.flush()

            critical_count = _publish_critical_events(channel, original, pull.records, db)
            original.items_out = inserted

            if inserted > 0:
                channel.last_synced_at = datetime.now(timezone.utc)

            final_status = (
                RunStatus.SUCCESS.value
                if not parse_errors or inserted > 0
                else RunStatus.FAILED.value
            )
            if parse_errors:
                original.last_error = "; ".join(parse_errors)[:1024]
            try:
                transition(original, final_status)
            except InvalidTransition:
                original.status = final_status
            original.finished_at = datetime.now(timezone.utc)
            original.duration_ms = int(
                (original.finished_at - started).total_seconds() * 1000
            )
            if inserted == 0 and parse_errors:
                original.status = RunStatus.FAILED.value
            db.commit()
        except Exception as exc:
            db.rollback()
            _echo_error(f"重放失败：{exc}")

        typer.echo("✓ 重放完成")
        typer.echo(f"  run_id        : {run_id}")
        typer.echo(f"  status        : {original.status}")
        typer.echo(f"  items_in/out  : {original.items_in}/{original.items_out}")
        typer.echo(f"  duration_ms   : {original.duration_ms}")
        if original.last_error:
            typer.echo(f"  last_error    : {_truncate(original.last_error, 200)}")
        typer.echo(f"  critical 命中  : {critical_count}")
    finally:
        db.close()


# ---------------------------------------------------------------------------
# dashboard coverage
# ---------------------------------------------------------------------------


@dashboard_app.command("coverage")
def coverage(
    json_output: Annotated[
        bool, typer.Option("--json", help="以 JSON 格式输出（便于脚本处理）")
    ] = False,
) -> None:
    """打印仪表板三宫格（active / error / disconnected）+ 按厂商聚合 + 24h 徽章。"""

    _ensure_schema()

    db = _open_session()
    try:
        summary = coverage_service.get_coverage(db)

        if json_output:
            payload = {
                "total_active": summary.total_active,
                "total_error": summary.total_error,
                "total_disconnected": summary.total_disconnected,
                "total_pending": summary.total_pending,
                "total_channels": summary.total_channels,
                "recently_synced_24h": summary.recently_synced_24h,
                "by_manufacturer": [
                    {"manufacturer": b.manufacturer, "count": b.count}
                    for b in summary.by_manufacturer
                ],
                "generated_at": summary.generated_at.isoformat(),
            }
            typer.echo(json.dumps(payload, ensure_ascii=False, indent=2))
            return

        typer.echo("=" * 60)
        typer.echo("仪器通道覆盖 · 仪表板三宫格")
        typer.echo("=" * 60)
        typer.echo(f"  在用 (active)        : {summary.total_active:>4}")
        typer.echo(f"  异常 (error)         : {summary.total_error:>4}")
        typer.echo(f"  断线 (disconnected)  : {summary.total_disconnected:>4}")
        typer.echo(f"  待探活 (pending)     : {summary.total_pending:>4}")
        typer.echo("-" * 60)
        typer.echo(f"  通道总数            : {summary.total_channels:>4}")
        typer.echo(f"  近 24h 已同步       : {summary.recently_synced_24h:>4}")
        typer.echo("-" * 60)
        if summary.by_manufacturer:
            typer.echo("  按厂商聚合（降序）  :")
            for bucket in summary.by_manufacturer:
                typer.echo(f"    - {bucket.manufacturer:<20} {bucket.count:>4}")
        else:
            typer.echo("  按厂商聚合          : （无数据）")
        typer.echo("-" * 60)
        typer.echo(f"  生成时间 (UTC)      : {summary.generated_at.isoformat()}")
        typer.echo("=" * 60)
    finally:
        db.close()


# ---------------------------------------------------------------------------
# dashboard rules-summary（额外：方便 CLI 与 Web 仪表板对齐）
# ---------------------------------------------------------------------------


@dashboard_app.command("rules")
def rules_summary() -> None:
    """打印危急值规则概览（全局 vs 按通道）。"""

    _ensure_schema()

    from backend.app.repositories.critical_rule_repo import CriticalRuleRepository

    db = _open_session()
    try:
        repo = CriticalRuleRepository()
        per_channel = repo.count_per_channel(db)
        global_count = per_channel.pop("__global__", 0)
        total = global_count + sum(per_channel.values())

        typer.echo("危急值规则概览")
        typer.echo(f"  全局规则    : {global_count}")
        typer.echo(f"  通道特定    : {sum(per_channel.values())} (分布于 {len(per_channel)} 个通道)")
        typer.echo(f"  总计        : {total}")
        if per_channel:
            typer.echo("  按通道明细  :")
            for ch_id in sorted(per_channel.keys()):
                typer.echo(f"    - {_truncate(ch_id, 36):<36} : {per_channel[ch_id]}")
    finally:
        db.close()


if __name__ == "__main__":
    app()
