"""通道事件 changelog（ChannelEvent）repository。

append-only：任何通道状态变更、推送投递、重试、死信都追加一行，
不再做 UPDATE/DELETE，便于审计与回溯。
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.app.models import ChannelEvent


class ChannelEventRepository:
    """ChannelEvent 表 append-only 抽象。"""

    def __init__(self, model: type[ChannelEvent] = ChannelEvent) -> None:
        self.model = model

    # ---------- append ----------

    def append(
        self,
        db: Session,
        *,
        event_type: str,
        payload: str = "",
        channel_id: str | None = None,
        run_id: str | None = None,
        subscription_id: str | None = None,
        attempt: int = 1,
        status_code: int | None = None,
        dead_letter: bool = False,
    ) -> ChannelEvent:
        """追加一行 changelog（不可改、不可删）。"""

        ev = ChannelEvent(
            id=str(uuid.uuid4()),
            channel_id=channel_id,
            run_id=run_id,
            subscription_id=subscription_id,
            event_type=event_type,
            payload=payload,
            attempt=attempt,
            status_code=status_code,
            dead_letter=dead_letter,
        )
        db.add(ev)
        db.commit()
        db.refresh(ev)
        return ev

    # ---------- read ----------

    def get(self, db: Session, event_id: str) -> ChannelEvent | None:
        return db.get(ChannelEvent, event_id)

    def list_by_channel(
        self,
        db: Session,
        channel_id: str,
        *,
        limit: int | None = None,
    ) -> list[ChannelEvent]:
        """按通道 ID 倒序（最新在前）。"""

        stmt = (
            select(ChannelEvent)
            .where(ChannelEvent.channel_id == channel_id)
            .order_by(ChannelEvent.created_at.desc())
        )
        if limit is not None:
            stmt = stmt.limit(limit)
        return list(db.execute(stmt).scalars().all())

    def list_by_subscription(
        self,
        db: Session,
        subscription_id: str,
        *,
        limit: int | None = None,
    ) -> list[ChannelEvent]:
        """按订阅 ID 过滤（/subscriptions/{id}/deliveries 用）。"""

        stmt = (
            select(ChannelEvent)
            .where(ChannelEvent.subscription_id == subscription_id)
            .order_by(ChannelEvent.created_at.desc())
        )
        if limit is not None:
            stmt = stmt.limit(limit)
        return list(db.execute(stmt).scalars().all())

    def list_by_run(self, db: Session, run_id: str, *, limit: int | None = None) -> list[ChannelEvent]:
        stmt = (
            select(ChannelEvent)
            .where(ChannelEvent.run_id == run_id)
            .order_by(ChannelEvent.created_at.asc())
        )
        if limit is not None:
            stmt = stmt.limit(limit)
        return list(db.execute(stmt).scalars().all())

    def list_by_event_type(self, db: Session, event_type: str, *, limit: int | None = None) -> list[ChannelEvent]:
        stmt = (
            select(ChannelEvent)
            .where(ChannelEvent.event_type == event_type)
            .order_by(ChannelEvent.created_at.desc())
        )
        if limit is not None:
            stmt = stmt.limit(limit)
        return list(db.execute(stmt).scalars().all())

    def count_by_type(self, db: Session, event_type: str) -> int:
        stmt = select(func.count(ChannelEvent.id)).where(ChannelEvent.event_type == event_type)
        return int(db.execute(stmt).scalar_one() or 0)

    def count_dead_letters(self, db: Session, *, subscription_id: str | None = None) -> int:
        stmt = select(func.count(ChannelEvent.id)).where(ChannelEvent.dead_letter.is_(True))
        if subscription_id is not None:
            stmt = stmt.where(ChannelEvent.subscription_id == subscription_id)
        return int(db.execute(stmt).scalar_one() or 0)

    # ---------- bulk helpers ----------

    def bulk_append(self, db: Session, items: Iterable[dict]) -> list[ChannelEvent]:
        """批量追加 changelog（测试 fixture 用）。"""

        objs: list[ChannelEvent] = []
        for item in items:
            kwargs: dict[str, Any] = dict(item)
            kwargs.setdefault("payload", "")
            kwargs.setdefault("attempt", 1)
            kwargs.setdefault("dead_letter", False)
            objs.append(ChannelEvent(**kwargs))
        db.add_all(objs)
        db.commit()
        for obj in objs:
            db.refresh(obj)
        return objs
