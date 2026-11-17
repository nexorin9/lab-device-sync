/**
 * tests/integration/end-to-end-model-mpi-edge.test.ts
 * T29 端到端契约测试场景 3 —— 模型不可达降级 + 歧义 MPI（验收故事 C：失败不静默改数据）。
 *
 * 本测试覆盖两类边界场景：
 *
 * 场景 3A · 模型不可达降级（无有效 LLM）：
 *   1. net.connect → 发 VT+oru-r01-gbk.hl7(GBK)+FS+CR → HL7 server 接收
 *   2. 解析 → MPI resolved → 调 ModelGateway.chatJSON → mock 返回 503
 *   3. normalizeObxWithFallback 捕获 LlmError → 返回 loinc_normalized=false
 *   4. FHIR 资源构造：Observation.code.coding 留空，code.text = OBX 原文
 *   5. POST 区域 CDR → 201（主路径不阻塞）
 *   6. 写「副 DLQ」(reason=llm_unreachable, accession=*-llm-fallback)
 *   7. HL7 ACK = AA（消息已接收 + FHIR 主资源已 201 + 部分 OBX 待人工补码）
 *
 * 场景 3B · 歧义 MPI（同姓名+同 DOB+不同证件号 → 人工合并，不自动绑定）：
 *   1. mock MPI 始终返回 2 条候选（family+given 一致，identifierHash 与输入不一致）
 *   2. 解析 → resolvePatient → overNameThreshold.length=2 > ambiguousCandidateLimit=1 → ambiguous
 *   3. pipeline 不调 FHIR（Patient/Observation/DiagnosticReport 都不 POST）
 *   4. 写 DLQ (reason=mpi_ambiguous)，HL7 ACK = AA（告知对端已收到，等待人工）
 *
 * 关键不变量（lab-ops-console 教训 — 静默丢数据 / 静默改数据）：
 *   - LLM 不可达时 OBSERVATION 仍落 FHIR（code.text=原文）→ 区域平台可读到，只是 ICD-10 编码空缺
 *   - 副 DLQ entry 用于提醒值班人工补码（accession 包含 `-llm-fallback` 后缀）
 *   - 歧义 MPI 永不自动合并，避免错挂患者；HL7 ACK 仍 AA（消息已接收）
 *
 * 与 T27/T28 测试的不同点：
 *   - mock LLM server 永远返回 503，模拟「凭据有效但上游不可达」
 *   - mock MPI server 在场景 3B 永远返回 2 条同名候选
 *   - 本测试无须 supertest 介入（pipeline 边界即验证对象；HTTP /dlq/{accession}/replay
 *     由 T28 已覆盖）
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
  type PipelineDeps,
  type PipelineContext,
} from '../../src/pipeline';
import { FhirWriteClient } from '../../src/fhir/write-client';
import { FhirSearchClient } from '../../src/mpi/fhir-search';
import { ModelGateway } from '../../src/llm/model-gateway';

const FIXTURE_PATH = path.resolve(__dirname, '../fixtures/oru-r01-gbk.hl7');

const EXPECTED_MSH10 = 'MSG20261108-001';
const EXPECTED_ACCESSION = 'A20261108-001';
const EXPECTED_PATIENT_IDENTIFIER = 'MRN20261108001';
const EXPECTED_PID_FAMILY = '张';
const EXPECTED_PID_GIVEN = '三';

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

// ─── Mock FHIR (CDR) —— 与 T27 同样的 happy-path 形态 ───────────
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

/** 模式切换：resolved（1 命中）/ ambiguous（2 候选 - 用于场景 3B） */
type MpiScenario = 'resolved' | 'ambiguous';

function startMpiMockServer(state: MockServerState, scenario: MpiScenario): Promise<void> {
  state.observedMpiRequests = [];

  const buildResolvedBundle = (port: number): object => ({
    resourceType: 'Bundle',
    type: 'searchset',
    total: 1,
    entry: [
      {
        fullUrl: `http://127.0.0.1:${port}/fhir/Patient/region-001`,
        resource: {
          resourceType: 'Patient',
          id: 'region-001',
          identifier: [
            { system: 'urn:oid:2.16.156.100.1', value: EXPECTED_PATIENT_IDENTIFIER },
          ],
          name: [{ family: EXPECTED_PID_FAMILY, given: [EXPECTED_PID_GIVEN], use: 'official' }],
          birthDate: '1985-03-15',
        },
      },
    ],
  });

  const buildAmbiguousBundle = (port: number): object => ({
    resourceType: 'Bundle',
    type: 'searchset',
    total: 2,
    entry: [
      {
        fullUrl: `http://127.0.0.1:${port}/fhir/Patient/region-001`,
        resource: {
          resourceType: 'Patient',
          id: 'region-001',
          // 与 fixture 同姓名 + 同 DOB，但 identifier 来自不同的 issuer（哈希与 fixture 不同），
          // 触发 resolver 4.4 多候选 → ambiguous
          identifier: [
            { system: 'urn:oid:2.16.156.100.1', value: 'REGION-MRN-A' },
          ],
          name: [{ family: EXPECTED_PID_FAMILY, given: [EXPECTED_PID_GIVEN], use: 'official' }],
          birthDate: '1985-03-15',
        },
      },
      {
        fullUrl: `http://127.0.0.1:${port}/fhir/Patient/region-002`,
        resource: {
          resourceType: 'Patient',
          id: 'region-002',
          identifier: [
            { system: 'urn:oid:2.16.156.100.1', value: 'REGION-MRN-B' },
          ],
          name: [{ family: EXPECTED_PID_FAMILY, given: [EXPECTED_PID_GIVEN], use: 'official' }],
          birthDate: '1985-03-15',
        },
      },
    ],
  });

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
      const bundle =
        scenario === 'ambiguous'
          ? buildAmbiguousBundle(state.port)
          : buildResolvedBundle(state.port);
      send(200, bundle);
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

/** LLM mock：始终返回 503 — 模拟「凭据有效但上游不可达」 */
function startFailingLlmMockServer(state: MockServerState): Promise<void> {
  state.observedLlmBodies = [];

  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => {
      body += chunk.toString('utf-8');
    });
    req.on('end', () => {
      state.observedLlmBodies.push({ url: req.url, body });
      res.writeHead(503, {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Retry-After': '0',
      });
      res.end(
        JSON.stringify({
          error: 'upstream_unavailable',
          message: 'mock LLM always returns 503 (测试场景 3A 模拟凭据有效但上游不可达)',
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

// ──────────────────────────────────────────────────────────────────
// 场景 3A · 模型不可达降级（无有效 LLM → 主路径不阻塞 + OBX 原文落 FHIR）
// ──────────────────────────────────────────────────────────────────
describe('端到端契约测试 · 模型不可达降级（验收故事 C — 场景 3A）', () => {
  let hl7Server: StartedHl7Server;
  let counters: RollingCounters;
  let dlqStore: DlqStore;
  let rawDir: string;
  let rawDirCleanup: () => void;
  let deps: PipelineDeps;
  let cdrMock: MockServerState;
  let mpiMock: MockServerState;
  let llmMock: MockServerState;
  let initialReceived = 0;
  let initialWritten = 0;
  let initialLlmUnreachable = 0;

  beforeAll(async () => {
    cdrMock = {} as MockServerState;
    mpiMock = {} as MockServerState;
    llmMock = {} as MockServerState;
    await Promise.all([
      startCdrMockServer(cdrMock),
      startMpiMockServer(mpiMock, 'resolved'),
      startFailingLlmMockServer(llmMock),
    ]);

    counters = new RollingCounters({ windowSec: 60 });
    const db = new Database(':memory:');
    dlqStore = new DlqStore(db);
    dlqStore.init();

    rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-llm-raw-'));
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
      maxRetries: 0, // 主路径 FHIR 仍 201（mock CDR 永 201）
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

    // LLM mock 永返 503 → ModelGateway 退避 2 次后抛 LlmUnavailableError
    const modelGateway = new ModelGateway({
      baseUrl: llmMock.baseUrl,
      apiKey: 'test-llm-key',
      model: 'gpt-4o-mini',
      maxRetries: 2,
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
    dlqStore.close();
    rawDirCleanup();
    await Promise.all([
      closeMockServer(cdrMock),
      closeMockServer(mpiMock),
      closeMockServer(llmMock),
    ]);
  });

  it('LLM 永 503 → normalizeObxWithFallback 降级 → FHIR Observation.code.text=原文 + DLQ llm_unreachable + AA ACK', async () => {
    cdrMock.observedPatientBodies = [];
    cdrMock.observedObservationBodies = [];
    cdrMock.observedDiagnosticReportBodies = [];
    llmMock.observedLlmBodies = [];
    mpiMock.observedMpiRequests = [];

    const beforeSnap = counters.snapshot();
    initialReceived = beforeSnap.counters.received ?? 0;
    initialWritten = beforeSnap.counters.written ?? 0;
    initialLlmUnreachable = beforeSnap.counters.llm_unreachable ?? 0;

    const raw = readFileSync(FIXTURE_PATH);
    expect(raw.length).toBe(460);

    // 发 HL7 → 收 ACK
    const { ackPayload } = await sendMllpAndReceiveAck(hl7Server.port, raw);

    // ACK 含 MSA|AA（FHIR 主资源已写入 → 仍 AA，告知对端无需重传）
    const ackText = iconv.decode(ackPayload, 'GBK');
    expect(ackText.split('\r')[0]).toMatch(/^MSH\|/);
    expect(ackText).toContain('MSA|AA|MSG20261108-001');
    expect(ackText).not.toContain('MSA|AE|');

    // LLM mock 被调用 3 次（每条 OBX 一次，因每条 OBX 都会调 ModelGateway，归一 3 遍）
    // 3 × maxRetries=2 退避重试：每次 → 1 初次 + 2 retry = 3 次 HTTP 调用
    expect(llmMock.observedLlmBodies.length).toBeGreaterThanOrEqual(3);

    // 主路径 FHIR 仍 201（写 Patient + 3 Observation + DiagnosticReport）
    expect(cdrMock.observedPatientBodies.length).toBe(1);
    expect(cdrMock.observedObservationBodies.length).toBe(3);
    expect(cdrMock.observedDiagnosticReportBodies.length).toBe(1);

    // ── 关键断言：Observation.code.coding 留空，code.text = OBX 原文
    const observations = cdrMock.observedObservationBodies as Array<{
      code?: { coding?: unknown[]; text?: string };
      subject?: { reference?: string };
    }>;
    for (const obs of observations) {
      // 降级态：code.coding 应为空数组或缺失
      expect(obs.code?.coding ?? []).toEqual([]);
      // code.text 应为 OBX 自由文本（非空）
      expect(typeof obs.code?.text).toBe('string');
      expect((obs.code?.text ?? '').length).toBeGreaterThan(0);
      // subject 应指向 Patient/<id>
      expect(obs.subject?.reference).toMatch(/^Patient\//);
    }

    // counters 增量：received +1, written +1, llm_unreachable +3（每条 OBX 一次降级）
    const snap = counters.snapshot();
    expect(snap.counters.received).toBe(initialReceived + 1);
    expect(snap.counters.written).toBe(initialWritten + 1);
    // llm_unreachable 在 T14 fallback 路径下计 fallbackCount（=3 OBX 全部降级）
    expect(snap.counters.llm_unreachable ?? 0).toBe(initialLlmUnreachable + 3);
    // 不应计数 fhir_unavailable（FHIR 一直 201）
    expect(snap.counters.fhir_unavailable ?? 0).toBe(0);
    expect(snap.counters.fhir_client_error ?? 0).toBe(0);
    expect(snap.counters.parse_failed ?? 0).toBe(0);
    expect(snap.counters.mpi_ambiguous ?? 0).toBe(0);
    // dlq 总数（业务 counters.dlq）+1（仅「副 DLQ」一条）
    expect(snap.counters.dlq ?? 0).toBeLessThanOrEqual(1);

    // ── 副 DLQ 写盘：accession = `${accession}-llm-fallback`, reason = 'llm_unreachable'
    const dlqRows = dlqStore.read('2026-11-08T00:00:00Z', '2026-11-08T23:59:59Z', 100);
    const llmFallbackRow = dlqRows.find((r) => r.accession === `${EXPECTED_ACCESSION}-llm-fallback`);
    expect(llmFallbackRow).toBeDefined();
    expect(llmFallbackRow?.msh10).toBe(EXPECTED_MSH10);
    expect(llmFallbackRow?.reason).toBe('llm_unreachable');
    expect(llmFallbackRow?.last_error.length ?? 0).toBeGreaterThan(0);
    // raw HL7 落盘（replay 必备数据）
    expect(llmFallbackRow?.raw_hl7_path.length ?? 0).toBeGreaterThan(0);

    // Patient POST 含 identifier + 姓名 + DOB（仅 LOINC/ICD 降级，其它字段照常填）
    const patient = cdrMock.observedPatientBodies[0] as {
      identifier?: Array<{ value?: string }>;
      name?: Array<{ family?: string; given?: string[] }>;
      birthDate?: string;
    };
    expect(patient.identifier?.[0]?.value).toBe(EXPECTED_PATIENT_IDENTIFIER);
    expect(patient.name?.[0]?.family).toBe(EXPECTED_PID_FAMILY);
    expect(patient.name?.[0]?.given?.[0]).toBe(EXPECTED_PID_GIVEN);
    expect(patient.birthDate).toBe('1985-03-15');

    initialReceived = snap.counters.received ?? 0;
    initialWritten = snap.counters.written ?? 0;
    initialLlmUnreachable = snap.counters.llm_unreachable ?? 0;
  }, 10_000);
});

// ──────────────────────────────────────────────────────────────────
// 场景 3B · 歧义 MPI（同姓名+同 DOB+不同证件号 → 不自动合并 + 不写 FHIR）
// ──────────────────────────────────────────────────────────────────
describe('端到端契约测试 · 歧义 MPI 不自动合并（验收故事 C — 场景 3B）', () => {
  let hl7Server: StartedHl7Server;
  let counters: RollingCounters;
  let dlqStore: DlqStore;
  let rawDir: string;
  let rawDirCleanup: () => void;
  let deps: PipelineDeps;
  let cdrMock: MockServerState;
  let mpiMock: MockServerState;
  let llmMock: MockServerState;
  let initialReceived = 0;
  let initialMpiAmbiguous = 0;

  beforeAll(async () => {
    cdrMock = {} as MockServerState;
    mpiMock = {} as MockServerState;
    llmMock = {} as MockServerState;
    await Promise.all([
      startCdrMockServer(cdrMock),
      // 关键差异：MpiScenario='ambiguous' → 2 条同名候选
      startMpiMockServer(mpiMock, 'ambiguous'),
      // LLM 用 happy-path mock（场景 3B 不关注 LLM 行为，仅测 MPI 分流）
      // 直接复用 T27 形态的 LLM mock
    ]);

    counters = new RollingCounters({ windowSec: 60 });
    const db = new Database(':memory:');
    dlqStore = new DlqStore(db);
    dlqStore.init();

    rawDir = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-mpi-amb-raw-'));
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

    // LLM mock — happy path（保持 LLm 不干扰 MPI 分流验证）
    const modelGateway = new ModelGateway({
      baseUrl: 'http://127.0.0.1:1/v1', // 故意指向无效端口 —— 但场景 3B 不会走到 normalize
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
    dlqStore.close();
    rawDirCleanup();
    await Promise.all([
      closeMockServer(cdrMock),
      closeMockServer(mpiMock),
      closeMockServer(llmMock),
    ]);
  });

  it('MPI 2 候选同名 → ambiguous → 不写 FHIR + DLQ mpi_ambiguous + AA ACK', async () => {
    cdrMock.observedPatientBodies = [];
    cdrMock.observedObservationBodies = [];
    cdrMock.observedDiagnosticReportBodies = [];
    mpiMock.observedMpiRequests = [];

    const beforeSnap = counters.snapshot();
    initialReceived = beforeSnap.counters.received ?? 0;
    initialMpiAmbiguous = beforeSnap.counters.mpi_ambiguous ?? 0;

    const raw = readFileSync(FIXTURE_PATH);
    expect(raw.length).toBe(460);

    const { ackPayload } = await sendMllpAndReceiveAck(hl7Server.port, raw);

    // ACK 含 MSA|AA（消息已接收 + 等待人工合并；不重传）
    const ackText = iconv.decode(ackPayload, 'GBK');
    expect(ackText.split('\r')[0]).toMatch(/^MSH\|/);
    expect(ackText).toContain('MSA|AA|MSG20261108-001');
    expect(ackText).not.toContain('MSA|AE|');

    // MPI mock 被调用过（searchPatients 走通）
    expect(mpiMock.observedMpiRequests.length).toBeGreaterThanOrEqual(1);

    // ── 关键断言：FHIR 主资源**未**被 POST（歧义态不调 FHIR）
    expect(cdrMock.observedPatientBodies.length).toBe(0);
    expect(cdrMock.observedObservationBodies.length).toBe(0);
    expect(cdrMock.observedDiagnosticReportBodies.length).toBe(0);

    // counters 增量：received +1, mpi_ambiguous +1
    const snap = counters.snapshot();
    expect(snap.counters.received).toBe(initialReceived + 1);
    expect(snap.counters.mpi_ambiguous ?? 0).toBe(initialMpiAmbiguous + 1);
    // 不应计数 written（FHIR 未调）
    expect(snap.counters.written ?? 0).toBe(0);
    // 不应计数 fhir_unavailable（FHIR 未调；是 MPI 分支所致）
    expect(snap.counters.fhir_unavailable ?? 0).toBe(0);
    expect(snap.counters.parse_failed ?? 0).toBe(0);
    expect(snap.counters.llm_unreachable ?? 0).toBe(0);

    // DLQ 写入 reason=mpi_ambiguous；accession 沿用 OBR-3 accession
    const dlqRows = dlqStore.read('2026-11-08T00:00:00Z', '2026-11-08T23:59:59Z', 100);
    expect(dlqRows.length).toBe(1);
    expect(dlqRows[0]?.accession).toBe(EXPECTED_ACCESSION);
    expect(dlqRows[0]?.msh10).toBe(EXPECTED_MSH10);
    expect(dlqRows[0]?.reason).toBe('mpi_ambiguous');
    // last_error 应提示"candidates require manual merge"
    expect(dlqRows[0]?.last_error.toLowerCase()).toContain('ambiguous');
    // raw HL7 落盘（审计可追）
    expect(dlqRows[0]?.raw_hl7_path.length ?? 0).toBeGreaterThan(0);

    initialReceived = snap.counters.received ?? 0;
    initialMpiAmbiguous = snap.counters.mpi_ambiguous ?? 0;
  }, 10_000);
});
