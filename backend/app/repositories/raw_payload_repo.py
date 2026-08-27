"""原始报文（RawPayload）repository。

每条 SyncRun 解析的原始字节按行入库；preview 保留前 4 KB，
完整报文存外部对象存储（不在本表存全量）。
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable

from sqlalchemy import select
from sqlalchemy.orm import Session

from backend.app.models import PREVIEW_BYTES, RawPayload


def _truncate_preview(text: str) -> str:
    """截断 preview 到前 4 KB（与 PREVIEW_BYTES 常量对齐）。"""

    return text[:PREVIEW_BYTES]


class RawPayloadRepository:
    """RawPayload 表 CRUD 与查询抽象。"""

    def __init__(self, model: type[RawPayload] = RawPayload) -> None:
        self.model = model

    # ---------- create ----------

    def create(
        self,
        db: Session,
        *,
        channel_id: str,
        run_id: str,
        payload_hash: str,
        payload_size: int,
        preview: str,
    ) -> RawPayload:
        """创建一条 RawPayload 元数据记录（preview 自动截断到 4 KB）。"""

        payload = RawPayload(
            id=str(uuid.uuid4()),
            channel_id=channel_id,
            run_id=run_id,
            payload_hash=payload_hash,
            payload_size=payload_size,
            preview=_truncate_preview(preview),
        )
        db.add(payload)
        db.commit()
        db.refresh(payload)
        return payload

    # ---------- read ----------

    def get(self, db: Session, payload_id: str) -> RawPayload | None:
        return db.get(RawPayload, payload_id)

    def get_by_run(self, db: Session, run_id: str) -> list[RawPayload]:
        """列出某 run 的全部 RawPayload（REST /runs/{id}/payloads 用）。"""

        stmt = (
            select(RawPayload)
            .where(RawPayload.run_id == run_id)
            .order_by(RawPayload.received_at.asc())
        )
        return list(db.execute(stmt).scalars().all())

    def get_latest_by_channel(self, db: Session, channel_id: str) -> RawPayload | None:
        """某通道最近一条 RawPayload（排错用）。"""

        stmt = (
            select(RawPayload)
            .where(RawPayload.channel_id == channel_id)
            .order_by(RawPayload.received_at.desc())
            .limit(1)
        )
        return db.execute(stmt).scalar_one_or_none()

    def count_by_run(self, db: Session, run_id: str) -> int:
        stmt = select(RawPayload).where(RawPayload.run_id == run_id)
        return len(list(db.execute(stmt).scalars().all()))

    # ---------- bulk helpers ----------

    def bulk_create(self, db: Session, items: Iterable[dict]) -> list[RawPayload]:
        objs: list[RawPayload] = []
        for item in items:
            item = dict(item)
            if "preview" in item:
                item["preview"] = _truncate_preview(str(item["preview"]))
            objs.append(RawPayload(**item))
        db.add_all(objs)
        db.commit()
        for obj in objs:
            db.refresh(obj)
        return objs
