# Laboratory Instrument Data Sync System

> A lab engineer registers an instrument channel on the web → a background worker pulls on schedule and writes to the LIS primary DB → critical-value events are pushed to subscribed nurse stations / HIS. The "Instrument Sync Dashboard" lets you audit every sync run end to end.

Three capabilities — multi-source channel ingestion, sync-run state machine, and event-subscription push — are built natively around LIS instrument objects. The first version uses desensitized sample files as instrument stand-ins, so the full end-to-end workflow can run without a real instrument.

## Use Cases / Target Roles

| Role | When to use | What you get |
|------|-------------|--------------|
| Lab / Instrument Engineer | Register and connect a new LIS channel | Dashboard shows the channel moving from `pending` → `active`, with the first batch of results visible |
| Lab Technician / Critical-Value Liaison | An instrument reports a critical value that must reach the nurse station | The webhook is dispatched per subscription; the dashboard's "Delivery Log" shows status codes and retry counts |
| IT / Operations | A channel heartbeat times out or a sync fails and you need to troubleshoot | The "runs" list shows every run's stage, duration, items_in / items_out, last_error; one-click "retry" |
| IT / Troubleshooting | Reproduce the parsed output of a specific run | The "run detail" page shows the raw_payload preview plus a `replay-payload` CLI |
| Lab Director / Compliance | Review instrument coverage and recent sync activity | The dashboard's three tiles: in-use / abnormal / vendor breakdown, plus sync count over the last 24 hours |

> **Table discipline**: This table lists only role-language + business moment + auditable output. HL7 / ASTM / REST paths, status enums, webhook parameters, etc. all live in "Commands / API / Configuration".

## Capability Highlights

- **Multi-source channel ingestion**: Register an instrument channel (vendor + model + serial + protocol + endpoint), connecting via ASTM / HL7 ORU / HL7 ORM
- **Sync-run streaming**: Every sync is a SyncRun, with stage, duration, items_in / items_out, last_error — auditable line by line in the dashboard
- **Channel state machine**: pending → active → disconnected / error; illegal transitions are rejected to prevent mistakes
- **Critical-value event subscription**: Subscribe by event type (`critical_value` / `connected` / `disconnected` / `sync_failed`); HMAC-signed delivery + 1s/4s/16s exponential-backoff retry + dead-letter entries written to changelog
- **Dashboard three tiles**: in-use / abnormal / vendor breakdown + 24-hour sync count — instantly see which instruments are offline
- **CLI troubleshooting**: register channels, list runs, trigger retries, replay raw_payload, check coverage — direct command-line access for IT

## Quick Start

```bash
# 1. Install dependencies
python -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"

# 2. Copy configuration
cp .env.example .env

# 3. Initialize the database (SQLite stand-in for local runs)
python cli/lds.py coverage    # placeholder command; init-db is enabled in a later task

# 4. Start the backend (development mode)
uvicorn backend.app.main:app --reload --host 0.0.0.0 --port 8000

# 5. Start the frontend (development mode)
cd frontend && npm install && npm run dev

# 6. Verify (pytest + curl)
pytest -xvs backend/tests/                                 # backend unit + integration tests
curl -sS http://127.0.0.1:8000/                            # service root returns version
curl -sS http://127.0.0.1:8000/docs                        # OpenAPI docs
```

## Commands / API / Configuration

### CLI Subcommands (`cli/lds.py`, Typer)

| Subcommand | Purpose | Notes |
|------------|---------|-------|
| `register-channel` | Interactively register an instrument channel | Calls `POST /channels` |
| `list-runs` | List sync runs filtered by channel_id / status | Calls `GET /runs` |
| `retry` | Trigger a retry by run_id, returns the new run id | Calls `POST /runs/{id}/retry` |
| `replay-payload` | Re-parse raw_payload by run_id and write to the LIS stand-in table | Calls internal `sync_engine` |
| `coverage` | Print the dashboard's three tiles + vendor breakdown | Calls `GET /dashboard/coverage` |
| `version` | Print the version number | — |

### REST Routes (`/api/v1`, FastAPI)

Enabled in a later task; the full table is listed here so you can look things up after onboarding:

| Resource | Method | Path | Description |
|----------|--------|------|-------------|
| channels | POST / GET / GET(id) / PATCH / DELETE | `/channels` | Channel CRUD |
| channels | POST | `/channels/{id}/probe` | Trigger instrument handshake |
| channels | POST | `/channels/{id}/reset` | Force-reset any state to pending |
| runs | GET | `/runs` | List with pagination + filtering |
| runs | GET(id) | `/runs/{id}` | Single run detail |
| runs | POST | `/runs/{id}/retry` | Recreate a queued SyncRun |
| runs | GET | `/runs/{id}/payloads` | RawPayload preview for the run |
| subscriptions | POST / GET / GET(id) / DELETE | `/subscriptions` | Subscription CRUD |
| subscriptions | POST | `/subscriptions/{id}/test-push` | Push a fake event to verify connectivity |
| subscriptions | GET | `/subscriptions/{id}/deliveries` | Delivery log |
| dashboard | GET | `/dashboard/coverage` | Three tiles + vendor breakdown |
| dashboard | GET | `/healthz` | Liveness probe |
| dashboard | POST | `/dashboard/init-db` | Create tables + register event types at startup |
| critical-rules | POST / GET / PATCH / DELETE | `/critical-rules` | Critical-value rule CRUD |

### Configuration (`.env`)

```env
# Database (stand-in: SQLite; production: PostgreSQL)
DATABASE_URL=sqlite:///./data/lab-device-sync.db

# LIS primary DB (fill in for production; leave blank to use the stand-in table)
LIS_DATABASE_URL=

# Webhook dispatch
WEBHOOK_TIMEOUT=10
HMAC_HEADER=X-LDS-Signature

# Background sync worker
SYNC_DEFAULT_INTERVAL_SECONDS=300
PROBE_INTERVAL_SECONDS=300

# Backoff retry
WEBHOOK_RETRY_DELAYS=1,4,16
```

## Typical Scenarios

**Scenario 1: Add a Roche cobas c701 → automatic probe → first 30 ASTM records → dashboard shows active**

1. IT clicks "Add" on the "Channels" page and registers vendor=Roche, model=cobas c701, serial=`DEV-<EXAMPLE>`, protocol=ASTM, endpoint=stand-in file path
2. The system immediately runs a handshake; the channel moves from `pending` to `active`, and the first batch of 30 ASTM samples lands in the LIS stand-in table
3. The "Roche" tile on the dashboard gains one entry, and a new `success` run appears in the runs list

**Scenario 2: K+ critical value fires → push to nurse-station webhook → delivery log shows 200**

1. A run on some channel produces a critical record of `K+ = 6.8`
2. The webhook dispatcher POSTs to the nurse-station URL per subscription, with the HMAC-SHA256 signature header `X-LDS-Signature`
3. The nurse station returns 200; the delivery log records a success; on 5xx the dispatcher auto-retries with 1s/4s/16s backoff, and after three failures the event is written to the dead-letter changelog

**Scenario 3: Channel heartbeat times out → auto disconnected → backoff retry up to 1h**

1. The instrument engineer runs `probe`, the channel fails to connect → the state machine advances to `error`, and `probe_backoff_seconds` doubles to 120s
2. After three consecutive failures `probe_backoff_seconds` is capped at 3600s, so the next APScheduler probe runs in 1 hour
3. IT can see `last_error` in the "runs" list and click `retry` to recreate a run for a forced retry

## Output Samples

> Full screenshots and page mocks live in [`docs/screenshots/dashboard.md`](docs/screenshots/dashboard.md) and [`docs/screenshots/runs.md`](docs/screenshots/runs.md).

### Dashboard Three Tiles (desensitized)

```
In-use channels: 3   |   Abnormal channels: 1   |   Last 24h syncs: 8
─────────────────────────────────────────────────
By vendor:
  Roche              1   active
  Abbott             1   active
  Siemens            1   active
  Beckman            1   error   ⚠  Last sync: 2h ago
```

### Runs List (desensitized excerpt)

| id | channel | status | started_at | items_in | items_out | duration_ms | last_error |
|----|---------|--------|------------|----------|-----------|-------------|------------|
| 12 | 1 (Roche) | success | 2026-08-28T01:30:00Z | 30 | 28 | 1240 | — |
| 11 | 4 (Beckman) | failed | 2026-08-28T01:25:00Z | 0 | 0 | 8023 | connection timeout |

### Run Detail raw_payload Preview (truncated)

```
H|\^&|||ASTM-Host^1.0.0
P|1||<EXAMPLE_PATIENT>|||U
O|1|<EXAMPLE_SPECIMEN>^^||^^^GLU^|||||||F
R|1|^^^GLU^|7.2|mmol/L||N|||20260828010000
R|2|^^^K^+|6.8|mmol/L||H|||20260828010000   ← critical
```

### Webhook Signature Example

```
POST /webhook/nurse-station HTTP/1.1
X-LDS-Signature: hmac-sha256=4f8b...e7
Content-Type: application/json

{
  "event_type": "device.critical_value",
  "channel_id": 1,
  "specimen_id": "<EXAMPLE_SPECIMEN>",
  "test_code": "K+",
  "value": 6.8,
  "unit": "mmol/L",
  "severity": "critical",
  "occurred_at": "2026-08-28T01:30:00Z"
}
```

## Architecture & Data Flow

```mermaid
flowchart LR
    A[Instrument Channel<br/>DeviceChannel] --> B[APScheduler worker<br/>sync_channel periodic pull]
    B --> C[Sync Engine<br/>sync_engine.sync_channel]
    C --> D{Protocol Dispatch<br/>protocol}
    D -->|ASTM / HL7 parser| E[Parse → ParsedRecord]
    E --> F[lis_test_result<br/>stand-in table write]
    E --> G{Critical-Value Match<br/>critical_engine}
    G -->|hit| H[webhook dispatcher<br/>+ HMAC + 1s·4s·16s backoff]
    H --> I[Nurse station / HIS<br/>EventSubscription]
    H -.dead letter.-> J[ChannelEvent<br/>append-only changelog]
    C --> K[SyncRun<br/>4-state state machine]
    K --> L[Dashboard<br/>runs · coverage]
    M[Manual / probe / retry] --> C
    N[channel_handshake<br/>probe] -.backoff capped at 3600s.-> A
```

The full LIS primary-DB production integration spec is in `docs/integration.md` (HL7 ORM/ORU outbound + ASTM E1394 inbound field tables).

## Security & Compliance Boundaries

- **No diagnosis or treatment recommendations**: This system only provides the instrument → LIS data channel and critical-value event push; it does not replace clinical judgment
- **Human review**: All critical-value events are pushed via subscription; final sign-off and handling are completed by clinical staff at the nurse station / HIS side
- **Desensitized sample placeholders**: All sample files use explicit placeholders like `<EXAMPLE_PATIENT>` / `<EXAMPLE_LOT>` / `<EXAMPLE_SPECIMEN>` and contain **no** real patient or batch data
- **HMAC signature + backoff + dead letter**: Webhook pushes default to signed headers + backoff retry + dead-letter changelog, preventing message loss
- **Stand-in and production integration are separated**: The stand-in SQLite is for development only; production LIS primary-DB integration follows the field tables and switch-over steps in `docs/integration.md`

## Project Structure

```
lab-device-sync/
├── README.md                # This file (product description)
├── README_EN.md             # English version (generated in Phase 5)
├── qrcode.jpg               # WeChat QR code
├── LICENSE                  # MIT
├── pyproject.toml           # Python dependencies and script entry points
├── .env.example             # Configuration sample
├── .gitignore
├── backend/
│   ├── app/
│   │   ├── __init__.py
│   │   ├── main.py          # FastAPI entry + lifespan auto-table-creation + route mounting
│   │   ├── database.py      # SQLAlchemy engine/session + PRAGMA foreign_keys
│   │   ├── models/          # 7 ORM tables (DeviceChannel / SyncRun / EventSubscription
│   │   │                   #  RawPayload / ChannelEvent / CriticalRule / LisTestResult)
│   │   ├── services/        # state machine / ASTM parser / HL7 parser / sync engine / coverage
│   │   │                   #  webhook_dispatcher / critical_engine / channel_handshake
│   │   ├── schemas/         # Pydantic v2 request/response (channel / run / subscription /
│   │   │                   #  critical_rule / dashboard / common)
│   │   ├── repositories/    # 7 repository classes (CRUD abstraction, one per table)
│   │   ├── api/             # REST routes (channels / runs / subscriptions /
│   │   │                   #  dashboard / critical_rules)
│   │   └── workers/         # APScheduler background workers (cron-based pull + probe)
│   ├── scripts/
│   │   └── gen_samples.py   # 30 ASTM + 20 HL7 ORU desensitized sample generator
│   ├── tests/               # 22 pytest files: models / parsers / state_machine /
│   │                       #  sync_engine / coverage / webhook_dispatcher / schemas /
│   │                       #  repositories / api.* / cli / integration_e2e /
│   │                       #  contract_astm / contract_hl7 / golden_state_machine /
│   │                       #  scheduler / channel_handshake / critical_engine / samples
│   └── tests/snapshots/     # ASTM / HL7 field snapshots (contract tests)
├── cli/
│   ├── __init__.py
│   └── lds.py               # Typer CLI: channels register / runs list·retry·replay-payload
│                           #  / dashboard coverage·rules
├── frontend/                # Vite + React 18 + TypeScript + Tailwind + TanStack Router
│   ├── index.html
│   ├── package.json + vite.config.ts + tailwind.config.ts
│   ├── src/
│   │   ├── main.tsx
│   │   ├── lib/
│   │   │   ├── api/index.ts # channelsApi / runsApi / dashboardApi
│   │   │   │               #  subscriptionsApi / criticalRulesApi
│   │   │   └── utils.ts     # cn class-name merge
│   │   ├── components/
│   │   │   ├── ui/          # Button / Card / Table
│   │   │   ├── StatusBadge.tsx          # Four-state badge (active/error/disconnected/pending)
│   │   │   ├── ChannelForm.tsx          # Channel add/edit
│   │   │   └── SubscriptionForm.tsx     # Subscription add
│   │   └── routes/
│   │       ├── index.tsx               # Home (elevator pitch + jump to dashboard)
│   │       └── _authenticated/
│   │           ├── dashboard/index.tsx  # Three tiles
│   │           ├── channels/index.tsx   # Channel list + form + probe/reset/delete
│   │           ├── runs/index.tsx       # Run list + retry button
│   │           ├── runs/$runId/index.tsx # Run detail + raw_payload preview
│   │           └── subscriptions/index.tsx # Subscription list + test push
│   └── dist/                # Build output (removed during Phase 7 cleanup)
├── data/
│   └── samples/             # Desensitized samples (placeholders <EXAMPLE_PATIENT/LOT/SPECIMEN>)
│       ├── astm/            # 30 ASTM E1394 samples
│       └── hl7/             # 20 HL7 v2 ORU samples
└── docs/
    ├── screenshots/         # Screenshot notes (README entry point)
    └── integration.md       # LIS primary-DB production integration spec (HL7 ORM/ORU + ASTM E1394 field tables)
```

> **Counts**: 8 tables / 9 services / 7 repositories / 5 REST routers / 5 frontend pages / 22 pytest files / 50 desensitized samples



## License

MIT

---

## Follow Us

Scan the QR code to follow our official account for updates and community access:

![Follow Us](qrcode.jpg)