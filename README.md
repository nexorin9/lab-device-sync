# 检验仪器数据同步系统

> 检验工程师在 Web 上登记一台仪器通道 → 后台 worker 按计划拉取并落 LIS 主库 → 危急值事件按订阅推护士站/HIS，从「仪器同步看板」看到每一次同步 run 的可核对状态。

把多源通道接入、同步 run 状态机和事件订阅推送三件套，原生落到 LIS 仪器对象上。第一版用脱敏样例文件作为仪器替身，便于在没有真实仪器的前提下完整跑通端到端工作流。

## 适用场景 / 目标岗位

| 岗位 | 什么时候用 | 得到什么 |
|------|------------|----------|
| 检验科 / 仪器工程师 | 新增一台 LIS 通道需要登记并接入 | 仪表板显示该通道状态从 `pending` → `active`，首批结果条目可见 |
| 检验技师 / 危急值联络员 | 仪器报出危急值需要通知护士站 | webhook 已按订阅推送，可在仪表板「投递记录」看到状态码与重试次数 |
| 信息科 / 运维 | 通道心跳超时或同步失败，需要排查 | 「runs」列表展示每条 run 的阶段、耗时、入/出条数、last_error；可一键「重试」 |
| 信息科 / 排错 | 需要复现某条 run 的解析结果 | 「run 详情」页带 raw_payload 预览与「replay-payload」CLI |
| 检验科主任 / 监管 | 查看接入设备覆盖率与最近同步情况 | 仪表板三宫格：在用 / 异常 / 按厂商聚合 + 24h 内同步次数 |

> **表格纪律**：本表只写岗位口语 + 业务时刻 + 可核对产出；HL7/ASTM/REST 路径、状态枚举、webhook 参数等一律放到「命令 / API / 配置说明」。

## 能力要点

- **多源通道接入**：登记一台仪器通道（厂商 + 型号 + serial + 协议 + 端点），按 ASTM / HL7 ORU / HL7 ORM 任一协议接入
- **同步 run 流水**：每一次同步都是一条 SyncRun，含阶段、耗时、items_in / items_out、last_error，可在仪表板逐条核对
- **通道状态机**：pending → active → disconnected / error，非法迁移被拒绝，避免误操作
- **危急值事件订阅**：按事件类型订阅（critical_value / connected / disconnected / sync_failed），HMAC 签名投递 + 1s/4s/16s 退避重试 + 死信写 changelog
- **仪表板三宫格**：在用 / 异常 / 按厂商聚合 + 24h 内同步次数，回到现场即可知道哪几台仪器在掉线
- **CLI 排错**：登记通道、列出 runs、触发重试、复现 raw_payload、查看覆盖率 —— 信息科命令行直查

## 快速开始

```bash
# 1. 安装依赖
python -m venv .venv && source .venv/bin/activate
pip install -e ".[dev]"

# 2. 复制配置
cp .env.example .env

# 3. 初始化数据库（SQLite 替身，便于本地跑通）
python cli/lds.py coverage    # 占位命令，后续 task 启用 init-db

# 4. 启动后端（开发模式）
uvicorn backend.app.main:app --reload --host 0.0.0.0 --port 8000

# 5. 启动前端（开发模式）
cd frontend && npm install && npm run dev

# 6. 验证（pytest + curl）
pytest -xvs backend/tests/                                 # 后端单元 + 集成测试
curl -sS http://127.0.0.1:8000/                            # 服务根路径返回版本
curl -sS http://127.0.0.1:8000/docs                        # OpenAPI 文档
```

## 命令 / API / 配置说明

### CLI 子命令（`cli/lds.py`，Typer）

| 子命令 | 作用 | 备注 |
|--------|------|------|
| `register-channel` | 交互式登记一台仪器通道 | 调 `POST /channels` |
| `list-runs` | 按 channel_id / status 过滤打印同步流水 | 调 `GET /runs` |
| `retry` | 按 run_id 触发重试，返回新 run id | 调 `POST /runs/{id}/retry` |
| `replay-payload` | 按 run_id 重新解析 raw_payload 并落 LIS 替身表 | 调内部 `sync_engine` |
| `coverage` | 打印仪表板三宫格 + 按厂商聚合 | 调 `GET /dashboard/coverage` |
| `version` | 打印版本号 | — |

### REST 路径（`/api/v1`，FastAPI）

后续 task 启用；先列全表，便于上手后查询：

| 资源 | 方法 | 路径 | 说明 |
|------|------|------|------|
| channels | POST / GET / GET(id) / PATCH / DELETE | `/channels` | 通道 CRUD |
| channels | POST | `/channels/{id}/probe` | 触发仪器握手 |
| channels | POST | `/channels/{id}/reset` | 任意态重置为 pending |
| runs | GET | `/runs` | 列表 + 分页 + 过滤 |
| runs | GET(id) | `/runs/{id}` | 单条 run 详情 |
| runs | POST | `/runs/{id}/retry` | 重建 SyncRun queued |
| runs | GET | `/runs/{id}/payloads` | 该 run 的 RawPayload preview |
| subscriptions | POST / GET / GET(id) / DELETE | `/subscriptions` | 订阅 CRUD |
| subscriptions | POST | `/subscriptions/{id}/test-push` | 推 fake event 验证连通 |
| subscriptions | GET | `/subscriptions/{id}/deliveries` | 投递记录 |
| dashboard | GET | `/dashboard/coverage` | 三宫格 + 厂商聚合 |
| dashboard | GET | `/healthz` | 探活 |
| dashboard | POST | `/dashboard/init-db` | 启动时建表 + 注册事件类型 |
| critical-rules | POST / GET / PATCH / DELETE | `/critical-rules` | 危急值规则 CRUD |

### 配置项（`.env`）

```env
# 数据库（替身：SQLite；正式对接：PostgreSQL）
DATABASE_URL=sqlite:///./data/lab-device-sync.db

# LIS 主库（正式对接时填写，留空使用替身表）
LIS_DATABASE_URL=

# Webhook 推送
WEBHOOK_TIMEOUT=10
HMAC_HEADER=X-LDS-Signature

# 后台同步 worker
SYNC_DEFAULT_INTERVAL_SECONDS=300
PROBE_INTERVAL_SECONDS=300

# 退避重试
WEBHOOK_RETRY_DELAYS=1,4,16
```

## 典型场景

**场景 1：新增罗氏 cobas c701 → 自动探活 → 首批 30 条 ASTM 数据 → 仪表板显示 active**

1. 信息科在「通道」页点击「新增」，登记厂商=罗氏、型号=cobas c701、serial=`DEV-<EXAMPLE>`、protocol=ASTM、endpoint=替身文件路径
2. 系统立刻跑一次握手，通道状态从 `pending` 变 `active`，首批 30 条 ASTM 样例落 LIS 替身表
3. 仪表板三宫格中「罗氏」卡片 +1，runs 列表新增一条 `success` run

**场景 2：K+ 危急值触发 → 推送护士站 webhook → 投递记录 200**

1. 仪表板某通道跑出 `K+ = 6.8` 的危急值记录
2. webhook dispatcher 按订阅 POST 到护士站地址，HMAC-SHA256 签名头 `X-LDS-Signature`
3. 护士站返回 200，投递记录写一条成功；如 5xx 自动 1s/4s/16s 退避，三次失败写死信 changelog

**场景 3：通道心跳超时 → 自动 disconnected → 退避重试 1h**

1. 仪器工程师执行 `probe`，通道连接失败 → 状态机推进到 `error`，`probe_backoff_seconds` 翻倍到 120s
2. 三次连续失败后 `probe_backoff_seconds` 上限 3600s，APScheduler 下次探活间隔 1h
3. 信息科可在「runs」列表看 `last_error`，按 `retry` 一键重建 run 强制重试

## 输出样例

> 完整截图与页面 mock 见 [`docs/screenshots/dashboard.md`](docs/screenshots/dashboard.md) 与 [`docs/screenshots/runs.md`](docs/screenshots/runs.md)。

### 仪表板三宫格（脱敏）

```
在用通道：3   |   异常通道：1   |   最近 24h 同步：8 次
─────────────────────────────────────────────────
按厂商：
  罗氏 (Roche)        1   active
  雅培 (Abbott)       1   active
  西门子 (Siemens)    1   active
  贝克曼 (Beckman)    1   error   ⚠  最近同步：2h 前
```

### runs 列表（脱敏片段）

| id | channel | status | started_at | items_in | items_out | duration_ms | last_error |
|----|---------|--------|------------|----------|-----------|-------------|------------|
| 12 | 1 (罗氏) | success | 2026-08-28T01:30:00Z | 30 | 28 | 1240 | — |
| 11 | 4 (贝克曼) | failed | 2026-08-28T01:25:00Z | 0 | 0 | 8023 | connection timeout |

### run 详情 raw_payload preview（截断）

```
H|\^&|||ASTM-Host^1.0.0
P|1||<EXAMPLE_PATIENT>|||U
O|1|<EXAMPLE_SPECIMEN>^^||^^^GLU^|||||||F
R|1|^^^GLU^|7.2|mmol/L||N|||20260828010000
R|2|^^^K^+|6.8|mmol/L||H|||20260828010000   ← critical
```

### webhook 签名示例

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

## 架构与数据流

```mermaid
flowchart LR
    A[仪器通道<br/>DeviceChannel] --> B[APScheduler worker<br/>sync_channel 周期拉取]
    B --> C[同步引擎<br/>sync_engine.sync_channel]
    C --> D{协议分派<br/>protocol}
    D -->|ASTM / HL7 parser| E[解析 → ParsedRecord]
    E --> F[lis_test_result<br/>替身表落盘]
    E --> G{危急值匹配<br/>critical_engine}
    G -->|命中| H[webhook dispatcher<br/>+ HMAC + 1s·4s·16s 退避]
    H --> I[护士站 / HIS<br/>EventSubscription]
    H -.死信.-> J[ChannelEvent<br/>append-only changelog]
    C --> K[SyncRun<br/>4 态状态机]
    K --> L[仪表板<br/>runs · coverage]
    M[手动 / 探活 / 重试] --> C
    N[channel_handshake<br/>probe 握手] -.退避封顶 3600s.-> A
```

完整 LIS 主库正式对接规范见 `docs/integration.md`（HL7 ORM/ORU 出站 + ASTM E1394 入站字段表）。

## 安全与合规边界

- **不输出诊断或治疗建议**：本系统只做仪器 → LIS 的数据通道与危急值事件推送，不替代临床判断
- **人工复核**：所有危急值事件通过订阅推送，最终签收与处置由护士站 / HIS 端医务人员完成
- **脱敏样例占位**：所有样例文件使用 `<EXAMPLE_PATIENT>` / `<EXAMPLE_LOT>` / `<EXAMPLE_SPECIMEN>` 显式占位，**不**含真实患者/批号
- **HMAC 签名 + 退避 + 死信**：webhook 推送默认带签名头 + 退避重试 + 死信 changelog，避免丢消息
- **替身与正式对接分离**：替身 SQLite 仅用于开发联调，正式对接 LIS 主库走 `docs/integration.md` 中的字段表与切换步骤

## 项目结构

```
lab-device-sync/
├── README.md                # 本文件（产品说明）
├── README_EN.md             # 英文版（Phase 5 生成）
├── qrcode.jpg               # 公众号二维码
├── LICENSE                  # MIT
├── pyproject.toml           # Python 依赖与脚本入口
├── .env.example             # 配置项样例
├── .gitignore
├── backend/
│   ├── app/
│   │   ├── __init__.py
│   │   ├── main.py          # FastAPI 入口 + lifespan 自动建表 + 挂载所有路由
│   │   ├── database.py      # SQLAlchemy engine/session + PRAGMA foreign_keys
│   │   ├── models/          # 7 张 ORM（DeviceChannel / SyncRun / EventSubscription
│   │   │                   #  RawPayload / ChannelEvent / CriticalRule / LisTestResult）
│   │   ├── services/        # 状态机 / ASTM 解析 / HL7 解析 / 同步引擎 / 覆盖率
│   │   │                   #  webhook_dispatcher / critical_engine / channel_handshake
│   │   ├── schemas/         # Pydantic v2 入参出参（channel / run / subscription /
│   │   │                   #  critical_rule / dashboard / common）
│   │   ├── repositories/    # 7 个 repository 类（CRUD 抽象，对应每张表）
│   │   ├── api/             # REST 路由（channels / runs / subscriptions /
│   │   │                   #  dashboard / critical_rules）
│   │   └── workers/         # APScheduler 后台 worker（按 cron 拉取 + 探活）
│   ├── scripts/
│   │   └── gen_samples.py   # 30 ASTM + 20 HL7 ORU 脱敏样例生成器
│   ├── tests/               # 22 个 pytest 文件：models / parsers / state_machine /
│   │                       #  sync_engine / coverage / webhook_dispatcher / schemas /
│   │                       #  repositories / api.* / cli / integration_e2e /
│   │                       #  contract_astm / contract_hl7 / golden_state_machine /
│   │                       #  scheduler / channel_handshake / critical_engine / samples
│   └── tests/snapshots/     # ASTM / HL7 字段快照（contract test）
├── cli/
│   ├── __init__.py
│   └── lds.py               # Typer CLI：channels register / runs list·retry·replay-payload
│                           #  / dashboard coverage·rules
├── frontend/                # Vite + React 18 + TypeScript + Tailwind + TanStack Router
│   ├── index.html
│   ├── package.json + vite.config.ts + tailwind.config.ts
│   ├── src/
│   │   ├── main.tsx
│   │   ├── lib/
│   │   │   ├── api/index.ts # channelsApi / runsApi / dashboardApi
│   │   │   │               #  subscriptionsApi / criticalRulesApi
│   │   │   └── utils.ts     # cn 类名合并
│   │   ├── components/
│   │   │   ├── ui/          # Button / Card / Table
│   │   │   ├── StatusBadge.tsx          # 四态徽章（active/error/disconnected/pending）
│   │   │   ├── ChannelForm.tsx          # 通道新增/编辑
│   │   │   └── SubscriptionForm.tsx     # 订阅新增
│   │   └── routes/
│   │       ├── index.tsx               # 首页（电梯 + 跳仪表板）
│   │       └── _authenticated/
│   │           ├── dashboard/index.tsx  # 三宫格
│   │           ├── channels/index.tsx   # 通道列表 + 表单 + 探活/重置/删除
│   │           ├── runs/index.tsx       # run 列表 + 重试按钮
│   │           ├── runs/$runId/index.tsx # run 详情 + raw_payload preview
│   │           └── subscriptions/index.tsx # 订阅列表 + 推测试
│   └── dist/                # 构建产物（Phase 7 清理时移除）
├── data/
│   └── samples/             # 脱敏样例（占位符 <EXAMPLE_PATIENT/LOT/SPECIMEN>）
│       ├── astm/            # 30 条 ASTM E1394 样例
│       └── hl7/             # 20 条 HL7 v2 ORU 样例
└── docs/
    ├── screenshots/         # 截图说明（README 引用入口）
    └── integration.md       # LIS 主库正式对接规范（HL7 ORM/ORU + ASTM E1394 字段表）
```

> **目录数**：8 张表 / 9 个 service / 7 个 repository / 5 个 REST router / 5 个前端页面 / 22 个 pytest 文件 / 50 条脱敏样例



## License

MIT

---

## 关注我们

欢迎扫码关注公众号，获取项目更新与交流加群：

![关注我们](qrcode.jpg)