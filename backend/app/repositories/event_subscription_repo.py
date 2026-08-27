"""事件订阅（EventSubscription）repository。

每条订阅登记一个 `target_url + event_type + secret`，
危急值/接通/断开/同步失败事件按订阅推送到护士站/HIS。
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from datetime import datetime
from typing import Any

from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.models import EVENT_TYPES, EventSubscription, EventType


class EventSubscriptionRepository:
    """EventSubscription 表 CRUD 与查询抽象。"""

    def __init__(self, model: type[EventSubscription] = EventSubscription) -> None:
        self.model = model

    # ---------- create ----------

    def create(
        self,
        db: Session,
        *,
        target_url: str,
        event_type: str,
        secret: str,
        enabled: bool = True,
    ) -> EventSubscription:
        """创建一条订阅。"""

        sub = EventSubscription(
            id=str(uuid.uuid4()),
            target_url=target_url,
            event_type=event_type,
            secret=secret,
            enabled=enabled,
        )
        db.add(sub)
        db.commit()
        db.refresh(sub)
        return sub

    # ---------- read ----------

    def get(self, db: Session, subscription_id: str) -> EventSubscription | None:
        return db.get(EventSubscription, subscription_id)

    def list_all(self, db: Session) -> list[EventSubscription]:
        stmt = select(EventSubscription).order_by(EventSubscription.created_at.desc())
        return list(db.execute(stmt).scalars().all())

    def list_enabled(self, db: Session) -> list[EventSubscription]:
        """返回所有 enabled 订阅（dispatcher 用）。"""

        stmt = (
            select(EventSubscription)
            .where(EventSubscription.enabled.is_(True))
            .order_by(EventSubscription.created_at.asc())
        )
        return list(db.execute(stmt).scalars().all())

    def list_by_event_type(self, db: Session, event_type: str, *, enabled_only: bool = True) -> list[EventSubscription]:
        """按事件类型过滤；默认只取启用订阅。"""

        stmt = select(EventSubscription).where(EventSubscription.event_type == event_type)
        if enabled_only:
            stmt = stmt.where(EventSubscription.enabled.is_(True))
        stmt = stmt.order_by(EventSubscription.created_at.asc())
        return list(db.execute(stmt).scalars().all())

    def list_event_types(self) -> list[str]:
        """返回项目支持的事件类型常量列表（来自 ORM Enum）。"""

        return list(EVENT_TYPES)

    def get_by_target_url(self, db: Session, target_url: str, event_type: str) -> EventSubscription | None:
        """按 (target_url, event_type) 查重，避免重复注册同一接收方。"""

        stmt = select(EventSubscription).where(
            EventSubscription.target_url == target_url,
            EventSubscription.event_type == event_type,
        )
        return db.execute(stmt).scalar_one_or_none()

    # ---------- update ----------

    def update_delivery(
        self,
        db: Session,
        subscription_id: str,
        *,
        last_delivery_at: datetime,
        last_delivery_status: int | None,
        last_dead_letter: str | None = None,
    ) -> EventSubscription | None:
        """刷新订阅的最近投递状态（dispatcher 用）。"""

        sub = db.get(EventSubscription, subscription_id)
        if sub is None:
            return None
        sub.last_delivery_at = last_delivery_at
        sub.last_delivery_status = last_delivery_status
        if last_dead_letter is not None:
            sub.last_dead_letter = last_dead_letter
        db.add(sub)
        db.commit()
        db.refresh(sub)
        return sub

    def set_enabled(self, db: Session, subscription_id: str, enabled: bool) -> EventSubscription | None:
        """启用/禁用订阅。"""

        sub = db.get(EventSubscription, subscription_id)
        if sub is None:
            return None
        sub.enabled = enabled
        db.add(sub)
        db.commit()
        db.refresh(sub)
        return sub

    def update_fields(self, db: Session, subscription_id: str, **fields: Any) -> EventSubscription | None:
        """通用字段更新（target_url / secret / enabled）。"""

        sub = db.get(EventSubscription, subscription_id)
        if sub is None:
            return None
        for key, value in fields.items():
            if not hasattr(sub, key):
                raise AttributeError(f"EventSubscription has no field {key!r}")
            setattr(sub, key, value)
        db.add(sub)
        db.commit()
        db.refresh(sub)
        return sub

    # ---------- delete ----------

    def delete(self, db: Session, subscription_id: str) -> bool:
        sub = db.get(EventSubscription, subscription_id)
        if sub is None:
            return False
        db.delete(sub)
        db.commit()
        return True

    # ---------- bulk helpers ----------

    def bulk_create(self, db: Session, items: Iterable[dict]) -> list[EventSubscription]:
        objs = [EventSubscription(**item) for item in items]
        db.add_all(objs)
        db.commit()
        for obj in objs:
            db.refresh(obj)
        return objs

    @staticmethod
    def validate_event_type(value: str) -> bool:
        """判断 value 是否在 ORM EventType 枚举里。"""

        return value in {e.value for e in EventType}
