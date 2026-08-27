"""runs REST API 测试。

覆盖：
- 列表：list / filter by channel_id / status / source / 时间范围 / 分页边界
- 详情：get by id / 404
- 重试：POST /runs/{id}/retry → 新 run id + source=manual + payload_hash 保留
- 重试：channel 已删除 → 409；run 不存在 → 404
- 原始报文：GET /runs/{id}/payloads → RawPayload preview 列表
- 原始报文：run 不存在 → 404
- OpenAPI 路径断言（/runs /runs/{id} /runs/{id}/retry /runs/{id}/payloads）
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from datetime import datetime, timedelta, timezone
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

os.environ["DATABASE_URL"] = "sqlite:///:memory:"

from backend.app.database import Base, engine  # noqa: E402
from backend.app.main import app  # noqa: E402
from backend.app.models import (  # noqa: E402
    ChannelProtocol,
    ChannelStatus,
    DeviceChannel,
    RunSource,
    RunStatus,
    SyncRun,
)
from backend.app.repositories.device_channel_repo import DeviceChannelRepository  # noqa: E402
from backend.app.repositories.raw_payload_repo import RawPayloadRepository  # noqa: E402
from backend.app.repositories.sync_run_repo import SyncRunRepository  # noqa: E402
from backend.app.services.sync_engine import sync_channel  # noqa: E402


# ---------------------------------------------------------------------------
# 夹具：每条用例独立 schema + 临时样例目录
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def _reset_schema() -> Iterator[None]:
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)


@pytest.fixture
def client() -> TestClient:
    return TestClient(app)


@pytest.fixture
def sample_root(tmp_path: Path) -> Path:
    """生成 ``data/samples/{astm,hl7}/`` 临时目录结构。"""

    (tmp_path / "astm").mkdir(parents=True, exist_ok=True)
    (tmp_path / "hl7").mkdir(parents=True, exist_ok=True)
    return tmp_path


@pytest.fixture
def channel_repo() -> DeviceChannelRepository:
    return DeviceChannelRepository()


@pytest.fixture
def run_repo() -> SyncRunRepository:
    return SyncRunRepository()


@pytest.fixture
def payload_repo() -> RawPayloadRepository:
    return RawPayloadRepository()


def _make_channel(
    repo: DeviceChannelRepository,
    db: Session,
    *,
    manufacturer: str = "Roche",
    model: str = "cobas c701",
    serial: str = "RC701-0001",
    protocol: str = ChannelProtocol.ASTM.value,
    endpoint: str = "file:///tmp/none",
    status_value: str = ChannelStatus.ACTIVE.value,
) -> DeviceChannel:
    ch = repo.create(
        db,
        device_serial=serial,
        manufacturer=manufacturer,
        model=model,
        protocol=protocol,
        endpoint=endpoint,
    )
    if status_value != ch.status:
        from backend.app.services.state_machine import transition

        transition(ch, status_value)
        db.add(ch)
        db.commit()
        db.refresh(ch)
    return ch


def _write_sample(root: Path, protocol_dir: str, name: str, content: str) -> Path:
    path = root / protocol_dir / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="ascii")
    return path


# ---------------------------------------------------------------------------
# 列表 / 详情
# ---------------------------------------------------------------------------


def test_list_runs_empty_returns_zero_total(client: TestClient) -> None:
    resp = client.get("/api/v1/runs")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["total"] == 0
    assert data["items"] == []
    assert data["limit"] == 50
    assert data["offset"] == 0


def test_get_run_returns_full_fields(
    client: TestClient,
    run_repo: SyncRunRepository,
    channel_repo: DeviceChannelRepository,
) -> None:
    """获取单条 run 详情（含 items_in/out + duration_ms + last_error + payload_hash）。"""
    db = _SessionLocal_call()
    ch = _make_channel(channel_repo, db)
    run = run_repo.create(db, channel_id=ch.id, source=RunSource.PULL.value)
    run_repo.mark_started(db, run.id)
    run_repo.mark_finished(
        db,
        run.id,
        success=True,
        items_in=10,
        items_out=10,
        duration_ms=42,
        last_error=None,
        payload_hash="abc123",
        payload_size=2048,
    )
    resp = client.get(f"/api/v1/runs/{run.id}")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["id"] == run.id
    assert data["channel_id"] == ch.id
    assert data["status"] == "success"
    assert data["items_in"] == 10
    assert data["items_out"] == 10
    assert data["duration_ms"] == 42
    assert data["payload_hash"] == "abc123"
    assert data["payload_size"] == 2048
    assert data["last_error"] is None
    assert data["source"] == "pull"


def test_get_run_returns_404(client: TestClient) -> None:
    resp = client.get("/api/v1/runs/00000000-0000-0000-0000-000000000000")
    assert resp.status_code == 404
    assert resp.json()["detail"]["code"] == "NOT_FOUND"


# ---------------------------------------------------------------------------
# 列表过滤 / 分页
# ---------------------------------------------------------------------------


def _seed_runs(
    db: Session,
    repo: SyncRunRepository,
    channel_repo: DeviceChannelRepository,
    *,
    channel_ids: list[str] | None = None,
    statuses: list[str] | None = None,
    sources: list[str] | None = None,
    n: int = 10,
) -> tuple[list[DeviceChannel], list[SyncRun]]:
    """构造 N 条 run，可指定 channel_ids / statuses / sources 列表循环。"""

    if channel_ids is None:
        ch = _make_channel(channel_repo, db)
        channel_ids = [ch.id]
    runs: list[SyncRun] = []
    for i in range(n):
        ch_id = channel_ids[i % len(channel_ids)]
        src = (sources[i % len(sources)] if sources else RunSource.PULL.value)
        run = repo.create(db, channel_id=ch_id, source=src)
        if statuses:
            repo.update_status(
                db, run.id, statuses[i % len(statuses)], finished_at=datetime.now(timezone.utc)
            )
        runs.append(run)
    return [ch for ch in (channel_repo.get(db, cid) for cid in channel_ids) if ch is not None], runs


# 内联 session helper（避免引入 conftest）


def _SessionLocal_call():  # noqa: N802
    from backend.app.database import SessionLocal

    return SessionLocal()


def test_list_runs_filter_by_channel(
    client: TestClient,
    channel_repo: DeviceChannelRepository,
    run_repo: SyncRunRepository,
) -> None:
    db = _SessionLocal_call()
    ch_a = _make_channel(channel_repo, db, serial="A-001")
    ch_b = _make_channel(channel_repo, db, manufacturer="Abbott", model="ci8200", serial="AB-001")
    _seed_runs(
        db,
        run_repo,
        channel_repo,
        channel_ids=[ch_a.id, ch_b.id],
        n=6,
    )
    resp = client.get(f"/api/v1/runs?channel_id={ch_a.id}")
    assert resp.status_code == 200
    data = resp.json()
    assert data["total"] == 3
    assert all(item["channel_id"] == ch_a.id for item in data["items"])


def test_list_runs_filter_by_status(
    client: TestClient,
    channel_repo: DeviceChannelRepository,
    run_repo: SyncRunRepository,
) -> None:
    db = _SessionLocal_call()
    ch = _make_channel(channel_repo, db)
    _seed_runs(
        db,
        run_repo,
        channel_repo,
        channel_ids=[ch.id],
        statuses=[RunStatus.SUCCESS.value, RunStatus.FAILED.value],
        n=4,
    )
    resp = client.get("/api/v1/runs?status=success")
    assert resp.status_code == 200
    data = resp.json()
    assert data["total"] == 2
    assert all(item["status"] == "success" for item in data["items"])


def test_list_runs_filter_by_source(
    client: TestClient,
    channel_repo: DeviceChannelRepository,
    run_repo: SyncRunRepository,
) -> None:
    db = _SessionLocal_call()
    ch = _make_channel(channel_repo, db)
    _seed_runs(
        db,
        run_repo,
        channel_repo,
        channel_ids=[ch.id],
        sources=[RunSource.PULL.value, RunSource.MANUAL.value],
        n=4,
    )
    resp = client.get("/api/v1/runs?source=manual")
    assert resp.status_code == 200
    data = resp.json()
    assert data["total"] == 2
    assert all(item["source"] == "manual" for item in data["items"])


def test_list_runs_pagination(
    client: TestClient,
    channel_repo: DeviceChannelRepository,
    run_repo: SyncRunRepository,
) -> None:
    db = _SessionLocal_call()
    ch = _make_channel(channel_repo, db)
    _seed_runs(db, run_repo, channel_repo, channel_ids=[ch.id], n=5)
    page1 = client.get("/api/v1/runs?limit=2&offset=0").json()
    page2 = client.get("/api/v1/runs?limit=2&offset=2").json()
    page3 = client.get("/api/v1/runs?limit=2&offset=4").json()
    assert page1["total"] == 5 and len(page1["items"]) == 2
    assert page2["total"] == 5 and len(page2["items"]) == 2
    assert page3["total"] == 5 and len(page3["items"]) == 1
    ids = {item["id"] for item in page1["items"] + page2["items"] + page3["items"]}
    assert len(ids) == 5


def test_list_runs_filter_by_time_range(
    client: TestClient,
    channel_repo: DeviceChannelRepository,
    run_repo: SyncRunRepository,
) -> None:
    from urllib.parse import quote

    db = _SessionLocal_call()
    ch = _make_channel(channel_repo, db)
    _seed_runs(db, run_repo, channel_repo, channel_ids=[ch.id], n=3)
    now = datetime.now(timezone.utc)
    since = (now - timedelta(hours=1)).isoformat()
    until = (now + timedelta(hours=1)).isoformat()
    url = f"/api/v1/runs?since={quote(since)}&until={quote(until)}"
    resp = client.get(url)
    assert resp.status_code == 200, resp.text
    assert resp.json()["total"] == 3


def test_list_runs_rejects_invalid_limit(
    client: TestClient,
) -> None:
    resp = client.get("/api/v1/runs?limit=0")
    assert resp.status_code == 422
    resp = client.get("/api/v1/runs?limit=501")
    assert resp.status_code == 422
    resp = client.get("/api/v1/runs?offset=-1")
    assert resp.status_code == 422


def test_list_runs_rejects_unknown_status(
    client: TestClient,
) -> None:
    resp = client.get("/api/v1/runs?status=bogus")
    assert resp.status_code == 422


# ---------------------------------------------------------------------------
# 重试
# ---------------------------------------------------------------------------


def test_retry_run_creates_new_manual_run(
    client: TestClient,
    channel_repo: DeviceChannelRepository,
    run_repo: SyncRunRepository,
    sample_root: Path,
) -> None:
    db = _SessionLocal_call()
    ch = _make_channel(
        channel_repo,
        db,
        endpoint=f"file://{sample_root}",
    )
    original = sync_channel(ch.id, db=db, sample_dir=sample_root)
    assert original.status == "success"

    resp = client.post(f"/api/v1/runs/{original.id}/retry")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["original_run_id"] == original.id
    assert data["new_run_id"] != original.id
    assert data["channel_id"] == ch.id
    assert data["source"] == "manual"
    # 新 run 实际写入 DB
    db2 = _SessionLocal_call()
    new_run = run_repo.get(db2, data["new_run_id"])
    assert new_run is not None
    assert new_run.source == RunSource.MANUAL.value
    assert new_run.payload_hash == original.payload_hash


def test_retry_run_missing_run_returns_404(client: TestClient) -> None:
    resp = client.post("/api/v1/runs/00000000-0000-0000-0000-000000000000/retry")
    assert resp.status_code == 404
    assert resp.json()["detail"]["code"] == "NOT_FOUND"


def test_retry_run_after_channel_deletion_via_raw_id_returns_404(
    client: TestClient,
    channel_repo: DeviceChannelRepository,
    run_repo: SyncRunRepository,
) -> None:
    """删除 channel 后 CASCADE 触发 run 清空 —— 重试 run_id 拿到 404 NOT_FOUND。"""
    db = _SessionLocal_call()
    ch = _make_channel(channel_repo, db)
    run = run_repo.create(db, channel_id=ch.id, source=RunSource.PULL.value)
    # 在 CASCADE 触发前缓存 id，避免对已删除 ORM 对象做属性访问
    run_id = str(run.id)
    channel_repo.delete(db, ch.id)
    resp = client.post(f"/api/v1/runs/{run_id}/retry")
    assert resp.status_code == 404
    assert resp.json()["detail"]["code"] == "NOT_FOUND"


# ---------------------------------------------------------------------------
# 原始报文 preview
# ---------------------------------------------------------------------------


def test_list_run_payloads_returns_preview(
    client: TestClient,
    channel_repo: DeviceChannelRepository,
    run_repo: SyncRunRepository,
    payload_repo: RawPayloadRepository,
) -> None:
    db = _SessionLocal_call()
    ch = _make_channel(channel_repo, db)
    run = run_repo.create(db, channel_id=ch.id, source=RunSource.PULL.value)
    payload_repo.create(
        db,
        channel_id=ch.id,
        run_id=run.id,
        payload_hash="h1",
        payload_size=1024,
        preview="H|...|^&|...",
    )
    payload_repo.create(
        db,
        channel_id=ch.id,
        run_id=run.id,
        payload_hash="h2",
        payload_size=2048,
        preview="P|1|...",
    )

    resp = client.get(f"/api/v1/runs/{run.id}/payloads")
    assert resp.status_code == 200, resp.text
    items = resp.json()
    assert len(items) == 2
    assert items[0]["payload_hash"] == "h1"
    assert items[0]["preview"] == "H|...|^&|..."
    assert items[1]["payload_hash"] == "h2"
    assert items[1]["preview"] == "P|1|..."
    for item in items:
        assert item["run_id"] == run.id
        assert item["channel_id"] == ch.id


def test_list_run_payloads_empty_when_no_payloads(
    client: TestClient,
    channel_repo: DeviceChannelRepository,
    run_repo: SyncRunRepository,
) -> None:
    db = _SessionLocal_call()
    ch = _make_channel(channel_repo, db)
    run = run_repo.create(db, channel_id=ch.id, source=RunSource.PULL.value)
    resp = client.get(f"/api/v1/runs/{run.id}/payloads")
    assert resp.status_code == 200
    assert resp.json() == []


def test_list_run_payloads_missing_run_returns_404(client: TestClient) -> None:
    resp = client.get("/api/v1/runs/00000000-0000-0000-0000-000000000000/payloads")
    assert resp.status_code == 404


def test_list_run_payloads_preview_truncated_to_4kb(
    client: TestClient,
    channel_repo: DeviceChannelRepository,
    run_repo: SyncRunRepository,
    payload_repo: RawPayloadRepository,
) -> None:
    db = _SessionLocal_call()
    ch = _make_channel(channel_repo, db)
    run = run_repo.create(db, channel_id=ch.id, source=RunSource.PULL.value)
    long_text = "X" * 8192
    payload_repo.create(
        db,
        channel_id=ch.id,
        run_id=run.id,
        payload_hash="hh",
        payload_size=8192,
        preview=long_text,
    )
    resp = client.get(f"/api/v1/runs/{run.id}/payloads")
    items = resp.json()
    assert len(items[0]["preview"]) == 4096


# ---------------------------------------------------------------------------
# OpenAPI
# ---------------------------------------------------------------------------


def test_openapi_includes_routes(client: TestClient) -> None:
    resp = client.get("/openapi.json")
    assert resp.status_code == 200
    paths = resp.json()["paths"]
    assert "/api/v1/runs" in paths
    assert "/api/v1/runs/{run_id}" in paths
    assert "/api/v1/runs/{run_id}/retry" in paths
    assert "/api/v1/runs/{run_id}/payloads" in paths
