# 区域检验互联互通推送系统

> 下级医院 LIS HL7 v2 MLLP → 解析归一 → 三要素患者匹配 → 自由文本检验项归一 → 区域平台 FHIR R4 CDR 推送，
> 失败闭环入 DLQ、信息科 / 区域运维可一键重放。

让 10+ 家下级医院的检验结果在 ≤90 秒内自动落到区域 CDR，替掉「设备导出 → 人工转 → 区域抓回」四步手动搬运。

## 适用场景 / 目标岗位

| 岗位 | 什么时候用 | 得到什么 |
|------|------------|----------|
| 设备接入工程师 | 新下级医院 LIS 上线，按 YAML 接入表配置好接入 | 一行 `npm run start` 后 HL7 MLLP :2575 + HTTP API :8080 在线，验收测试一条 ORU^R01 端到端落 CDR |
| 信息科值班 | 凌晨某家下级医院 HL7 流量告警、`/healthz` 显示 `dlq` 计数上涨 | `/dlq?from=...` 拉出失败明细、`POST /dlq/{accession}/replay` 一键重放，无需重启服务 |
| 区域平台运维 | 区域 CDR 接口字段升级或某下级医院编码漂移 | 在 `FHIR_ALLOWED_ORIGINS` 与 `OPENAI_*` 配置里调参，服务自动按新规范重试；三层保护（DLQ 兜底 + 重放 + 字符集回退）避免数据丢失 |
| 区域调阅员 / 监管 | 跨院检验结果汇总查询 | 不直接操作本服务；本服务保证 HL7 流量持续写入区域 CDR，调阅员走既有区域平台 UI |

> **表格纪律**：本表只写岗位口语 + 业务时刻 + 可核对产出；HL7/FHIR/REST 路径、字段名等一律放到「命令 / API / 配置说明」。

## 能力要点

- **HL7 v2 MLLP 直连下级医院 LIS**：`net.createServer` 监听 :2575，按 VT/FS/CR 帧切分识别 MLLP 边界，端口占用自动尝试下一空闲端口；与既有 medplum HL7 模块同模式
- **GBK / GB18030 / UTF-8 字符集归一**：MSH-18 字段优先级最高，自动识别失败回退环境变量；iconv-lite 解码 PID-5 等含中文字段为 UTF-8 字符串，避免下游 zod schema 与 MPI 匹配因编码错乱
- **三要素 Patient MPI 阈值匹配**：姓名 Jaro-Winkler ≥0.92 + 出生日期精确 + 证件号 SHA-256 哈希 → `resolved`；仅证件号匹配 → `resolved`；≥2 候选模糊 → `ambiguous` 不写 FHIR；证件缺失 → `needs_review`
- **LLM OBX 自由文本归一**（产品级核心能力）：调 OpenAI-compatible 模型把 OBX 自由文本（如「白细胞+++」「中性粒细胞比率偏高」）映射到 LOINC + ICD-10 + 中文 display；JSON schema 强约束 + zod 二次校验；模型不可达走原文落 FHIR + DLQ `llm_unreachable` 降级路径
- **FHIR R4 DiagnosticReport 推送**：构造 Patient + DiagnosticReport + Observation 三件套，`DiagnosticReport.identifier.value = accessionNumber` 充当幂等键；POST 区域 CDR；5xx 退避 3 次（500ms / 1.5s / 3s）后入 DLQ + HL7 AE ACK
- **accessionNumber 幂等保护重放**：无论 HL7 socket 端重复推送还是 `/dlq/{accession}/replay` 重放，`accessionNumber` 唯一决定 FHIR `DiagnosticReport.identifier`，区域 CDR 409 视作幂等成功
- **SQLite DLQ 月分区闭环**：失败不静默改数据 — 落 DLQ 的每条保留 raw HL7 路径 + last_error + attempts，月分区表自动建索引，`POST /dlq/{accession}/replay` 重新走 pipeline

## 快速开始

### 依赖

- Node.js **≥ 20**（见 `.nvmrc`）
- 系统已装 `python3` 与 `make`、`g++`（Docker 镜像内已含；本机首次装 better-sqlite3 也需要）
- 一个 OpenAI-compatible 模型端点（可暂留空 — 自动走降级路径，把 OBX 原文落 FHIR + DLQ 标记 `llm_unreachable`）
- 一对 FHIR R4 区域 CDR（写）与 MPI（读）端点，可暂用本地 mock server

### 安装

```bash
# 建议用 nvm 切到 .nvmrc 指定版本
nvm use
npm install
```

### 配置

```bash
cp .env.example .env
# 编辑 .env，填入 REGIONAL_FHIR_BASE_URL / REGIONAL_FHIR_TOKEN / MPI_FHIR_* / OPENAI_*
# FHIR_ALLOWED_ORIGINS 必须含 REGIONAL_FHIR_BASE_URL 与 MPI_FHIR_BASE_URL 的 origin
```

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `INBOUND_HL7_PORT` | `2575` | HL7 v2 MLLP socket 监听端口（被占用则自动尝试 +1~+5） |
| `HL7_ENCODING` | `auto-detect` | `auto-detect` / `GBK` / `GB18030` / `UTF-8` |
| `HTTP_API_PORT` | `8080` | 运维 HTTP API 端口 |
| `HTTP_API_TOKEN` | （必填） | bearer token，运维接口鉴权 |
| `REGIONAL_FHIR_BASE_URL` | （必填） | 区域 CDR FHIR R4 写接口 base URL |
| `REGIONAL_FHIR_TOKEN` | （必填） | 区域 CDR bearer token |
| `MPI_FHIR_BASE_URL` | （必填） | 区域 MPI FHIR R4 search base URL |
| `MPI_FHIR_TOKEN` | （必填） | 区域 MPI bearer token |
| `OPENAI_BASE_URL` / `OPENAI_API_KEY` / `OPENAI_MODEL` | （建议填） | OBX 自由文本归一模型；可空 |
| `FHIR_ALLOWED_ORIGINS` | （必填） | 逗号分隔 origin 白名单，防 SSRF |
| `DLQ_DB_PATH` | `./data/dlq.sqlite` | SQLite DLQ 数据库路径 |

### 构建与验证

```bash
# 类型检查 + 编译
npm run build

# 单元 + 集成 + 端到端契约测试
npm test

# 起服务（前台）
npm run start
# 看到 "HL7 MLLP listening on :2575" + "HTTP API on :8080" 即成功
```

### 主命令速查

```bash
npm run start              # 起常驻服务（前台）
npm run start:dev          # ts-node 直接跑 src（开发模式）
npm test                   # 跑全套测试
npm run typecheck          # 仅 tsc --noEmit
npm run lint               # eslint
npm run download:fixtures  # 拉 Synthea 公开 FHIR 样例到 tests/fixtures/synthea/

# 运维速查
curl -sS http://127.0.0.1:8080/healthz
curl -sS http://127.0.0.1:8080/stats
curl -sS "http://127.0.0.1:8080/dlq?from=2026-10-19T00:00:00Z"
curl -sS -X POST http://127.0.0.1:8080/dlq/A20261108-001/replay
```

## 命令 / API / 配置说明

### 关键配置项

| 配置项 | 默认值 | 说明 |
|--------|--------|------|
| `INBOUND_HL7_PORT` | `2575` | HL7 v2 MLLP 端口 |
| `INBOUND_HL7_PORT_RETRY` | `5` | EADDRINUSE 自动递增尝试次数 |
| `HL7_ENCODING` | `auto-detect` | 字符集策略 |
| `HTTP_API_PORT` | `8080` | HTTP API 端口 |
| `HTTP_API_TOKEN` | 必填 | bearer auth token |
| `REGIONAL_FHIR_BASE_URL` | 必填 | 区域 CDR FHIR base URL |
| `REGIONAL_FHIR_TOKEN` | 必填 | 区域 CDR bearer |
| `MPI_FHIR_BASE_URL` | 必填 | 区域 MPI FHIR base URL |
| `MPI_FHIR_TOKEN` | 必填 | 区域 MPI bearer |
| `OPENAI_BASE_URL` | 建议填 | OpenAI-compatible base URL |
| `OPENAI_API_KEY` | 建议填 | LLM bearer |
| `OPENAI_MODEL` | `gpt-4o-mini` | 模型名 |
| `OPENAI_TIMEOUT_MS` | `4000` | LLM 调用超时 |
| `OPENAI_MAX_RETRIES` | `1` | LLM 重试次数 |
| `FHIR_ALLOWED_ORIGINS` | 必填 | SSRF origin 白名单 |
| `DLQ_DB_PATH` | `./data/dlq.sqlite` | DLQ 数据库 |
| `DLQ_RAW_HL7_DIR` | `./data/raw` | raw HL7 落盘目录 |
| `LOG_LEVEL` | `info` | pino 日志级别 |
| `COUNTER_WINDOW_SECONDS` | `60` | 滚动窗口长度 |

### CLI 子命令 / 接口端点

| 命令或路径 | 用途 | 关键参数 |
|------------|------|----------|
| `npm run start` | 起常驻 Node 进程（HL7 socket + HTTP API 双监听） | — |
| `npm test` | vitest run 跑单元 + 集成 + 端到端契约 | — |
| `GET /healthz` | 服务存活 + 计数器瞬时快照 | — |
| `GET /stats` | 60s 滚动窗口 + latency p50/p95 + 收发计数 | — |
| `GET /dlq` | DLQ 失败明细（按时间范围） | `from` `to` `limit` |
| `POST /dlq/{accession}/replay` | DLQ 单条重放 | path: `accession` |
| `GET /openapi.json` | OpenAPI 契约 introspect | — |
| HL7 MLLP `:2575` | 接收下级医院 LIS 推送的 ORU^R01 | MLLP 帧格式（VT + payload + FS + CR） |

### 错误与降级

| 场景 | 表现 | 处理方式 |
|------|------|----------|
| `EADDRINUSE` 端口占用 | HL7 socket 启不动 | 自动尝试 `INBOUND_HL7_PORT + 1 ~ +5`，超出打印告警 |
| MSH-18 缺失 / 字符集无法识别 | PID-5 等中文段乱码 | 回退到 `HL7_ENCODING` 环境变量；最终回退 UTF-8 |
| `OBR-3 accessionNumber` 缺失 | 流水线无法构造幂等键 | 写入 DLQ `missing_accession`，HL7 AE ACK |
| MPI search 5xx | 三要素匹配不可达 | 降级为 `needs_review`，OBX 原文落 FHIR + DLQ `mpi_unreachable` |
| MPI search 401/403 | MPI 凭据失效 | 抛 `MpiAuthError`，整条入 DLQ 等运维处理 |
| 模型不可达（超时 / 5xx / JSON 校验失败） | OBX 归一失败 | 原文落 FHIR `Observation.code.text`，code.coding 留空，DLQ 标记 `llm_normalized=false` |
| FHIR POST 5xx | 区域 CDR 抖动 | 退避 3 次（500ms / 1.5s / 3s）后入 DLQ，HL7 AE ACK |
| FHIR POST 409 | 区域 CDR 已有同 accessionNumber | 视作幂等成功，HL7 AA ACK |
| FHIR POST 4xx（非 409） | 字段规范错 | 整条入 DLQ `fhir_bad_request`，HL7 AE ACK |
| HL7 pending map 超 1000 条 | 并发连接堆积 | LRU 清理 + 60s 超时删除 |
| SQLite 写失败 | DLQ 不可用 | pino fatal 日志 + 服务退出（systemd 重启） |

### 对接现有系统

| 对接对象 | 协议 | 读写方向 | 凭据来源 |
|----------|------|----------|----------|
| 下级医院 LIS | HL7 v2 MLLP over TCP | 入站 | 无（端口 + 防火墙白名单） |
| 区域 CDR | FHIR R4 REST POST Patient / DiagnosticReport / Observation | 出站 | `REGIONAL_FHIR_TOKEN` |
| 区域 MPI | FHIR R4 REST GET `Patient?identifier=&name=&birthdate=` | 出站 | `MPI_FHIR_TOKEN` |
| OpenAI-compatible 模型 | HTTP POST `/v1/chat/completions`（`response_format=json_schema`） | 出站 | `OPENAI_API_KEY` |
| 本地 DLQ | SQLite better-sqlite3 | 本地 | 文件权限（`DLQ_DB_PATH`） |
| 运维 HTTP API | HTTP + bearer | 入站 | `HTTP_API_TOKEN` |

## 典型场景

### 场景 1：新下级医院 LIS 接入

1. 设备接入工程师从下级医院 LIS 拿一份 ORU^R01 样例（含中文姓名 + 多 OBX + 异常标志 H/L）
2. 在 `field-mapping.example.yaml` 填 `MSH-3 → sender_app`、`PID-3 → patient_localId`、`OBR-3 → accession` 三条映射
3. 编辑 `.env`：`REGIONAL_FHIR_*`、`MPI_FHIR_*`、`FHIR_ALLOWED_ORIGINS`、下级医院 LIS 防火墙放通 :2575
4. `npm run start` 起服务；`tail -f logs/lab-device-sync.log` 看 HL7 MLLP 与 HTTP API 监听
5. 让下级医院 LIS 发一条 ORU^R01：`net.connect :2575`，发 `VT + payload + FS + CR`，服务回 AA ACK
6. 30s 内到区域 CDR 查 `DiagnosticReport.identifier=A20261108-001`，三件套齐全即通过

```bash
# 该场景的可复制命令序列
cp .env.example .env && vim .env
npm install
npm run start &
sleep 2
curl -sS http://127.0.0.1:8080/healthz | jq
# 用 HL7 v2 测试工具发一条 ORU^R01（python hl7apy / node hl7 / java HAPI 均可）
```

### 场景 2：FHIR 5xx → DLQ → replay

1. 凌晨区域 CDR 短暂抖动（5xx），值班信息科收到告警
2. 不重启服务，浏览器 / curl 拉 `/dlq?from=<告警起始时间>`
3. 看到一批 DLQ 条目：`last_error: FHIR 503`，`accession: A20261108-002`
4. CDR 抖动恢复后，对每条 `POST /dlq/A20261108-002/replay`
5. 重放成功 → DLQ 该条清理 → 区域 CDR 出现 DiagnosticReport → HL7 ACK 回写

```bash
curl -sS "http://127.0.0.1:8080/dlq?from=2026-10-19T02:00:00Z" | jq '.[0].accession'
curl -sS -X POST http://127.0.0.1:8080/dlq/A20261108-002/replay | jq
curl -sS http://127.0.0.1:8080/healthz | jq '.counters.dlq'
```

### 场景 3：模型不可达降级

1. OpenAI-compatible 端点超时（OPENAI_API_KEY 过期、网络中断）
2. 下级医院 LIS 持续推送 ORU^R01，服务端 OBX 归一路径抛 `LlmUnavailableError`
3. 降级路径生效：OBX 原文落 FHIR `Observation.code.text`，`code.coding` 留空，`Observation.extension[loinc_normalized]=false`
4. HL7 ACK 仍回 AA（FHIR 201 成功）
5. 同时 DLQ 落一条 `reason=llm_unreachable`，等值班人工确认或模型恢复后人工补码

```bash
# 验证：拔掉 OPENAI_API_KEY，发一条 ORU
unset OPENAI_API_KEY
curl -sS http://127.0.0.1:8080/stats | jq '.counters.llm_normalized'  # false
curl -sS "http://127.0.0.1:8080/dlq?from=$(date -u +%FT%TZ)" | jq '.[] | select(.last_error | contains("llm_unreachable"))'
```

## 输出样例

### 终端输出（npm run start）

```
[00:18:42] INFO (lab-device-sync): service starting
[00:18:42] INFO (lab-device-sync): HL7 MLLP listening on :2575
[00:18:42] INFO (lab-device-sync): HTTP API on :8080
[00:18:42] INFO (lab-device-sync): counters window=60s
[00:18:42] INFO (lab-device-sync): DLQ DB at ./data/dlq.sqlite
[00:18:42] INFO (lab-device-sync): service ready
```

### curl /healthz 响应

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

### curl /dlq?from=... 响应片段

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

### 真实截图说明

`docs/screenshots/` 目录存放真实运行截图（终端会话、curl 响应、vitest 输出），由 `task.json` 倒数第三个任务采集并在本节引用。

## 概念 / 实测对照

### 视觉目标

`docs/concepts/` 目录存放视觉目标卡（起始态 / 首个可用瞬间 / 成形态）：
- **起始态**：`npm install` 完成后，`lab-device-sync/` 目录树，`src/` 模块按 `hl7/mpi/llm/fhir/dlq/observability/http` 分目录
- **首个可用瞬间**：`npm run start` 后终端看到「HL7 MLLP listening on :2575」+「HTTP API on :8080」+「service ready」三行 INFO 日志
- **成形态**：服务 7×24 守护运行，`/healthz` 持续返回 counters，`/dlq` 偶有失败条目（区域性 CDR 抖动），`/stats` 滚动窗口显示 latency p50/p95 在合理区间

无图像生成能力时只写结构化视觉目标卡，不伪造图片。

### 实测证据

`docs/screenshots/` 存放真实运行截图（采集脚本：`scripts/capture-screenshots.sh`，配套 mock：`scripts/screenshot-mock-servers.cjs`）：起 run 终端画面、curl `/healthz` 响应、`/openapi.json` 头部、HL7 ORU^R01 发送后服务日志流、vitest 测试汇总。**禁止**用概念图或设计稿冒充。

| 文件 | 内容 |
|------|------|
| `01-startup.txt` | `node dist/index.js` 真实起 run 日志：4 行 pino 结构化 INFO（startup / dlq_init / hl7_listen / http_listen），含 HL7 MLLP :2576 + HTTP API :8081 |
| `02-message-flow.txt` | `tests/fixtures/oru-r01-gbk.hl7` 注入后的真实阶段日志：`hl7_received` → `hl7_parsed` → `mpi_resolved` → `obx_normalized` → `patient_written` → 3× `observation_written` → `diagnostic_report_written` → `pipeline_complete`；MLLLP 客户端收到 107 字节 ACK |
| `03-healthz.json` | `curl /healthz` 真实响应：`status:"ok" version:"0.1.0" counters:{received:1, written:1, dlq:0, llm_unreachable:0, mpi_ambiguous:0}` |
| `04-openapi-head.txt` | `curl /openapi.json` 头部 20 行 + 路径数统计：5 个 paths (`/healthz /stats /dlq /dlq/{accession}/replay /openapi.json`) + 5 个 schemas |
| `05-test-summary.txt` | `npm test` 真实摘要：27 files / 709 tests passed（含 `tests/integration/end-to-end-happy-path.test.ts` / `tests/integration/end-to-end-fhir-5xx.test.ts` / `tests/integration/end-to-end-model-mpi-edge.test.ts` 3 个端到端契约测试） |

![起 run 日志（HL7 MLLP :2576 + HTTP API :8081）](docs/screenshots/01-startup.txt)
![ORU^R01 GBK fixture 注入后的真实阶段日志流（received → parsed → mpi_resolved → normalized → written → pipeline_complete）](docs/screenshots/02-message-flow.txt)
![`curl /healthz` 响应（status:ok, counters received=1 written=1 dlq=0）](docs/screenshots/03-healthz.json)
![`curl /openapi.json` 头部 + paths 数（5 paths + 5 schemas）](docs/screenshots/04-openapi-head.txt)
![`npm test` 真实摘要（27 files / 709 tests passed）](docs/screenshots/05-test-summary.txt)

> **诚实标注**：以上 5 个文件均为本机真实运行产物（非概念图/设计稿），由 `scripts/capture-screenshots.sh` 自动采集。mock 依赖（FHIR/MPI/LLM on 127.0.0.1:19001-19003）来自 `scripts/screenshot-mock-servers.cjs`，仅用于截图采集；产线真实端点走 `.env.example` 模板中的 `REGIONAL_FHIR_BASE_URL / MPI_FHIR_BASE_URL / OPENAI_BASE_URL`。视觉目标卡与实测证据的差距：`docs/concepts/` 仅文字描述（运行环境无图像生成能力），终端真实 pino 日志比目标卡更密集（每阶段都有完整结构化字段）。

## 架构与数据流

```
                ┌─────────────────────────────────────────────────────────────┐
                │                下级医院 LIS（≥10 家）                      │
                │     HL7 v2 ORU^R01  MLLP 帧 (VT + payload + FS + CR)       │
                └────────────────────────┬────────────────────────────────────┘
                                         │ TCP :2575
                                         ▼
            ┌────────────────────────────────────────────────────────────────┐
            │  src/hl7/   MLLP socket server                                │
            │   ├ server.ts       net.createServer + EADDRINUSE 重试        │
            │   ├ connection.ts   VT/FS/CR 帧切分 + 字符集归一(iconv-lite) │
            │   ├ encoding.ts     MSH-18 → GB18030/GBK/UTF-8 决策           │
            │   ├ parser.ts       MSH/PID/PV1/OBR/OBX 段解析                │
            │   └ ack.ts          AA / AE / CA ACK 帧构造                   │
            └────────────────────────┬───────────────────────────────────────┘
                                     │ HL7Message 结构化对象
                                     ▼
            ┌────────────────────────────────────────────────────────────────┐
            │  src/mpi/   三要素 Patient 匹配（ai_role=none 规则路径）       │
            │   ├ fhir-search.ts  FHIR R4 search + 5xx 重试 + origin 校验   │
            │   ├ jaro-winkler.ts 姓名阈值打分                            │
            │   └ resolver.ts     resolved / new / ambiguous / needs_review│
            └────────────┬──────────────────────────────────┬────────────────┘
                         │ MpiResult                          │
                         ▼                                    │
            ┌──────────────────────────────────────┐          │
            │  src/llm/   OBX 自由文本归一          │          │
            │   ├ model-gateway.ts  OpenAI-comp 协议│         │
            │   ├ obx-normalizer.ts JSON schema+zod│         │
            │   └ loinc-gate.ts     字典守门        │         │
            └────────────┬─────────────────────────┘          │
                         │ ObxNormalized[]                     │
                         ▼                                     │
            ┌──────────────────────────────────────────────────┘
            │  src/fhir/   资源构造 + 推送
            │   ├ patient.ts          FHIR Patient
            │   ├ observation.ts      FHIR Observation（含 LOINC + 异常标志）
            │   ├ diagnostic-report.ts  FHIR DiagnosticReport（accession 幂等键）
            │   └ write-client.ts     POST + 5xx 退避 + 409 幂等 + origin 白名单
            └────────────────────────┬───────────────────────────────────────┘
                                     │ FHIR R4 POST → :REGIONAL_FHIR_BASE_URL
                                     ▼
            ┌────────────────────────────────────────────────────────────────┐
            │                区域 CDR（FHIR R4 接收）                       │
            │   Patient / DiagnosticReport / Observation 三件套入库         │
            └────────────────────────────────────────────────────────────────┘

                  ▲ 失败不静默：FHIR 5xx 退避 3 次 → DLQ；模型不可达 → 降级落原文 + DLQ
   ┌──────────────┴───────────────────────────────────────────────────────────┐
   │  src/dlq/   SQLite 月分区（dlq_template + dlq_YYYY_MM）                  │
   │   ├ migrations.ts  当月表自动创建                                        │
   │   ├ store.ts       write / read / getByAccession / replay               │
   │   └ schema.sql     DDL + idx_received_at                                │
   └──────────────────────────────────────────────────────────────────────────┘

   ┌──────────────────────────────────────────────────────────────────────────┐
   │  src/http/   Express HTTP API（运维 + 区域平台调阅）                    │
   │   ├ server.ts  pino-http + bearer auth + OpenAPI 校验                  │
   │   └ routes.ts  /healthz /stats /dlq /dlq/{accession}/replay /openapi.json│
   └──────────────────────────────────────────────────────────────────────────┘

   ┌──────────────────────────────────────────────────────────────────────────┐
   │  src/observability/   结构化日志 + 60s 滚动窗口计数器                  │
   │   ├ logger.ts    pino（time/stage/accessionNumber/msh10/fhir_id/latency）│
   │   └ counters.ts  RollingCounters  inc/snapshot                           │
   └──────────────────────────────────────────────────────────────────────────┘
```

### 关键不变量

- **accessionNumber 幂等键**：`DiagnosticReport.identifier.value === OBR-3`；FHIR 409 视作幂等成功；HL7 端重复推送不重复写
- **字符集归一**：MSH-18 字段优先级最高，回退顺序 GB18030 → GBK → UTF-8；PID-5 等中文字段在解析前必须完成转码
- **三要素匹配**：姓名 Jaro-Winkler ≥0.92 + 出生日期精确 + 证件号哈希 三条**全中**才算 `resolved`；仅证件号匹配也允许 `resolved`；≥2 候选模糊 = `ambiguous` **不写 FHIR**（等人工复核）
- **降级不静默改数据**：模型不可达时 OBX 原文落 FHIR `Observation.code.text`，`code.coding` 留空，`extension[loinc_normalized]=false` + DLQ 标记 `llm_unreachable`
- **失败不静默**：FHIR 5xx 退避 3 次（500ms / 1.5s / 3s）后入 DLQ + HL7 AE ACK；非 409 4xx 直接 DLQ；HL7 端不再重试，由信息科值班 `/dlq/{accession}/replay` 触发
- **URL origin 白名单**：所有出站 FHIR 调用构造阶段校验 origin 在 `FHIR_ALLOWED_ORIGINS` 内，否则 `FhirConfigError` 启动失败，防 SSRF

## 验收与自检

| 验收项 | 命令 | 期望结果 |
|--------|------|----------|
| 服务起 run | `npm run start` | 终端见 `HL7 MLLP listening on :2575` + `HTTP API on :8080` + `service ready` |
| 类型 + 单元 + 集成测试 | `npm test` | 全套测试通过（vitest 默认 reporter） |
| OpenAPI 契约 5 个端点 | `curl -sS http://127.0.0.1:8080/openapi.json \| jq '.paths \| keys'` | 含 `/healthz` `/stats` `/dlq` `/dlq/{accession}/replay` `/openapi.json` 五项 |
| 健康检查 | `curl -sS http://127.0.0.1:8080/healthz \| jq .status` | `"ok"` |
| 端到端正常路径 | 用 ORU^R01 fixture 经 MLLP 发一条 | 服务返回 AA ACK；FHIR mock 收到 DiagnosticReport |
| FHIR 5xx → DLQ | mock FHIR 503 + 发 ORU | DLQ 出现该 accession；HL7 ACK 含 AE |
| 模型不可达降级 | 拔 OPENAI_API_KEY + 发 ORU | FHIR 仍 201，Observation.code.text 含原文，DLQ 标记 `llm_unreachable` |
| 歧义匹配不写 FHIR | 同姓名+同出生日期+不同证件号两条 ORU | 第二条返回 `ambiguous` candidates，不写 FHIR |

## 项目结构

```
lab-device-sync/
├── src/                                # 产品源码
│   ├── hl7/                            # HL7 v2 MLLP socket server + 解析
│   │   ├── server.ts                   #   net.createServer + EADDRINUSE 重试
│   │   ├── connection.ts               #   VT/FS/CR 帧切分 + pending 状态机
│   │   ├── encoding.ts                 #   MSH-18 字符集决策（GB18030/GBK/UTF-8）
│   │   ├── parser.ts                   #   MSH/PID/PV1/OBR/OBX 段解析 + 类型
│   │   ├── ack.ts                      #   AA/AE/CA ACK 帧构造器
│   │   └── types.ts                    #   HL7Message / MSHSegment 等 zod schema
│   ├── mpi/                            # 三要素 Patient MPI 匹配
│   │   ├── fhir-search.ts              #   FHIR R4 search + 5xx 重试
│   │   ├── jaro-winkler.ts             #   自实现 Jaro-Winkler 距离
│   │   └── resolver.ts                 #   resolved/new/ambiguous/needs_review
│   ├── llm/                            # OBX 自由文本归一（ai_role=core）
│   │   ├── model-gateway.ts            #   OpenAI-compatible 协议封装
│   │   ├── obx-normalizer.ts           #   JSON schema + zod + 降级路径
│   │   └── loinc-gate.ts               #   LOINC + ICD-10 字典守门
│   ├── fhir/                           # FHIR R4 资源构造 + 推送
│   │   ├── patient.ts                  #   FHIR Patient 构造器
│   │   ├── observation.ts              #   FHIR Observation 构造器
│   │   ├── diagnostic-report.ts        #   FHIR DiagnosticReport 构造器
│   │   └── write-client.ts             #   POST + 5xx 退避 + 409 幂等 + origin 白名单
│   ├── dlq/                            # SQLite DLQ 月分区
│   │   ├── schema.sql                  #   DDL：dlq_template + dlq_YYYY_MM
│   │   ├── migrations.ts               #   当月分区表自动创建
│   │   └── store.ts                    #   write / read / getByAccession / replay
│   ├── observability/                  # 结构化日志 + 滚动窗口计数器
│   │   ├── logger.ts                   #   pino 实例 + 辅助函数
│   │   └── counters.ts                 #   RollingCounters
│   ├── http/                           # Express HTTP API
│   │   ├── server.ts                   #   app 启动 + OpenAPI 校验 + pino-http
│   │   └── routes.ts                   #   5 个端点路由
│   ├── config.ts                       # zod 解析 process.env
│   ├── pipeline.ts                     # 主路径编排（received → written | dlq）
│   └── index.ts                        # 入口（启动 HL7 server + HTTP API）
├── tests/                              # 测试
│   ├── unit/                           #   单元测试（hl7/mpi/llm/fhir/dlq/observability/http）
│   ├── integration/                    #   集成测试（hl7-socket/http-routes/end-to-end-*）
│   └── fixtures/                       #   HL7 fixture + Synthea FHIR 公开样例
├── docs/                               # 文档
│   ├── concepts/                       #   视觉目标卡
│   └── screenshots/                    #   真实运行截图
├── scripts/                            # 运维脚本
│   ├── download-synthea-fixtures.sh    #   公开 FHIR 样例下载（断网降级）
│   ├── screenshot-mock-servers.cjs     #   本机 mock FHIR/MPI/LLM（仅 T30 截图采集用）
│   └── capture-screenshots.sh          #   采集 5 张真实运行截图到 docs/screenshots/
├── openapi.yaml                        # HTTP API OpenAPI 3.0.3 契约
├── package.json                        #   npm 脚本 + 依赖
├── tsconfig.json                       #   TypeScript 严格模式配置
├── vitest.config.ts                    #   vitest 配置（setupFiles .env.test）
├── .env.example                        #   凭据位模板
├── .env.test                           #   测试环境默认值
├── .nvmrc                              #   node 20
├── .gitignore                          #   排除 .env / node_modules / dist / data / logs / score.json
├── Dockerfile                          #   node:20-alpine 多阶段构建
├── docker-compose.yml                  #   单服务 + 数据卷 + healthcheck
├── qrcode.jpg                          #   公众号关注二维码
├── field-mapping.example.yaml          #   字段映射模板（MSH/PID/OBR/OBX → FHIR）
└── README.md                           #   本文件
```

## License

MIT

---

## 关注我们

欢迎扫码关注公众号，获取项目更新与交流加群：

![关注我们](qrcode.jpg)