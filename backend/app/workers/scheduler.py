"""APScheduler 后台 worker。

把 spec.md「## 参考地基」中 OAuth 握手状态机的仪器驱动级改写落到后台
worker：按通道配置触发 :func:`backend.app.services.sync_engine.sync_channel`
定时拉取 + 每 ``PROBE_INTERVAL`` 秒对所有 ``ACTIVE`` 通道跑一次心跳探活
(:func:`probe_active_channels`)。FastAPI lifespan 启动时初始化、停止期优雅
``shutdown``。

设计要点：

- **BackgroundScheduler**：跑在独立后台线程，与 FastAPI 同步 Session 路径
  自然衔接，不需要把 :func:`sync_engine.sync_channel` 改成 async 版本。
- **状态机接入**：心跳探活把 ACTIVE 通道置 ``active``（同态幂等），失败通
  道走 ``active → error`` + 退避翻倍（与 channels.py ``/probe`` 行为对齐）。
- **idempotent lifecycle**：`start_scheduler` 第二次调用 no-op；
  `stop_scheduler` 重复调用幂等。
- **/healthz 可见性**：`scheduler_state.running` 与 ``list_jobs()`` 由
  :mod:`backend.app.api.dashboard` 通过 ``scheduler_state`` 软引用读取。
- **可测性**：核心 job 函数 (``_sync_channel_job`` /
  ``_probe_active_channels_job``) 与 ``start_scheduler`` 接受可注入的
  scheduler 实例，便于 pytest 注入 ``BackgroundScheduler(paused=True)``
  或 monkeypatch job 函数验证生命周期与回调。
"""
from __future__ import annotations

import logging
import os
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable

from apscheduler.schedulers.background import BackgroundScheduler
from apscheduler.triggers.interval import IntervalTrigger
from sqlalchemy.orm import Session

from backend.app.models.device_channel import ChannelStatus, DeviceChannel
from backend.app.repositories.device_channel_repo import DeviceChannelRepository
from backend.app.services.state_machine import InvalidTransition, transition

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# 常量 & 默认值（环境变量可覆盖）
# ---------------------------------------------------------------------------

DEFAULT_SYNC_INTERVAL_SECONDS = int(os.getenv("LDS_SYNC_INTERVAL_SECONDS", "60"))
DEFAULT_PROBE_INTERVAL_SECONDS = int(os.getenv("LDS_PROBE_INTERVAL_SECONDS", "300"))
_MAX_PROBE_BACKOFF_SECONDS = 3600


# ---------------------------------------------------------------------------
# SchedulerState — 模块级单例，供 /healthz 与 lifespan 读取
# ---------------------------------------------------------------------------


@dataclass
class SchedulerState:
    """scheduler 运行时状态（模块级单例）。"""

    scheduler: BackgroundScheduler | None = None
    running: bool = False
    started_at: datetime | None = None
    sync_jobs: list[str] = field(default_factory=list)
    probe_job_id: str | None = None


scheduler_state = SchedulerState()


# ---------------------------------------------------------------------------
# Job ID 工具
# ---------------------------------------------------------------------------


def _job_id_for_channel(channel_id: str) -> str:
    return f"sync::{channel_id}"


def _probe_job_id() -> str:
    return "probe::active-channels"


# ---------------------------------------------------------------------------
# Job 回调（可被测试 monkeypatch）
# ---------------------------------------------------------------------------


def _sync_channel_job(channel_id: str) -> None:
    """Job callback: 跑一次 sync_channel。

    延迟 import :func:`backend.app.database.SessionLocal` 与
    :func:`backend.app.services.sync_engine.sync_channel` 避免循环；
    任何异常被吞到日志（worker 不能因为单条 run 异常退出 APScheduler）。
    """

    from backend.app.database import SessionLocal
    from backend.app.services.sync_engine import sync_channel

    db = SessionLocal()
    try:
        sync_channel(channel_id, db=db)
    except Exception as exc:
        logger.exception(
            "scheduled sync_channel failed for channel=%s: %s", channel_id, exc
        )
    finally:
        db.close()


def _probe_active_channels_job() -> None:
    """Job callback: 心跳探活所有 ACTIVE 通道。"""

    from backend.app.database import SessionLocal

    db = SessionLocal()
    try:
        probe_active_channels(db=db)
    except Exception as exc:
        logger.exception("scheduled probe failed: %s", exc)
    finally:
        db.close()


# ---------------------------------------------------------------------------
# 通道列表查询（start_scheduler 初次加载用）
# ---------------------------------------------------------------------------


def list_scheduled_channels(db: Session) -> list[DeviceChannel]:
    """返回所有 ACTIVE 通道（用于 start_scheduler 时初始化调度表）。"""

    return DeviceChannelRepository().list_active(db)


# ---------------------------------------------------------------------------
# add/remove job helpers（供 lifespan 与未来 REST 调用）
# ---------------------------------------------------------------------------


def add_channel_job(
    scheduler: BackgroundScheduler,
    channel_id: str,
    *,
    interval_seconds: int | None = None,
) -> str:
    """添加（或替换）一条通道同步 job。

    - ``replace_existing=True`` 允许重复调用刷新 interval；
    - ``max_instances=1`` + ``coalesce=True`` 保证同一通道的 run 不会并发，
      且多次调度合并为单次。
    - ``interval_seconds=0`` 显式拒绝（防止与 APScheduler 静默把 0 当 1
      混淆）。未传时使用 :data:`DEFAULT_SYNC_INTERVAL_SECONDS`。
    """

    if interval_seconds is None:
        interval = DEFAULT_SYNC_INTERVAL_SECONDS
    else:
        interval = int(interval_seconds)
        if interval < 1:
            raise ValueError(f"interval_seconds 必须 >= 1，当前 {interval}")
    job_id = _job_id_for_channel(channel_id)
    scheduler.add_job(
        _sync_channel_job,
        trigger=IntervalTrigger(seconds=interval),
        args=[channel_id],
        id=job_id,
        name=f"sync::channel::{channel_id}",
        replace_existing=True,
        max_instances=1,
        coalesce=True,
    )
    if job_id not in scheduler_state.sync_jobs:
        scheduler_state.sync_jobs.append(job_id)
    return job_id


def remove_channel_job(scheduler: BackgroundScheduler, channel_id: str) -> bool:
    """移除一条通道同步 job。返回是否真的移除了一条。"""

    job_id = _job_id_for_channel(channel_id)
    job = scheduler.get_job(job_id)
    if job is None:
        return False
    scheduler.remove_job(job_id)
    if job_id in scheduler_state.sync_jobs:
        scheduler_state.sync_jobs.remove(job_id)
    return True


def list_jobs(scheduler: BackgroundScheduler | None = None) -> list[dict[str, Any]]:
    """列出当前所有 job 的 id / name / next_run_time。

    ``next_run_time`` 仅在 scheduler 启动后才可访问（未启动时
    APScheduler 不计算下次触发时间）；未启动时返回 ``None``。
    """

    sch = scheduler or scheduler_state.scheduler
    if sch is None:
        return []
    out: list[dict[str, Any]] = []
    for job in sch.get_jobs():
        next_run = getattr(job, "next_run_time", None)
        out.append(
            {
                "id": job.id,
                "name": job.name,
                "next_run_time": next_run.isoformat() if next_run else None,
            }
        )
    return out


# ---------------------------------------------------------------------------
# 心跳探活（T22 替身；T23 接管协议级握手）
# ---------------------------------------------------------------------------


def probe_active_channels(*, db: Session) -> dict[str, str]:
    """心跳探活所有 ACTIVE 通道。

    - 端点可达 → ``status=active``（同态幂等）+ ``last_synced_at`` stamp
      + 退避重置为 ``60s``；
    - 端点不可达 → ``status=error`` + 退避翻倍（封顶 ``3600s``）。

    返回 ``{channel_id: 'active' | 'error' | 'skipped'}``。
    非 ACTIVE 通道不在本轮心跳范围内（由 ``list_active`` 自动过滤）。
    """

    repo = DeviceChannelRepository()
    channels = repo.list_active(db)
    results: dict[str, str] = {}
    for ch in channels:
        endpoint = ch.endpoint or ""
        ok = _probe_endpoint(endpoint)
        try:
            if ok:
                # 状态机迁移 active → active（同态幂等，不抛 InvalidTransition）
                transition(ch, ChannelStatus.ACTIVE.value)
                ch.last_synced_at = datetime.now(timezone.utc)
                ch.probe_backoff_seconds = 60
                db.add(ch)
                db.commit()
                results[ch.id] = "active"
            else:
                try:
                    transition(ch, ChannelStatus.ERROR.value)
                except InvalidTransition:
                    # 任何起点到 error 的非法迁移都吞掉 —— 探活失败不应再报错
                    pass
                new_backoff = min(
                    _MAX_PROBE_BACKOFF_SECONDS,
                    max(60, int(ch.probe_backoff_seconds or 60) * 2),
                )
                repo.update_probe_backoff(db, ch.id, new_backoff)
                db.commit()
                results[ch.id] = "error"
        except Exception as exc:  # pragma: no cover - 防御性兜底
            logger.exception("probe for channel=%s raised: %s", ch.id, exc)
            db.rollback()
            results[ch.id] = "skipped"
    return results


def _probe_endpoint(endpoint: str) -> bool:
    """T22 替身实现：只验证 ``file://`` 路径存在。

    其他协议（socket / serial）按"假设正常"返回 ``True``，由 T23
    接管协议级握手（ENQ / MSH QRY 等）。本设计保证 T22 worker 不会因为
    协议未实现而把所有非 file:// 通道误报为 error。
    """

    if not endpoint:
        return False
    if endpoint.startswith("file://"):
        path = Path(endpoint[len("file://") :])
        return path.exists() and path.is_dir()
    return True


# ---------------------------------------------------------------------------
# 生命周期：start_scheduler / stop_scheduler
# ---------------------------------------------------------------------------


def _default_session_factory() -> Session:
    from backend.app.database import SessionLocal

    return SessionLocal()


def start_scheduler(
    db_factory: Callable[[], Session] | None = None,
    *,
    sync_interval_seconds: int | None = None,
    probe_interval_seconds: int | None = None,
    scheduler: BackgroundScheduler | None = None,
) -> BackgroundScheduler:
    """启动 scheduler：注册心跳 probe + 按 ACTIVE 通道注册 sync job。

    重复调用幂等：第二次调用返回已有的 scheduler，不重复加载通道。
    ``sync_interval_seconds`` / ``probe_interval_seconds`` 可由测试注入
    （避免真实 60s / 300s 等待）。``=0`` 显式拒绝（防 APScheduler 静默 0→1）。
    """

    if scheduler_state.running and scheduler_state.scheduler is not None:
        logger.info("scheduler already running; start_scheduler noop")
        return scheduler_state.scheduler

    sch = scheduler or BackgroundScheduler(daemon=True, timezone="UTC")
    scheduler_state.scheduler = sch

    # 1) 心跳 probe job（全局）
    if probe_interval_seconds is None:
        probe_interval = DEFAULT_PROBE_INTERVAL_SECONDS
    else:
        probe_interval = int(probe_interval_seconds)
        if probe_interval < 1:
            raise ValueError(
                f"probe_interval_seconds 必须 >= 1，当前 {probe_interval}"
            )
    sch.add_job(
        _probe_active_channels_job,
        trigger=IntervalTrigger(seconds=probe_interval),
        id=_probe_job_id(),
        name="probe::active-channels",
        replace_existing=True,
        max_instances=1,
        coalesce=True,
    )
    scheduler_state.probe_job_id = _probe_job_id()

    # 2) 从 DB 读 ACTIVE 通道，加 per-channel sync job
    factory = db_factory or _default_session_factory
    db = factory()
    try:
        channels = list_scheduled_channels(db)
        for ch in channels:
            add_channel_job(sch, ch.id, interval_seconds=sync_interval_seconds)
    finally:
        db.close()

    sch.start()
    scheduler_state.running = True
    scheduler_state.started_at = datetime.now(timezone.utc)
    logger.info(
        "scheduler started: probe_interval=%ss sync_interval=%ss channels=%d",
        probe_interval,
        sync_interval_seconds or DEFAULT_SYNC_INTERVAL_SECONDS,
        len(scheduler_state.sync_jobs),
    )
    return sch


def stop_scheduler(*, scheduler: BackgroundScheduler | None = None) -> None:
    """优雅停掉 scheduler；幂等。

    ``wait=False`` 让 shutdown 不阻塞等待进行中的 job 收尾；
    BackgroundScheduler 默认 ``daemon=True``，测试进程退出时线程自动终止。
    """

    sch = scheduler or scheduler_state.scheduler
    if sch is None:
        return
    try:
        sch.shutdown(wait=False)
    except Exception as exc:  # pragma: no cover - 防御性兜底
        logger.warning("scheduler.shutdown raised: %s", exc)
    scheduler_state.running = False
    # 不清空 scheduler_state.scheduler / sync_jobs / probe_job_id，
    # 让 /healthz 在停机后仍能查看「最后一次状态」便于排错


__all__ = [
    "DEFAULT_PROBE_INTERVAL_SECONDS",
    "DEFAULT_SYNC_INTERVAL_SECONDS",
    "SchedulerState",
    "add_channel_job",
    "list_jobs",
    "list_scheduled_channels",
    "probe_active_channels",
    "remove_channel_job",
    "scheduler_state",
    "start_scheduler",
    "stop_scheduler",
]
