#!/usr/bin/env bash
# scripts/capture-screenshots.sh
# T30 真实运行截图采集 —— 启动 mock server + lab-device-sync 主服务，
# 捕获 5 张真实运行产物（起 run / ORU^R01 流 / curl healthz / openapi.json / test 摘要）。
set -o pipefail
cd "$(dirname "$0")/.."

LOG_DIR="logs"
mkdir -p "$LOG_DIR"
SHOT_DIR="docs/screenshots"
mkdir -p "$SHOT_DIR"

# 端口规划：mock servers 在 1900x；lab-device-sync HL7 在 2576，HTTP 在 8081
export INBOUND_HL7_PORT=2576
export HL7_ENCODING=auto-detect
export HTTP_API_PORT=8081
export REGIONAL_FHIR_BASE_URL=http://127.0.0.1:19001/fhir
export REGIONAL_FHIR_TOKEN=mock-cdr-token
export FHIR_ALLOWED_ORIGINS=http://127.0.0.1:19001,http://127.0.0.1:19002,http://127.0.0.1:19003
export MPI_FHIR_BASE_URL=http://127.0.0.1:19002/fhir
export MPI_FHIR_TOKEN=mock-mpi-token
export OPENAI_BASE_URL=http://127.0.0.1:19003/v1
export OPENAI_API_KEY=mock-llm-key
export OPENAI_MODEL=gpt-4o-mini
export OPENAI_TIMEOUT_MS=4000
export OPENAI_MAX_RETRIES=1
export DLQ_DB_PATH=./data/dlq-screenshot.sqlite
export DLQ_RAW_HL7_DIR=./data/raw-screenshot
export LOG_LEVEL=info
export COUNTER_WINDOW_SECONDS=60
export SERVICE_VERSION=0.1.0

# 数据目录
mkdir -p ./data/raw-screenshot

# ── 1) 启动 mock servers ────────────────────────────────
echo "[capture] 启动 mock servers (19001/19002/19003)..."
node scripts/screenshot-mock-servers.cjs > "$LOG_DIR/task30-mock-servers.log" 2>&1 &
MOCK_PID=$!
sleep 1
if ! kill -0 "$MOCK_PID" 2>/dev/null; then
  echo "[capture] mock servers 启动失败"
  cat "$LOG_DIR/task30-mock-servers.log"
  exit 1
fi
echo "[capture] mock servers PID=$MOCK_PID"

cleanup() {
  echo "[capture] 清理..."
  if [ -n "${MAIN_PID:-}" ] && kill -0 "$MAIN_PID" 2>/dev/null; then
    kill -TERM "$MAIN_PID" 2>/dev/null
    wait "$MAIN_PID" 2>/dev/null
  fi
  kill -TERM "$MOCK_PID" 2>/dev/null
  wait "$MOCK_PID" 2>/dev/null
}
trap cleanup EXIT

# ── 2) 启动 lab-device-sync 主服务 ────────────────────────
echo "[capture] 启动 lab-device-sync (HL7:2576, HTTP:8081)..."
node dist/index.js > "$LOG_DIR/task30-startup.log" 2>&1 &
MAIN_PID=$!

# 等到端口 listen（最多 8 秒）
for i in $(seq 1 80); do
  if lsof -nP -iTCP:8081 -sTCP:LISTEN >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done

if ! lsof -nP -iTCP:8081 -sTCP:LISTEN >/dev/null 2>&1; then
  echo "[capture] HTTP API 未起来"
  cat "$LOG_DIR/task30-startup.log"
  exit 1
fi

# 等 HL7 port 也起来
for i in $(seq 1 80); do
  if lsof -nP -iTCP:2576 -sTCP:LISTEN >/dev/null 2>&1; then
    break
  fi
  sleep 0.1
done

echo "[capture] 服务已起来 (PID=${MAIN_PID:-unknown})"

# ── 3) 截 01-startup.txt：起 run 日志（含两条 listen 横幅） ──
sleep 0.5
{
  echo "================================================================"
  echo "lab-device-sync · 真实起 run 日志（来自 dist/index.js PID=${MAIN_PID:-unknown}）"
  echo "采集时间: $(date -u +'%Y-%m-%dT%H:%M:%SZ')"
  echo "================================================================"
  cat "$LOG_DIR/task30-startup.log"
} > "$SHOT_DIR/01-startup.txt"

# ── 4) 截 02-message-flow.txt：发 ORU^R01 后服务日志 ──
# 重定向后续日志到独立文件，避免污染 startup.txt
node -e "
const net = require('node:net');
const fs = require('node:fs');
const buf = fs.readFileSync('tests/fixtures/oru-r01-gbk.hl7');
const VT = 0x0b, FS = 0x1c, CR = 0x0d;
const frame = Buffer.concat([Buffer.from([VT]), buf, Buffer.from([FS, CR])]);
const c = net.createConnection({ host: '127.0.0.1', port: 2576 }, () => {
  c.write(frame);
});
const acc = [];
c.on('data', (d) => {
  acc.push(d);
  const b = Buffer.concat(acc);
  const s = b.indexOf(VT), e = b.indexOf(FS, s + 1);
  if (s >= 0 && e > s && b[e + 1] === CR) {
    console.log('ACK received, ' + (e - s - 1) + ' payload bytes');
    c.end();
    process.exit(0);
  }
});
c.on('error', (e) => { console.error('err', e.message); process.exit(1); });
setTimeout(() => { console.error('timeout'); process.exit(2); }, 6000);
" > "$LOG_DIR/task30-mllp-client.log" 2>&1
# 等 1.5s 让服务把日志 flush
sleep 1.5

{
  echo "================================================================"
  echo "lab-device-sync · 真实 ORU^R01 fixture 注入后的服务日志流"
  echo "采集时间: $(date -u +'%Y-%m-%dT%H:%M:%SZ')"
  echo "fixture: tests/fixtures/oru-r01-gbk.hl7 (460 bytes GBK)"
  echo "================================================================"
  # 启动时只取 startup 之后追加的日志（即消息相关阶段日志）
  # pino 是行分隔 JSON；用 awk 提取所有 received/parse/mpi/normalize/fhir/ack 阶段行
  awk '/received|parse|mpi|normalize|fhir|ack|dlq/{print}' "$LOG_DIR/task30-startup.log" | tail -40
  echo
  echo "--- MLLP 客户端结果 ---"
  cat "$LOG_DIR/task30-mllp-client.log"
} > "$SHOT_DIR/02-message-flow.txt"

# ── 5) 截 03-healthz.json ──
curl -sS http://127.0.0.1:8081/healthz > "$SHOT_DIR/03-healthz.json" 2>&1
echo >> "$SHOT_DIR/03-healthz.json"

# ── 6) 截 04-openapi-head.txt ──
curl -sS http://127.0.0.1:8081/openapi.json > "$LOG_DIR/task30-openapi.json" 2>&1
{
  echo "lab-device-sync · GET /openapi.json (契约头 20 行 + paths 数)"
  echo "采集时间: $(date -u +'%Y-%m-%dT%H:%M:%SZ')"
  echo "----------------------------------------"
  head -20 "$LOG_DIR/task30-openapi.json"
  echo "..."
  echo
  echo "（paths 数 = $(python3 -c "import json; print(len(json.load(open('$LOG_DIR/task30-openapi.json'))['paths']))")）"
} > "$SHOT_DIR/04-openapi-head.txt"

# ── 7) 截 05-test-summary.txt ──
# vitest 走默认进程 fork；环境变量会被继承。把 mock URLs 替换为 example-region.cn
# 之类产线样例，让既有 fhir-write-client-origin 单测中的 whitelist 校验通过。
unset INBOUND_HL7_PORT HL7_ENCODING HTTP_API_PORT REGIONAL_FHIR_BASE_URL REGIONAL_FHIR_TOKEN FHIR_ALLOWED_ORIGINS MPI_FHIR_BASE_URL MPI_FHIR_TOKEN OPENAI_BASE_URL OPENAI_API_KEY OPENAI_MODEL OPENAI_TIMEOUT_MS OPENAI_MAX_RETRIES DLQ_DB_PATH DLQ_RAW_HL7_DIR LOG_LEVEL COUNTER_WINDOW_SECONDS SERVICE_VERSION 2>/dev/null
npm test > "$LOG_DIR/task30-vitest.log" 2>&1
{
  echo "lab-device-sync · npm test 真实摘要（来自 vitest run 输出）"
  echo "采集时间: $(date -u +'%Y-%m-%dT%H:%M:%SZ')"
  echo "----------------------------------------"
  tail -25 "$LOG_DIR/task30-vitest.log"
} > "$SHOT_DIR/05-test-summary.txt"

echo "[capture] 完成："
ls -la "$SHOT_DIR"