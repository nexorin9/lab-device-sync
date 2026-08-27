"""LIS 主库替身表（LisTestResult）repository。

正式对接时由 LIS 主库提供 schema，本表作为可执行替身 + 单元测试靶。
每条结果保留 ``run_id`` FK，便于审计与回溯到具体同步 run。
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable
from typing import Any

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.app.models import LisTestResult


class LisTestResultRepository:
    """LisTestResult 表 CRUD 与查询抽象。"""

    def __init__(self, model: type[LisTestResult] = LisTestResult) -> None:
        self.model = model

    # ---------- insert ----------

    def insert(
        self,
        db: Session,
        *,
        specimen_id: str,
        test_code: str,
        value: str,
        run_id: str,
        channel_id: str,
        unit: str = "",
        numeric_value: float | None = None,
        critical_flag: bool = False,
        severity: str = "",
    ) -> LisTestResult:
        """单条插入（同步引擎逐条落 LIS 用）。"""

        row = LisTestResult(
            id=str(uuid.uuid4()),
            specimen_id=specimen_id,
            test_code=test_code,
            value=value,
            unit=unit,
            numeric_value=numeric_value,
            critical_flag=critical_flag,
            severity=severity,
            run_id=run_id,
            channel_id=channel_id,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return row

    # ---------- read ----------

    def get(self, db: Session, result_id: str) -> LisTestResult | None:
        return db.get(LisTestResult, result_id)

    def list_by_run(self, db: Session, run_id: str, *, limit: int | None = None) -> list[LisTestResult]:
        stmt = (
            select(LisTestResult)
            .where(LisTestResult.run_id == run_id)
            .order_by(LisTestResult.received_at.asc())
        )
        if limit is not None:
            stmt = stmt.limit(limit)
        return list(db.execute(stmt).scalars().all())

    def list_critical_by_run(self, db: Session, run_id: str) -> list[LisTestResult]:
        """某 run 中所有危急值结果（仪表板 / 同步报告用）。"""

        stmt = (
            select(LisTestResult)
            .where(
                LisTestResult.run_id == run_id,
                LisTestResult.critical_flag.is_(True),
            )
            .order_by(LisTestResult.received_at.asc())
        )
        return list(db.execute(stmt).scalars().all())

    def list_by_specimen(self, db: Session, specimen_id: str) -> list[LisTestResult]:
        stmt = (
            select(LisTestResult)
            .where(LisTestResult.specimen_id == specimen_id)
            .order_by(LisTestResult.received_at.asc())
        )
        return list(db.execute(stmt).scalars().all())

    def count_by_run(self, db: Session, run_id: str) -> int:
        stmt = select(func.count(LisTestResult.id)).where(LisTestResult.run_id == run_id)
        return int(db.execute(stmt).scalar_one() or 0)

    def count_critical_by_run(self, db: Session, run_id: str) -> int:
        stmt = (
            select(func.count(LisTestResult.id))
            .where(
                LisTestResult.run_id == run_id,
                LisTestResult.critical_flag.is_(True),
            )
        )
        return int(db.execute(stmt).scalar_one() or 0)

    # ---------- bulk helpers ----------

    def bulk_insert(self, db: Session, items: Iterable[dict]) -> list[LisTestResult]:
        """批量插入（同步引擎 + 测试 fixture 用）。"""

        objs: list[LisTestResult] = []
        for item in items:
            kwargs: dict[str, Any] = dict(item)
            kwargs.setdefault("unit", "")
            kwargs.setdefault("numeric_value", None)
            kwargs.setdefault("critical_flag", False)
            kwargs.setdefault("severity", "")
            objs.append(LisTestResult(**kwargs))
        db.add_all(objs)
        db.commit()
        for obj in objs:
            db.refresh(obj)
        return objs

    def delete_by_run(self, db: Session, run_id: str) -> int:
        """按 run 删除（回放/重放前的清理）。"""

        stmt = select(LisTestResult).where(LisTestResult.run_id == run_id)
        rows = list(db.execute(stmt).scalars().all())
        for row in rows:
            db.delete(row)
        db.commit()
        return len(rows)
