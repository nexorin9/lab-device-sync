# LIS 主库正式对接规范

> 本文档规定「检验仪器数据同步系统」（lab-device-sync）与医院 LIS 主库正式对接的字段表与切换步骤。当前 round 的替身（SQLite + `data/samples/*.txt`）用于开发联调；正式对接时按本文档切换到 PostgreSQL + TCP socket / 串口 / MLLP 通道。

---

## 1. 替身与正式对接边界

| 维度 | 替身（当前） | 正式对接 |
|------|--------------|----------|
| 元数据库（channel / run / 订阅 / 事件） | SQLite (`data/lab-device-sync.db`) | PostgreSQL ≥ 13（推荐 15） |
| 仪器数据承载 | `data/samples/{astm,hl7}/sample-*.txt` 文件 | TCP socket / 串口 / MLLP 通道 |
| LIS 替身表 | `lis_test_result`（同 DB） | LIS 主库 `lis_test_result` 表（独立库 `LIS_DATABASE_URL`） |
| 握手协议 | `file://` 路径校验 | ASTM E1394 ENQ/ACK + HL7 v2 MSH QRY/ACK |
| 报文输入 | 一次性读取全部文件 | 流式 socket read，按 ASTM L 记录或 HL7 段边界切分 |

**禁止**把替身 SQLite 当作最终对接边界；`LIS_DATABASE_URL` 与 `DATABASE_URL` 必须分离。

---

## 2. 元数据库 schema（SQLAlchemy 2.x）

> 元数据库与 LIS 主库是**两套独立库**；切换 PostgreSQL 只换 `DATABASE_URL`，不改 ORM 定义。

```ini
# .env（替身 → 正式）
DATABASE_URL=postgresql+psycopg://lab_device_sync:LAB_SYNC_PWD@db-hospital:5432/lab_device_sync
LIS_DATABASE_URL=postgresql+psycopg://lis_sync:LIS_RO_PWD@db-lis:5432/lis  # 只读视图 / 物化视图
```

七张表（`backend/app/models/*.py`）：

| 表 | 关键字段 | 唯一索引 | 外键 CASCADE |
|----|----------|----------|--------------|
| `device_channel` | id / manufacturer / model / device_serial / protocol / endpoint / status / timezone / probe_backoff_seconds / last_synced_at / created_at / updated_at | `(manufacturer, model, device_serial)` | — |
| `sync_run` | id / channel_id / source / status / started_at / finished_at / items_in / items_out / duration_ms / payload_hash / payload_size / last_error | — | channel_id → device_channel.id（cascade） |
| `raw_payload` | id / channel_id / run_id / received_at / payload_hash / payload_size / preview | — | channel_id / run_id（cascade） |
| `event_subscription` | id / target_url / event_type / secret / enabled / created_at / last_delivery_at / last_delivery_status / last_dead_letter | — | — |
| `channel_event` | id / channel_id / run_id / subscription_id / event_type / payload(json) / attempt / status_code / dead_letter / created_at | — | channel_id / run_id / subscription_id（SET NULL，保留审计） |
| `critical_rule` | id / channel_id（可空） / test_code / operator / threshold / severity / enabled / priority / note | — | channel_id（cascade） |
| `lis_test_result` | id / specimen_id / patient_id / test_code / value / unit / reference_range / abnormal_flag / critical_flag / severity / channel_id / run_id / received_at | — | channel_id / run_id（cascade） |

### PostgreSQL 切换步骤

```bash
# 1. 安装驱动（pyproject.toml 已声明 psycopg[binary]）
pip install -e ".[dev]"

# 2. 创建元数据库
psql -h db-hospital -U postgres -c "CREATE DATABASE lab_device_sync OWNER lab_device_sync;"

# 3. 切换 .env
sed -i '' 's|^DATABASE_URL=.*|DATABASE_URL=postgresql+psycopg://lab_device_sync:***@db-hospital:5432/lab_device_sync|' .env

# 4. 启动期自动建表（lifespan）
uvicorn backend.app.main:app --host 0.0.0.0 --port 8000
# 或显式：python cli/lds.py version
```

> **注意点**：SQLite 默认 `PRAGMA foreign_keys=ON`（`backend/app/database.py` 已加 connect 事件监听）；PostgreSQL 默认 `ON DELETE CASCADE` 生效，**删 channel 同步清 SyncRun / RawPayload / LisTestResult**，`ChannelEvent` 因 `SET NULL` 保留为审计。

---

## 3. LIS 主库正式对接（`LIS_DATABASE_URL`）

> 当前 round 的 `lis_test_result` 与元数据库共用 SQLite；正式对接时**必须**把 `lis_test_result` 拆到 LIS 主库（通过物化视图 / 触发器同步），`sync_engine` 不直写 LIS 主库，而是写 `LIS_DATABASE_URL` 指定的只读接收表（再由 LIS 内部 ETL 转入正式表）。

### 3.1 入站字段表（ASTM E1394 line-based）

ASTM 解析层（`backend/app/services/astm_parser.py`）从 R 记录抽取以下字段，写入 `lis_test_result`：

| `lis_test_result` 字段 | ASTM R 记录字段位置 | 含义 | 备注 |
|------------------------|---------------------|------|------|
| `specimen_id` | 上下文 O 记录 f-2（`^^^test_code^^^specimen_id`） | 标本号 | 缺失 → 写 `UNKNOWN_SPECIMEN` |
| `patient_id` | 上下文 P 记录 f-2 | 患者标识 | 脱敏占位 `<EXAMPLE_PATIENT>` |
| `test_code` | R 记录 f-2 第三 `^` 后成分 | 检验项目 | 与 HL7 OBX-3 等价 |
| `value` | R 记录 f-3 | 结果值 | 字符串原值 |
| `unit` | R 记录 f-4 | 单位 | — |
| `reference_range` | R 记录 f-5 | 参考区间 | — |
| `abnormal_flag` | R 记录 f-6 | 异常旗标（H/L/HH/LL/A/AA/N） | — |
| `result_status` | R 记录 f-8 | F/P/C/X | — |
| `completed_at` | R 记录 f-9（YYYYMMDDHHMMSS） | 完成时间 | UTC |
| `critical_flag` | 由 `abnormal_flag` 判定（H/L/HH/LL/A/AA → True） | 仪器危急旗标 | 与 `severity="critical"` 等价 |
| `severity` | 由 `critical_engine.assess_record` 二次判定 | 危急值严重度 | info / warn / critical |
| `run_id` | FK → `sync_run.id` | 同步 run 流水 | 必填，便于溯源 |
| `channel_id` | FK → `device_channel.id` | 来源仪器通道 | 必填 |
| `received_at` | `sync_run.started_at` | 入库时间 | UTC |

### 3.2 入站字段表（HL7 v2 ORU/ORM）

HL7 解析层（`backend/app/services/hl7_parser.py`）从 OBX 段抽取以下字段：

| `lis_test_result` 字段 | HL7 v2 段.字段 | 含义 | 备注 |
|------------------------|-----------------|------|------|
| `specimen_id` | OBR-2（placer）/ OBR-3（filler） | 标本号 | placer 优先，缺失回退 filler |
| `patient_id` | PID-3（CX.1） | 患者标识 | 脱敏占位 `<EXAMPLE_PATIENT>` |
| `test_code` | OBX-3（CE.2） | 检验项目 | 缺失回退 CE.1 |
| `value` | OBX-5 | 结果值 | 字符串原值 |
| `unit` | OBX-6（CE.1） | 单位 | — |
| `reference_range` | OBX-7（ST） | 参考区间 | — |
| `abnormal_flag` | OBX-8（IS / HL7 表 0078） | 异常旗标 | — |
| `result_status` | OBX-11 | F/P/C/X | — |
| `completed_at` | OBR-22 / OBX-14 | 完成时间 | UTC |
| `critical_flag` | 由 `abnormal_flag` 判定 | 仪器危急旗标 | — |
| `severity` | `critical_engine.assess_record` | 危急值严重度 | — |
| `run_id` / `channel_id` / `received_at` | 同 ASTM | 同步流溯源 | 必填 |

### 3.3 出站字段表（HL7 v2 ORM/ORU → LIS 主库）

> 当前 round **不**直连 LIS 出站；正式对接时由 LIS 内部 ETL 把 `lis_test_result` 行回放为 HL7 ORU 消息，喂给 LIS 主库的下游系统（如 EMR、报告工作站）。本节给出 ORU 出站模板的字段约定，供 LIS ETL 团队参考：

```hl7
MSH|^~\&|LDS|LabSync|LIS|LIS_Main|{timestamp}||ORU^R01|{msg_id}|P|2.5
PID|||{patient_id}|||<EXAMPLE_PATIENT>|||||
OBR|1|{placer_order}|{filler_order}|||{collected_at}||||||||||||||||{completed_at}
OBX|1|ST|{test_code}^^{test_name}||{value}|{unit}|{ref_range}|{abnormal_flag}|||{status}|||{completed_at}
OBX|...  (多个 OBX 重复)
```

| 字段 | 来源 | 备注 |
|------|------|------|
| `{patient_id}` | `lis_test_result.patient_id` | 已脱敏占位 |
| `{test_code}` | `lis_test_result.test_code` | CE.1（code） |
| `{value}` | `lis_test_result.value` | 字符串原值 |
| `{unit}` | `lis_test_result.unit` | CE.1 |
| `{ref_range}` | `lis_test_result.reference_range` | ST |
| `{abnormal_flag}` | `lis_test_result.abnormal_flag` | HL7 表 0078 |
| `{critical_flag}` | `lis_test_result.critical_flag` | 写为 OBX-8 旗标 + 自定义 Z 段 |

### 3.4 LIS 主库 DDL 模板（参考）

```sql
-- 在 LIS 主库建接收表（独立 schema 或独立库）
CREATE SCHEMA IF NOT EXISTS lab_sync_landing;

CREATE TABLE lab_sync_landing.lis_test_result (
    id              BIGSERIAL PRIMARY KEY,
    specimen_id     TEXT        NOT NULL,
    patient_id      TEXT,
    test_code       TEXT        NOT NULL,
    value           TEXT,
    unit            TEXT,
    reference_range TEXT,
    abnormal_flag   TEXT,
    result_status   TEXT,
    completed_at    TIMESTAMPTZ,
    critical_flag   BOOLEAN     NOT NULL DEFAULT FALSE,
    severity        TEXT        CHECK (severity IN ('info','warn','critical')),
    channel_id      BIGINT      NOT NULL,
    run_id          BIGINT      NOT NULL,
    received_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    payload_hash    TEXT,
    UNIQUE (specimen_id, test_code, channel_id, run_id)
);

CREATE INDEX idx_lis_test_completed ON lab_sync_landing.lis_test_result (completed_at);
CREATE INDEX idx_lis_test_critical  ON lab_sync_landing.lis_test_result (critical_flag) WHERE critical_flag;
```

---

## 4. 仪器通道接入规范

### 4.1 通道登记 API

`POST /api/v1/channels`（入参 `DeviceChannelCreate`，见 `backend/app/schemas/channel.py`）：

| 字段 | 必填 | 校验 | 示例 |
|------|------|------|------|
| `manufacturer` | ✓ | 1–64 字符 | `Roche` |
| `model` | ✓ | 1–64 字符 | `cobas c701` |
| `device_serial` | ✓ | `^[A-Za-z0-9\-_.]+$`（1–64 字符） | `DEV-<EXAMPLE>` |
| `protocol` | ✓ | 枚举：`astm` / `hl7_orm` / `hl7_oru` / `serial` | `astm` |
| `endpoint` | ✗ | 默认 `file://`；正式对接 `tcp://host:port` 或 `serial:///dev/ttyUSB0` | `tcp://10.0.0.10:5000` |
| `timezone` | ✗ | 默认 `Asia/Shanghai` | `Asia/Shanghai` |

### 4.2 endpoint scheme 约定

| scheme | 协议层 | 握手策略 | 适用仪器 |
|--------|--------|----------|----------|
| `file://...` | file sample reader（T6 替身） | 路径存在性校验 | 开发联调 |
| `tcp://host:port` | TCP socket | ASTM ENQ/ACK；HL7 MSH QRY/ACK | 罗氏 / 雅培 / 西门子（以太网） |
| `serial:///dev/ttyUSB0` | serial | ASTM ENQ/ACK；HL7 MSH QRY/ACK | 老式串口仪器 |
| `mllp://host:port` | MLLP（Minimal Lower Layer Protocol） | HL7 v2 over TCP（帧头 `\x0b` + 帧尾 `\x1c\x0d`） | HL7-only 仪器 |

### 4.3 握手状态机迁移

```
pending --probe ok--> active
       --probe fail-> error
active --heartbeat ok--> active (no-op)
       --heartbeat fail--> disconnected (probe_backoff_seconds ×2, 上限 3600s)
       --manual reset--> pending
error --probe ok--> active
      --manual reset--> pending
disconnected --probe ok--> active
             --probe fail--> error
```

---

## 5. 危急值事件出站规范

### 5.1 webhook 推送（webhook_dispatcher）

| 字段 | 来源 | 备注 |
|------|------|------|
| `event_type` | `device.critical_value` / `device.connected` / `device.disconnected` / `device.sync_failed` | 4 类固定 |
| `delivery_id` | uuid4 hex（16 字符） | 接收方幂等键 |
| `occurred_at` | UTC ISO8601 | — |
| `data.channel_id` | `device_channel.id` | — |
| `data.run_id` | `sync_run.id` | — |
| `data.specimen_id` / `test_code` / `value` / `unit` / `severity` | 危急值 record 字段 | 脱敏占位 |

### 5.2 HMAC 签名 + 退避

```http
POST {target_url} HTTP/1.1
X-LDS-Signature: hmac-sha256={hex(secret)}
X-LDS-Event: device.critical_value
X-LDS-Delivery: {delivery_id}
X-LDS-Timestamp: {occurred_at}
Content-Type: application/json

{"event_type": "...", "data": {...}}
```

| 项 | 值 |
|----|----|
| 算法 | HMAC-SHA256（小写 hex） |
| 头名 | `X-LDS-Signature` |
| 接收方验签 | `hmac.compare_digest(secret, hex)`（防时序攻击） |
| 退避 | `1s / 4s / 16s`（共 3 次尝试） |
| 死信 | 3 次仍失败 → `EventSubscription.last_dead_letter` + `ChannelEvent.dead_letter=True` |
| 重试语义 | `2xx` 成功；`408 / 429 / 5xx / 超时 / 网络错误` 重试；其余 `4xx` 不重试（订阅方配置错误） |

---

## 6. 替身 → 正式对接 切换 checklist

- [ ] 安装 PostgreSQL ≥ 13，建 `lab_device_sync` 数据库
- [ ] 切换 `DATABASE_URL` 到 PostgreSQL
- [ ] 启动 FastAPI，lifespan 自动建表 + 注册事件类型
- [ ] 与 LIS DBA 协调 `LIS_DATABASE_URL`（接收表 `lab_sync_landing.lis_test_result`）
- [ ] 修改 `backend/app/services/sync_engine._record_to_lis_result`：当 `LIS_DATABASE_URL` 非空时改写 LIS 接收表（保持字段契约）
- [ ] 把 `data/samples/*.txt` 替身路径改为真实 `tcp://...` / `serial://...` 端点（`POST /api/v1/channels` PATCH）
- [ ] 跑一次 `pytest backend/tests/test_integration_e2e.py` 端到端验证：50 条样例 → LIS 接收表 → 仪表板三宫格
- [ ] 跑 `pytest backend/tests/test_contract_astm.py` + `test_contract_hl7.py` 守住 30 + 20 条样例解析行为不变
- [ ] 信息科登记第一批仪器通道（建议 ≤ 5 台），观察 24h 探活节拍与退避触发
- [ ] 护士站 / HIS 端实现 HMAC 验签（参考 `backend/app/services/webhook_dispatcher.verify_signature`）
- [ ] 飞检 / 内审前打印 `sync_run` 表与 `channel_event` changelog 作为审计证据

---

## 7. 安全与合规

- **替身 SQLite 文件不入库**：`.gitignore` 已排除 `data/*.db`；CI 跑测时用 `:memory:` 替身
- **HMAC secret 不入库**：`event_subscription.secret` 入库但**不**出现在 API 响应与 CLI 输出（`EventSubscriptionOut.secret` 已 `exclude=True`）
- **webhook URL 白名单**：院内订阅端通常 `*.hospital.local` 或 `10.0.0.0/8`；可在 reverse proxy 层加 ACL（不在产品代码范围）
- **审计追溯**：`channel_event` append-only changelog 保留所有推送尝试（含失败原因）；`lis_test_result.run_id` 字段让每条 LIS 数据可溯源到具体 run / channel / payload
