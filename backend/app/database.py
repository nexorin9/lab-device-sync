"""SQLAlchemy 2.x 引擎与会话工厂。

`DATABASE_URL` 默认走项目本地 SQLite，便于本地与 CI 跑通；
生产部署可通过环境变量切到 PostgreSQL/MySQL。
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from typing import Final

from sqlalchemy import create_engine, event
from sqlalchemy.engine import Engine
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker
from sqlalchemy.pool import StaticPool

DEFAULT_DB_PATH: Final[str] = "data/lab_device_sync.db"
DEFAULT_DATABASE_URL: Final[str] = f"sqlite:///{DEFAULT_DB_PATH}"


def get_database_url() -> str:
    """读取 `DATABASE_URL` 环境变量，未设置则返回默认 SQLite URL。"""

    return os.environ.get("DATABASE_URL", DEFAULT_DATABASE_URL)


def _build_engine(url: str) -> Engine:
    """构建 SQLAlchemy Engine，统一 SQLite 特殊参数。

    SQLite 默认不启用外键约束；通过 connect 事件显式开启，
    保证 ON DELETE CASCADE / SET NULL 在 SQLite 上也生效。

    ``sqlite:///:memory:`` 走 :class:`StaticPool` 共享单连接：
    默认 :class:`QueuePool` 会在不同线程给出不同连接，而
    SQLite ``:memory:`` 是 per-connection 数据库，会导致
    ``FastAPI`` 测试中（anyio threadpool）与 fixture 看到不同 schema。
    StaticPool 让 fixture / 请求共用同一连接，schema 一次性可见。
    """

    connect_args: dict[str, object] = {}
    engine_kwargs: dict[str, object] = {"future": True}
    if url.startswith("sqlite"):
        # SQLite 需要 check_same_thread=False 以便在多线程/FastAPI 中复用连接
        connect_args["check_same_thread"] = False
        if url == "sqlite:///:memory:":
            engine_kwargs["poolclass"] = StaticPool

    engine = create_engine(url, connect_args=connect_args, **engine_kwargs)

    if url.startswith("sqlite"):
        @event.listens_for(engine, "connect")
        def _enable_sqlite_fk(dbapi_connection, connection_record):  # noqa: ANN001
            cursor = dbapi_connection.cursor()
            try:
                cursor.execute("PRAGMA foreign_keys=ON")
            finally:
                cursor.close()

    return engine


engine: Engine = _build_engine(get_database_url())
SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)


class Base(DeclarativeBase):
    """项目统一 declarative 基类。"""


def get_session() -> Iterator[Session]:
    """FastAPI 依赖注入风格：每次取一个 Session，结束自动关闭。"""

    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def reset_engine_for_tests() -> None:
    """测试场景下重新构建 engine（指向 :memory: 或临时文件）。

    在 `test_models.py` 顶部按需调用，避免多 Engine 并存。
    """

    global engine, SessionLocal
    engine = _build_engine(get_database_url())
    SessionLocal = sessionmaker(bind=engine, autoflush=False, autocommit=False, future=True)