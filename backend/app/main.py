"""FastAPI 应用入口。

路由由 :mod:`backend.app.api.routers` 统一挂载到 ``/api/v1``：

- /api/v1/channels        — Task 11
- /api/v1/runs            — Task 12
- /api/v1/subscriptions   — Task 13
- /api/v1/dashboard       — Task 14
- /api/v1/critical-rules  — Task 14
- /api/v1/healthz         — Task 14

启动逻辑：lifespan 内建表 + 注册事件类型 + 启动 APScheduler 后台 worker
(T22)；停止期优雅 shutdown scheduler。
"""

from __future__ import annotations

import logging
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from backend.app import __version__
from backend.app.api import routers
from backend.app.database import Base, engine
from backend.app.services.webhook_dispatcher import register_event_types
from backend.app.workers import scheduler as scheduler_worker

logger = logging.getLogger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """FastAPI lifespan。

    启动期：
    1. 建表（幂等）；
    2. 注册四类事件类型；
    3. 启动后台 scheduler（拉 ACTIVE 通道 + 注册心跳 probe job）。

    停止期：graceful shutdown scheduler（``wait=False``）。

    scheduler 启动失败不阻断 FastAPI 启动；/healthz 会把 ``status`` 标记为
    ``degraded`` 告知运维人员。
    """

    # 启动期
    Base.metadata.create_all(bind=engine)
    register_event_types()
    logger.info("lab-device-sync startup: tables=%s", sorted(Base.metadata.tables.keys()))

    try:
        scheduler_worker.start_scheduler()
    except Exception as exc:
        logger.exception("start_scheduler failed; degraded mode: %s", exc)

    yield

    # 停止期
    try:
        scheduler_worker.stop_scheduler()
    except Exception as exc:
        logger.warning("stop_scheduler raised: %s", exc)


app = FastAPI(
    title="检验仪器数据同步系统",
    version=__version__,
    description=(
        "把多源通道接入 + 同步 run 状态机 + 事件订阅推送三件套，"
        "原生落到 LIS 仪器对象。检验工程师在 Web 上登记一台仪器通道，"
        "后台 worker 按计划拉取并落 LIS 主库，危急值事件按订阅推护士站/HIS。"
    ),
    lifespan=lifespan,
)


@app.get("/")
def root() -> dict[str, str]:
    return {
        "service": "lab-device-sync",
        "version": __version__,
        "doc": "/docs",
    }


# 一次性挂载所有 router
for r in routers:
    app.include_router(r, prefix="/api/v1")