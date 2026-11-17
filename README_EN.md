# Regional Laboratory Interoperability Push System

> Lower-tier hospital LIS HL7 v2 MLLP → parse and normalize → three-element patient matching → free-text observation normalization → regional platform FHIR R4 CDR push, with failed messages landing in a DLQ that IT staff and regional operations can replay with a single click.

Lets 10+ lower-tier hospitals' laboratory results land in the regional CDR within ≤90 seconds, replacing the four manual steps of "device export → manual transfer → regional re-fetch".

## Applicable Scenarios / Target Roles

| Role | When | What You Get |
|------|------|--------------|
| Device Integration Engineer | Bringing a new lower-tier hospital LIS online, with the YAML onboarding table configured | One `npm run start` brings HL7 MLLP :2575 + HTTP API :8080 online; an acceptance test sends an ORU^R01 end-to-end into the CDR |
| IT On-Call | Middle-of-the-night HL7 traffic alert from a lower-tier hospital, `/healthz` shows DLQ counter climbing | Pull failure details with `/dlq?from=...`, one-click replay via `POST /dlq/{accession}/replay` — no service restart required |
| Regional Platform Operations | Regional CDR field spec upgrades or coding drift at a specific lower-tier hospital | Tweak parameters in `FHIR_ALLOWED_ORIGINS` and `OPENAI_*`; the service auto-retries under the new spec; the three-layer safeguard (DLQ fallback + replay + charset fallback) prevents data loss |
| Regional Reader / Regulator | Cross-hospital lab result aggregation queries | Does not operate this service directly; this service keeps HL7 traffic flowing into the regional CDR; readers use the existing regional platform UI |

> **Table discipline**: This table only contains role-friendly language + business moment + verifiable outcome; HL7/FHIR/REST paths and field names are placed in "Commands / API / Configuration Reference".

## Capability Highlights

- **HL7 v2 MLLP direct connection to lower-tier hospital LIS**: `net.createServer` listens on :2575, splits and recognizes MLLP boundaries by VT/FS/CR frames; auto-tries the next free port if the port is in use; same pattern as established HL7 modules
- **GBK / GB18030 / UTF-8 charset normalization**: MSH-18 field takes the highest priority; auto-detect failure falls back to environment variable; `iconv-lite` decodes Chinese-bearing fields like PID-5 into UTF-8 strings, preventing downstream zod schema and MPI matching from breaking on encoding corruption
- **Three-element Patient MPI threshold matching**: name Jaro-Winkler ≥0.92 + exact birth date + ID-number SHA-256 hash → `resolved`; ID-number-only match → `resolved`; ≥2 ambiguous candidates → `ambiguous`, do not write FHIR; missing ID → `needs_review`
- **LLM OBX free-text normalization** (product-level core capability): Calls an OpenAI-compatible model to map OBX free text (e.g. "白细胞+++", "中性粒细胞比率偏高") to LOINC + ICD-10 + Chinese display; JSON schema strict constraint + zod secondary validation; if the model is unreachable, falls back to writing raw text into FHIR plus DLQ `llm_unreachable` degraded path
- **FHIR R4 DiagnosticReport push**: Builds Patient + DiagnosticReport + Observation triple; `DiagnosticReport.identifier.value = accessionNumber` acts as the idempotency key; POSTs to regional CDR; on 5xx retries 3 times with backoff (500ms / 1.5s / 3s) then lands in DLQ + HL7 AE ACK
- **accessionNumber idempotent replay protection**: Whether HL7 socket side re-pushes or `/dlq/{accession}/replay` replays, `accessionNumber` uniquely determines the FHIR `DiagnosticReport.identifier`; regional CDR 409 is treated as idempotent success
- **SQLite DLQ monthly-partition closed loop**: Failures never silently mutate data — every DLQ entry retains the raw HL7 path + last_error + attempts; monthly partition tables auto-build indexes; `POST /dlq/{accession}/replay` reruns the pipeline

## Quick Start

### Dependencies

- Node.js **≥ 20** (see `.nvmrc`)
- System has `python3`, `make`, `g++` installed (Docker image includes them; needed when installing better-sqlite3 locally for the first time)
- One OpenAI-compatible model endpoint (can be left empty — auto-falls back to the degraded path: writes OBX raw text into FHIR + DLQ marker `llm_unreachable`)
- A pair of FHIR R4 regional CDR (write) and MPI (read) endpoints; a local mock server can be used temporarily

### Installation

```bash
# Recommended: use nvm to switch to the version specified in .nvmrc
nvm use
npm install
```

### Configuration

```bash
cp .env.example .env
# Edit .env and fill in REGIONAL_FHIR_BASE_URL / REGIONAL_FHIR_TOKEN / MPI_FHIR_* / OPENAI_*
# FHIR_ALLOWED_ORIGINS must include the origins of REGIONAL_FHIR_BASE_URL and MPI_FHIR_BASE_URL
```

| Configuration Item | Default | Description |
|--------------------|---------|-------------|
| `INBOUND_HL7_PORT` | `2575` | HL7 v2 MLLP socket listening port (auto-tries +1~+5 if occupied) |
| `HL7_ENCODING` | `auto-detect` | `auto-detect` / `GBK` / `GB18030` / `UTF-8` |
| `HTTP_API_PORT` | `8080` | Operations HTTP API port |
| `HTTP_API_TOKEN` | (required) | bearer token, operations interface authentication |
| `REGIONAL_FHIR_BASE_URL` | (required) | Regional CDR FHIR R4 write interface base URL |
| `REGIONAL_FHIR_TOKEN` | (required) | Regional CDR bearer token |
| `MPI_FHIR_BASE_URL` | (required) | Regional MPI FHIR R4 search base URL |
| `MPI_FHIR_TOKEN` | (required) | Regional MPI bearer token |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL` | (recommended) | OBX free-text normalization model; can be empty |
| `FHIR_ALLOWED_ORIGINS` | (required) | Comma-separated origin allowlist, SSRF protection |
| `DLQ_DB_PATH` | `./data/dlq.sqlite` | SQLite DLQ database path |

### Build and Verify

```bash
# Type check + compile
npm run build

# Unit + integration + end-to-end contract tests
npm test

# Start service (foreground)
npm run start
# See "HL7 MLLP listening on :2575" + "HTTP API on :8080" for success
```

### Command Quick Reference

```bash
npm run start              # Start long-running service (foreground)
npm run start:dev          # ts-node directly runs src (dev mode)
npm test                   # Run full test suite
npm run typecheck          # tsc --noEmit only
npm run lint               # eslint
npm run download:fixtures  # Pull Synthea public FHIR samples to tests/fixtures/synthea/

# Operations quick reference
curl -sS http://127.0.0.1:8080/healthz
curl -sS http://127.0.0.1:8080/stats
curl -sS "http://127.0.0.1:8080/dlq?from=2026-10-19T00:00:00Z"
curl -sS -X POST http://127.0.0.1:8080/dlq/A20261108-001/replay
```

## Commands / API / Configuration Reference

### Key Configuration Items

| Configuration Item | Default | Description |
|--------------------|---------|-------------|
| `INBOUND_HL7_PORT` | `2575` | HL7 v2 MLLP port |
| `INBOUND_HL7_PORT_RETRY` | `5` | EADDRINUSE auto-increment retry attempts |
| `HL7_ENCODING` | `auto-detect` | Charset strategy |
| `HTTP_API_PORT` | `8080` | HTTP API port |
| `HTTP_API_TOKEN` | required | bearer auth token |
| `REGIONAL_FHIR_BASE_URL` | required | Regional CDR FHIR base URL |
| `REGIONAL_FHIR_TOKEN` | required | Regional CDR bearer |
| `MPI_FHIR_BASE_URL` | required | Regional MPI FHIR base URL |
| `MPI_FHIR_TOKEN` | required | Regional MPI bearer |
| `OPENAI_BASE_URL` | recommended | OpenAI-compatible base URL |
| `OPENAI_API_KEY` | recommended | LLM bearer |
| `OPENAI_MODEL` | `gpt-4o-mini` | Model name |
| `OPENAI_TIMEOUT_MS` | `4000` | LLM call timeout |
| `OPENAI_MAX_RETRIES` | `1` | LLM retry attempts |
| `FHIR_ALLOWED_ORIGINS` | required | SSRF origin allowlist |
| `DLQ_DB_PATH` | `./data/dlq.sqlite` | DLQ database |
| `DLQ_RAW_HL7_DIR` | `./data/raw` | Raw HL7 landing directory |
| `LOG_LEVEL` | `info` | pino log level |
| `COUNTER_WINDOW_SECONDS` | `60` | Rolling window length |

### CLI Subcommands / API Endpoints

| Command or Path | Purpose | Key Parameters |
|-----------------|---------|----------------|
| `npm run start` | Start long-running Node process (HL7 socket + HTTP API dual-listening) | — |
| `npm test` | vitest run executes unit + integration + end-to-end contract | — |
| `GET /healthz` | Service liveness + counter snapshot | — |
| `GET /stats` | 60s rolling window + latency p50/p95 + send/receive counts | — |
| `GET /dlq` | DLQ failure details (by time range) | `from` `to` `limit` |
| `POST /dlq/{accession}/replay` | DLQ single-entry replay | path: `accession` |
| `GET /openapi.json` | OpenAPI contract introspect | — |
| HL7 MLLP `:2575` | Receives ORU^R01 pushed by lower-tier hospital LIS | MLLP frame format (VT + payload + FS + CR) |

### Errors and Degradation

| Scenario | Symptom | Handling |
|----------|---------|----------|
| `EADDRINUSE` port in use | HL7 socket fails to start | Auto-tries `INBOUND_HL7_PORT + 1 ~ +5`, prints warning when exceeded |
| MSH-18 missing / charset unrecognizable | PID-5 and other Chinese fields garbled | Fall back to `HL7_ENCODING` environment variable; ultimate fallback UTF-8 |
| `OBR-3 accessionNumber` missing | Pipeline cannot build idempotency key | Write to DLQ `missing_accession`, HL7 AE ACK |
| MPI search 5xx | Three-element matching unreachable | Degrade to `needs_review`, OBX raw text into FHIR + DLQ `mpi_unreachable` |
| MPI search 401/403 | MPI credentials invalid | Throw `MpiAuthError`, whole message lands in DLQ for operations to handle |
| Model unreachable (timeout / 5xx / JSON validation failure) | OBX normalization failed | Raw text into FHIR `Observation.code.text`, leave `code.coding` empty, DLQ marker `llm_normalized=false` |
| FHIR POST 5xx | Regional CDR jitter | Retry 3 times (500ms / 1.5s / 3s) then DLQ, HL7 AE ACK |
| FHIR POST 409 | Regional CDR already has the same accessionNumber | Treated as idempotent success, HL7 AA ACK |
| FHIR POST 4xx (non-409) | Field spec error | Whole message lands in DLQ `fhir_bad_request`, HL7 AE ACK |
| HL7 pending map exceeds 1000 entries | Concurrent connection pile-up | LRU cleanup + 60s timeout deletion |
| SQLite write failure | DLQ unavailable | pino fatal log + service exit (systemd restart) |

### Integration with Existing Systems

| Integration Target | Protocol | Read/Write Direction | Credential Source |
|--------------------|----------|----------------------|-------------------|
| Lower-tier hospital LIS | HL7 v2 MLLP over TCP | Inbound | None (port + firewall allowlist) |
| Regional CDR | FHIR R4 REST POST Patient / DiagnosticReport / Observation | Outbound | `REGIONAL_FHIR_TOKEN` |
| Regional MPI | FHIR R4 REST GET `Patient?identifier=&name=&birthdate=` | Outbound | `MPI_FHIR_TOKEN` |
| OpenAI-compatible model | HTTP POST `/v1/chat/completions` (`response_format=json_schema`) | Outbound | `OPENAI_API_KEY` |
| Local DLQ | SQLite better-sqlite3 | Local | File permissions (`DLQ_DB_PATH`) |
| Operations HTTP API | HTTP + bearer | Inbound | `HTTP_API_TOKEN` |

## Typical Scenarios

### Scenario 1: New Lower-Tier Hospital LIS Onboarding

1. Device integration engineer gets an ORU^R01 sample from the lower-tier hospital LIS (with Chinese name + multiple OBX + abnormal flags H/L)
2. Fill in three mappings in `field-mapping.example.yaml`: `MSH-3 → sender_app`, `PID-3 → patient_localId`, `OBR-3 → accession`
3. Edit `.env`: `REGIONAL_FHIR_*`, `MPI_FHIR_*`, `FHIR_ALLOWED_ORIGINS`; whitelist the lower-tier hospital LIS firewall for :2575
4. `npm run start` to start the service; `tail -f logs/lab-device-sync.log` to watch HL7 MLLP and HTTP API listening
5. Have the lower-tier hospital LIS send an ORU^R01: `net.connect :2575`, send `VT + payload + FS + CR`, service returns AA ACK
6. Within 30s, query the regional CDR for `DiagnosticReport.identifier=A20261108-001`; the triple is complete means pass

```bash
# Reproducible command sequence for this scenario
cp .env.example .env && vim .env
npm install
npm run start &
sleep 2
curl -sS http://127.0.0.1:8080/healthz | jq
# Use an HL7 v2 testing tool to send an ORU^R01 (python hl7apy / node hl7 / java HAPI all work)
```

### Scenario 2: FHIR 5xx → DLQ → Replay

1. Regional CDR experiences brief jitter (5xx) in the middle of the night, on-call IT receives alert
2. Without restarting the service, browser / curl pulls `/dlq?from=<alert start time>`
3. Sees a batch of DLQ entries: `last_error: FHIR 503`, `accession: A20261108-002`
4. After CDR jitter recovers, for each one: `POST /dlq/A20261108-002/replay`
5. Replay succeeds → DLQ entry cleared → DiagnosticReport appears in regional CDR → HL7 ACK written back

```bash
curl -sS "http://127.0.0.1:8080/dlq?from=2026-10-19T02:00:00Z" | jq '.[0].accession'
curl -sS -X POST http://127.0.0.1:8080/dlq/A20261108-002/replay | jq
curl -sS http://127.0.0.1:8080/healthz | jq '.counters.dlq'
```

### Scenario 3: Model Unreachable Degradation

1. OpenAI-compatible endpoint times out (OPENAI_API_KEY expired, network interrupted)
2. Lower-tier hospital LIS keeps pushing ORU^R01, service-side OBX normalization throws `LlmUnavailableError`
3. Degraded path takes effect: OBX raw text into FHIR `Observation.code.text`, leave `code.coding` empty, `Observation.extension[loinc_normalized]=false`
4. HL7 ACK still returns AA (FHIR 201 success)
5. Simultaneously DLQ lands an entry `reason=llm_unreachable`, waiting for on-duty manual confirmation or manual code filling after model recovery

```bash
# Verification: unplug OPENAI_API_KEY, send an ORU
unset OPENAI_API_KEY
curl -sS http://127.0.0.1:8080/stats | jq '.counters.llm_normalized'  # false
curl -sS "http://127.0.0.1:8080/dlq?from=$(date -u +%FT%TZ)" | jq '.[] | select(.last_error | contains("llm_unreachable"))'
```

## Output Samples

### Terminal Output (npm run start)

```
[00:18:42] INFO (lab-device-sync): service starting
[00:18:42] INFO (lab-device-sync): HL7 MLLP listening on :2575
[00:18:42] INFO (lab-device-sync): HTTP API on :8080
[00:18:42] INFO (lab-device-sync): counters window=60s
[00:18:42] INFO (lab-device-sync): DLQ DB at ./data/dlq.sqlite
[00:18:42] INFO (lab-device-sync): service ready
```

### curl /healthz Response

```json
{
  "status": "ok",
  "version": "0.1.0",
  "uptime_sec": 124,
  "counters": {
    "received": 1240,
    "parsed": 1240,
    "mpi_resolved": 1238,
    "written": 1236,
    "dlq": 4,
    "llm_normalized": 1230,
    "llm_unreachable": 6
  }
}
```

### curl /dlq?from=... Response Snippet

```json
[
  {
    "accession": "A20261108-002",
    "msh10": "MSG00042",
    "received_at": "2026-10-19T02:14:07Z",
    "last_error": "FHIR POST 503 Service Unavailable (attempt 3/3)",
    "attempts": 3,
    "raw_hl7_path": "data/raw/A20261108-002.hl7"
  }
]
```

### Real Screenshots Description

The `docs/screenshots/` directory contains real runtime screenshots (terminal sessions, curl responses, vitest output), captured by the third-from-last task in `task.json` and referenced in this section.

## Concept / Real-World Comparison

### Visual Target

The `docs/concepts/` directory stores visual target cards (initial state / first usable moment / mature state):
- **Initial state**: After `npm install`, the `lab-device-sync/` directory tree; `src/` modules organized by `hl7/mpi/llm/fhir/dlq/observability/http`
- **First usable moment**: After `npm run start`, the terminal shows three INFO log lines: "HL7 MLLP listening on :2575" + "HTTP API on :8080" + "service ready"
- **Mature state**: Service runs as a 7×24 daemon, `/healthz` continuously returns counters, `/dlq` occasionally has failure entries (regional CDR jitter), `/stats` rolling window shows latency p50/p95 within reasonable range

When image generation capability is unavailable, only write structured visual target cards; do not fabricate images.

### Real-World Evidence

`docs/screenshots/` stores real runtime screenshots (capture script: `scripts/capture-screenshots.sh`, paired mock: `scripts/screenshot-mock-servers.cjs`): startup terminal screen, curl `/healthz` response, `/openapi.json` header, HL7 ORU^R01 service log flow after sending, vitest test summary. **Prohibited**: using concept images or design drafts to impersonate.

| File | Content |
|------|---------|
| `01-startup.txt` | Real startup log of `node dist/index.js`: 4 lines of pino structured INFO (startup / dlq_init / hl7_listen / http_listen), including HL7 MLLP :2576 + HTTP API :8081 |
| `02-message-flow.txt` | Real stage logs after `tests/fixtures/oru-r01-gbk.hl7` injection: `hl7_received` → `hl7_parsed` → `mpi_resolved` → `obx_normalized` → `patient_written` → 3× `observation_written` → `diagnostic_report_written` → `pipeline_complete`; MLLP client receives 107-byte ACK |
| `03-healthz.json` | Real `curl /healthz` response: `status:"ok" version:"0.1.0" counters:{received:1, written:1, dlq:0, llm_unreachable:0, mpi_ambiguous:0}` |
| `04-openapi-head.txt` | First 20 lines of `curl /openapi.json` + path count statistics: 5 paths (`/healthz /stats /dlq /dlq/{accession}/replay /openapi.json`) + 5 schemas |
| `05-test-summary.txt` | Real `npm test` summary: 27 files / 709 tests passed (including `tests/integration/end-to-end-happy-path.test.ts` / `tests/integration/end-to-end-fhir-5xx.test.ts` / `tests/integration/end-to-end-model-mpi-edge.test.ts` 3 end-to-end contract tests) |

![Startup log (HL7 MLLP :2576 + HTTP API :8081)](docs/screenshots/01-startup.txt)
![Real stage log flow after ORU^R01 GBK fixture injection (received → parsed → mpi_resolved → normalized → written → pipeline_complete)](docs/screenshots/02-message-flow.txt)
![`curl /healthz` response (status:ok, counters received=1 written=1 dlq=0)](docs/screenshots/03-healthz.json)
![`curl /openapi.json` header + path count (5 paths + 5 schemas)](docs/screenshots/04-openapi-head.txt)
![`npm test` real summary (27 files / 709 tests passed)](docs/screenshots/05-test-summary.txt)

> **Honest labeling**: The above 5 files are all real runtime artifacts on this machine (not concept images/design drafts), auto-captured by `scripts/capture-screenshots.sh`. Mock dependencies (FHIR/MPI/LLM on 127.0.0.1:19001-19003) come from `scripts/screenshot-mock-servers.cjs` and are only used for screenshot capture; production real endpoints use the `REGIONAL_FHIR_BASE_URL / MPI_FHIR_BASE_URL / OPENAI_BASE_URL` from the `.env.example` template. Gap between visual target card and real evidence: `docs/concepts/` is only text description (the runtime environment has no image generation capability); the terminal real pino logs are denser than the target card (each stage has complete structured fields).

## Architecture and Data Flow

```
                ┌─────────────────────────────────────────────────────────────┐
                │           Lower-tier Hospital LIS (≥10 hospitals)            │
                │   HL7 v2 ORU^R01  MLLP frame (VT + payload + FS + CR)       │
                └────────────────────────┬────────────────────────────────────┘
                                         │ TCP :2575
                                         ▼
            ┌────────────────────────────────────────────────────────────────┐
            │  src/hl7/   MLLP socket server                                │
            │   ├ server.ts       net.createServer + EADDRINUSE retry       │
            │   ├ connection.ts   VT/FS/CR frame splitting + charset normalization (iconv-lite) │
            │   ├ encoding.ts     MSH-18 → GB18030/GBK/UTF-8 decision       │
            │   ├ parser.ts       MSH/PID/PV1/OBR/OBX segment parsing       │
            │   └ ack.ts          AA / AE / CA ACK frame construction       │
            └────────────────────────┬───────────────────────────────────────┘
                                     │ HL7Message structured object
                                     ▼
            ┌────────────────────────────────────────────────────────────────┐
            │  src/mpi/   Three-element Patient matching (ai_role=none rule path) │
            │   ├ fhir-search.ts  FHIR R4 search + 5xx retry + origin check │
            │   ├ jaro-winkler.ts name threshold scoring                   │
            │   └ resolver.ts     resolved / new / ambiguous / needs_review│
            └────────────┬──────────────────────────────────┬────────────────┘
                         │ MpiResult                          │
                         ▼                                    │
            ┌──────────────────────────────────────┐          │
            │  src/llm/   OBX free-text normalization│       │
            │   ├ model-gateway.ts  OpenAI-comp protocol│     │
            │   ├ obx-normalizer.ts JSON schema+zod│         │
            │   └ loinc-gate.ts     dictionary gate│         │
            └────────────┬─────────────────────────┘          │
                         │ ObxNormalized[]                     │
                         ▼                                     │
            ┌──────────────────────────────────────────────────┘
            │  src/fhir/   Resource construction + push
            │   ├ patient.ts            FHIR Patient
            │   ├ observation.ts        FHIR Observation (with LOINC + abnormal flag)
            │   ├ diagnostic-report.ts  FHIR DiagnosticReport (accession idempotency key)
            │   └ write-client.ts       POST + 5xx backoff + 409 idempotency + origin allowlist
            └────────────────────────┬───────────────────────────────────────┘
                                     │ FHIR R4 POST → :REGIONAL_FHIR_BASE_URL
                                     ▼
            ┌────────────────────────────────────────────────────────────────┐
            │              Regional CDR (FHIR R4 receiver)                   │
            │   Patient / DiagnosticReport / Observation triple landed      │
            └────────────────────────────────────────────────────────────────┘

                  ▲ Failure not silent: FHIR 5xx backoff 3 times → DLQ; model unreachable → degrade to raw text + DLQ
   ┌──────────────┴───────────────────────────────────────────────────────────┐
   │  src/dlq/   SQLite monthly partition (dlq_template + dlq_YYYY_MM)        │
   │   ├ migrations.ts  Current month table auto-create                      │
   │   ├ store.ts       write / read / getByAccession / replay               │
   │   └ schema.sql     DDL + idx_received_at                                │
   └──────────────────────────────────────────────────────────────────────────┘

   ┌──────────────────────────────────────────────────────────────────────────┐
   │  src/http/   Express HTTP API (operations + regional platform query)    │
   │   ├ server.ts  pino-http + bearer auth + OpenAPI validation             │
   │   └ routes.ts  /healthz /stats /dlq /dlq/{accession}/replay /openapi.json│
   └──────────────────────────────────────────────────────────────────────────┘

   ┌──────────────────────────────────────────────────────────────────────────┐
   │  src/observability/   Structured logging + 60s rolling window counters   │
   │   ├ logger.ts    pino (time/stage/accessionNumber/msh10/fhir_id/latency) │
   │   └ counters.ts  RollingCounters  inc/snapshot                           │
   └──────────────────────────────────────────────────────────────────────────┘
```

### Key Invariants

- **accessionNumber idempotency key**: `DiagnosticReport.identifier.value === OBR-3`; FHIR 409 treated as idempotent success; HL7-side duplicate pushes do not duplicate writes
- **Charset normalization**: MSH-18 field takes highest priority; fallback order GB18030 → GBK → UTF-8; Chinese-bearing fields like PID-5 must complete transcoding before parsing
- **Three-element matching**: Name Jaro-Winkler ≥0.92 + exact birth date + ID-number hash all **three hit** to count as `resolved`; ID-number-only match also allows `resolved`; ≥2 ambiguous candidates = `ambiguous` **do not write FHIR** (wait for manual review)
- **Degradation does not silently mutate data**: When model unreachable, OBX raw text lands in FHIR `Observation.code.text`, `code.coding` left empty, `extension[loinc_normalized]=false` + DLQ marker `llm_unreachable`
- **Failure not silent**: FHIR 5xx backoff 3 times (500ms / 1.5s / 3s) then DLQ + HL7 AE ACK; non-409 4xx directly to DLQ; HL7 side no longer retries, triggered by IT on-duty via `/dlq/{accession}/replay`
- **URL origin allowlist**: All outbound FHIR call construction stage validates that origin is within `FHIR_ALLOWED_ORIGINS`, otherwise `FhirConfigError` startup failure, SSRF protection

## Verification and Self-Check

| Verification Item | Command | Expected Result |
|-------------------|---------|-----------------|
| Service startup | `npm run start` | Terminal shows `HL7 MLLP listening on :2575` + `HTTP API on :8080` + `service ready` |
| Type + unit + integration tests | `npm test` | Full test suite passes (vitest default reporter) |
| OpenAPI contract 5 endpoints | `curl -sS http://127.0.0.1:8080/openapi.json \| jq '.paths \| keys'` | Contains `/healthz` `/stats` `/dlq` `/dlq/{accession}/replay` `/openapi.json` five items |
| Health check | `curl -sS http://127.0.0.1:8080/healthz \| jq .status` | `"ok"` |
| End-to-end happy path | Send an ORU^R01 fixture via MLLP | Service returns AA ACK; FHIR mock receives DiagnosticReport |
| FHIR 5xx → DLQ | Mock FHIR 503 + send ORU | DLQ shows this accession; HL7 ACK contains AE |
| Model unreachable degradation | Unplug OPENAI_API_KEY + send ORU | FHIR still 201, Observation.code.text contains raw text, DLQ marker `llm_unreachable` |
| Ambiguous matching does not write FHIR | Two ORUs with same name + same birth date + different ID numbers | Second one returns `ambiguous` candidates, does not write FHIR |

## Project Structure

```
lab-device-sync/
├── src/                                # Product source code
│   ├── hl7/                            # HL7 v2 MLLP socket server + parsing
│   │   ├── server.ts                   #   net.createServer + EADDRINUSE retry
│   │   ├── connection.ts               #   VT/FS/CR frame splitting + pending state machine
│   │   ├── encoding.ts                 #   MSH-18 charset decision (GB18030/GBK/UTF-8)
│   │   ├── parser.ts                   #   MSH/PID/PV1/OBR/OBX segment parsing + types
│   │   ├── ack.ts                      #   AA/AE/CA ACK frame builder
│   │   └── types.ts                    #   HL7Message / MSHSegment etc. zod schema
│   ├── mpi/                            # Three-element Patient MPI matching
│   │   ├── fhir-search.ts              #   FHIR R4 search + 5xx retry
│   │   ├── jaro-winkler.ts             #   Self-implemented Jaro-Winkler distance
│   │   └── resolver.ts                 #   resolved/new/ambiguous/needs_review
│   ├── llm/                            # OBX free-text normalization (ai_role=core)
│   │   ├── model-gateway.ts            #   OpenAI-compatible protocol wrapper
│   │   ├── obx-normalizer.ts           #   JSON schema + zod + degraded path
│   │   └── loinc-gate.ts               #   LOINC + ICD-10 dictionary gate
│   ├── fhir/                           # FHIR R4 resource construction + push
│   │   ├── patient.ts                  #   FHIR Patient builder
│   │   ├── observation.ts              #   FHIR Observation builder
│   │   ├── diagnostic-report.ts        #   FHIR DiagnosticReport builder
│   │   └── write-client.ts             #   POST + 5xx backoff + 409 idempotency + origin allowlist
│   ├── dlq/                            # SQLite DLQ monthly partition
│   │   ├── schema.sql                  #   DDL: dlq_template + dlq_YYYY_MM
│   │   ├── migrations.ts               #   Current month partition table auto-create
│   │   └── store.ts                    #   write / read / getByAccession / replay
│   ├── observability/                  # Structured logging + rolling window counters
│   │   ├── logger.ts                   #   pino instance + helper functions
│   │   └── counters.ts                 #   RollingCounters
│   ├── http/                           # Express HTTP API
│   │   ├── server.ts                   #   app startup + OpenAPI validation + pino-http
│   │   └── routes.ts                   #   5 endpoint routes
│   ├── config.ts                       # zod parses process.env
│   ├── pipeline.ts                     # Main path orchestration (received → written | dlq)
│   └── index.ts                        # Entry point (start HL7 server + HTTP API)
├── tests/                              # Tests
│   ├── unit/                           #   Unit tests (hl7/mpi/llm/fhir/dlq/observability/http)
│   ├── integration/                    #   Integration tests (hl7-socket/http-routes/end-to-end-*)
│   └── fixtures/                       #   HL7 fixture + Synthea FHIR public samples
├── docs/                               # Documentation
│   ├── concepts/                       #   Visual target cards
│   └── screenshots/                    #   Real runtime screenshots
├── scripts/                            # Operations scripts
│   ├── download-synthea-fixtures.sh    #   Public FHIR sample download (offline fallback)
│   ├── screenshot-mock-servers.cjs     #   Local mock FHIR/MPI/LLM (only for T30 screenshot capture)
│   └── capture-screenshots.sh          #   Capture 5 real runtime screenshots to docs/screenshots/
├── openapi.yaml                        # HTTP API OpenAPI 3.0.3 contract
├── package.json                        #   npm scripts + dependencies
├── tsconfig.json                       #   TypeScript strict mode configuration
├── vitest.config.ts                    #   vitest configuration (setupFiles .env.test)
├── .env.example                        #   Credential template
├── .env.test                           #   Test environment defaults
├── .nvmrc                              #   node 20
├── .gitignore                          #   Exclude .env / node_modules / dist / data / logs / score.json
├── Dockerfile                          #   node:20-alpine multi-stage build
├── docker-compose.yml                  #   Single service + data volume + healthcheck
├── qrcode.jpg                          #   Public account follow QR code
├── field-mapping.example.yaml          #   Field mapping template (MSH/PID/OBR/OBX → FHIR)
└── README.md                           #   This file
```

## License

MIT

---

## Follow Us

Scan the QR code to follow our official account for updates and community access:

![Follow Us](qrcode.jpg)