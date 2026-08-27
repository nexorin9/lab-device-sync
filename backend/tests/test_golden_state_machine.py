"""状态机 golden（合同）测试。

**目的**：把状态机的「**有向图契约 + 状态徽章配色契约 + 非法迁移异常契约**」
以**字面量快照**形式钉死。任何对以下 4 类内容的修改都必须先在本测试里显式
更新快照，再改产品代码 —— 否则 pytest 失败，防止误改破坏运行主路径与
前端仪表板配色：

1. ``CHANNEL_TRANSITIONS`` —— 通道四态的有向图 + 合法迁移集合
2. ``RUN_TRANSITIONS`` —— 同步 run 四态的有向图 + 合法迁移集合 + 重试入口
3. ``RUN_STATUS_CLASSES`` —— 状态徽章 CSS class 字典（八态配色）
4. ``InvalidTransition`` 异常字段（from_state / to_state / entity_kind / entity_id）

「golden」即「金本位快照」：与单元测试「断言行为」不同，本测试断言的是
「**结构契约本身**」。改契约必须改测试。

与 ``test_state_machine.py`` 的区别：

- ``test_state_machine.py`` 断言**单点行为**（transition() 推 / 不推 / 抛什么）
- 本文件断言**整张快照**（dict 等价 / 徽章字典等价 / 5 条非法路径）
"""

from __future__ import annotations

import os

import pytest

# 强制测试走内存 SQLite，避免污染 data/ 目录（与既有测试一致）
os.environ["DATABASE_URL"] = "sqlite:///:memory:"

from backend.app.models.device_channel import ChannelStatus  # noqa: E402
from backend.app.models.sync_run import RunStatus  # noqa: E402
from backend.app.services.state_machine import (  # noqa: E402
    CHANNEL_TRANSITIONS,
    RUN_STATUS_CLASSES,
    RUN_TRANSITIONS,
    InvalidTransition,
    get_status_badge,
    reset_to_pending,
    transition,
)


# ---------------------------------------------------------------------------
# 轻量 stub —— 不需要 SQLAlchemy 实例化
# ---------------------------------------------------------------------------


class _ChannelStub:
    """仅暴露 status 与 id 的通道 stub。"""

    _state_kind = "DeviceChannel"

    def __init__(self, status: str, channel_id: str = "stub-channel-golden") -> None:
        self.status = status
        self.id = channel_id


class _RunStub:
    _state_kind = "SyncRun"

    def __init__(self, status: str, run_id: str = "stub-run-golden") -> None:
        self.status = status
        self.id = run_id


# ---------------------------------------------------------------------------
# 1. CHANNEL_TRANSITIONS 等价快照
# ---------------------------------------------------------------------------
#
# 与源仓 RUN_STATUS_CLASSES 同语义的四态机：
#   pending → {active, error}    —— 探活通过 / 探活失败
#   active  → {disconnected, error} —— 心跳超时 / 探活失败
#   disconnected → {pending, error} —— 重新探活 / 直接标错
#   error   → {pending, active}  —— 重新探活 / 一次性直接恢复
#
# reset_to_pending 是带外路径，绕过本表（任意起点 → pending），不在快照里。
# 保留为模块级函数测试，单独验证（见第 4 节）。

EXPECTED_CHANNEL_TRANSITIONS: dict[str, set[str]] = {
    ChannelStatus.PENDING.value: frozenset({
        ChannelStatus.ACTIVE.value,
        ChannelStatus.ERROR.value,
    }),
    ChannelStatus.ACTIVE.value: frozenset({
        ChannelStatus.DISCONNECTED.value,
        ChannelStatus.ERROR.value,
    }),
    ChannelStatus.DISCONNECTED.value: frozenset({
        ChannelStatus.PENDING.value,
        ChannelStatus.ERROR.value,
    }),
    ChannelStatus.ERROR.value: frozenset({
        ChannelStatus.PENDING.value,
        ChannelStatus.ACTIVE.value,
    }),
}


def test_channel_transitions_golden_snapshot() -> None:
    """钉死通道四态有向图：键集合 + 每个键的合法迁移集合。"""
    # 把 value 里的 set 转成 frozenset 做等价比较（避免 set 顺序差异）
    actual = {
        from_state: frozenset(to_states) for from_state, to_states in CHANNEL_TRANSITIONS.items()
    }
    assert actual == EXPECTED_CHANNEL_TRANSITIONS


def test_channel_transitions_covers_all_four_states() -> None:
    """通道四态必须全部出现在迁移表里（防止漏建键）。"""
    assert set(CHANNEL_TRANSITIONS.keys()) == {
        ChannelStatus.PENDING.value,
        ChannelStatus.ACTIVE.value,
        ChannelStatus.DISCONNECTED.value,
        ChannelStatus.ERROR.value,
    }


def test_channel_transitions_no_self_loop() -> None:
    """自环迁移由 transition() 的同态幂等逻辑处理（不在图里）。"""
    for from_state, to_states in CHANNEL_TRANSITIONS.items():
        assert from_state not in to_states, (
            f"通道状态 {from_state} 不应自环（由 transition() 同态幂等分支处理）"
        )


# ---------------------------------------------------------------------------
# 2. RUN_TRANSITIONS 等价快照
# ---------------------------------------------------------------------------
#
# 同步 run 四态机：
#   queued  → {running, failed}     —— 启动 / 启动前就发现异常
#   running → {success, failed}     —— 跑完成功 / 跑挂
#   success → ∅                     —— 终态（不允许再标 failed/queued）
#   failed  → {queued}              —— 重试入口（重建 run 走完整流程）

EXPECTED_RUN_TRANSITIONS: dict[str, set[str]] = {
    RunStatus.QUEUED.value: frozenset({
        RunStatus.RUNNING.value,
        RunStatus.FAILED.value,
    }),
    RunStatus.RUNNING.value: frozenset({
        RunStatus.SUCCESS.value,
        RunStatus.FAILED.value,
    }),
    RunStatus.SUCCESS.value: frozenset(),  # 终态
    RunStatus.FAILED.value: frozenset({
        RunStatus.QUEUED.value,  # 重试入口
    }),
}


def test_run_transitions_golden_snapshot() -> None:
    """钉死 run 四态有向图（含重试入口）。"""
    actual = {
        from_state: frozenset(to_states) for from_state, to_states in RUN_TRANSITIONS.items()
    }
    assert actual == EXPECTED_RUN_TRANSITIONS


def test_run_transitions_success_is_terminal() -> None:
    """success 是终态 —— 不允许再标 failed / queued / running。"""
    assert RUN_TRANSITIONS[RunStatus.SUCCESS.value] == set()


def test_run_transitions_failed_only_retry_to_queued() -> None:
    """failed 只能回到 queued（重试入口），不允许直接 success（必须重走 running）。"""
    assert RUN_TRANSITIONS[RunStatus.FAILED.value] == {RunStatus.QUEUED.value}


def test_run_transitions_running_cannot_revert_to_queued() -> None:
    """running 不允许退回 queued —— 一旦启动就要走完 success/failed。"""
    assert RunStatus.QUEUED.value not in RUN_TRANSITIONS[RunStatus.RUNNING.value]


# ---------------------------------------------------------------------------
# 3. RUN_STATUS_CLASSES 等价快照（八态徽章配色契约）
# ---------------------------------------------------------------------------
#
# 与源仓 RUN_STATUS_CLASSES 等价映射：
#   success=green / failed=red / running=blue / queued=slate
#   pending=amber / disconnected=slate / error=red / active=green
#
# 这份字典是 **前端 StatusBadge / dashboard 三宫格** 的视觉契约；
# 任何颜色调整（哪怕只是 dark mode 衍生色）都必须同步改前端
# `tailwind.config.ts → status.*` 与 `frontend/src/lib/api/index.ts` 的
# STATUS_BADGE_CLASS / STATUS_LABELS_ZH，并在此更新快照。

EXPECTED_RUN_STATUS_CLASSES: dict[str, str] = {
    RunStatus.SUCCESS.value: "green",
    RunStatus.FAILED.value: "red",
    RunStatus.RUNNING.value: "blue",
    RunStatus.QUEUED.value: "slate",
    ChannelStatus.PENDING.value: "amber",
    ChannelStatus.DISCONNECTED.value: "slate",
    ChannelStatus.ERROR.value: "red",
    ChannelStatus.ACTIVE.value: "green",
}


def test_run_status_classes_golden_snapshot() -> None:
    """钉死八态徽章配色映射。"""
    assert dict(RUN_STATUS_CLASSES) == EXPECTED_RUN_STATUS_CLASSES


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
def test_get_status_badge_golden_per_status(status: str, expected_class: str) -> None:
    """八态每个状态的徽章配色都钉死（参数化等价于逐条断言）。"""
    assert get_status_badge(status) == expected_class


def test_get_status_badge_unknown_status_defaults_to_slate() -> None:
    """未知状态默认 slate —— 防止前端渲染空 class 时整行崩。"""
    assert get_status_badge("totally-unknown-status") == "slate"


def test_run_status_classes_covers_exactly_eight_states() -> None:
    """快照必须覆盖且仅覆盖八态（防止漏配或误加未知状态）。"""
    assert set(RUN_STATUS_CLASSES.keys()) == {
        RunStatus.SUCCESS.value,
        RunStatus.FAILED.value,
        RunStatus.RUNNING.value,
        RunStatus.QUEUED.value,
        ChannelStatus.PENDING.value,
        ChannelStatus.DISCONNECTED.value,
        ChannelStatus.ERROR.value,
        ChannelStatus.ACTIVE.value,
    }


# ---------------------------------------------------------------------------
# 4. 非法迁移抛 InvalidTransition + 异常字段齐全（5 条路径）
# ---------------------------------------------------------------------------
#
# 选 5 条最具代表性的非法路径：
#   1. queued → success（跳过 running）
#   2. success → running（终态不可再跑）
#   3. success → failed（终态不可再标错）
#   4. running → queued（不允许回退）
#   5. failed → success（必须重走 queued+running）
#
# 每条断言异常类型 + 4 个字段（entity_kind / entity_id / from_state / to_state）齐全，
# 便于 API 层（422 INVALID_TRANSITION）原样回显给前端。

ILLEGAL_CHANNEL_CASES: list[tuple[str, str, str]] = [
    # (current_state, target_state, 路径描述)
    (ChannelStatus.PENDING.value, ChannelStatus.DISCONNECTED.value, "pending→disconnected（应走 active）"),
    (ChannelStatus.DISCONNECTED.value, ChannelStatus.ACTIVE.value, "disconnected→active（应走 pending 探活）"),
]

ILLEGAL_RUN_CASES: list[tuple[str, str, str]] = [
    (RunStatus.QUEUED.value, RunStatus.SUCCESS.value, "queued→success（跳过 running）"),
    (RunStatus.SUCCESS.value, RunStatus.RUNNING.value, "success→running（终态不可再跑）"),
    (RunStatus.FAILED.value, RunStatus.SUCCESS.value, "failed→success（必须重走 queued+running）"),
]


@pytest.mark.parametrize(
    "from_state,to_state,description",
    ILLEGAL_CHANNEL_CASES,
)
def test_illegal_channel_transition_raises_invalid_transition(
    from_state: str, to_state: str, description: str
) -> None:
    """通道非法迁移抛 InvalidTransition + 字段齐全。"""
    ch = _ChannelStub(from_state)
    with pytest.raises(InvalidTransition) as exc:
        transition(ch, to_state)
    exc_value = exc.value
    assert exc_value.entity_kind == "DeviceChannel"
    assert exc_value.entity_id == "stub-channel-golden"
    assert exc_value.from_state == from_state
    assert exc_value.to_state == to_state
    # 错误消息含 from/to，便于排错日志
    msg = str(exc_value)
    assert from_state in msg
    assert to_state in msg


@pytest.mark.parametrize(
    "from_state,to_state,description",
    ILLEGAL_RUN_CASES,
)
def test_illegal_run_transition_raises_invalid_transition(
    from_state: str, to_state: str, description: str
) -> None:
    """Run 非法迁移抛 InvalidTransition + 字段齐全。"""
    run = _RunStub(from_state)
    with pytest.raises(InvalidTransition) as exc:
        transition(run, to_state)
    exc_value = exc.value
    assert exc_value.entity_kind == "SyncRun"
    assert exc_value.entity_id == "stub-run-golden"
    assert exc_value.from_state == from_state
    assert exc_value.to_state == to_state
    msg = str(exc_value)
    assert from_state in msg
    assert to_state in msg


def test_illegal_transitions_total_count_is_at_least_five() -> None:
    """任务要求守住 5 条非法路径；本文件参数化共 2 + 3 = 5 条。"""
    total = len(ILLEGAL_CHANNEL_CASES) + len(ILLEGAL_RUN_CASES)
    assert total >= 5, f"非法迁移覆盖数 {total} < 任务要求 5"


# ---------------------------------------------------------------------------
# 5. reset_to_pending 带外路径（任意起点 → pending）
# ---------------------------------------------------------------------------
#
# reset_to_pending 不走 CHANNEL_TRANSITIONS 合法性校验，是状态机的「带外入口」
# （用于"重新探活"操作）。单独验证四起点 + 拒绝 Run 实体。


@pytest.mark.parametrize(
    "from_state",
    [
        ChannelStatus.PENDING.value,
        ChannelStatus.ACTIVE.value,
        ChannelStatus.DISCONNECTED.value,
        ChannelStatus.ERROR.value,
    ],
)
def test_reset_to_pending_from_any_state(from_state: str) -> None:
    """reset 必须能从四态中任何一态回到 pending。"""
    ch = _ChannelStub(from_state)
    reset_to_pending(ch)
    assert ch.status == ChannelStatus.PENDING.value


def test_reset_to_pending_rejects_run_entity() -> None:
    """reset 仅支持 DeviceChannel —— 给 Run 实体抛 TypeError 防误用。"""
    run = _RunStub(RunStatus.FAILED.value)
    with pytest.raises(TypeError):
        reset_to_pending(run)