"""状态机 service。

两条独立的有向图：

- 通道四态：``pending`` → ``active`` ↔ ``disconnected`` / ``error``；
  任意态可通过 ``reset_to_pending`` 强制回到 ``pending``（用于"重新探活"）。
- 同步 run 四态：``queued`` → ``running`` → ``success`` / ``failed``；
  ``failed`` 可重新 ``queued``（手动重试）。

非法迁移抛 :class:`InvalidTransition`，由 API 层把异常翻译成 HTTP 422。

状态徽章表 ``RUN_STATUS_CLASSES`` 是源仓 ``RUN_STATUS_CLASSES`` 的等价映射：
success=green / failed=red / running=blue / queued=slate /
pending=amber / disconnected=slate / error=red / active=green。
"""

from __future__ import annotations

from typing import TYPE_CHECKING, Any

from backend.app.models.device_channel import ChannelStatus
from backend.app.models.sync_run import RunStatus

if TYPE_CHECKING:
    from backend.app.models.device_channel import DeviceChannel
    from backend.app.models.sync_run import SyncRun


# ---------------------------------------------------------------------------
# 状态迁移有向图
# ---------------------------------------------------------------------------

CHANNEL_TRANSITIONS: dict[str, set[str]] = {
    ChannelStatus.PENDING.value: {
        ChannelStatus.ACTIVE.value,
        ChannelStatus.ERROR.value,
    },
    ChannelStatus.ACTIVE.value: {
        ChannelStatus.DISCONNECTED.value,
        ChannelStatus.ERROR.value,
    },
    ChannelStatus.DISCONNECTED.value: {
        ChannelStatus.PENDING.value,
        ChannelStatus.ERROR.value,
    },
    ChannelStatus.ERROR.value: {
        ChannelStatus.PENDING.value,
        ChannelStatus.ACTIVE.value,
    },
}

RUN_TRANSITIONS: dict[str, set[str]] = {
    RunStatus.QUEUED.value: {
        RunStatus.RUNNING.value,
        RunStatus.FAILED.value,
    },
    RunStatus.RUNNING.value: {
        RunStatus.SUCCESS.value,
        RunStatus.FAILED.value,
    },
    RunStatus.SUCCESS.value: set(),
    RunStatus.FAILED.value: {
        RunStatus.QUEUED.value,
    },
}


# ---------------------------------------------------------------------------
# 状态徽章（与源仓 RUN_STATUS_CLASSES 等价）
# ---------------------------------------------------------------------------

# 与源仓 ``RUN_STATUS_CLASSES`` 等价映射，用于前端仪表板徽章配色。
RUN_STATUS_CLASSES: dict[str, str] = {
    RunStatus.SUCCESS.value: "green",
    RunStatus.FAILED.value: "red",
    RunStatus.RUNNING.value: "blue",
    RunStatus.QUEUED.value: "slate",
    ChannelStatus.PENDING.value: "amber",
    ChannelStatus.DISCONNECTED.value: "slate",
    ChannelStatus.ERROR.value: "red",
    ChannelStatus.ACTIVE.value: "green",
}


# ---------------------------------------------------------------------------
# 异常
# ---------------------------------------------------------------------------


class InvalidTransition(Exception):
    """状态机非法迁移异常。"""

    def __init__(self, entity_kind: str, entity_id: str | None, from_state: str, to_state: str) -> None:
        self.entity_kind = entity_kind
        self.entity_id = entity_id
        self.from_state = from_state
        self.to_state = to_state
        super().__init__(
            f"非法状态迁移: {entity_kind}#{entity_id or '?'} {from_state} -> {to_state}"
        )


# ---------------------------------------------------------------------------
# 核心函数
# ---------------------------------------------------------------------------


def _entity_kind_and_id(entity: Any) -> tuple[str, str | None]:
    """根据 ORM 实例返回 (entity_kind, id)。"""
    cls = type(entity).__name__
    return cls, getattr(entity, "id", None)


def _select_table(entity: Any) -> tuple[dict[str, set[str]], str]:
    """根据实体的 ``_state_kind`` 标记选择对应的迁移表。

    实体类需声明类属性 ``_state_kind``（取值 ``"DeviceChannel"`` 或
    ``"SyncRun"``）。该设计避免硬编码 ORM 类名，便于单元测试 stub。
    """
    kind = getattr(type(entity), "_state_kind", None)
    if kind == "DeviceChannel":
        return CHANNEL_TRANSITIONS, "DeviceChannel"
    if kind == "SyncRun":
        return RUN_TRANSITIONS, "SyncRun"
    raise TypeError(f"未知状态机实体: {type(entity).__name__}（缺少 _state_kind 标记）")


def transition(entity: Any, target_state: str) -> Any:
    """推进实体状态。

    - 合法迁移：原地修改 ``entity.status`` 并返回实体；
    - 同态迁移（target == current）：幂等返回；
    - 非法迁移：抛 :class:`InvalidTransition`。
    """
    table, kind = _select_table(entity)
    current = getattr(entity, "status", None)
    if current is None:
        raise ValueError(f"{kind} 实体缺少 status 字段")
    if current == target_state:
        return entity

    allowed = table.get(current, set())
    if target_state not in allowed:
        _, entity_id = _entity_kind_and_id(entity)
        raise InvalidTransition(kind, entity_id, current, target_state)

    entity.status = target_state
    return entity


def can_transition(entity: Any, target_state: str) -> bool:
    """检查迁移是否合法（不修改实体）。"""
    table, _ = _select_table(entity)
    current = getattr(entity, "status", None)
    if current is None:
        return False
    if current == target_state:
        return True
    return target_state in table.get(current, set())


def get_status_badge(status: str) -> str:
    """返回状态对应的 CSS class。

    未知状态默认 ``"slate"``，避免前端渲染空 class。
    """
    return RUN_STATUS_CLASSES.get(status, "slate")


def reset_to_pending(entity: Any) -> Any:
    """把任意通道状态强制重置为 ``pending``（用于"重新探活"）。

    该函数绕过 :func:`transition` 的合法性校验，因为它接受任意起点。
    仅适用于标记 ``_state_kind = "DeviceChannel"`` 的实体。
    """
    if getattr(type(entity), "_state_kind", None) != "DeviceChannel":
        raise TypeError(f"reset_to_pending 仅支持 DeviceChannel，当前 {type(entity).__name__}")
    entity.status = ChannelStatus.PENDING.value
    return entity


__all__ = [
    "CHANNEL_TRANSITIONS",
    "RUN_TRANSITIONS",
    "RUN_STATUS_CLASSES",
    "InvalidTransition",
    "transition",
    "can_transition",
    "get_status_badge",
    "reset_to_pending",
]