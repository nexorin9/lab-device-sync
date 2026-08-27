"""危急值规则（CriticalRule）repository。

`channel_id` 可空：NULL 表示全局规则，否则为通道特定规则（优先级高于全局）。
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.app.models import CriticalRule, RuleSeverity


class CriticalRuleRepository:
    """CriticalRule 表 CRUD 与查询抽象。"""

    def __init__(self, model: type[CriticalRule] = CriticalRule) -> None:
        self.model = model

    # ---------- create ----------

    def create(
        self,
        db: Session,
        *,
        test_code: str,
        operator: str,
        threshold: float,
        severity: str = RuleSeverity.CRITICAL.value,
        channel_id: str | None = None,
        enabled: bool = True,
        priority: int = 100,
        note: str = "",
    ) -> CriticalRule:
        rule = CriticalRule(
            id=str(uuid.uuid4()),
            channel_id=channel_id,
            test_code=test_code,
            operator=operator,
            threshold=threshold,
            severity=severity,
            enabled=enabled,
            priority=priority,
            note=note,
        )
        db.add(rule)
        db.commit()
        db.refresh(rule)
        return rule

    # ---------- read ----------

    def get(self, db: Session, rule_id: str) -> CriticalRule | None:
        return db.get(CriticalRule, rule_id)

    def list_all(self, db: Session) -> list[CriticalRule]:
        stmt = select(CriticalRule).order_by(CriticalRule.priority.asc(), CriticalRule.created_at.asc())
        return list(db.execute(stmt).scalars().all())

    def list_enabled(self, db: Session) -> list[CriticalRule]:
        stmt = (
            select(CriticalRule)
            .where(CriticalRule.enabled.is_(True))
            .order_by(CriticalRule.priority.asc(), CriticalRule.created_at.asc())
        )
        return list(db.execute(stmt).scalars().all())

    def list_by_channel(self, db: Session, channel_id: str) -> list[CriticalRule]:
        """某通道的通道特定规则（不含全局规则）。"""

        stmt = (
            select(CriticalRule)
            .where(CriticalRule.channel_id == channel_id)
            .order_by(CriticalRule.priority.asc(), CriticalRule.created_at.asc())
        )
        return list(db.execute(stmt).scalars().all())

    def list_global(self, db: Session) -> list[CriticalRule]:
        """全局规则（channel_id IS NULL）。"""

        stmt = (
            select(CriticalRule)
            .where(CriticalRule.channel_id.is_(None))
            .order_by(CriticalRule.priority.asc(), CriticalRule.created_at.asc())
        )
        return list(db.execute(stmt).scalars().all())

    def list_matching(self, db: Session, *, channel_id: str | None, test_code: str) -> list[CriticalRule]:
        """返回该通道的通道特定 + 全局规则，便于规则引擎按 test_code 命中。

        顺序：通道特定（priority 升序）→ 全局（priority 升序）。
        """

        rules: list[CriticalRule] = []
        if channel_id is not None:
            stmt = (
                select(CriticalRule)
                .where(
                    CriticalRule.channel_id == channel_id,
                    CriticalRule.test_code == test_code,
                    CriticalRule.enabled.is_(True),
                )
                .order_by(CriticalRule.priority.asc(), CriticalRule.created_at.asc())
            )
            rules.extend(list(db.execute(stmt).scalars().all()))
        stmt_global = (
            select(CriticalRule)
            .where(
                CriticalRule.channel_id.is_(None),
                CriticalRule.test_code == test_code,
                CriticalRule.enabled.is_(True),
            )
            .order_by(CriticalRule.priority.asc(), CriticalRule.created_at.asc())
        )
        rules.extend(list(db.execute(stmt_global).scalars().all()))
        return rules

    def count_per_channel(self, db: Session) -> dict[str, int]:
        """返回 {channel_id: rule_count}（含 None 键表示全局）。"""

        stmt = select(CriticalRule.channel_id, func.count(CriticalRule.id)).group_by(CriticalRule.channel_id)
        result: dict[str, int] = {}
        for row in db.execute(stmt).all():
            key = row[0] if row[0] is not None else "__global__"
            result[key] = int(row[1])
        return result

    # ---------- update ----------

    def update_fields(self, db: Session, rule_id: str, **fields: Any) -> CriticalRule | None:
        rule = db.get(CriticalRule, rule_id)
        if rule is None:
            return None
        for key, value in fields.items():
            if not hasattr(rule, key):
                raise AttributeError(f"CriticalRule has no field {key!r}")
            setattr(rule, key, value)
        db.add(rule)
        db.commit()
        db.refresh(rule)
        return rule

    def disable(self, db: Session, rule_id: str) -> CriticalRule | None:
        """软删除：enabled=False（保留审计）。"""

        return self.update_fields(db, rule_id, enabled=False)

    def enable(self, db: Session, rule_id: str) -> CriticalRule | None:
        return self.update_fields(db, rule_id, enabled=True)

    # ---------- delete ----------

    def delete(self, db: Session, rule_id: str) -> bool:
        rule = db.get(CriticalRule, rule_id)
        if rule is None:
            return False
        db.delete(rule)
        db.commit()
        return True

    # ---------- bulk helpers ----------

    def bulk_create(self, db: Session, items: Iterable[dict]) -> list[CriticalRule]:
        objs = [CriticalRule(**item) for item in items]
        db.add_all(objs)
        db.commit()
        for obj in objs:
            db.refresh(obj)
        return objs
