"""同步 run（SyncRun）REST API。

路径前缀 ``/api/v1/runs``，由 :mod:`backend.app.main` 一次性挂载。

设计要点（对应 spec.md「## 参考地基」中 sync_run 主路径的 REST 化）：

- **list / get**：按 ``channel_id / status / source / 时间范围`` 过滤 + 分页
  （``limit`` 1–500，``offset`` ≥ 0），返回元组 ``(items, total)`` 便于前端做分页
- **retry**：基于历史 run 重建 ``SyncRun(source=manual)``，原 channel + payload_hash
  保留；channel 已删除 → 409
- **payloads**：返回该 run 对应的 ``RawPayload`` preview 列表（preview 默认前 4 KB）

异常映射：

- SyncRun 不存在 → 404 ``NOT_FOUND``
- channel 已删除 → 409 ``CHANNEL_DELETED``
- 非法 status / source → 422 FastAPI 校验
"""

from __future__ import annotations

import logging
from datetime import datetime
from pathlib import Path
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from backend.app.database import get_session
from backend.app.models.sync_run import RunSource, RunStatus
from backend.app.repositories.raw_payload_repo import RawPayloadRepository
from backend.app.repositories.sync_run_repo import SyncRunRepository
from backend.app.schemas.common import ErrorResponse, PaginatedRuns
from backend.app.schemas.run import RawPayloadOut, SyncRunOut, SyncRunRetryOut
from backend.app.services.sync_engine import SyncEngineError, trigger_retry

router = APIRouter(prefix="/runs", tags=["runs"])
logger = logging.getLogger(__name__)

# ---------------------------------------------------------------------------
# 依赖注入
# ---------------------------------------------------------------------------

_SessionDep = Annotated[Session, Depends(get_session)]


def _run_repo() -> SyncRunRepository:
    return SyncRunRepository()


def _payload_repo() -> RawPayloadRepository:
    return RawPayloadRepository()


def _endpoint_to_sample_dir(channel) -> Path | None:
    """从 channel.endpoint 解析 ``file://`` 替身目录；其他协议返回 None。

    让 retry / replay-payload 走与原始 sync 一致的样例目录，避免默认
    ``data/samples`` 把生产 retry 路径与脱敏样例混在一起。
    """

    endpoint = (channel.endpoint or "").strip()
    if not endpoint.startswith("file://"):
        return None
    path_str = endpoint[len("file://") :]
    if not path_str:
        return None
    return Path(path_str)


def _run_or_404(db: Session, run_id: str):
    run = _run_repo().get(db, run_id)
    if run is None:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail={"code": "NOT_FOUND", "message": f"run {run_id} 不存在"},
        )
    return run


def _coerce_enum(value: object) -> str:
    """Pydantic 把 enum 拆成值或保留 enum，统一取底层字符串。"""

    if value is None:
        return ""
    return value.value if hasattr(value, "value") else str(value)


# ---------------------------------------------------------------------------
# 列表 / 详情
# ---------------------------------------------------------------------------


@router.get(
    "",
    response_model=PaginatedRuns,
    summary="列出同步 run（按 channel_id / status / source / 时间范围过滤 + 分页）",
)
def list_runs(
    db: _SessionDep,
    channel_id: Annotated[str | None, Query(description="按通道 ID 过滤")] = None,
    status_filter: Annotated[
        RunStatus | None,
        Query(alias="status", description="按 run 状态过滤"),
    ] = None,
    source: Annotated[RunSource | None, Query(description="按 run 来源过滤")] = None,
    since: Annotated[datetime | None, Query(description="起始时间（created_at >= since）")] = None,
    until: Annotated[datetime | None, Query(description="截止时间（created_at <= until）")] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
) -> PaginatedRuns:
    repo = _run_repo()
    rows, total = repo.list_filtered(
        db,
        channel_id=channel_id,
        status=_coerce_enum(status_filter) or None,
        source=_coerce_enum(source) or None,
        since=since,
        until=until,
        limit=limit,
        offset=offset,
    )
    items = [SyncRunOut.model_validate(r).model_dump(mode="json") for r in rows]
    return PaginatedRuns(items=items, total=total, limit=limit, offset=offset)


@router.get(
    "/{run_id}",
    response_model=SyncRunOut,
    summary="按主键获取单条 run（含 items_in/out + duration_ms + last_error）",
    responses={404: {"model": ErrorResponse, "description": "run 不存在"}},
)
def get_run(run_id: str, db: _SessionDep) -> SyncRunOut:
    run = _run_or_404(db, run_id)
    return SyncRunOut.model_validate(run)


# ---------------------------------------------------------------------------
# 重试
# ---------------------------------------------------------------------------


@router.post(
    "/{run_id}/retry",
    response_model=SyncRunRetryOut,
    summary="基于历史 run 重建一条 SyncRun(source=manual) 并立即跑一次完整主流程",
    responses={
        404: {"model": ErrorResponse, "description": "原 run 不存在"},
        409: {"model": ErrorResponse, "description": "原 channel 已删除"},
    },
)
def retry_run(run_id: str, db: _SessionDep) -> SyncRunRetryOut:
    """重试入口。

    - 走 :func:`backend.app.services.sync_engine.trigger_retry`：
      - 复制 channel_id + payload_hash；
      - 立刻同步执行 :func:`sync_channel`（source=manual）。
    - 重试**不重排调度**——是「立即拉一次」的同步入口；如需调度入口，看 T22 worker。
    - run_id 不存在 → 404；channel 已删 → 409。
    """

    try:
        # 从 channel.endpoint 解析 file:// 替身路径，让 retry 走与原始 sync 一致
        # 的样例目录（避免默认 data/samples 把生产 retry 路径混淆）
        original = db.get(SyncRun, run_id)
        if original is None:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"code": "NOT_FOUND", "message": f"run not found: {run_id}"},
            )
        from backend.app.models.device_channel import ChannelProtocol, DeviceChannel

        channel = db.get(DeviceChannel, original.channel_id)
        sample_dir = _endpoint_to_sample_dir(channel) if channel else None
        new_run = trigger_retry(run_id, db=db, sample_dir=sample_dir)
    except SyncEngineError as exc:
        msg = str(exc)
        if "not found" in msg:
            raise HTTPException(
                status_code=status.HTTP_404_NOT_FOUND,
                detail={"code": "NOT_FOUND", "message": msg},
            ) from exc
        if "deleted" in msg:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"code": "CHANNEL_DELETED", "message": msg},
            ) from exc
        raise HTTPException(
            status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
            detail={"code": "RETRY_FAILED", "message": msg},
        ) from exc
    logger.info(
        "run.retry original_run_id=%s new_run_id=%s channel_id=%s",
        run_id,
        new_run.id,
        new_run.channel_id,
    )
    return SyncRunRetryOut(
        original_run_id=run_id,
        new_run_id=new_run.id,
        channel_id=new_run.channel_id,
        source=new_run.source,
    )


# ---------------------------------------------------------------------------
# 原始报文 preview 列表
# ---------------------------------------------------------------------------


@router.get(
    "/{run_id}/payloads",
    response_model=list[RawPayloadOut],
    summary="返回该 run 对应的 RawPayload preview 列表（前 4 KB）",
    responses={404: {"model": ErrorResponse, "description": "run 不存在"}},
)
def list_run_payloads(run_id: str, db: _SessionDep) -> list[RawPayloadOut]:
    # 先确认 run 存在 —— 不存在直接 404，避免返回空数组让前端误以为「无数据」
    _run_or_404(db, run_id)
    rows = _payload_repo().get_by_run(db, run_id)
    return [RawPayloadOut.model_validate(p) for p in rows]


__all__ = ["router"]
