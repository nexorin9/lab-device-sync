"""仪器通道（DeviceChannel）repository。

对应参考仓 `user_connection_repository`：把 OAuth 连接的 CRUD 抽象
改写到 LIS 仪器通道（厂商/型号/序列号三元组）。

service 层只依赖本 repository 暴露的方法，避免直接耦合 ORM。
"""

from __future__ import annotations

import uuid
from collections.abc import Iterable

from sqlalchemy import func, select
from sqlalchemy.orm import Session

from backend.app.models import ChannelStatus, DeviceChannel


class DeviceChannelRepository:
    """DeviceChannel 表 CRUD 与查询抽象。"""

    def __init__(self, model: type[DeviceChannel] = DeviceChannel) -> None:
        self.model = model

    # ---------- create / read ----------

    def create(
        self,
        db: Session,
        *,
        device_serial: str,
        manufacturer: str,
        model: str,
        protocol: str,
        endpoint: str = "",
        timezone: str = "Asia/Shanghai",
        status: str = ChannelStatus.PENDING.value,
        probe_backoff_seconds: int = 60,
    ) -> DeviceChannel:
        """创建一条通道（默认 status=PENDING）。"""

        ch = DeviceChannel(
            id=str(uuid.uuid4()),
            device_serial=device_serial,
            manufacturer=manufacturer,
            model=model,
            protocol=protocol,
            endpoint=endpoint,
            timezone=timezone,
            status=status,
            probe_backoff_seconds=probe_backoff_seconds,
        )
        db.add(ch)
        db.commit()
        db.refresh(ch)
        return ch

    def get(self, db: Session, channel_id: str) -> DeviceChannel | None:
        """按主键查找。"""

        return db.get(DeviceChannel, channel_id)

    def get_by_serial(
        self,
        db: Session,
        *,
        manufacturer: str,
        model: str,
        device_serial: str,
    ) -> DeviceChannel | None:
        """按 (manufacturer, model, device_serial) 三元组查找唯一记录。"""

        stmt = select(DeviceChannel).where(
            DeviceChannel.manufacturer == manufacturer,
            DeviceChannel.model == model,
            DeviceChannel.device_serial == device_serial,
        )
        return db.execute(stmt).scalar_one_or_none()

    # ---------- list ----------

    def list_active(self, db: Session) -> list[DeviceChannel]:
        """返回所有 ACTIVE 通道。"""

        stmt = (
            select(DeviceChannel)
            .where(DeviceChannel.status == ChannelStatus.ACTIVE.value)
            .order_by(DeviceChannel.created_at.asc())
        )
        return list(db.execute(stmt).scalars().all())

    def list_by_status(self, db: Session, status: str) -> list[DeviceChannel]:
        """按状态过滤。"""

        stmt = (
            select(DeviceChannel)
            .where(DeviceChannel.status == status)
            .order_by(DeviceChannel.created_at.asc())
        )
        return list(db.execute(stmt).scalars().all())

    def list_all(self, db: Session) -> list[DeviceChannel]:
        """全表列表（仪表板/排错用）。"""

        stmt = select(DeviceChannel).order_by(DeviceChannel.created_at.asc())
        return list(db.execute(stmt).scalars().all())

    def list_manufacturers(self, db: Session) -> list[str]:
        """去重返回 manufacturer 列表（仪表板 filter 下拉用）。"""

        stmt = select(DeviceChannel.manufacturer).distinct().order_by(DeviceChannel.manufacturer.asc())
        return [row[0] for row in db.execute(stmt).all()]

    def count_by_status(self, db: Session) -> dict[str, int]:
        """返回 {status: count} 字典（仪表板三宫格底层查询）。"""

        stmt = select(DeviceChannel.status, func.count(DeviceChannel.id)).group_by(DeviceChannel.status)
        return {row[0]: int(row[1]) for row in db.execute(stmt).all()}

    # ---------- update ----------

    def update_status(
        self,
        db: Session,
        channel_id: str,
        new_status: str,
        *,
        last_synced_at: object | None = None,
    ) -> DeviceChannel | None:
        """原子更新通道状态（不校验合法迁移，由 service 层走 state_machine）。

        可选同时刷新 ``last_synced_at``（成功同步后用）。
        """

        ch = db.get(DeviceChannel, channel_id)
        if ch is None:
            return None
        ch.status = new_status
        if last_synced_at is not None:
            ch.last_synced_at = last_synced_at  # type: ignore[assignment]
        db.add(ch)
        db.commit()
        db.refresh(ch)
        return ch

    def update_endpoint(self, db: Session, channel_id: str, endpoint: str) -> DeviceChannel | None:
        """修改 endpoint（重新登记仪器接入信息时用）。"""

        ch = db.get(DeviceChannel, channel_id)
        if ch is None:
            return None
        ch.endpoint = endpoint
        db.add(ch)
        db.commit()
        db.refresh(ch)
        return ch

    def update_probe_backoff(
        self,
        db: Session,
        channel_id: str,
        backoff_seconds: int,
    ) -> DeviceChannel | None:
        """调整探活退避（成功→60s，失败×2 上限 3600s）。"""

        ch = db.get(DeviceChannel, channel_id)
        if ch is None:
            return None
        ch.probe_backoff_seconds = max(1, int(backoff_seconds))
        db.add(ch)
        db.commit()
        db.refresh(ch)
        return ch

    def stamp_last_synced_at(self, db: Session, channel_id: str) -> DeviceChannel | None:
        """把 last_synced_at 刷新为当前 UTC（对应参考仓同名方法）。"""

        from datetime import datetime, timezone

        return self.update_status(
            db,
            channel_id,
            new_status=ChannelStatus.ACTIVE.value,
            last_synced_at=datetime.now(timezone.utc),
        )

    # ---------- delete ----------

    def delete(self, db: Session, channel_id: str) -> bool:
        """删除通道；CASCADE 清理 SyncRun / RawPayload / LisTestResult / ChannelEvent。"""

        ch = db.get(DeviceChannel, channel_id)
        if ch is None:
            return False
        db.delete(ch)
        db.commit()
        return True

    # ---------- bulk helpers ----------

    def bulk_create(self, db: Session, items: Iterable[dict]) -> list[DeviceChannel]:
        """批量创建通道（测试 fixture 用）。"""

        objs = [DeviceChannel(**item) for item in items]
        db.add_all(objs)
        db.commit()
        for obj in objs:
            db.refresh(obj)
        return objs
