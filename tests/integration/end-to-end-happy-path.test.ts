/**
 * tests/integration/end-to-end-happy-path.test.ts
 * T27 端到端契约测试场景 1 — 正常 ORU^R01 主路径（验收故事 A：主路径 90s 内可查）。
 *
 * 端到端验证：
 *   1. net.connect → 发 VT+oru-r01-gbk.hl7(GBK)+FS+CR → HL7 server 接收
 *   2. handler 把 GBK 字节流归一为 UTF-8 → 解析 HL7Message（MSH/PID/PV1/OBR/3×OBX）
 *   3. 三要素 MPI 匹配（127.0.0.1 mock server）→ resolved
 *   4. LLM OBX 归一（127.0.0.1 OpenAI-compatible mock）→ 3 次成功
 *   5. FHIR 构造（Patient + 3×Observation + DiagnosticReport）→ POST 区域 CDR（127.0.0.1 mock）
 *   6. FHIR 201 → pipeline 写 AA ACK → socket 收到 MSA|AA|MSG20261108-001
 *
 * 关键不变量：
 *   - 全链路 ≤ 2s 完成（mock 加速；线上 P1 验收线 90s）
 *   - mock server 收到正确 HTTP 调用（无未匹配 → 全路径走通）
 *   - HL7 ACK 含 AA + MSA-2 = 原 MSH-10
 *   - DLQ 无新条目（happy path 不入队）
 *   - counters.received += 1, counters.written += 1
 *
 * 失败模式与边界（不在本测试覆盖，由 T28/T29 分别承接）：
 *   - FHIR 5xx 退避后仍失败 → DLQ + AE ACK（T28）
 *   - 模型不可达 → OBX 原文落 FHIR + DLQ llm_unreachable + AA ACK（T29）
 *   - 歧义 MPI → 不写 FHIR + DLQ mpi_ambiguous + AA ACK（T29）
 *
 * 注意：使用本地 HTTP server 模拟外部依赖（替代 nock），原因是 nock 13.x
 * 与 Node 26 native fetch (undici) 不兼容。FhirWriteClient / FhirSearchClient
 * / ModelGateway 走真实 fetch → 本机 HTTP server，保留真实出站协议栈。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import http from 'node:http';
import net from 'node:net';
import Database from 'better-sqlite3';
import iconv from 'iconv-lite';

import { startHl7Server, type StartedHl7Server } from '../../src/hl7/server';
import { wrapFrame, VT, FS, CR } from '../../src/hl7/connection';
import { buildAck, type AckCode } from '../../src/hl7/ack';
import { decodeHl7Content, type EncodingName } from '../../src/hl7/encoding';
import { parseHl7Message } from '../../src/hl7/parser';
import { RollingCounters } from '../../src/observability/counters';
import { buildLogger } from '../../src/observability/logger';
import { DlqStore } from '../../src/dlq/store';
import {
  processMessage,
  buildPipelineDeps,
  type PipelineDeps,
  type PipelineContext,
} from '../../src/pipeline';
import { FhirWriteClient } from '../../src/fhir/write-client';
import { FhirSearchClient } from '../../src/mpi/fhir-search';
import { ModelGateway } from '../../src/llm/model-gateway';

const FIXTURE_PATH = path.resolve(__dirname, '../fixtures/oru-r01-gbk.hl7');

// 期待 GBK fixture 解码后关键字段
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
      const fsIdx = buf.indexOf(FS, startIdx + 1);
      if (startIdx >= 0 && fsIdx > startIdx && buf[fsIdx + 1] === CR) {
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

// ─── HL7 handler 工厂 ─────────────────────────────────────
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

// ─── 三个本地 HTTP mock server 搭建 ─────────────────────────────────────

interface MockServerState {
  server: http.Server;
  port: number;
  baseUrl: string;
  origin: string;
  observedPatientBodies: unknown[];
  observedObservationBodies: unknown[];
  observedDiagnosticReportBodies: unknown[];
  observedLlmBodies: unknown[];
  observedMpiRequests: Array<{ method: string; url: string }>;
}

function startCdrMockServer(state: MockServerState): Promise<void> {
  state.observedPatientBodies = [];
  state.observedObservationBodies = [];
  state.observedDiagnosticReportBodies = [];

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
      const send = (status: number, payload: object): void => {
        res.writeHead(status, {
          'Content-Type': 'application/fhir+json',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(JSON.stringify(payload));
      };

      if (req.method === 'POST' && url === '/fhir/Patient') {
        state.observedPatientBodies.push(parsed);
        const p = parsed as { identifier?: Array<{ value?: string }> };
        const idValue = p.identifier?.[0]?.value ?? 'unknown';
        send(201, {
          resourceType: 'Patient',
          id: `pat-${idValue}`,
          meta: { versionId: '1' },
        });
        return;
      }
      if (req.method === 'POST' && url === '/fhir/Observation') {
        state.observedObservationBodies.push(parsed);
        const id = `obs-${state.observedObservationBodies.length}`;
        send(201, {
          resourceType: 'Observation',
          id,
          meta: { versionId: '1' },
          status: 'final',
        });
        return;
      }
      if (req.method === 'POST' && url === '/fhir/DiagnosticReport') {
        state.observedDiagnosticReportBodies.push(parsed);
        const p = parsed as { identifier?: Array<{ value?: string }> };
        const idValue = p.identifier?.[0]?.value ?? 'unknown';
        send(201, {
          resourceType: 'DiagnosticReport',
          id: `dr-${idValue}`,
          meta: { versionId: '1' },
          status: 'final',
        });
        return;
      }
      send(404, { error: 'NOT_FOUND', message: `${req.method} ${url} not found` });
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

function startMpiMockServer(state: MockServerState): Promise<void> {
  state.observedMpiRequests = [];

  const server = http.createServer((req, res) => {
    state.observedMpiRequests.push({ method: req.method ?? 'GET', url: req.url ?? '' });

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
            fullUrl: `http://127.0.0.1:${state.port}/fhir/Patient/region-001`,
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

function startLlmMockServer(state: MockServerState): Promise<void> {
  state.observedLlmBodies = [];

  const server = http.createServer((req, res) => {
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
      state.observedLlmBodies.push(parsed);

      const p = parsed as { messages?: Array<{ role?: string; content?: string }> };
      const userMsg = (p.messages ?? []).find((m) => m?.role === 'user');
      const content = userMsg?.content ?? '';
      const loincMatch = content.match(/(\d{3,6}-\d)/);
      const loinc = loincMatch?.[1] ?? '6690-2';

      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
      });
      res.end(
        JSON.stringify({
          id: `chatcmpl-${state.observedLlmBodies.length}`,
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

  return new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (typeof addr === 'object' && addr) {
        state.server = server;
        state.port = addr.port;
        state.baseUrl = `http://127.0.0.1:${addr.port}/v1`;
        state.origin = `http://127.0.0.1:${addr.port}`;
      }
      resolve();
    });
  });
}

function closeMockServer(state: MockServerState): Promise<void> {
  return new Promise<void>((resolve) => {
    if (!state.server) {
      resolve();
      return;
    }
    state.server.close(() => resolve());
  });
}

// ─── 端到端测试主流程 ──────────────────────────────────────────
describe('端到端契约测试 · 正常 ORU^R01 主路径（验收故事 A）', () => {
  let hl7Server: StartedHl7Server;
  let counters: RollingCounters;
  let dlqStore: DlqStore;
  let rawDir: string;
  let dlqClose: () => void;
  let rawDirCleanup: () => void;
  let deps: PipelineDeps;
  let cdrMock: MockServerState;
  let mpiMock: MockServerState;
  let llmMock: MockServerState;
  let initialReceived = 0;
  let initialWritten = 0;

  beforeAll(async () => {
    cdrMock = {} as MockServerState;
    mpiMock = {} as MockServerState;
    llmMock = {} as MockServerState;
    await Promise.all([
      startCdrMockServer(cdrMock),
      startMpiMockServer(mpiMock),
      startLlmMockServer(llmMock),
    ]);

    counters = new RollingCounters({ windowSec: 60 });
    const db = new Database(':memory:');
    dlqStore = new DlqStore(db);
    dlqStore.init();
    dlqClose = () => {
      try {
        dlqStore.close();
      } catch {
        /* noop */
      }
      try {
        db.close();
      } catch {
        /* noop */
      }
    };

    rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-happy-raw-'));
    rawDirCleanup = () => {
      try {
        fs.rmSync(rawDir, { recursive: true, force: true });
      } catch {
        /* noop */
      }
    };

    const fhirWriteClient = new FhirWriteClient({
      baseUrl: cdrMock.baseUrl,
      token: 'test-region-token',
      allowedOrigins: [cdrMock.origin],
      maxRetries: 0,
      initialBackoffMs: 10,
      sleepFn: async () => undefined,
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
  });

  afterAll(async () => {
    await hl7Server.stop();
    dlqClose();
    rawDirCleanup();
    await Promise.all([
      closeMockServer(cdrMock),
      closeMockServer(mpiMock),
      closeMockServer(llmMock),
    ]);
  });

  it('GBK fixture → 解析 → MPI resolved → LLM 归一 × 3 → FHIR POST × 5 → HL7 AA ACK', async () => {
    // 重置 mock 观察计数
    cdrMock.observedPatientBodies = [];
    cdrMock.observedObservationBodies = [];
    cdrMock.observedDiagnosticReportBodies = [];
    llmMock.observedLlmBodies = [];
    mpiMock.observedMpiRequests = [];
    const beforeSnap = counters.snapshot();
    initialReceived = beforeSnap.counters.received ?? 0;
    initialWritten = beforeSnap.counters.written ?? 0;

    // 1) 读取 GBK fixture（460 字节，含 3 条 OBX + MSH-18=GBK）
    const raw = fs.readFileSync(FIXTURE_PATH);
    expect(raw.length).toBe(460);

    // 2) 经 MLLP 发到 HL7 server + 收 ACK
    const startTs = Date.now();
    const { ackPayload } = await sendMllpAndReceiveAck(hl7Server.port, raw);
    const elapsedMs = Date.now() - startTs;

    // 3) ACK 帧边界守门
    expect(ackPayload.length).toBeGreaterThan(0);

    // 4) ACK 内容断言（GBK 解码 → UTF-8 字符串比对）
    const ackText = iconv.decode(ackPayload, 'GBK');
    expect(ackText.split('\r')[0]).toMatch(/^MSH\|/);
    expect(ackText).toContain('MSA|AA|MSG20261108-001');
    expect(ackText).toMatch(/MSH\|.*?\|ACK\|ACK-MSG20261108-001-/);

    // 5) 全链路外发调用都命中 mock server
    expect(cdrMock.observedPatientBodies.length).toBe(1);
    expect(cdrMock.observedObservationBodies.length).toBe(3);
    expect(cdrMock.observedDiagnosticReportBodies.length).toBe(1);
    expect(llmMock.observedLlmBodies.length).toBe(3);
    expect(mpiMock.observedMpiRequests.length).toBeGreaterThanOrEqual(1);

    // 6) 全链路 latency ≤ 2s
    expect(elapsedMs).toBeLessThan(2000);

    // 7) counters：received +1, written +1, 其余 0 增量
    const snap = counters.snapshot();
    expect(snap.counters.received).toBe(initialReceived + 1);
    expect(snap.counters.written).toBe(initialWritten + 1);
    expect(snap.counters.dlq ?? 0).toBe(0);
    expect(snap.counters.fhir_unavailable ?? 0).toBe(0);
    expect(snap.counters.llm_unreachable ?? 0).toBe(0);
    expect(snap.counters.mpi_ambiguous ?? 0).toBe(0);
    expect(snap.counters.parse_failed ?? 0).toBe(0);

    // 8) DLQ 无新条目
    const dlqRows = dlqStore.read('2026-11-08T00:00:00Z', '2026-11-08T23:59:59Z', 100);
    expect(dlqRows.length).toBe(0);

    // 9) raw HL7 落盘成功
    const rawFiles = fs.readdirSync(rawDir);
    expect(rawFiles.length).toBe(1);
    expect(rawFiles[0]).toMatch(/\.hl7$/);

    initialReceived = snap.counters.received ?? 0;
    initialWritten = snap.counters.written ?? 0;
  }, 10_000);

  it('FHIR DiagnosticReport 含 accessionNumber 幂等键', async () => {
    cdrMock.observedPatientBodies = [];
    cdrMock.observedObservationBodies = [];
    cdrMock.observedDiagnosticReportBodies = [];
    llmMock.observedLlmBodies = [];

    const raw = fs.readFileSync(FIXTURE_PATH);
    const { ackPayload } = await sendMllpAndReceiveAck(hl7Server.port, raw);
    const ackText = iconv.decode(ackPayload, 'GBK');
    expect(ackText).toContain('MSA|AA|');

    expect(cdrMock.observedDiagnosticReportBodies.length).toBe(1);
    const drBody = cdrMock.observedDiagnosticReportBodies[0] as {
      resourceType?: string;
      identifier?: Array<{ system?: string; value?: string }>;
      subject?: { reference?: string };
      code?: { coding?: Array<{ code?: string }> };
    };
    expect(drBody.resourceType).toBe('DiagnosticReport');
    const idents = drBody.identifier ?? [];
    expect(idents.length).toBeGreaterThanOrEqual(1);
    expect(idents[0]?.value).toBe(EXPECTED_ACCESSION);
    expect(drBody.subject?.reference).toMatch(/^Patient\//);
    expect(drBody.code?.coding?.[0]?.code).toMatch(/^\d{3,6}-\d$/);
  }, 10_000);

  it('Patient POST 含 identifier + name + birthDate（FHIR R4 必填字段）', async () => {
    cdrMock.observedPatientBodies = [];
    cdrMock.observedObservationBodies = [];
    cdrMock.observedDiagnosticReportBodies = [];
    llmMock.observedLlmBodies = [];

    const raw = fs.readFileSync(FIXTURE_PATH);
    const { ackPayload } = await sendMllpAndReceiveAck(hl7Server.port, raw);
    const ackText = iconv.decode(ackPayload, 'GBK');
    expect(ackText).toContain('MSA|AA|');

    expect(cdrMock.observedPatientBodies.length).toBe(1);
    const pBody = cdrMock.observedPatientBodies[0] as {
      resourceType?: string;
      identifier?: Array<{ system?: string; value?: string }>;
      name?: Array<{ family?: string; given?: string[] }>;
      birthDate?: string;
      gender?: string;
    };
    expect(pBody.resourceType).toBe('Patient');
    expect(pBody.identifier?.[0]?.value).toBe(EXPECTED_PATIENT_IDENTIFIER);
    expect(pBody.name?.[0]?.family).toBe('张');
    expect(pBody.name?.[0]?.given?.[0]).toBe('三');
    expect(pBody.birthDate).toBe('1985-03-15');
    expect(pBody.gender).toBe('male');
  }, 10_000);

  it('LLM 收到 3 次 chat completions 请求（每条 OBX 一次）', async () => {
    llmMock.observedLlmBodies = [];

    const raw = fs.readFileSync(FIXTURE_PATH);
    const { ackPayload } = await sendMllpAndReceiveAck(hl7Server.port, raw);
    const ackText = iconv.decode(ackPayload, 'GBK');
    expect(ackText).toContain('MSA|AA|');

    expect(llmMock.observedLlmBodies.length).toBe(3);
  }, 10_000);
});
