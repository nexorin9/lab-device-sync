"""Repository 层统一导出。

把 ORM 访问收口到 7 个 repository 类，避免 service / API 层直接依赖 SQLAlchemy 模型。
对应参考仓 `user_connection_repository` 的分层思路：
- 每个 repository 自带 model 类型（默认 ORM 类）
- list_* / get / create / update_* / delete 为标准动作
- 模型特定查询（list_active / list_matching 等）作为领域方法挂在对应 repository
"""

from __future__ import annotations

from backend.app.repositories.channel_event_repo import ChannelEventRepository
from backend.app.repositories.critical_rule_repo import CriticalRuleRepository
from backend.app.repositories.device_channel_repo import DeviceChannelRepository
from backend.app.repositories.event_subscription_repo import EventSubscriptionRepository
from backend.app.repositories.lis_test_result_repo import LisTestResultRepository
from backend.app.repositories.raw_payload_repo import RawPayloadRepository
from backend.app.repositories.sync_run_repo import SyncRunRepository

__all__ = [
    "ChannelEventRepository",
    "CriticalRuleRepository",
    "DeviceChannelRepository",
    "EventSubscriptionRepository",
    "LisTestResultRepository",
    "RawPayloadRepository",
    "SyncRunRepository",
]
