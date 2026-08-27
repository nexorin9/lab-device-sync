"""仪表板 + 健康检查 + DB 初始化 REST API。

路径前缀 ``/api/v1``，由 :mod:`backend.app.main` 在 lifespan 启动后挂载。

设计要点（对应 spec.md「## 参考地基」中『覆盖率聚合 + 仪表板查询』路径）：

- **/dashboard/coverage** —— 三宫格（active / error / disconnected）+ 按厂商
  聚合 + 24h 已同步徽章；对应参考仓 ``get_connections_coverage``
- **/dashboard/rules-summary** —— 危急值规则概览（按通道 / 全局聚合）
- **/dashboard/init-db** —— 创建所有表 + 注册事件类型（启动期 lifespan 也会调）
- **/healthz** —— 探活端点：DB 连接 + scheduler 状态（无 scheduler 时默认 false）

异常映射：

- DB 连不上 → ``db_ok=False`` 但不抛 500；/healthz 返回 ``status="degraded"``
- /dashboard/init-db 已被 lifespan 接管时 → 200 OK（幂等）
"""

from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Annotated

from fastapi import APIRouter, Depends, status
from sqlalchemy import text
from sqlalchemy.exc import OperationalError
from sqlalchemy.orm import Session

from backend.app import __version__
from backend.app.database import Base, engine, get_session
from backend.app.repositories.critical_rule_repo import CriticalRuleRepository
from backend.app.schemas.common import HealthzResponse
from backend.app.schemas.dashboard import DashboardCoverage, RulesSummary
from backend.app.services import coverage as coverage_service
from backend.app.services.webhook_dispatcher import register_event_types

router = APIRouter(tags=["dashboard"])
logger = logging.getLogger(__name__)

# 拆分两个 router，便于 main.py 分别挂载到不同路径：
# - ``dashboard_router`` → prefix=/dashboard
# - ``healthz_router``   → no prefix, 单独挂 ``/healthz``
dashboard_router = APIRouter(prefix="/dashboard", tags=["dashboard"])
healthz_router = APIRouter(tags=["health"])

_SessionDep = Annotated[Session, Depends(get_session)]


# ---------------------------------------------------------------------------
# 工具
# ---------------------------------------------------------------------------


def _rule_repo() -> CriticalRuleRepository:
    return CriticalRuleRepository()


def _check_db_alive(db: Session) -> bool:
    """最轻的 DB 探活：执行 ``SELECT 1``。"""

    try:
        db.execute(text("SELECT 1"))
        return True
    except OperationalError:
        db.rollback()
        return False


def _scheduler_running() -> bool:
    """T22 worker 之前的占位实现：读 :mod:`backend.app.workers.scheduler` 的运行状态。

    真实 scheduler 未启动时返回 False；测试可通过 monkeypatch 改写该函数。
    """

    try:
        from backend.app.workers import scheduler as scheduler_mod  # type: ignore[import-not-found]

        state = getattr(scheduler_mod, "scheduler_state", None)
        return bool(state and getattr(state, "running", False))
    except (ImportError, AttributeError):
        return False


def _build_healthz(db: Session) -> HealthzResponse:
    db_ok = _check_db_alive(db)
    scheduler_running = _scheduler_running()
    overall_ok = db_ok and scheduler_running
    return HealthzResponse(
        status="ok" if overall_ok else "degraded",
        db_ok=db_ok,
        scheduler_running=scheduler_running,
        version=__version__,
        server_time=datetime.now(timezone.utc),
    )


# ---------------------------------------------------------------------------
# /dashboard/coverage
# ---------------------------------------------------------------------------


@dashboard_router.get(
    "/coverage",
    response_model=DashboardCoverage,
    summary="仪表板三宫格 + 按厂商聚合 + 24h 已同步徽章",
)
def get_dashboard_coverage(db: _SessionDep) -> DashboardCoverage:
    summary = coverage_service.get_coverage(db)
    return DashboardCoverage.model_validate(summary)


# ---------------------------------------------------------------------------
# /dashboard/rules-summary
# ---------------------------------------------------------------------------


@dashboard_router.get(
    "/rules-summary",
    response_model=RulesSummary,
    summary="返回危急值规则概览（按通道 / 全局聚合）",
)
def get_rules_summary(db: _SessionDep) -> RulesSummary:
    raw = _rule_repo().count_per_channel(db)
    per_channel: dict[str, int] = {}
    global_rules = 0
    for key, cnt in raw.items():
        if key == "__global__":
            global_rules = cnt
        else:
            per_channel[key] = cnt
    return RulesSummary(
        global_rules=global_rules,
        per_channel=per_channel,
        total=global_rules + sum(per_channel.values()),
    )


# ---------------------------------------------------------------------------
# /dashboard/init-db
# ---------------------------------------------------------------------------


@dashboard_router.post(
    "/init-db",
    status_code=status.HTTP_200_OK,
    summary="创建所有表 + 注册事件类型（lifespan 已自动调用，本接口给运维留一个手动入口）",
)
def init_db() -> dict[str, object]:
    """手动初始化 DB + 注册事件类型。

    - 创建表（幂等）；
    - 注册四类事件（幂等）；
    - 返回 ``{status, tables}`` 便于运维确认。
    """

    Base.metadata.create_all(bind=engine)
    register_event_types()
    tables = sorted(Base.metadata.tables.keys())
    logger.info("dashboard.init_db tables=%s", tables)
    return {"status": "ok", "tables": tables}


# ---------------------------------------------------------------------------
# /healthz（不带 /dashboard 前缀）
# ---------------------------------------------------------------------------


@healthz_router.get(
    "/healthz",
    response_model=HealthzResponse,
    summary="探活端点（DB 连接 + scheduler 状态）",
)
def healthz(db: _SessionDep) -> HealthzResponse:
    return _build_healthz(db)


__all__ = ["dashboard_router", "healthz_router"]