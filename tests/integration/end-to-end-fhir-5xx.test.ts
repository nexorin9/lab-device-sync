/**
 * tests/integration/end-to-end-fhir-5xx.test.ts
 * T28 端到端契约测试场景 2 —— FHIR 5xx → DLQ → replay（验收故事 B：失败不静默改数据）。
 *
 * 端到端验证：
 *   1. net.connect → 发 VT+oru-r01-gbk.hl7(GBK)+FS+CR → HL7 server 接收
 *   2. 解析 → MPI resolved → LLM 归一 × 3 → FhirWriteClient.post(Patient) → 上游 FHIR 持续 503
 *   3. FhirWriteClient 退避 3 次（500ms / 1.5s / 3s）后抛 FhirUnavailableError
 *   4. pipeline 捕获 → DLQ write (reason=fhir_unavailable) + 写 AE ACK
 *   5. HL7 ACK 含 MSA|AE|<msh10> + 错误码
 *   6. 上游 FHIR 恢复后 → POST /dlq/{accession}/replay 触发 replay
 *   7. replay 内重跑 pipeline → FhirWriteClient 成功 → 返回 written=true + fhir_id
 *   8. DLQ 中该条仍可见（审计可追），但故障状态被标注；replay 不会自动 purge
 *
 * 关键不变量（lab-ops-console 教训 — 静默丢数据 / 静默改数据）：
 *   - FHIR 持续 503 → 不静默丢消息，必须写 DLQ + AE ACK
 *   - 4 次尝试均 503（含 initial + 3 retries）后方判定 fhir_unavailable
 *   - DLQ 写入后 raw HL7 仍落盘，replay 时可读回
 *   - replay 永不吞错：pipeline 抛错或 FHIR 仍失败时返回 written=false
 *
 * 与端到端 happy-path 测试的不同点：
 *   - mock CDR server 用一个状态机 mode='fail' | 'success' 切换
 *   - onEvent 钩子捕获 fhir_attempt / fhir_backoff / fhir_unavailable 序列做 pino 等价断言
 *   - FhirWriteClient 重试次数保留默认 3，initialBackoffMs=10 + sleepFn 返回立刻，
 *     但仍断言 lastError.attempts 等于 4（初始 + 3 退避后仍失败）
 *
 * 注意：使用本地 HTTP server 模拟外部依赖（替代 nock），原因与 T27 相同 —— nock 13.x
 * 与 Node 26 native fetch (undici) 不兼容。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { readFileSync } from 'node:fs';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import request from 'supertest';
import Database from 'better-sqlite3';
import iconv from 'iconv-lite';

import { startHl7Server, type StartedHl7Server } from '../../src/hl7/server';
import { wrapFrame, VT } from '../../src/hl7/connection';
import { buildAck, type AckCode } from '../../src/hl7/ack';
import { decodeHl7Content, type EncodingName } from '../../src/hl7/encoding';
import { parseHl7Message } from '../../src/hl7/parser';
import { RollingCounters } from '../../src/observability/counters';
import { buildLogger } from '../../src/observability/logger';
import { DlqStore } from '../../src/dlq/store';
import {
  processMessage,
  buildPipelineDeps,
  bindReplayPipeline,
  type PipelineDeps,
  type PipelineContext,
} from '../../src/pipeline';
import { FhirWriteClient } from '../../src/fhir/write-client';
import { FhirSearchClient } from '../../src/mpi/fhir-search';
import { ModelGateway } from '../../src/llm/model-gateway';
import { buildApp } from '../../src/http/server';
import {
  parseConfig,
  _resetConfigCache,
  type AppConfig,
} from '../../src/config';

const FIXTURE_PATH = path.resolve(__dirname, '../fixtures/oru-r01-gbk.hl7');
const OPENAPI_PATH = path.resolve(__dirname, '../../openapi.yaml');

const EXPECTED_MSH10 = 'MSG20261108-001';
const EXPECTED_ACCESSION = 'A20261108-001';
const EXPECTED_PATIENT_IDENTIFIER = 'MRN20261108001';

// ─── 辅助：发送 MLLP 帧并接收 ACK ──────────────────────────────
function sendMllpAndReceiveAck(
  port: number,
  payloadBytes: Buffer
): Promise<{ ackPayload: Buffer; rawFrame: Buffer }> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ host: '127.0.0.1', port }, () => {
      client.write(wrapFrame(payloadBytes));
    });
    const acc: Buffer[] = [];
    const timer = setTimeout(() => {
      try {
        client.destroy();
      } catch {
        /* noop */
      }
      reject(new Error('ACK read timeout (5000ms)'));
    }, 5000);

    client.on('data', (d: Buffer) => {
      acc.push(d);
      const buf = Buffer.concat(acc);
      const startIdx = buf.indexOf(VT);
      const fsIdx = buf.indexOf(0x1c, startIdx + 1);
      if (startIdx >= 0 && fsIdx > startIdx && buf[fsIdx + 1] === 0x0d) {
        clearTimeout(timer);
        const ackPayload = buf.subarray(startIdx + 1, fsIdx);
        const rawFrame = buf.subarray(startIdx, fsIdx + 2);
        resolve({ ackPayload, rawFrame });
        client.end();
      }
    });
    client.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// ─── HL7 handler 工厂（同 happy-path 形态）───────────────────────
function makePipelineHandler(deps: PipelineDeps, defaultEncoding: EncodingName = 'GBK') {
  return async (
    frame: Buffer
  ): Promise<{ success: boolean; ackBytes: Buffer; ackCode: AckCode }> => {
    let encoding: EncodingName = defaultEncoding;
    const utf8Preview = decodeHl7Content(frame, 'UTF-8');
    const mshLine = utf8Preview.split(/\r|\n/)[0] ?? '';
    if (mshLine.startsWith('MSH|')) {
      const fields = mshLine.split('|');
      const msh18 = fields[17] ?? '';
      const up = msh18.toUpperCase().trim();
      if (up === 'GBK' || up === 'GB2312') encoding = 'GBK';
      else if (up === 'GB18030') encoding = 'GB18030';
      else if (up === 'UNICODE' || up === 'UTF-8' || up === 'UTF8') encoding = 'UTF-8';
    }

    const text = decodeHl7Content(frame, encoding);

    let hl7;
    try {
      hl7 = parseHl7Message(text);
    } catch {
      const ack = buildAck({
        success: false,
        msh10: 'UNKNOWN',
        encoding,
        errorCode: '206',
        errorMessage: 'parse_failed',
      });
      return { success: false, ackBytes: ack.payload, ackCode: 'AE' };
    }

    const ctx: PipelineContext = {
      msh10: hl7.msh.controlId,
      receivedAt: '2026-11-08T10:30:00Z',
    };
    const utf8Buffer = Buffer.from(text, 'utf-8');
    const result = await processMessage(utf8Buffer, ctx, deps);

    const ackCode: AckCode = result.ack?.kind ?? (result.status === 'written' ? 'AA' : 'AE');
    const ack = buildAck({
      success: ackCode === 'AA',
      msh10: ctx.msh10,
      encoding,
      errorCode: result.ack?.errorCode,
    });
    return { success: ackCode === 'AA', ackBytes: ack.payload, ackCode };
  };
}

// ─── Mock FHIR (CDR) 状态机 ──────────────────────────────────────
interface CdrMockState {
  server: http.Server;
  port: number;
  baseUrl: string;
  origin: string;
  /** 'fail' = 所有 POST 都返回 503；'success' = 所有 POST 都返回 201 */
  mode: 'fail' | 'success';
  /** 真实模式切换时累计：每个资源类型 POST 次数 */
  postCounts: Record<'Patient' | 'Observation' | 'DiagnosticReport', number>;
  /** 真实模式切换时累计：每个资源类型最后一次请求体（可选） */
  lastBodies: unknown[];
}

function startCdrMockServer(state: CdrMockState): Promise<void> {
  state.postCounts = { Patient: 0, Observation: 0, DiagnosticReport: 0 };
  state.lastBodies = [];

  const server = http.createServer((req, res) => {
    const url = req.url ?? '';
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf-8');
    });
    req.on('end', () => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(body);
      } catch {
        parsed = {};
      }

      const send = (status: number, payload: object, location?: string): void => {
        const headers: Record<string, string> = {
          'Content-Type': 'application/fhir+json',
          'Access-Control-Allow-Origin': '*',
        };
        if (location) headers.Location = location;
        res.writeHead(status, headers);
        res.end(JSON.stringify(payload));
      };

      const isFhirPost =
        req.method === 'POST' &&
        (url === '/fhir/Patient' ||
          url === '/fhir/Observation' ||
          url === '/fhir/DiagnosticReport');

      if (!isFhirPost) {
        send(404, { error: 'NOT_FOUND', message: `${req.method} ${url} not found` });
        return;
      }

      const resourceType = url.replace('/fhir/', '') as
        | 'Patient'
        | 'Observation'
        | 'DiagnosticReport';
      state.postCounts[resourceType] += 1;
      state.lastBodies.push(parsed);

      if (state.mode === 'fail') {
        // 持久 5xx — 触发重试
        send(503, {
          resourceType: 'OperationOutcome',
          issue: [
            {
              severity: 'error',
              code: 'transient',
              diagnostics: `mock upstream unavailable (${resourceType} attempt ${state.postCounts[resourceType]})`,
            },
          ],
        });
        return;
      }

      const p = parsed as { identifier?: Array<{ value?: string }> };
      const idValue = p.identifier?.[0]?.value ?? 'unknown';
      send(201, {
        resourceType,
        id: `${resourceType.slice(0, 3).toLowerCase()}-${idValue}`,
        meta: { versionId: '1' },
        status: 'final',
      });
    });
  });

  return new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (typeof addr === 'object' && addr) {
        state.server = server;
        state.port = addr.port;
        state.baseUrl = `http://127.0.0.1:${addr.port}/fhir`;
        state.origin = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
}

function startMpiMockServer(): Promise<{
  server: http.Server;
  port: number;
  baseUrl: string;
  origin: string;
}> {
  const server = http.createServer((req, res) => {
    const send = (status: number, payload: object): void => {
      res.writeHead(status, {
        'Content-Type': 'application/fhir+json',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(JSON.stringify(payload));
    };

    if (req.method === 'GET' && (req.url ?? '').startsWith('/fhir/Patient')) {
      send(200, {
        resourceType: 'Bundle',
        type: 'searchset',
        total: 1,
        entry: [
          {
            fullUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/fhir/Patient/region-001`,
            resource: {
              resourceType: 'Patient',
              id: 'region-001',
              identifier: [
                { system: 'urn:oid:2.16.156.100.1', value: EXPECTED_PATIENT_IDENTIFIER },
              ],
              name: [{ family: '张', given: ['三'], use: 'official' }],
              birthDate: '1985-03-15',
            },
          },
        ],
      });
      return;
    }
    send(404, { error: 'NOT_FOUND', message: `${req.method} ${req.url} not found` });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        server,
        port,
        baseUrl: `http://127.0.0.1:${port}/fhir`,
        origin: `http://127.0.0.1:${port}`,
      });
    });
  });
}

function startLlmMockServer(): Promise<{
  server: http.Server;
  port: number;
  baseUrl: string;
  origin: string;
  callCount: { count: number };
}> {
  const callCount = { count: 0 };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf-8');
    });
    req.on('end', () => {
      callCount.count += 1;
      const loinc = '6690-2';
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${callCount.count}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'gpt-4o-mini',
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: JSON.stringify({
                  loinc_code: loinc,
                  icd10_code: null,
                  display_cn: '白细胞计数',
                }),
              },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100 },
        })
      );
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as { port: number }).port;
      resolve({
        server,
        port,
        baseUrl: `http://127.0.0.1:${port}/v1`,
        origin: `http://127.0.0.1:${port}`,
        callCount,
      });
    });
  });
}

function closeHttpServer(s: http.Server): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!s) {
      resolve();
      return;
    }
    s.close(() => resolve());
  });
}

// ─── 端到端测试主流程 ──────────────────────────────────────────
describe('端到端契约测试 · FHIR 5xx → DLQ → replay（验收故事 B）', () => {
  let hl7Server: StartedHl7Server;
  let counters: RollingCounters;
  let dlqStore: DlqStore;
  let rawDir: string;
  let deps: PipelineDeps;
  let cdrMock: CdrMockState;
  let fhirWriteClient: FhirWriteClient;
  /** FhirWriteClient 事件流（pino 替代 — 离线断言） */
  let fhirEvents: Array<{ stage: string; fields: Record<string, unknown> }>;
  /** 真实 test config —— 注入进路由层 / 启动 HTTP app */
  let cfg: AppConfig;
  let app: ReturnType<typeof buildApp>['app'];
  let db: Database.Database;
  /** MPI / LLM mock 句柄 */
  let mpiMock: Awaited<ReturnType<typeof startMpiMockServer>>;
  let llmMock: Awaited<ReturnType<typeof startLlmMockServer>>;
  let initialReceived = 0;
  let initialFhirUnavailable = 0;

  beforeAll(async () => {
    cdrMock = {
      mode: 'fail',
    } as CdrMockState;
    await startCdrMockServer(cdrMock);

    mpiMock = await startMpiMockServer();
    llmMock = await startLlmMockServer();

    counters = new RollingCounters({ windowSec: 60 });
    db = new Database(':memory:');
    dlqStore = new DlqStore(db);
    dlqStore.init();

    rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-fhir-5xx-raw-'));

    fhirEvents = [];
    fhirWriteClient = new FhirWriteClient({
      baseUrl: cdrMock.baseUrl,
      token: 'test-region-token',
      allowedOrigins: [cdrMock.origin],
      maxRetries: 3,
      initialBackoffMs: 10,
      sleepFn: async () => undefined,
      onEvent: (evt) => {
        fhirEvents.push({ stage: evt.stage, fields: evt.fields ?? {} });
      },
    });

    const mpiSearch = new FhirSearchClient({
      baseUrl: mpiMock.baseUrl,
      token: 'test-mpi-token',
      allowedOrigins: [mpiMock.origin],
      maxRetries: 0,
      initialBackoffMs: 10,
      sleepFn: async () => undefined,
    });

    const modelGateway = new ModelGateway({
      baseUrl: llmMock.baseUrl,
      apiKey: 'test-llm-key',
      model: 'gpt-4o-mini',
      maxRetries: 0,
      initialBackoffMs: 10,
      sleepFn: async () => undefined,
    });

    const logger = buildLogger({
      LOG_LEVEL: 'silent',
      SERVICE_VERSION: '0.1.0-test',
    } as never);

    deps = buildPipelineDeps({
      logger,
      counters,
      dlqStore,
      mpiSearch,
      modelGateway,
      fhirWriteClient,
      rawHl7Dir: rawDir,
      now: () => new Date('2026-11-08T10:30:00Z'),
    });

    hl7Server = await startHl7Server(0, {
      handler: makePipelineHandler(deps, 'GBK'),
    });

    // ─── HTTP app + DlqStore + bound replay（用于 supertest 调 /dlq/*/replay）──
    _resetConfigCache();
    cfg = (() => {
      const env: NodeJS.ProcessEnv = {
        INBOUND_HL7_PORT: '2599',
        HTTP_API_PORT: '8099',
        REGIONAL_FHIR_BASE_URL: cdrMock.baseUrl,
        REGIONAL_FHIR_TOKEN: 'test-region-token',
        FHIR_ALLOWED_ORIGINS: cdrMock.origin,
        MPI_FHIR_BASE_URL: mpiMock.baseUrl,
        MPI_FHIR_TOKEN: 'test-mpi-token',
        OPENAI_BASE_URL: llmMock.baseUrl,
        OPENAI_API_KEY: 'test-llm-key',
        OPENAI_MODEL: 'gpt-4o-mini',
        OPENAI_TIMEOUT_MS: '4000',
        DLQ_DB_PATH: ':memory:',
        DLQ_RAW_HL7_DIR: rawDir,
        SERVICE_VERSION: '0.1.0-test',
        LOG_LEVEL: 'silent',
        COUNTER_WINDOW_SECONDS: '60',
      };
      return parseConfig(env);
    })();

    const built = buildApp({
      cfg,
      openApiPath: OPENAPI_PATH,
      deps: {
        listDlq: async (from, to, limit) => dlqStore.read(from, to, limit),
        replayDlq: (accession) =>
          dlqStore.replay(accession, bindReplayPipeline(deps)),
      },
    });
    app = built.app;
  });

  afterAll(async () => {
    await hl7Server.stop();
    dlqStore.close();
    try {
      db.close();
    } catch {
      /* noop */
    }
    try {
      fs.rmSync(rawDir, { recursive: true, force: true });
    } catch {
      /* noop */
    }
    await Promise.all([
      closeHttpServer(cdrMock.server),
      closeHttpServer(mpiMock.server),
      closeHttpServer(llmMock.server),
    ]);
  });

  // ─── 1. 初始失败：FHIR 持续 503 → DLQ + AE ACK ────────────────
  it('FHIR 5xx 持续 503 → FhirWriteClient 退避 4 次 → DLQ 写 fhir_unavailable + HL7 AE ACK', async () => {
    cdrMock.mode = 'fail';
    cdrMock.postCounts = { Patient: 0, Observation: 0, DiagnosticReport: 0 };
    fhirEvents = [];

    const beforeSnap = counters.snapshot();
    initialReceived = beforeSnap.counters.received ?? 0;
    initialFhirUnavailable = beforeSnap.counters.fhir_unavailable ?? 0;

    const raw = readFileSync(FIXTURE_PATH);
    expect(raw.length).toBe(460);

    const { ackPayload } = await sendMllpAndReceiveAck(hl7Server.port, raw);

    // ACK 含 AE + MSA-2 = MSH-10
    const ackText = iconv.decode(ackPayload, 'GBK');
    expect(ackText.split('\r')[0]).toMatch(/^MSH\|/);
    expect(ackText).toContain('MSA|AE|MSG20261108-001');

    // Patient POST 被重试 4 次（initial + 3 retries），全部 503 → FhirUnavailableError
    expect(cdrMock.postCounts.Patient).toBe(4);
    // Observation 与 DiagnosticReport 不应被请求（pipeline 在 Patient 失败时即停止）
    expect(cdrMock.postCounts.Observation).toBe(0);
    expect(cdrMock.postCounts.DiagnosticReport).toBe(0);

    // FhirWriteClient 事件序列：4 次 fhir_attempt + 4 次 fhir_unavailable（每次重试前都 emit）+ 3 次 fhir_backoff（仅 attempt < total 时）
    const attempts = fhirEvents.filter((e) => e.stage === 'fhir_attempt');
    const backoffs = fhirEvents.filter((e) => e.stage === 'fhir_backoff');
    const unavailable = fhirEvents.filter((e) => e.stage === 'fhir_unavailable');
    expect(attempts.length).toBe(4);
    expect(unavailable.length).toBe(4); // 每次失败 attempt 都 emit fhir_unavailable
    expect(backoffs.length).toBe(3); // 退避只在 attempt < total 时发生
    // 退避序列三角数列：10 × 1 / 10 × 3 / 10 × 6 = 10/30/60 ms（被 sleepFn 立即 resolve）
    expect(backoffs[0]?.fields.backoffMs).toBe(10);
    expect(backoffs[1]?.fields.backoffMs).toBe(30);
    expect(backoffs[2]?.fields.backoffMs).toBe(60);
    // 前 3 次 fhir_unavailable willRetry=true（仍会再试），最后一次 willRetry=false
    expect(unavailable[0]?.fields.willRetry).toBe(true);
    expect(unavailable[1]?.fields.willRetry).toBe(true);
    expect(unavailable[2]?.fields.willRetry).toBe(true);
    expect(unavailable[3]?.fields.willRetry).toBe(false);

    // counters 增量：received +1、fhir_unavailable +1
    const snap = counters.snapshot();
    expect(snap.counters.received).toBe(initialReceived + 1);
    expect(snap.counters.fhir_unavailable ?? 0).toBe(initialFhirUnavailable + 1);
    expect(snap.counters.written ?? 0).toBe(0);

    // DLQ 中已有该条，reason=fhir_unavailable
    const dlqEntries = dlqStore.read(
      '2026-11-08T00:00:00Z',
      '2026-11-08T23:59:59Z',
      100
    );
    expect(dlqEntries.length).toBe(1);
    expect(dlqEntries[0]?.accession).toBe(EXPECTED_ACCESSION);
    expect(dlqEntries[0]?.msh10).toBe(EXPECTED_MSH10);
    expect(dlqEntries[0]?.reason).toBe('fhir_unavailable');
    // raw HL7 已落盘（replay 必备数据）
    expect(dlqEntries[0]?.raw_hl7_path.length ?? 0).toBeGreaterThan(0);
    expect(fs.existsSync(dlqEntries[0]!.raw_hl7_path)).toBe(true);

    initialReceived = snap.counters.received ?? 0;
    initialFhirUnavailable = snap.counters.fhir_unavailable ?? 0;
  }, 10_000);

  // ─── 2. 上游恢复 + replay → DLQ 重新走 pipeline → 成功 ──────
  it('FHIR 恢复 + POST /dlq/{accession}/replay → written=true + DiagnosticReport/<id>', async () => {
    // 切到 success 模式
    cdrMock.mode = 'success';
    cdrMock.postCounts = { Patient: 0, Observation: 0, DiagnosticReport: 0 };
    fhirEvents = [];

    // 通过 HTTP route 触发 replay
    const res = await request(app)
      .post(`/dlq/${EXPECTED_ACCESSION}/replay`)
      .set('Accept', 'application/json');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      accession: EXPECTED_ACCESSION,
      written: true,
    });
    expect(typeof res.body.replayed_at).toBe('string');
    expect(res.body.reason).toBe('fhir_unavailable');
    expect(typeof res.body.fhir_id).toBe('string');
    expect(res.body.fhir_id).toMatch(/^(DiagnosticReport|Patient)\//);

    // replay 触发后，FHIR mock 收到 Patient × 1 + Observation × 3 + DiagnosticReport × 1（首次即成）
    expect(cdrMock.postCounts.Patient).toBe(1);
    expect(cdrMock.postCounts.Observation).toBe(3);
    expect(cdrMock.postCounts.DiagnosticReport).toBe(1);

    // FhirWriteClient 事件：5 次 fhir_attempt + 0 backoff + 1 fhir_ok
    const attempts = fhirEvents.filter((e) => e.stage === 'fhir_attempt');
    const oks = fhirEvents.filter((e) => e.stage === 'fhir_ok');
    expect(attempts.length).toBe(5);
    expect(oks.length).toBe(5);

    // counters 增量：written +1
    const snap = counters.snapshot();
    expect(snap.counters.written ?? 0).toBe(1);

    // DLQ 该条仍可见（审计可追），不自动 purge
    const dlqEntries = dlqStore.read(
      '2026-11-08T00:00:00Z',
      '2026-11-08T23:59:59Z',
      100
    );
    expect(dlqEntries.length).toBe(1);
    expect(dlqEntries[0]?.accession).toBe(EXPECTED_ACCESSION);
    expect(dlqEntries[0]?.reason).toBe('fhir_unavailable');
  }, 10_000);

  // ─── 3. 上游再次故障 + replay → 仍返回 written=false ────────
  it('上游再次持续 503 + replay → written=false + error 透传（不抛 500）', async () => {
    // 重新切回 fail 模式
    cdrMock.mode = 'fail';
    cdrMock.postCounts = { Patient: 0, Observation: 0, DiagnosticReport: 0 };
    fhirEvents = [];

    const res = await request(app)
      .post(`/dlq/${EXPECTED_ACCESSION}/replay`)
      .set('Accept', 'application/json');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      accession: EXPECTED_ACCESSION,
      written: false,
    });
    expect(typeof res.body.replayed_at).toBe('string');
    expect(res.body.reason).toBe('fhir_unavailable');
    // 透传错误（含 attempts 信息）但不冒到 HTTP 层
    expect(typeof res.body.error).toBe('string');
    expect(res.body.error.length).toBeGreaterThan(0);

    // Patient POST 又被重试 4 次（再次失败）
    expect(cdrMock.postCounts.Patient).toBe(4);
    expect(cdrMock.postCounts.Observation).toBe(0);
    expect(cdrMock.postCounts.DiagnosticReport).toBe(0);

    const attempts = fhirEvents.filter((e) => e.stage === 'fhir_attempt');
    expect(attempts.length).toBe(4);
  }, 10_000);

  // ─── 4. /dlq GET 列出该失败记录（HTTP 路由层验证）────────────
  it('GET /dlq?from=... 列出 fhir_unavailable 条目，accession + reason + source_table 完整', async () => {
    // 把上游恢复到 success（不需用，仅让后续测试不互相污染）
    cdrMock.mode = 'success';
    const res = await request(app)
      .get('/dlq')
      .query({ from: '2026-11-08T00:00:00Z', to: '2026-11-08T23:59:59Z' });
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body.length).toBe(1);
    const row = res.body[0];
    expect(row).toMatchObject({
      accession: EXPECTED_ACCESSION,
      msh10: EXPECTED_MSH10,
      reason: 'fhir_unavailable',
    });
    expect(typeof row.source_table).toBe('string');
    expect(row.source_table).toMatch(/^dlq_\d{4}_\d{2}$/);
    expect(row.last_error.length).toBeGreaterThan(0);
  });

  // ─── 5. /dlq/{accession}/replay → 不存在的 accession → 404 ──
  it('POST /dlq/<未知>/replay → 404 NOT_FOUND（pipeline 不该被调用）', async () => {
    const res = await request(app).post('/dlq/A-DOES-NOT-EXIST-5XX/replay');
    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ error: 'NOT_FOUND' });
    expect(res.body.message).toContain('A-DOES-NOT-EXIST-5XX');
  });
});
