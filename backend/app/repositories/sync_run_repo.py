"""同步 run（SyncRun）repository。

每条 SyncRun 是一条同步流水，承载 run 状态机四态。
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from datetime import datetime
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.app.models import RunSource, RunStatus, SyncRun


class SyncRunRepository:
    """SyncRun 表 CRUD 与查询抽象。"""

    def __init__(self, model: type[SyncRun] = SyncRun) -> None:
        self.model = model

    # ---------- create ----------

    def create(
        self,
        db: Session,
        *,
        channel_id: str,
        source: str = RunSource.PULL.value,
    ) -> SyncRun:
        """新建一条 SyncRun（默认 QUEUED）。"""

        run = SyncRun(
            id=str(uuid.uuid4()),
            channel_id=channel_id,
            source=source,
            status=RunStatus.QUEUED.value,
        )
        db.add(run)
        db.commit()
        db.refresh(run)
        return run

    # ---------- read ----------

    def get(self, db: Session, run_id: str) -> SyncRun | None:
        """按主键查找。"""

        return db.get(SyncRun, run_id)

    def list_by_channel(
        self,
        db: Session,
        channel_id: str,
        *,
        limit: int | None = None,
        offset: int = 0,
    ) -> list[SyncRun]:
        """按 channel_id 倒序列出 run（最新的在前）。"""

        stmt = (
            select(SyncRun)
            .where(SyncRun.channel_id == channel_id)
            .order_by(SyncRun.created_at.desc())
            .offset(offset)
        )
        if limit is not None:
            stmt = stmt.limit(limit)
        return list(db.execute(stmt).scalars().all())

    def list_by_status(self, db: Session, status: str, *, limit: int | None = None) -> list[SyncRun]:
        """按状态过滤。"""

        stmt = (
            select(SyncRun)
            .where(SyncRun.status == status)
            .order_by(SyncRun.created_at.desc())
        )
        if limit is not None:
            stmt = stmt.limit(limit)
        return list(db.execute(stmt).scalars().all())

    def list_filtered(
        self,
        db: Session,
        *,
        channel_id: str | None = None,
        status: str | None = None,
        source: str | None = None,
        since: datetime | None = None,
        until: datetime | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> tuple[list[SyncRun], int]:
        """通用过滤 + 分页 + 总数（REST /runs 列表用）。"""

        conds: list[Any] = []
        if channel_id is not None:
            conds.append(SyncRun.channel_id == channel_id)
        if status is not None:
            conds.append(SyncRun.status == status)
        if source is not None:
            conds.append(SyncRun.source == source)
        if since is not None:
            conds.append(SyncRun.created_at >= since)
        if until is not None:
            conds.append(SyncRun.created_at <= until)

        count_stmt = select(func.count(SyncRun.id))
        if conds:
            count_stmt = count_stmt.where(*conds)
        total = int(db.execute(count_stmt).scalar_one() or 0)

        list_stmt = (
            select(SyncRun)
            .order_by(SyncRun.created_at.desc())
            .limit(max(1, limit))
            .offset(max(0, offset))
        )
        if conds:
            list_stmt = list_stmt.where(*conds)
        rows = list(db.execute(list_stmt).scalars().all())
        return rows, total

    def count_since(self, db: Session, since: datetime, *, channel_id: str | None = None) -> int:
        """自 since 起累计 run 数（仪表板「24h 已同步」用）。"""

        conds: list[Any] = [SyncRun.created_at >= since]
        if channel_id is not None:
            conds.append(SyncRun.channel_id == channel_id)
        stmt = select(func.count(SyncRun.id)).where(*conds)
        return int(db.execute(stmt).scalar_one() or 0)

    def latest_by_channel(self, db: Session, channel_id: str) -> SyncRun | None:
        """某通道最近一条 run。"""

        stmt = (
            select(SyncRun)
            .where(SyncRun.channel_id == channel_id)
            .order_by(SyncRun.created_at.desc())
            .limit(1)
        )
        return db.execute(stmt).scalar_one_or_none()

    # ---------- update ----------

    def update_status(
        self,
        db: Session,
        run_id: str,
        new_status: str,
        **fields: Any,
    ) -> SyncRun | None:
        """原子更新 run 状态，可附加 last_error / items_in/out / duration_ms / started_at / finished_at。

        service 层负责走 state_machine 校验合法迁移；本方法只负责落库。
        """

        run = db.get(SyncRun, run_id)
        if run is None:
            return None
        run.status = new_status
        for key, value in fields.items():
            if not hasattr(run, key):
                raise AttributeError(f"SyncRun has no field {key!r}")
            setattr(run, key, value)
        db.add(run)
        db.commit()
        db.refresh(run)
        return run

    def mark_started(self, db: Session, run_id: str) -> SyncRun | None:
        """从 queued 推进到 running 并 stamp started_at。"""

        from datetime import datetime, timezone

        return self.update_status(
            db,
            run_id,
            new_status=RunStatus.RUNNING.value,
            started_at=datetime.now(timezone.utc),
        )

    def mark_finished(
        self,
        db: Session,
        run_id: str,
        *,
        success: bool,
        items_in: int,
        items_out: int,
        duration_ms: int,
        last_error: str | None = None,
        payload_hash: str | None = None,
        payload_size: int | None = None,
    ) -> SyncRun | None:
        """收尾（success/failed）并 stamp finished_at + 累计字段。"""

        from datetime import datetime, timezone

        return self.update_status(
            db,
            run_id,
            new_status=RunStatus.SUCCESS.value if success else RunStatus.FAILED.value,
            finished_at=datetime.now(timezone.utc),
            items_in=items_in,
            items_out=items_out,
            duration_ms=duration_ms,
            last_error=last_error,
            payload_hash=payload_hash,
            payload_size=payload_size if payload_size is not None else 0,
        )

    # ---------- bulk helpers ----------

    def bulk_create(self, db: Session, items: Iterable[dict]) -> list[SyncRun]:
        """批量创建（测试 fixture 用）。"""

        objs = [SyncRun(**item) for item in items]
        db.add_all(objs)
        db.commit()
        for obj in objs:
            db.refresh(obj)
        return objs
