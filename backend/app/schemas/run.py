"""同步 run（SyncRun）+ 原始报文（RawPayload）schema。"""

from __future__ import annotations

from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field

from backend.app.models.sync_run import RunSource, RunStatus


class SyncRunOut(BaseModel):
    """GET /runs 与 GET /runs/{id} 出参。"""

    model_config = ConfigDict(from_attributes=True, use_enum_values=True)

    id: str
    channel_id: str
    source: RunSource | str
    status: RunStatus | str
    started_at: datetime | None = None
    finished_at: datetime | None = None
    items_in: int = 0
    items_out: int = 0
    duration_ms: int = 0
    payload_hash: str | None = None
    payload_size: int = 0
    last_error: str | None = None
    created_at: datetime


class SyncRunRetryOut(BaseModel):
    """POST /runs/{id}/retry 返回：新 run id + 原 run id。"""

    original_run_id: str
    new_run_id: str
    channel_id: str
    source: RunSource | str = RunSource.MANUAL.value


class RawPayloadOut(BaseModel):
    """GET /runs/{id}/payloads 出参。"""

    model_config = ConfigDict(from_attributes=True)

    id: str
    channel_id: str
    run_id: str
    received_at: datetime
    payload_hash: str
    payload_size: int = Field(..., ge=0)
    preview: str = Field(default="", description="前 4KB 报文预览（可能截断）")
