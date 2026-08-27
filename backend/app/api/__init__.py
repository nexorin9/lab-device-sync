"""REST API 路由集合。

按 domain 拆分文件（channels / runs / subscriptions / dashboard / critical_rules），
统一从 ``backend.app.main`` 的 ``app.include_router(...)`` 挂载到 ``/api/v1`` 前缀下。

模块导出：

- ``routers``: list[APIRouter]，main.py 一次性挂载
- ``dashboard_router``: 单独挂 ``/api/v1/dashboard`` 前缀
- ``healthz_router``: 单独挂 ``/api/v1/healthz`` 路径
"""

from __future__ import annotations

from fastapi import APIRouter

# routers 在子模块 import 时由各文件顶部定义并赋给局部 _router，
# 这里通过显式 import + 取 __all__ / 模块属性汇聚，避免循环依赖。
from backend.app.api import channels as _channels
from backend.app.api import critical_rules as _critical_rules
from backend.app.api import dashboard as _dashboard
from backend.app.api import runs as _runs
from backend.app.api import subscriptions as _subscriptions

dashboard_router: APIRouter = _dashboard.dashboard_router
healthz_router: APIRouter = _dashboard.healthz_router

routers: list[APIRouter] = [
    _channels.router,
    _runs.router,
    _subscriptions.router,
    _critical_rules.router,
    dashboard_router,
    healthz_router,
]

__all__ = ["routers", "dashboard_router", "healthz_router"]