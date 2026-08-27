"""Service 层统一导出。

各 service 为纯函数或轻状态对象，便于单测 stub；ORM / DB 由调用方注入。
"""

from backend.app.services.astm_parser import (
    ASTM_DELIMITERS,
    DEFAULT_DELIMITERS,
    AstmParseError,
    AstmRecord,
    iter_records,
    parse_payload,
    parse_record,
    split_fields,
)
from backend.app.services.hl7_parser import (
    Hl7ParseError,
    Hl7Record,
    iter_messages,
    parse_message,
    parse_segment,
)
from backend.app.services.state_machine import (
    CHANNEL_TRANSITIONS,
    RUN_TRANSITIONS,
    RUN_STATUS_CLASSES,
    InvalidTransition,
    can_transition,
    get_status_badge,
    reset_to_pending,
    transition,
)
from backend.app.services.coverage import (
    CoverageSummary,
    ManufacturerBucket,
    RECENTLY_SYNCED_WINDOW,
    get_coverage,
)
from backend.app.services.critical_engine import (
    CriticalMatchResult,
    assess_record,
    match_critical,
    rules_summary,
)
from backend.app.services.channel_handshake import (
    ASTM_ACK,
    ASTM_ENQ,
    ASTM_NAK,
    DEFAULT_PROBE_BACKOFF_SECONDS,
    HandshakeError,
    HandshakeResult,
    HandshakeStrategy,
    MAX_PROBE_BACKOFF_SECONDS,
    probe_channel,
    probe_channel_by_id,
)
from backend.app.services.sync_engine import (
    ParsedRecord,
    PullResult,
    SyncEngineError,
    dispatch_critical_event,
    pull_once,
    store_raw_payload,
    sync_channel,
    trigger_retry,
)

__all__ = [
    # astm
    "ASTM_DELIMITERS",
    "DEFAULT_DELIMITERS",
    "AstmParseError",
    "AstmRecord",
    "iter_records",
    "parse_payload",
    "parse_record",
    "split_fields",
    # hl7
    "Hl7ParseError",
    "Hl7Record",
    "iter_messages",
    "parse_message",
    "parse_segment",
    # state machine
    "CHANNEL_TRANSITIONS",
    "RUN_TRANSITIONS",
    "RUN_STATUS_CLASSES",
    "InvalidTransition",
    "can_transition",
    "get_status_badge",
    "reset_to_pending",
    "transition",
    # sync engine
    "ParsedRecord",
    "PullResult",
    "SyncEngineError",
    "dispatch_critical_event",
    "pull_once",
    "store_raw_payload",
    "sync_channel",
    "trigger_retry",
    # coverage
    "CoverageSummary",
    "ManufacturerBucket",
    "RECENTLY_SYNCED_WINDOW",
    "get_coverage",
    # critical engine
    "CriticalMatchResult",
    "assess_record",
    "match_critical",
    "rules_summary",
    # channel handshake
    "ASTM_ACK",
    "ASTM_ENQ",
    "ASTM_NAK",
    "DEFAULT_PROBE_BACKOFF_SECONDS",
    "HandshakeError",
    "HandshakeResult",
    "HandshakeStrategy",
    "MAX_PROBE_BACKOFF_SECONDS",
    "probe_channel",
    "probe_channel_by_id",
]