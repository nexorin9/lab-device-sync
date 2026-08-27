"""状态机 service 单元测试。

覆盖：

1. 通道合法迁移 happy path（pending→active、active→disconnected、error→pending）；
2. 通道非法迁移抛 InvalidTransition 且异常字段齐全；
3. Run 合法迁移（queued→running→success、failed→queued 重试）；
4. Run 非法迁移（success→running 等）抛 InvalidTransition；
5. ``reset_to_pending`` 强制重置；
6. ``get_status_badge`` 覆盖 8 状态徽章映射；
7. ``can_transition`` 不修改实体；
8. 同态迁移幂等。
"""

from __future__ import annotations

import os

import pytest

# 强制测试走内存 SQLite，避免污染 data/ 目录
os.environ["DATABASE_URL"] = "sqlite:///:memory:"

from backend.app.models.device_channel import ChannelStatus  # noqa: E402
from backend.app.models.sync_run import RunStatus  # noqa: E402
from backend.app.services.state_machine import (  # noqa: E402
    CHANNEL_TRANSITIONS,
    RUN_STATUS_CLASSES,
    RUN_TRANSITIONS,
    InvalidTransition,
    can_transition,
    get_status_badge,
    reset_to_pending,
    transition,
)


# ---------------------------------------------------------------------------
# 轻量 stub —— 不需要 SQLAlchemy 实例化，纯字符串 .status 字段即可
# ---------------------------------------------------------------------------


class _ChannelStub:
    """仅暴露 status 与 id 的通道 stub。"""

    _state_kind = "DeviceChannel"

    def __init__(self, status: str, channel_id: str = "stub-channel-1") -> None:
        self.status = status
        self.id = channel_id


class _RunStub:
    _state_kind = "SyncRun"

    def __init__(self, status: str, run_id: str = "stub-run-1") -> None:
        self.status = status
        self.id = run_id


# ---------------------------------------------------------------------------
# Channel 状态机
# ---------------------------------------------------------------------------


def test_channel_pending_to_active_happy_path() -> None:
    ch = _ChannelStub(ChannelStatus.PENDING.value)
    transition(ch, ChannelStatus.ACTIVE.value)
    assert ch.status == ChannelStatus.ACTIVE.value


def test_channel_active_to_disconnected_happy_path() -> None:
    ch = _ChannelStub(ChannelStatus.ACTIVE.value)
    transition(ch, ChannelStatus.DISCONNECTED.value)
    assert ch.status == ChannelStatus.DISCONNECTED.value


def test_channel_active_to_error_happy_path() -> None:
    ch = _ChannelStub(ChannelStatus.ACTIVE.value)
    transition(ch, ChannelStatus.ERROR.value)
    assert ch.status == ChannelStatus.ERROR.value


def test_channel_error_to_pending_reprobe_happy_path() -> None:
    ch = _ChannelStub(ChannelStatus.ERROR.value)
    transition(ch, ChannelStatus.PENDING.value)
    assert ch.status == ChannelStatus.PENDING.value


# 非法迁移


def test_channel_pending_to_disconnected_is_invalid() -> None:
    ch = _ChannelStub(ChannelStatus.PENDING.value)
    with pytest.raises(InvalidTransition) as exc:
        transition(ch, ChannelStatus.DISCONNECTED.value)
    assert exc.value.from_state == ChannelStatus.PENDING.value
    assert exc.value.to_state == ChannelStatus.DISCONNECTED.value
    assert exc.value.entity_kind == "DeviceChannel"
    assert exc.value.entity_id == "stub-channel-1"


def test_channel_disconnected_to_active_skip_pending_is_invalid() -> None:
    ch = _ChannelStub(ChannelStatus.DISCONNECTED.value)
    with pytest.raises(InvalidTransition):
        transition(ch, ChannelStatus.ACTIVE.value)


def test_channel_success_state_does_not_exist() -> None:
    # 通道没有 success 态；迁移到 success 必失败
    ch = _ChannelStub(ChannelStatus.ACTIVE.value)
    with pytest.raises(InvalidTransition):
        transition(ch, "success")


# reset_to_pending 强制路径


def test_reset_to_pending_from_disconnected() -> None:
    ch = _ChannelStub(ChannelStatus.DISCONNECTED.value)
    reset_to_pending(ch)
    assert ch.status == ChannelStatus.PENDING.value


def test_reset_to_pending_from_error() -> None:
    ch = _ChannelStub(ChannelStatus.ERROR.value)
    reset_to_pending(ch)
    assert ch.status == ChannelStatus.PENDING.value


def test_reset_to_pending_from_active() -> None:
    ch = _ChannelStub(ChannelStatus.ACTIVE.value)
    reset_to_pending(ch)
    assert ch.status == ChannelStatus.PENDING.value


def test_reset_to_pending_rejects_run_entity() -> None:
    run = _RunStub(RunStatus.FAILED.value)
    with pytest.raises(TypeError):
        reset_to_pending(run)


# ---------------------------------------------------------------------------
# Run 状态机
# ---------------------------------------------------------------------------


def test_run_queued_to_running_to_success_happy_path() -> None:
    run = _RunStub(RunStatus.QUEUED.value)
    transition(run, RunStatus.RUNNING.value)
    assert run.status == RunStatus.RUNNING.value
    transition(run, RunStatus.SUCCESS.value)
    assert run.status == RunStatus.SUCCESS.value


def test_run_queued_to_running_to_failed_retry_happy_path() -> None:
    run = _RunStub(RunStatus.QUEUED.value)
    transition(run, RunStatus.RUNNING.value)
    transition(run, RunStatus.FAILED.value)
    assert run.status == RunStatus.FAILED.value
    # failed → queued 是重试路径
    transition(run, RunStatus.QUEUED.value)
    assert run.status == RunStatus.QUEUED.value


# 非法迁移（覆盖 5 条非法路径）


def test_run_queued_to_success_skip_running_is_invalid() -> None:
    run = _RunStub(RunStatus.QUEUED.value)
    with pytest.raises(InvalidTransition):
        transition(run, RunStatus.SUCCESS.value)


def test_run_success_to_running_is_invalid() -> None:
    run = _RunStub(RunStatus.SUCCESS.value)
    with pytest.raises(InvalidTransition):
        transition(run, RunStatus.RUNNING.value)


def test_run_success_to_failed_is_invalid() -> None:
    # 已成功的 run 不允许再标 failed
    run = _RunStub(RunStatus.SUCCESS.value)
    with pytest.raises(InvalidTransition):
        transition(run, RunStatus.FAILED.value)


def test_run_running_to_queued_is_invalid() -> None:
    # 已经在跑，不允许退回 queued（只能 → success/failed）
    run = _RunStub(RunStatus.RUNNING.value)
    with pytest.raises(InvalidTransition):
        transition(run, RunStatus.QUEUED.value)


def test_run_failed_to_success_skip_running_is_invalid() -> None:
    # 失败后只能重新 queued，再走 running 才能 success
    run = _RunStub(RunStatus.FAILED.value)
    with pytest.raises(InvalidTransition):
        transition(run, RunStatus.SUCCESS.value)


# ---------------------------------------------------------------------------
# 同态迁移 + can_transition 不修改实体
# ---------------------------------------------------------------------------


def test_same_state_transition_is_idempotent() -> None:
    ch = _ChannelStub(ChannelStatus.ACTIVE.value)
    transition(ch, ChannelStatus.ACTIVE.value)
    assert ch.status == ChannelStatus.ACTIVE.value


def test_can_transition_does_not_mutate() -> None:
    ch = _ChannelStub(ChannelStatus.PENDING.value)
    assert can_transition(ch, ChannelStatus.ACTIVE.value) is True
    assert can_transition(ch, ChannelStatus.DISCONNECTED.value) is False
    assert ch.status == ChannelStatus.PENDING.value  # 未被修改


# ---------------------------------------------------------------------------
# 状态徽章
# ---------------------------------------------------------------------------


@pytest.mark.parametrize(
    "status,expected_class",
    [
        (RunStatus.SUCCESS.value, "green"),
        (RunStatus.FAILED.value, "red"),
        (RunStatus.RUNNING.value, "blue"),
        (RunStatus.QUEUED.value, "slate"),
        (ChannelStatus.PENDING.value, "amber"),
        (ChannelStatus.DISCONNECTED.value, "slate"),
        (ChannelStatus.ERROR.value, "red"),
        (ChannelStatus.ACTIVE.value, "green"),
    ],
)
def test_get_status_badge_returns_expected_css_class(status: str, expected_class: str) -> None:
    assert get_status_badge(status) == expected_class


def test_get_status_badge_unknown_status_defaults_to_slate() -> None:
    assert get_status_badge("totally-unknown") == "slate"


# ---------------------------------------------------------------------------
# 表结构 sanity
# ---------------------------------------------------------------------------


def test_channel_transitions_graph_is_complete() -> None:
    # 四态全覆盖，无缺失键
    assert set(CHANNEL_TRANSITIONS.keys()) == {
        ChannelStatus.PENDING.value,
        ChannelStatus.ACTIVE.value,
        ChannelStatus.DISCONNECTED.value,
        ChannelStatus.ERROR.value,
    }


def test_run_transitions_graph_is_complete() -> None:
    assert set(RUN_TRANSITIONS.keys()) == {
        RunStatus.QUEUED.value,
        RunStatus.RUNNING.value,
        RunStatus.SUCCESS.value,
        RunStatus.FAILED.value,
    }


def test_run_status_classes_covers_all_states() -> None:
    expected = {
        RunStatus.SUCCESS.value,
        RunStatus.FAILED.value,
        RunStatus.RUNNING.value,
        RunStatus.QUEUED.value,
        ChannelStatus.PENDING.value,
        ChannelStatus.DISCONNECTED.value,
        ChannelStatus.ERROR.value,
        ChannelStatus.ACTIVE.value,
    }
    assert set(RUN_STATUS_CLASSES.keys()) == expected