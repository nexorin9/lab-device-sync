"""channels REST API 测试。

覆盖：
- CRUD：create / list / get / patch / delete
- 过滤：status / manufacturer
- 状态机迁移：合法迁移返回 200，非法迁移返回 422（INVALID_TRANSITION）
- /probe：file:// 替身成功 → ACTIVE + last_synced_at；不存在 → ERROR + 退避翻倍
- /reset：任意起点回到 PENDING + 退避重置
- 唯一索引冲突：409 DUPLICATE_CHANNEL
- 不存在：404 NOT_FOUND
- 端点校验：非 file:// 端点 → 422 INVALID_ENDPOINT
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from pathlib import Path

import pytest
from fastapi.testclient import TestClient
from sqlalchemy.orm import Session

os.environ["DATABASE_URL"] = "sqlite:///:memory:"

from backend.app.api.channels import _do_probe_file  # noqa: E402
from backend.app.database import Base, engine  # noqa: E402
from backend.app.main import app  # noqa: E402
from backend.app.models import ChannelProtocol, ChannelStatus, DeviceChannel  # noqa: E402
from backend.app.repositories.device_channel_repo import DeviceChannelRepository  # noqa: E402


# ---------------------------------------------------------------------------
# 夹具：每条用例独立 schema + 临时目录（替身 file:// 端点）
# ---------------------------------------------------------------------------


@pytest.fixture(autouse=True)
def _reset_schema() -> Iterator[None]:
    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)


@pytest.fixture
def tmp_endpoint(tmp_path: Path) -> str:
    """返回 ``file://<dir>`` 形式的替身端点，目录已创建。"""

    return f"file://{tmp_path}"


@pytest.fixture
def client() -> TestClient:
    return TestClient(app)


# ---------------------------------------------------------------------------
# 创建 / 列出 / 获取
# ---------------------------------------------------------------------------


def test_create_channel_returns_201_with_default_pending(client: TestClient) -> None:
    resp = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "RC701-0001",
            "protocol": "astm",
        },
    )
    assert resp.status_code == 201, resp.text
    data = resp.json()
    assert data["manufacturer"] == "Roche"
    assert data["model"] == "cobas c701"
    assert data["device_serial"] == "RC701-0001"
    assert data["protocol"] == "astm"
    assert data["status"] == "pending"
    assert data["timezone"] == "Asia/Shanghai"
    assert data["endpoint"] == "file://"
    assert "id" in data
    assert "created_at" in data


def test_create_channel_rejects_blank_serial(client: TestClient) -> None:
    resp = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "  ",  # strip 后空字符串
            "protocol": "astm",
        },
    )
    assert resp.status_code == 422


def test_create_channel_rejects_unknown_protocol(client: TestClient) -> None:
    resp = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "RC701-0002",
            "protocol": "ftp",  # 枚举不支持
        },
    )
    assert resp.status_code == 422


def test_create_channel_duplicate_triple_returns_409(client: TestClient) -> None:
    payload = {
        "manufacturer": "Roche",
        "model": "cobas c701",
        "device_serial": "RC701-DUP",
        "protocol": "astm",
    }
    first = client.post("/api/v1/channels", json=payload)
    assert first.status_code == 201
    second = client.post("/api/v1/channels", json=payload)
    assert second.status_code == 409
    detail = second.json()["detail"]
    assert detail["code"] == "DUPLICATE_CHANNEL"


def test_list_channels_returns_all(client: TestClient) -> None:
    for i in range(3):
        client.post(
            "/api/v1/channels",
            json={
                "manufacturer": "Roche",
                "model": "cobas c701",
                "device_serial": f"RC701-LIST-{i}",
                "protocol": "astm",
            },
        )
    resp = client.get("/api/v1/channels")
    assert resp.status_code == 200
    assert len(resp.json()) == 3


def test_list_channels_filter_by_status(client: TestClient) -> None:
    """手动造一个 active / 一个 pending / 一个 disconnected，list_by_status 仅返回 active。"""

    db_session = _make_session()
    repo = DeviceChannelRepository()
    a = repo.create(
        db_session,
        device_serial="A-1",
        manufacturer="Roche",
        model="cobas c701",
        protocol="astm",
    )
    a.status = ChannelStatus.ACTIVE.value
    db_session.add(a)
    db_session.commit()
    db_session.close()
    repo.create(
        _make_session(),
        device_serial="P-1",
        manufacturer="Roche",
        model="cobas c701",
        protocol="astm",
    )
    repo.create(
        _make_session(),
        device_serial="D-1",
        manufacturer="Roche",
        model="cobas c701",
        protocol="astm",
    )

    resp = client.get("/api/v1/channels", params={"status": "active"})
    assert resp.status_code == 200
    data = resp.json()
    assert len(data) == 1
    assert data[0]["device_serial"] == "A-1"


def test_list_channels_filter_by_manufacturer(client: TestClient) -> None:
    for serial, mfr in [("A-1", "Roche"), ("B-1", "Abbott"), ("C-1", "Roche")]:
        client.post(
            "/api/v1/channels",
            json={
                "manufacturer": mfr,
                "model": "model-x",
                "device_serial": serial,
                "protocol": "astm",
            },
        )

    resp = client.get("/api/v1/channels", params={"manufacturer": "Roche"})
    assert resp.status_code == 200
    data = resp.json()
    assert len(data) == 2
    assert all(c["manufacturer"] == "Roche" for c in data)


def test_list_channels_filter_by_status_and_manufacturer(client: TestClient) -> None:
    db_session = _make_session()
    repo = DeviceChannelRepository()
    a = repo.create(
        db_session,
        device_serial="R-A",
        manufacturer="Roche",
        model="m",
        protocol="astm",
    )
    a.status = ChannelStatus.ACTIVE.value
    db_session.add(a)
    db_session.commit()
    db_session.close()
    repo.create(
        _make_session(),
        device_serial="A-A",
        manufacturer="Abbott",
        model="m",
        protocol="astm",
    )

    resp = client.get(
        "/api/v1/channels",
        params={"status": "active", "manufacturer": "Roche"},
    )
    assert resp.status_code == 200
    data = resp.json()
    assert len(data) == 1
    assert data[0]["device_serial"] == "R-A"


def test_get_channel_returns_404_when_missing(client: TestClient) -> None:
    resp = client.get("/api/v1/channels/does-not-exist")
    assert resp.status_code == 404
    assert resp.json()["detail"]["code"] == "NOT_FOUND"


def test_get_channel_returns_full_object(client: TestClient) -> None:
    created = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Abbott",
            "model": "Architect ci16200",
            "device_serial": "AB16200-1",
            "protocol": "hl7_oru",
            "endpoint": "file:///opt/lis/samples",
            "timezone": "Asia/Shanghai",
        },
    ).json()

    resp = client.get(f"/api/v1/channels/{created['id']}")
    assert resp.status_code == 200
    data = resp.json()
    assert data["id"] == created["id"]
    assert data["endpoint"] == "file:///opt/lis/samples"


# ---------------------------------------------------------------------------
# PATCH / 状态机迁移
# ---------------------------------------------------------------------------


def test_patch_channel_updates_endpoint_only(client: TestClient, tmp_endpoint: str) -> None:
    created = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "RC701-PATCH-1",
            "protocol": "astm",
        },
    ).json()

    resp = client.patch(
        f"/api/v1/channels/{created['id']}",
        json={"endpoint": tmp_endpoint},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["endpoint"] == tmp_endpoint
    # status 未指定 → 保持 pending
    assert resp.json()["status"] == "pending"


def test_patch_channel_status_valid_transition(client: TestClient) -> None:
    """pending → active 是合法迁移。"""

    created = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "RC701-TRANS-1",
            "protocol": "astm",
        },
    ).json()

    resp = client.patch(
        f"/api/v1/channels/{created['id']}",
        json={"status": "active"},
    )
    assert resp.status_code == 200, resp.text
    assert resp.json()["status"] == "active"


def test_patch_channel_status_invalid_transition_returns_422(client: TestClient) -> None:
    """pending → disconnected 是非法迁移。"""

    created = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "RC701-TRANS-2",
            "protocol": "astm",
        },
    ).json()

    resp = client.patch(
        f"/api/v1/channels/{created['id']}",
        json={"status": "disconnected"},
    )
    assert resp.status_code == 422, resp.text
    detail = resp.json()["detail"]
    assert detail["code"] == "INVALID_TRANSITION"
    assert detail["from_state"] == "pending"
    assert detail["to_state"] == "disconnected"


def test_patch_channel_status_same_state_is_idempotent(client: TestClient) -> None:
    """pending → pending 同态幂等：状态机允许（按 transition 实现）。"""

    created = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "RC701-TRANS-3",
            "protocol": "astm",
        },
    ).json()

    resp = client.patch(
        f"/api/v1/channels/{created['id']}",
        json={"status": "pending"},
    )
    assert resp.status_code == 200
    assert resp.json()["status"] == "pending"


def test_patch_channel_unknown_id_returns_404(client: TestClient) -> None:
    resp = client.patch(
        "/api/v1/channels/missing-id",
        json={"status": "active"},
    )
    assert resp.status_code == 404


# ---------------------------------------------------------------------------
# DELETE
# ---------------------------------------------------------------------------


def test_delete_channel_returns_204_and_then_404(client: TestClient) -> None:
    created = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "RC701-DEL-1",
            "protocol": "astm",
        },
    ).json()

    delete_resp = client.delete(f"/api/v1/channels/{created['id']}")
    assert delete_resp.status_code == 204

    follow_up = client.get(f"/api/v1/channels/{created['id']}")
    assert follow_up.status_code == 404


def test_delete_missing_channel_returns_404(client: TestClient) -> None:
    resp = client.delete("/api/v1/channels/never-existed")
    assert resp.status_code == 404


# ---------------------------------------------------------------------------
# /probe
# ---------------------------------------------------------------------------


def test_probe_file_endpoint_success_marks_active_and_stamps_last_synced(
    client: TestClient, tmp_endpoint: str
) -> None:
    created = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "RC701-PROBE-1",
            "protocol": "astm",
            "endpoint": tmp_endpoint,
        },
    ).json()

    resp = client.post(f"/api/v1/channels/{created['id']}/probe")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["status"] == "active"
    assert data["last_synced_at"] is not None


def test_probe_missing_endpoint_marks_error_and_doubles_backoff(
    client: TestClient,
) -> None:
    """file:// 指向不存在路径 → 422，channel 状态写 ERROR + 退避翻倍。"""

    created = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "RC701-PROBE-2",
            "protocol": "astm",
            "endpoint": "file:///this/does/not/exist/anywhere",
        },
    ).json()

    resp = client.post(f"/api/v1/channels/{created['id']}/probe")
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "ENDPOINT_NOT_FOUND"

    # 再查这条通道，状态应已落到 error，退避翻倍
    after = client.get(f"/api/v1/channels/{created['id']}").json()
    assert after["status"] == "error"
    assert after["probe_backoff_seconds"] == 120  # 60 × 2


def test_probe_non_file_endpoint_rejected(client: TestClient) -> None:
    created = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "RC701-PROBE-3",
            "protocol": "astm",
            "endpoint": "tcp://192.168.1.10:5000",  # 非 file://
        },
    ).json()

    resp = client.post(f"/api/v1/channels/{created['id']}/probe")
    assert resp.status_code == 422
    assert resp.json()["detail"]["code"] == "INVALID_ENDPOINT"


def test_probe_backoff_capped_at_3600(client: TestClient) -> None:
    """连续失败后 backoff 不会超过 3600s。"""

    created = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "RC701-PROBE-4",
            "protocol": "astm",
            "endpoint": "file:///never/exists",
        },
    ).json()

    # 触发 6 次失败：60 → 120 → 240 → 480 → 960 → 1920 → 3600(cap)
    for _ in range(6):
        client.post(f"/api/v1/channels/{created['id']}/probe")
    after = client.get(f"/api/v1/channels/{created['id']}").json()
    assert after["probe_backoff_seconds"] == 3600


def test_probe_missing_channel_returns_404(client: TestClient) -> None:
    resp = client.post("/api/v1/channels/missing/probe")
    assert resp.status_code == 404


def test_do_probe_file_helper_function(tmp_path: Path) -> None:
    """直接覆盖 _do_probe_file：路径不存在 / 不是目录 / 合法 三条路径。"""

    # 合法：目录存在
    _do_probe_file(f"file://{tmp_path}")  # 不抛

    # 不存在
    with pytest.raises(Exception):
        _do_probe_file("file:///this/does/not/exist")

    # 不是目录
    file_path = tmp_path / "just-a-file.txt"
    file_path.write_text("x")
    with pytest.raises(Exception):
        _do_probe_file(f"file://{file_path}")

    # 非 file:// 端点
    with pytest.raises(Exception):
        _do_probe_file("tcp://host:1234")


# ---------------------------------------------------------------------------
# /reset
# ---------------------------------------------------------------------------


def test_reset_channel_force_to_pending_from_disconnected(
    client: TestClient, tmp_endpoint: str
) -> None:
    """先正常 probe → active，再 patch 到 disconnected，再 reset → pending。"""

    created = client.post(
        "/api/v1/channels",
        json={
            "manufacturer": "Roche",
            "model": "cobas c701",
            "device_serial": "RC701-RESET-1",
            "protocol": "astm",
            "endpoint": tmp_endpoint,
        },
    ).json()

    # probe 成功 → active
    client.post(f"/api/v1/channels/{created['id']}/probe")
    # active → disconnected 是合法迁移
    client.patch(f"/api/v1/channels/{created['id']}", json={"status": "disconnected"})

    reset_resp = client.post(f"/api/v1/channels/{created['id']}/reset")
    assert reset_resp.status_code == 200
    data = reset_resp.json()
    assert data["status"] == "pending"
    assert data["probe_backoff_seconds"] == 60


def test_reset_channel_from_error(client: TestClient) -> None:
    """error 状态也可重置回 pending（reset_to_pending 绕过合法性校验）。"""

    db_session = _make_session()
    repo = DeviceChannelRepository()
    ch = repo.create(
        db_session,
        device_serial="RC701-RESET-2",
        manufacturer="Roche",
        model="cobas c701",
        protocol="astm",
    )
    ch.status = ChannelStatus.ERROR.value
    db_session.add(ch)
    db_session.commit()
    channel_id = ch.id
    db_session.close()

    resp = client.post(f"/api/v1/channels/{channel_id}/reset")
    assert resp.status_code == 200
    assert resp.json()["status"] == "pending"


def test_reset_missing_channel_returns_404(client: TestClient) -> None:
    resp = client.post("/api/v1/channels/missing/reset")
    assert resp.status_code == 404


# ---------------------------------------------------------------------------
# OpenAPI / router 挂载
# ---------------------------------------------------------------------------


def test_openapi_lists_channels_routes(client: TestClient) -> None:
    resp = client.get("/openapi.json")
    assert resp.status_code == 200
    paths = resp.json()["paths"]
    assert "/api/v1/channels" in paths
    assert "/api/v1/channels/{channel_id}" in paths
    assert "/api/v1/channels/{channel_id}/probe" in paths
    assert "/api/v1/channels/{channel_id}/reset" in paths


# ---------------------------------------------------------------------------
# helper
# ---------------------------------------------------------------------------


def _make_session() -> Session:
    """绕过 FastAPI 依赖，直接从全局 SessionLocal 拿一个 Session（用于构造 fixture）。"""

    from backend.app.database import SessionLocal

    return SessionLocal()
