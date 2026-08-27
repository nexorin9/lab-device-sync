"""仪器通道 REST API。

路径前缀 ``/api/v1/channels``，由 :mod:`backend.app.main` 在 lifespan 启动后挂载。

设计要点（对齐参考仓 ``user_connection_service`` + spec.md「参考地基」中
OAuth 握手状态机的仪器驱动级改写）：

- **CRUD**：POST /channels（创建，默认 PENDING）/ GET /channels（list +
  filter by status）/ GET /channels/{id} / PATCH /channels/{id} / DELETE
- **状态机迁移**：PATCH 修改 ``status`` 字段时强制走
  :func:`backend.app.services.state_machine.transition`，非法迁移抛 422
- **握手探活**：POST /channels/{id}/probe 走 ``file://`` 替身（成功 →
  ACTIVE + stamp last_synced_at；失败 → ERROR + 退避翻倍）。完整 socket
  / serial 握手留给 T23，本接口先给出 file:// + 错误退避路径
- **重置探活**：POST /channels/{id}/reset 强制 RESET_TO_PENDING（任意起点）

异常映射：

- :class:`DeviceChannelRepository` 返回 None → 404 NOT_FOUND
- :class:`InvalidTransition` → 422 INVALID_TRANSITION
- 唯一索引冲突 → 409 DUPLICATE_CHANNEL
- 端点解析失败 / 文件不存在 → 422 INVALID_ENDPOINT
"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from backend.app.database import get_session
from backend.app.models.device_channel import ChannelStatus
from backend.app.repositories.device_channel_repo import DeviceChannelRepository
from backend.app.schemas.channel import (
    DeviceChannelCreate,
    DeviceChannelOut,
    DeviceChannelUpdate,
)
from backend.app.services.state_machine import (
    InvalidTransition,
    reset_to_pending,
    transition,
)

router = APIRouter(prefix="/channels", tags=["channels"])
logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# 依赖注入
# ---------------------------------------------------------------------------

_SessionDep = Annotated[Session, Depends(get_session)]


def _repo() -> DeviceChannelRepository:
    return DeviceChannelRepository()


def _channel_or_404(db: Session, channel_id: str):
    ch = _repo().get(db, channel_id)
    if ch is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "NOT_FOUND", "message": f"channel {channel_id} 不存在"},
        )
    return ch


# ---------------------------------------------------------------------------
# 握手探活 file:// 替身
# ---------------------------------------------------------------------------

_MAX_PROBE_BACKOFF_SECONDS = 3600


def _do_probe_file(endpoint: str) -> None:
    """对 ``file://`` 端点做最轻握手：路径存在且可读。

    完整 socket/serial 握手留给 T23；这里把 file:// 当作首批生产化替身，
    让「Web 点探活 → 看到 ACTIVE / ERROR」可在 T11 当下可跑。
    """

    prefix = "file://"
    if not endpoint.startswith(prefix):
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "INVALID_ENDPOINT",
                "message": f"探活仅支持 file:// 替身端点，当前 {endpoint!r}",
            },
        )
    path = Path(endpoint[len(prefix) :])
    if not path.exists():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "ENDPOINT_NOT_FOUND",
                "message": f"file:// 路径不存在: {path}",
            },
        )
    if not path.is_dir():
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "ENDPOINT_NOT_DIRECTORY",
                "message": f"file:// 路径不是目录: {path}",
            },
        )


# ---------------------------------------------------------------------------
# CRUD
# ---------------------------------------------------------------------------


@router.post(
    "",
    response_model=DeviceChannelOut,
    status_code=status.HTTP_201_CREATED,
    summary="登记一台仪器通道（默认 status=PENDING）",
)
def create_channel(
    payload: DeviceChannelCreate,
    db: _SessionDep,
) -> DeviceChannelOut:
    try:
        ch = _repo().create(
            db,
            device_serial=payload.device_serial,
            manufacturer=payload.manufacturer,
            model=payload.model,
            protocol=payload.protocol.value
            if hasattr(payload.protocol, "value")
            else str(payload.protocol),
            endpoint=payload.endpoint,
            timezone=payload.timezone,
        )
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail={
                "code": "DUPLICATE_CHANNEL",
                "message": "同一 (manufacturer, model, device_serial) 已登记",
            },
        ) from exc
    return DeviceChannelOut.model_validate(ch)


@router.get(
    "",
    response_model=list[DeviceChannelOut],
    summary="列出仪器通道（可选按 status / manufacturer 过滤）",
)
def list_channels(
    db: _SessionDep,
    status_filter: Annotated[
        ChannelStatus | None,
        Query(alias="status", description="通道状态过滤"),
    ] = None,
    manufacturer: Annotated[str | None, Query(description="按厂商过滤")] = None,
) -> list[DeviceChannelOut]:
    repo = _repo()
    if manufacturer is not None:
        all_channels = repo.list_all(db)
        items = [c for c in all_channels if c.manufacturer == manufacturer]
        if status_filter is not None:
            target = status_filter.value if hasattr(status_filter, "value") else str(status_filter)
            items = [c for c in items if c.status == target]
    elif status_filter is not None:
        target = status_filter.value if hasattr(status_filter, "value") else str(status_filter)
        items = repo.list_by_status(db, target)
    else:
        items = repo.list_all(db)
    return [DeviceChannelOut.model_validate(c) for c in items]


@router.get(
    "/{channel_id}",
    response_model=DeviceChannelOut,
    summary="按主键获取单条仪器通道",
)
def get_channel(channel_id: str, db: _SessionDep) -> DeviceChannelOut:
    ch = _channel_or_404(db, channel_id)
    return DeviceChannelOut.model_validate(ch)


@router.patch(
    "/{channel_id}",
    response_model=DeviceChannelOut,
    summary="修改仪器通道（endpoint/timezone/status 显式迁移）",
    responses={
        422: {"description": "非法状态迁移 / 端点格式错误"},
    },
)
def update_channel(
    channel_id: str,
    payload: DeviceChannelUpdate,
    db: _SessionDep,
) -> DeviceChannelOut:
    repo = _repo()
    ch = _channel_or_404(db, channel_id)
    data = payload.model_dump(exclude_unset=True)

    # endpoint / timezone 字段直接走 repository
    if "endpoint" in data and data["endpoint"] is not None:
        repo.update_endpoint(db, ch.id, data["endpoint"])
        ch = _channel_or_404(db, ch.id)  # refresh

    if "timezone" in data and data["timezone"] is not None:
        # 简化：直接 SQLAlchemy 更新（避免为单字段再加 repo 方法）
        ch.timezone = data["timezone"]
        db.add(ch)
        db.commit()
        db.refresh(ch)

    # status 字段走状态机迁移
    if "status" in data and data["status"] is not None:
        target = (
            data["status"].value if hasattr(data["status"], "value") else str(data["status"])
        )
        try:
            transition(ch, target)
        except InvalidTransition as exc:
            db.rollback()
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail={
                    "code": "INVALID_TRANSITION",
                    "message": str(exc),
                    "from_state": exc.from_state,
                    "to_state": exc.to_state,
                },
            ) from exc
        db.add(ch)
        db.commit()
        db.refresh(ch)

    return DeviceChannelOut.model_validate(ch)


@router.delete(
    "/{channel_id}",
    status_code=status.HTTP_204_NO_CONTENT,
    summary="删除仪器通道（CASCADE 清理 SyncRun/RawPayload/LisTestResult）",
)
def delete_channel(channel_id: str, db: _SessionDep) -> None:
    ok = _repo().delete(db, channel_id)
    if not ok:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "NOT_FOUND", "message": f"channel {channel_id} 不存在"},
        )


# ---------------------------------------------------------------------------
# 探活 / 重置
# ---------------------------------------------------------------------------


@router.post(
    "/{channel_id}/probe",
    response_model=DeviceChannelOut,
    summary="触发通道握手探活（file:// 替身；成功→ACTIVE / 失败→ERROR + 退避）",
)
def probe_channel(channel_id: str, db: _SessionDep) -> DeviceChannelOut:
    repo = _repo()
    ch = _channel_or_404(db, channel_id)

    try:
        _do_probe_file(ch.endpoint)
    except HTTPException:
        # 探活失败：状态机迁移到 error + 退避翻倍
        _mark_probe_failed(db, repo, ch)
        raise

    # 探活成功：状态机迁移到 active + stamp last_synced_at + 重置退避
    try:
        transition(ch, ChannelStatus.ACTIVE.value)
    except InvalidTransition as exc:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={
                "code": "INVALID_TRANSITION",
                "message": str(exc),
                "from_state": exc.from_state,
                "to_state": exc.to_state,
            },
        ) from exc
    now = datetime.now(timezone.utc)
    ch.last_synced_at = now
    ch.probe_backoff_seconds = 60
    db.add(ch)
    db.commit()
    db.refresh(ch)
    logger.info(
        "channel.probe.success channel_id=%s manufacturer=%s model=%s",
        ch.id,
        ch.manufacturer,
        ch.model,
    )
    return DeviceChannelOut.model_validate(ch)


@router.post(
    "/{channel_id}/reset",
    response_model=DeviceChannelOut,
    summary="把任意状态通道强制重置为 PENDING（用于'重新探活'）",
)
def reset_channel(channel_id: str, db: _SessionDep) -> DeviceChannelOut:
    repo = _repo()
    ch = _channel_or_404(db, channel_id)
    reset_to_pending(ch)
    ch.probe_backoff_seconds = 60
    db.add(ch)
    db.commit()
    db.refresh(ch)
    logger.info("channel.reset channel_id=%s from=%s", ch.id, ch.status)
    return DeviceChannelOut.model_validate(ch)


# ---------------------------------------------------------------------------
# 内部辅助
# ---------------------------------------------------------------------------


def _mark_probe_failed(
    db: Session,
    repo: DeviceChannelRepository,
    ch,
) -> None:
    """探活失败后：迁移到 ERROR + 退避翻倍（上限 1h）+ last_error 写 changelog。

    本接口不在 ``ChannelEvent`` 表写 changelog（ChannelEvent 表已有，但本轮
    不直接引入 webhook 语义；仅把失败状态写入 channel + 退避递增）。
    """

    try:
        # 探活失败必须从 pending / active / disconnected / error 都能合法到 error
        # 由状态机决定：error 可以保持 error（同态幂等）
        transition(ch, ChannelStatus.ERROR.value)
    except InvalidTransition:
        # 即便非法也不抛 —— 探活失败不应再产生额外错误
        pass
    new_backoff = min(
        _MAX_PROBE_BACKOFF_SECONDS,
        max(60, int(ch.probe_backoff_seconds or 60) * 2),
    )
    repo.update_probe_backoff(db, ch.id, new_backoff)
    ch = repo.get(db, ch.id)  # refresh
    logger.warning(
        "channel.probe.failed channel_id=%s backoff=%ss",
        ch.id if ch else "?",
        new_backoff,
    )


__all__ = ["router"]
