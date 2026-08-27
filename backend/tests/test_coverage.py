"""覆盖率聚合 service 单元测试。

覆盖：
1. 10 条 channel（5 active + 3 error + 2 disconnected）按 status 分组计数；
2. 多厂商聚合降序；
3. 近 24h 已同步计数（含跨边界样本：刚同步 / 1h 前 / 25h 前）；
4. 空库返回全 0 summary，不抛异常；
5. CoverageSummary / ManufacturerBucket dataclass 字段冻结；
6. by_manufacturer 数量累加 == total_channels。
"""

from __future__ import annotations

import os
from collections.abc import Iterator
from datetime import datetime, timedelta, timezone

import pytest

# 强制测试走内存 SQLite，避免污染 data/ 目录
os.environ["DATABASE_URL"] = "sqlite:///:memory:"

from backend.app.database import Base, SessionLocal, engine  # noqa: E402
from backend.app.models import (  # noqa: E402
    ChannelProtocol,
    ChannelStatus,
    DeviceChannel,
)
from backend.app.services.coverage import (  # noqa: E402
    RECENTLY_SYNCED_WINDOW,
    CoverageSummary,
    ManufacturerBucket,
    get_coverage,
)


@pytest.fixture(autouse=True)
def _reset_schema() -> Iterator[None]:
    """每条用例前重建 schema，保证隔离。"""

    Base.metadata.drop_all(bind=engine)
    Base.metadata.create_all(bind=engine)
    yield
    Base.metadata.drop_all(bind=engine)


def _make_channel(
    serial: str,
    manufacturer: str,
    model: str,
    status: str,
    last_synced_at: datetime | None = None,
) -> DeviceChannel:
    return DeviceChannel(
        device_serial=serial,
        manufacturer=manufacturer,
        model=model,
        protocol=ChannelProtocol.ASTM.value,
        endpoint="10.0.0.1:5000",
        status=status,
        last_synced_at=last_synced_at,
    )


def test_get_coverage_with_mixed_channels() -> None:
    """10 条 channel：5 active + 3 error + 2 disconnected → 聚合正确。"""

    now = datetime.now(timezone.utc)
    with SessionLocal() as db:
        # 5 active
        for i in range(5):
            db.add(
                _make_channel(
                    serial=f"SN-ACT-{i:03d}",
                    manufacturer="Roche" if i % 2 == 0 else "Abbott",
                    model="cobas c701" if i % 2 == 0 else "Architect i2000",
                    status=ChannelStatus.ACTIVE.value,
                    last_synced_at=now - timedelta(minutes=10 * i),
                )
            )
        # 3 error
        for i in range(3):
            db.add(
                _make_channel(
                    serial=f"SN-ERR-{i:03d}",
                    manufacturer="Siemens",
                    model="Atellica",
                    status=ChannelStatus.ERROR.value,
                    last_synced_at=now - timedelta(hours=2),
                )
            )
        # 2 disconnected
        for i in range(2):
            db.add(
                _make_channel(
                    serial=f"SN-DIS-{i:03d}",
                    manufacturer="Mindray",
                    model="BC-7500",
                    status=ChannelStatus.DISCONNECTED.value,
                    last_synced_at=None,
                )
            )
        db.commit()

        summary = get_coverage(db)

    assert isinstance(summary, CoverageSummary)
    assert summary.total_active == 5
    assert summary.total_error == 3
    assert summary.total_disconnected == 2
    assert summary.total_pending == 0
    assert summary.total_channels == 10

    # 厂商聚合：Roche=3 + Abbott=2 + Siemens=3 + Mindray=2 = 10
    by_mfg = {b.manufacturer: b.count for b in summary.by_manufacturer}
    assert by_mfg == {"Roche": 3, "Siemens": 3, "Abbott": 2, "Mindray": 2}
    # 降序：3, 3, 2, 2 → Siemens/Roche 在前两位（按字典序平手时由 name asc 兜底）
    counts = [b.count for b in summary.by_manufacturer]
    assert counts == sorted(counts, reverse=True)
    # 累加一致
    assert sum(b.count for b in summary.by_manufacturer) == summary.total_channels

    # 5 个 active 都在 24h 内 → recently_synced_24h = 5
    # 3 个 error 在 2h 前，也算 24h 内
    # 2 个 disconnected 没有 last_synced_at → 不算
    assert summary.recently_synced_24h == 8


def test_recently_synced_window_excludes_older_than_24h() -> None:
    """超过 24h 的 last_synced_at 不计入 recently_synced_24h。"""

    now = datetime.now(timezone.utc)
    with SessionLocal() as db:
        # 1h 前 → 24h 内
        db.add(
            _make_channel(
                "SN-FRESH",
                "Roche",
                "cobas c701",
                ChannelStatus.ACTIVE.value,
                last_synced_at=now - timedelta(hours=1),
            )
        )
        # 25h 前 → 排除
        db.add(
            _make_channel(
                "SN-STALE",
                "Roche",
                "cobas c701",
                ChannelStatus.ACTIVE.value,
                last_synced_at=now - timedelta(hours=25),
            )
        )
        # 无 last_synced_at → 排除
        db.add(
            _make_channel(
                "SN-NULL",
                "Abbott",
                "Architect i2000",
                ChannelStatus.PENDING.value,
                last_synced_at=None,
            )
        )
        db.commit()

        summary = get_coverage(db)

    assert summary.total_channels == 3
    assert summary.recently_synced_24h == 1
    # pending 也参与三宫格 + by_manufacturer 聚合
    assert summary.total_pending == 1


def test_get_coverage_on_empty_database() -> None:
    """空库调用不应抛异常，返回全 0 summary。"""

    with SessionLocal() as db:
        summary = get_coverage(db)

    assert isinstance(summary, CoverageSummary)
    assert summary.total_active == 0
    assert summary.total_error == 0
    assert summary.total_disconnected == 0
    assert summary.total_pending == 0
    assert summary.total_channels == 0
    assert summary.recently_synced_24h == 0
    assert summary.by_manufacturer == []
    assert isinstance(summary.generated_at, datetime)
    # generated_at 应为 UTC 时间戳（timezone-aware）
    assert summary.generated_at.tzinfo is not None


def test_coverage_summary_dataclass_is_frozen() -> None:
    """CoverageSummary 应为 frozen，不允许修改字段（防仪表板被意外覆盖）。"""

    summary = CoverageSummary()
    with pytest.raises(Exception):
        summary.total_active = 999  # type: ignore[misc]


def test_manufacturer_bucket_dataclass_is_frozen() -> None:
    """ManufacturerBucket frozen。"""

    bucket = ManufacturerBucket(manufacturer="Roche", count=3)
    with pytest.raises(Exception):
        bucket.count = 999  # type: ignore[misc]


def test_recently_synced_window_constant_is_24h() -> None:
    """RECENTLY_SYNCED_WINDOW 常量值应为 24h。"""

    assert RECENTLY_SYNCED_WINDOW == timedelta(hours=24)


def test_by_manufacturer_count_invariant() -> None:
    """不变量：by_manufacturer 累加 == total_channels（除 pending）。"""

    with SessionLocal() as db:
        # 8 active（3 Roche + 2 Abbott + 3 Siemens）+ 2 pending（2 Mindray）
        for i in range(3):
            db.add(
                _make_channel(
                    f"SN-RO-{i}",
                    "Roche",
                    "cobas c701",
                    ChannelStatus.ACTIVE.value,
                )
            )
        for i in range(2):
            db.add(
                _make_channel(
                    f"SN-AB-{i}",
                    "Abbott",
                    "Architect i2000",
                    ChannelStatus.ACTIVE.value,
                )
            )
        for i in range(3):
            db.add(
                _make_channel(
                    f"SN-SI-{i}",
                    "Siemens",
                    "Atellica",
                    ChannelStatus.ACTIVE.value,
                )
            )
        for i in range(2):
            db.add(
                _make_channel(
                    f"SN-MI-{i}",
                    "Mindray",
                    "BC-7500",
                    ChannelStatus.PENDING.value,
                )
            )
        db.commit()

        summary = get_coverage(db)

    assert summary.total_channels == 10
    assert sum(b.count for b in summary.by_manufacturer) == 10
    by_mfg = {b.manufacturer: b.count for b in summary.by_manufacturer}
    assert by_mfg == {"Roche": 3, "Siemens": 3, "Abbott": 2, "Mindray": 2}


def test_by_manufacturer_tiebreak_uses_name_asc() -> None:
    """并列计数按 manufacturer 名字升序兜底（稳定排序）。"""

    with SessionLocal() as db:
        # 各 2 条：A、B、C 厂商
        for m in ("Z-Last", "A-First", "M-Mid"):
            for i in range(2):
                db.add(
                    _make_channel(
                        f"SN-{m}-{i}",
                        m,
                        "model",
                        ChannelStatus.ACTIVE.value,
                    )
                )
        db.commit()

        summary = get_coverage(db)

    names = [b.manufacturer for b in summary.by_manufacturer]
    # A < M < Z
    assert names == ["A-First", "M-Mid", "Z-Last"]
    assert all(b.count == 2 for b in summary.by_manufacturer)