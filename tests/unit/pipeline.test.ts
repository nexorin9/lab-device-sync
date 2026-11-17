/**
 * tests/unit/pipeline.test.ts
 * Pipeline 主路径编排单测 —— 4 大场景 + 防御性边界。
 *
 * 覆盖矩阵（按任务说明）：
 *   1. 正常路径（happy path）：收到 HL7 → 解析 → MPI resolved → LLM 归一 → FHIR POST 201 → AA ACK
 *   2. FHIR 5xx → 退避后仍失败 → DLQ + AE ACK
 *   3. 模型不可达 → 降级路径（loinc_normalized=false）→ FHIR 仍 201 + DLQ llm_unreachable 副记录 + AA ACK
 *   4. 歧义 MPI（ambiguous） → 不写 FHIR → DLQ mpi_ambiguous + AA ACK
 *
 * 防御边界：
 *   - parse 失败 → DLQ parse_failed + AE ACK
 *   - rawWriter 失败 → AE ACK 不写 DLQ（运维排障）
 *   - MPI 5xx 退避后仍失败 → DLQ mpi_unreachable + AE ACK
 *   - needs_review → DLQ mpi_needs_review + AA ACK
 *   - new 状态 → 仍走 FHIR 流程（构造 Patient），无 canonical ref
 */

import { describe, it, expect, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as os from 'node:os';
import Database from 'better-sqlite3';

import { buildLogger } from '../../src/observability/logger';
import { RollingCounters } from '../../src/observability/counters';
import { DlqStore, type ReplayResult } from '../../src/dlq/store';
import {
  processMessage,
  buildPipelineDeps,
  toReplayResult,
  bindReplayPipeline,
  __pipelineModuleMarker,
  __pipelineModuleVersion,
  __pipelineModuleExports,
  type PipelineDeps,
  type PipelineContext,
  type PipelineResult,
} from '../../src/pipeline';
import type { HL7Message } from '../../src/hl7/types';
import type { MpiResult, PatientCandidate } from '../../src/mpi/resolver';
import type { ObxNormalized } from '../../src/llm/obx-normalizer';
import type { ChatJsonResult } from '../../src/llm/model-gateway';
import { ModelGateway, LlmError, LlmUnavailableError } from '../../src/llm/model-gateway';
import { FhirSearchClient, MpiConfigError } from '../../src/mpi/fhir-search';
import {
  FhirWriteClient,
  FhirUnavailableError,
  FhirError,
} from '../../src/fhir/write-client';
import { sha256Hex } from '../../src/mpi/jaro-winkler';

// ─── 工具：mock 各种依赖 ──────────────────────────────────────

/**
 * 创建临时 DLQ store + tmp dir 给 rawWriter 用。
 * 测试隔离：每个 test 单独 :memory: DB + tmp dir。
 */
function createTestDlq(): { store: DlqStore; close: () => void } {
  const db = new Database(':memory:');
  const store = new DlqStore(db);
  store.init();
  return { store, close: () => store.close() };
}

function createTmpRawDir(): { dir: string; cleanup: () => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-test-'));
  return {
    dir,
    cleanup: () => {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        // best effort
      }
    },
  };
}

/**
 * 构造 mock pino logger —— 写到 in-memory buffer 不污染 stdout。
 */
function createSilentLogger() {
  // buildLogger 第二个参数是 destination stream,这里用 PassThrough +
  // LOG_LEVEL=silent 让 pino 不输出。silent 是完全的静音模式。
  return buildLogger(
    {
      LOG_LEVEL: 'silent',
      SERVICE_VERSION: '0.1.0-test',
    } as never,
    // PassThrough destination：silent 模式下不写,这里保留空 stream 防止空缺
    undefined
  );
}

/**
 * 构造 mock FhirSearchClient —— 直接返回受控候选列表。
 * 不实际发出 HTTP,通过 prototype.searchPatients 强制替换。
 */
function mockMpiSearchClient(
  candidates: PatientCandidate[] | Error
): FhirSearchClient {
  const client = new FhirSearchClient({
    baseUrl: 'https://fhir.test.example/api',
    token: 'test-token',
    allowedOrigins: ['https://fhir.test.example'],
    fetchImpl: undefined as never,
    sleepFn: async () => undefined,
  });
  client.searchPatients = async () => {
    if (candidates instanceof Error) throw candidates;
    return candidates;
  };
  return client;
}

/**
 * 构造 mock FhirWriteClient —— 替换 post() 与 buildWriteUrl()。
 *
 * 由于 post() 的真实调用走 fetch + 退避,在测试里直接覆盖:
 *   - post(resourceType, body) → 受控返回 FhirWriteResult 或抛错
 *   - 记录所有调用以供断言
 */
interface MockFhirBehaviour {
  /** 每个 resourceType → 返回的 status / id 或抛错（按调用顺序） */
  patientResponses: Array<
    { kind: 'ok'; id: string; status?: 'written' | 'updated' | 'idempotent' } | { kind: 'throw'; error: Error }
  >;
  observationResponses: Array<
    { kind: 'ok'; id: string; status?: 'written' | 'updated' | 'idempotent' } | { kind: 'throw'; error: Error }
  >;
  diagnosticReportResponses: Array<
    { kind: 'ok'; id: string; status?: 'written' | 'updated' | 'idempotent' } | { kind: 'throw'; error: Error }
  >;
}

function createMockFhirWriteClient(behaviour: MockFhirBehaviour): {
  client: FhirWriteClient;
  calls: {
    patient: Array<{ resourceType: string; body: unknown }>;
    observation: Array<{ resourceType: string; body: unknown }>;
    diagnosticReport: Array<{ resourceType: string; body: unknown }>;
  };
} {
  const calls = {
    patient: [] as Array<{ resourceType: string; body: unknown }>,
    observation: [] as Array<{ resourceType: string; body: unknown }>,
    diagnosticReport: [] as Array<{ resourceType: string; body: unknown }>,
  };

  // index pointers
  const ptr = { patient: 0, observation: 0, diagnosticReport: 0 };

  const client = new FhirWriteClient({
    baseUrl: 'https://fhir.test.example/api',
    token: 'test-token',
    allowedOrigins: ['https://fhir.test.example'],
    sleepFn: async () => undefined,
  });

  client.post = async (resourceType: string, body: unknown) => {
    if (resourceType === 'Patient') {
      const resp = behaviour.patientResponses[ptr.patient] ?? behaviour.patientResponses[behaviour.patientResponses.length - 1];
      ptr.patient += 1;
      calls.patient.push({ resourceType, body });
      if (!resp) {
        // 默认 happy
        return {
          id: `patient-${ptr.patient}`,
          status: 'written' as const,
          httpStatus: 201,
        };
      }
      if (resp.kind === 'throw') throw resp.error;
      return {
        id: resp.id,
        status: resp.status ?? 'written',
        httpStatus: 201,
      };
    }
    if (resourceType === 'Observation') {
      const resp =
        behaviour.observationResponses[ptr.observation] ??
        behaviour.observationResponses[behaviour.observationResponses.length - 1];
      ptr.observation += 1;
      calls.observation.push({ resourceType, body });
      if (!resp) {
        return {
          id: `obs-${ptr.observation}`,
          status: 'written' as const,
          httpStatus: 201,
        };
      }
      if (resp.kind === 'throw') throw resp.error;
      return {
        id: resp.id,
        status: resp.status ?? 'written',
        httpStatus: 201,
      };
    }
    if (resourceType === 'DiagnosticReport') {
      const resp =
        behaviour.diagnosticReportResponses[ptr.diagnosticReport] ??
        behaviour.diagnosticReportResponses[behaviour.diagnosticReportResponses.length - 1];
      ptr.diagnosticReport += 1;
      calls.diagnosticReport.push({ resourceType, body });
      if (!resp) {
        return {
          id: `dr-${ptr.diagnosticReport}`,
          status: 'written' as const,
          httpStatus: 201,
        };
      }
      if (resp.kind === 'throw') throw resp.error;
      return {
        id: resp.id,
        status: resp.status ?? 'written',
        httpStatus: 201,
      };
    }
    throw new Error(`mock FhirWriteClient 不支持 resourceType=${resourceType}`);
  };

  return { client, calls };
}

/**
 * 构造 mock ModelGateway —— chatJSON 返回受控结果或抛错。
 */
function createMockModelGateway(
  behaviour:
    | { kind: 'ok'; obxResults: ObxNormalized[] }
    | { kind: 'throw'; error: Error }
): ModelGateway {
  const gw = new ModelGateway({
    baseUrl: 'https://llm.test.example/v1',
    apiKey: 'test-llm-key',
    model: 'test-model',
  });

  // 直接覆盖 chatJSON 方法
  (gw as unknown as { chatJSON: (...args: unknown[]) => Promise<unknown> }).chatJSON =
    async (): Promise<unknown> => {
      if (behaviour.kind === 'throw') throw behaviour.error;
      // 单次返回第一个；多次调用按队列顺序派发
      // 这里简化：pipeline 按 OBX 顺序逐个调；mock 给出同一结果
      const result: ChatJsonResult<{
        loinc_code: string | null;
        icd10_code: string | null;
        display_cn: string;
      }> = {
        data: {
          loinc_code: '6690-2',
          icd10_code: null,
          display_cn: '白细胞计数',
        },
        rawContent: '{"loinc_code":"6690-2","icd10_code":null,"display_cn":"白细胞计数"}',
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
        latencyMs: 10,
        status: 200,
        model: 'test-model',
      };
      return result;
    };

  return gw;
}

// ─── 测试 fixtures: 真实 HL7 字符串 / 预期 parse 后形态 ───────

/** 简单 ORU^R01 UTF-8（李^四^先生 w/ 出生日期 1990-05-05） */
const UTF8_ORU = [
  'MSH|^~\\&|HOSP_LIS|FAC_A|REGIONAL_CDR|FAC_B|20261108130000||ORU^R01|MSG00099|P|2.5|||AL|NE||UTF-8',
  'PID|1||MRN9001^^^HOSP^MRN||李^四^先生||19900505|F',
  'OBR|1||A20261108-099||||20261108123000||||||||||||||||||F',
  'OBX|1|ST|57021-8^临床印象文本^LN||尿常规: 外观浑浊; 镜检 WBC +++|^text||N|||F|',
  'OBX|2|ST|18776-5^检验报告印象^LN||建议复查尿蛋白|^text||N|||F|',
].join('\r');

/** 解析后的预期 PatientInput（resolved 路径用） */
const SAMPLE_PATIENT_INPUT = {
  identifier: 'MRN9001',
  familyName: '李',
  givenName: '四',
  birthDate: '19900505',
};

const RESOLVED_CANDIDATE: PatientCandidate = {
  id: 'Patient/region-001',
  identifierHash: sha256Hex('MRN9001'),
  familyName: '李',
  givenName: '四',
  birthDate: '19900505',
};

/** 简化的 parseHl7Message 期望输出（pipeline 直接走 mock） */
function buildExpectedHl7(): HL7Message {
  return {
    msh: {
      sendingApp: 'HOSP_LIS',
      sendingFacility: 'FAC_A',
      receivingApp: 'REGIONAL_CDR',
      receivingFacility: 'FAC_B',
      messageDatetime: '20261108130000',
      messageType: 'ORU^R01',
      controlId: 'MSG00099',
      characterSet: 'UTF-8',
      fieldSeparator: '|',
      componentSeparator: '^',
    },
    pid: {
      identifier: 'MRN9001',
      familyName: '李',
      givenName: '四',
      birthDate: '19900505',
      sex: 'F',
    },
    obr: {
      placerOrderNumber: '1',
      accessionNumber: 'A20261108-099',
      universalServiceId: '',
      observationDateTime: '20261108123000',
      resultsStatus: 'F',
    },
    obxSegments: [
      {
        valueType: 'ST',
        observationIdentifier: '57021-8^临床印象文本^LN',
        observationCode: '57021-8',
        observationDisplay: '临床印象文本',
        observationSystem: 'LN',
        observationValue: '尿常规: 外观浑浊; 镜检 WBC +++',
        units: '^text',
        referenceRange: '',
        abnormalFlags: 'N',
      },
      {
        valueType: 'ST',
        observationIdentifier: '18776-5^检验报告印象^LN',
        observationCode: '18776-5',
        observationDisplay: '检验报告印象',
        observationSystem: 'LN',
        observationValue: '建议复查尿蛋白',
        units: '^text',
        referenceRange: '',
        abnormalFlags: 'N',
      },
    ],
  };
}

// ─── 基础 deps 装配（用于多个测试）─────────────────────────────

function makeBaseDeps(
  counters: RollingCounters,
  dlqStore: DlqStore,
  rawDir: string
) {
  const logger = createSilentLogger();
  // 用占位搜索 client（pipeline 用 mock 替换后调用）
  const mpiSearch = mockMpiSearchClient([RESOLVED_CANDIDATE]);
  // 用占位 ModelGateway —— 各测试覆写 chatJSON
  const modelGateway = createMockModelGateway({
    kind: 'ok',
    obxResults: [
      {
        loinc_code: '57021-8',
        icd10_code: null,
        display_cn: '尿常规检查',
        originalText: 'test',
        loinc_normalized: true,
      },
    ],
  });
  return {
    logger,
    counters,
    dlqStore,
    mpiSearch,
    modelGateway,
    rawDir,
  };
}

// ─── 主测试 ───────────────────────────────────────────────────

describe('pipeline · 主路径编排', () => {
  describe('场景 1：happy path 正常路径', () => {
    let counters: RollingCounters;
    let dlqStore: DlqStore;
    let rawDir: string;
    let rawDirCleanup: () => void;
    let dlqClose: () => void;
    let deps: PipelineDeps;

    beforeEach(() => {
      counters = new RollingCounters({ windowSec: 60 });
      const dq = createTestDlq();
      dlqStore = dq.store;
      dlqClose = dq.close;
      const tmp = createTmpRawDir();
      rawDir = tmp.dir;
      rawDirCleanup = tmp.cleanup;

      // mock fhirWriteClient：所有 POST 都返回 201 + id
      const fhirMock = createMockFhirWriteClient({
        patientResponses: [{ kind: 'ok', id: 'pat-001' }],
        observationResponses: [
          { kind: 'ok', id: 'obs-001' },
          { kind: 'ok', id: 'obs-002' },
        ],
        diagnosticReportResponses: [{ kind: 'ok', id: 'dr-001' }],
      });

      // mock mpiSearch：返回 1 条 resolved 候选
      const base = makeBaseDeps(counters, dlqStore, rawDir);
      deps = buildPipelineDeps({
        logger: base.logger,
        counters,
        dlqStore,
        mpiSearch: mockMpiSearchClient([RESOLVED_CANDIDATE]),
        modelGateway: base.modelGateway,
        fhirWriteClient: fhirMock.client,
        rawHl7Dir: rawDir,
        now: () => new Date('2026-11-08T13:00:00Z'),
      });
      // 准备调用元数据（构造给后续测试用）
      void fhirMock.calls;
    });

    it('解析 + MPI resolved + LLM 归一 + FHIR POST 201 → AA ACK + counters.written++', async () => {
      const ctx: PipelineContext = {
        msh10: 'MSG00099',
        receivedAt: new Date('2026-11-08T13:00:00Z').toISOString(),
      };
      const raw = Buffer.from(UTF8_ORU, 'utf8');
      const result = await processMessage(raw, ctx, deps);

      // 断言业务结果
      expect(result.status).toBe('written');
      expect(result.msh10).toBe('MSG00099');
      expect(result.accession).toBe('A20261108-099');
      expect(result.ack?.kind).toBe('AA');
      expect(result.error).toBeUndefined();
      expect(result.dlq).toBeUndefined();

      // 阶段字段
      expect(result.parsed?.hl7.obr.accessionNumber).toBe('A20261108-099');
      expect(result.mpi?.status).toBe('resolved');
      expect(result.mpi?.candidateCount).toBe(1);
      expect(result.normalized?.obxCount).toBe(2);
      expect(result.normalized?.fallbackCount).toBe(0);
      expect(result.normalized?.loincNormalizedCount).toBe(2);

      // FHIR 资源
      expect(result.fhir?.patientId).toBe('pat-001');
      expect(result.fhir?.diagnosticReportId).toBe('dr-001');
      expect(result.fhir?.observationIds).toEqual(['obs-001', 'obs-002']);

      // latency
      expect(result.latencyMs).toBeGreaterThanOrEqual(0);
      expect(Number.isFinite(result.latencyMs)).toBe(true);

      // counters
      const snap = counters.snapshot();
      expect(snap.counters.received).toBe(1);
      expect(snap.counters.written).toBe(1);
      expect(snap.counters.dlq ?? 0).toBe(0);

      // DLQ 不应有新条目
      const dlqList = dlqStore.read(
        new Date('2026-11-08T12:00:00Z').toISOString(),
        new Date('2026-11-08T14:00:00Z').toISOString(),
        10
      );
      expect(dlqList.length).toBe(0);
    });

    afterEach(() => {
      dlqClose();
      rawDirCleanup();
    });
  });

  describe('场景 2：FHIR 5xx → DLQ', () => {
    let counters: RollingCounters;
    let dlqStore: DlqStore;
    let rawDir: string;
    let rawDirCleanup: () => void;
    let dlqClose: () => void;
    let deps: PipelineDeps;
    let fhirMock: ReturnType<typeof createMockFhirWriteClient>;

    beforeEach(() => {
      counters = new RollingCounters({ windowSec: 60 });
      const dq = createTestDlq();
      dlqStore = dq.store;
      dlqClose = dq.close;
      const tmp = createTmpRawDir();
      rawDir = tmp.dir;
      rawDirCleanup = tmp.cleanup;

      // mock fhirWriteClient：DiagnosticReport POST 抛 FhirUnavailableError
      // (实际行为由 FhirWriteClient 内部退避；本测试只校验 pipeline 对错误的归类)
      fhirMock = createMockFhirWriteClient({
        patientResponses: [{ kind: 'ok', id: 'pat-001' }],
        observationResponses: [
          { kind: 'ok', id: 'obs-001' },
          { kind: 'ok', id: 'obs-002' },
        ],
        diagnosticReportResponses: [
          {
            kind: 'throw',
            error: new FhirUnavailableError(
              'FHIR 重试 4 次后仍失败: 上游 503',
              4,
              503
            ),
          },
        ],
      });

      const base = makeBaseDeps(counters, dlqStore, rawDir);
      deps = buildPipelineDeps({
        logger: base.logger,
        counters,
        dlqStore,
        mpiSearch: mockMpiSearchClient([RESOLVED_CANDIDATE]),
        modelGateway: base.modelGateway,
        fhirWriteClient: fhirMock.client,
        rawHl7Dir: rawDir,
        now: () => new Date('2026-11-08T13:00:00Z'),
      });
    });

    it('DiagnosticReport POST 抛 FhirUnavailableError → DLQ fhir_unavailable + AE ACK', async () => {
      const ctx: PipelineContext = {
        msh10: 'MSG00099',
        receivedAt: new Date('2026-11-08T13:00:00Z').toISOString(),
      };
      const raw = Buffer.from(UTF8_ORU, 'utf8');
      const result = await processMessage(raw, ctx, deps);

      // 业务结果
      expect(result.status).toBe('dlq');
      expect(result.ack?.kind).toBe('AE');
      expect(result.dlq?.reason).toBe('fhir_unavailable');
      expect(result.dlq?.accession).toBe('A20261108-099');
      expect(result.dlq?.tableName).toMatch(/^dlq_\d{4}_\d{2}$/);
      expect(result.error?.stage).toBe('fhir_diagnostic_report_post_failed');

      // counters
      const snap = counters.snapshot();
      expect(snap.counters.received).toBe(1);
      expect(snap.counters.written ?? 0).toBe(0);
      expect(snap.counters.fhir_unavailable).toBe(1);

      // DLQ 应有 1 条
      const dlqList = dlqStore.read(
        new Date('2026-11-08T12:00:00Z').toISOString(),
        new Date('2026-11-08T14:00:00Z').toISOString(),
        10
      );
      expect(dlqList.length).toBe(1);
      expect(dlqList[0]?.accession).toBe('A20261108-099');
      expect(dlqList[0]?.reason).toBe('fhir_unavailable'); // reason 来自 recordDlqAndAck input.reason
      expect(dlqList[0]?.attempts).toBe(0);
    });

    it('FhirError 4xx → DLQ fhir_client_error + AE ACK', async () => {
      // 替换 mock：Patient POST 抛 FhirError 422
      const altMock = createMockFhirWriteClient({
        patientResponses: [
          {
            kind: 'throw',
            error: new (class extends FhirError {
              constructor() {
                super('FHIR 客户端错误 422');
                this.name = 'FhirBadRequestError';
              }
            })() as FhirError,
          },
        ],
        observationResponses: [],
        diagnosticReportResponses: [],
      });
      const base = makeBaseDeps(counters, dlqStore, rawDir);
      const altDeps = buildPipelineDeps({
        logger: base.logger,
        counters,
        dlqStore,
        mpiSearch: mockMpiSearchClient([RESOLVED_CANDIDATE]),
        modelGateway: base.modelGateway,
        fhirWriteClient: altMock.client,
        rawHl7Dir: rawDir,
        now: () => new Date('2026-11-08T13:00:00Z'),
      });

      const ctx: PipelineContext = {
        msh10: 'MSG00099',
        receivedAt: new Date('2026-11-08T13:00:00Z').toISOString(),
      };
      const raw = Buffer.from(UTF8_ORU, 'utf8');
      const result = await processMessage(raw, ctx, altDeps);

      expect(result.status).toBe('dlq');
      expect(result.dlq?.reason).toBe('fhir_client_error');
      expect(result.ack?.kind).toBe('AE');
      expect(counters.snapshot().counters.fhir_client_error).toBe(1);
    });

    afterEach(() => {
      dlqClose();
      rawDirCleanup();
    });
  });

  describe('场景 3：模型不可达降级路径', () => {
    let counters: RollingCounters;
    let dlqStore: DlqStore;
    let rawDir: string;
    let rawDirCleanup: () => void;
    let dlqClose: () => void;

    beforeEach(() => {
      counters = new RollingCounters({ windowSec: 60 });
      const dq = createTestDlq();
      dlqStore = dq.store;
      dlqClose = dq.close;
      const tmp = createTmpRawDir();
      rawDir = tmp.dir;
      rawDirCleanup = tmp.cleanup;
    });

    it('ModelGateway 不可达 → normalizeObxWithFallback → 主路径走 FHIR + DLQ llm_unreachable (副) + AA ACK', async () => {
      // mock ModelGateway：所有 chatJSON 调用抛 LlmUnavailableError
      const modelGateway = createMockModelGateway({
        kind: 'throw',
        error: new LlmUnavailableError(
          'LLM 上游 5xx 退避后仍失败',
          3,
          503
        ),
      });

      // mock FhirWriteClient：所有 POST 201
      const fhirMock = createMockFhirWriteClient({
        patientResponses: [{ kind: 'ok', id: 'pat-001' }],
        observationResponses: [
          { kind: 'ok', id: 'obs-001' },
          { kind: 'ok', id: 'obs-002' },
        ],
        diagnosticReportResponses: [{ kind: 'ok', id: 'dr-001' }],
      });

      const base = makeBaseDeps(counters, dlqStore, rawDir);
      const deps = buildPipelineDeps({
        logger: base.logger,
        counters,
        dlqStore,
        mpiSearch: mockMpiSearchClient([RESOLVED_CANDIDATE]),
        modelGateway,
        fhirWriteClient: fhirMock.client,
        rawHl7Dir: rawDir,
        now: () => new Date('2026-11-08T13:00:00Z'),
      });

      const ctx: PipelineContext = {
        msh10: 'MSG00099',
        receivedAt: new Date('2026-11-08T13:00:00Z').toISOString(),
      };
      const raw = Buffer.from(UTF8_ORU, 'utf8');
      const result = await processMessage(raw, ctx, deps);

      // 主路径成功（FHIR 201）+ LLM 降级标记
      expect(result.status).toBe('written');
      expect(result.ack?.kind).toBe('AA');
      expect(result.normalized?.obxCount).toBe(2);
      expect(result.normalized?.fallbackCount).toBe(2);
      expect(result.normalized?.loincNormalizedCount).toBe(0);

      // counters
      const snap = counters.snapshot();
      expect(snap.counters.received).toBe(1);
      expect(snap.counters.written).toBe(1);
      expect(snap.counters.llm_unreachable).toBe(2); // 2 条 OBX 全部降级

      // DLQ 副记录:llm_unreachable
      const dlqList = dlqStore.read(
        new Date('2026-11-08T12:00:00Z').toISOString(),
        new Date('2026-11-08T14:00:00Z').toISOString(),
        10
      );
      expect(dlqList.length).toBe(1);
      expect(dlqList[0]?.reason).toBe('llm_unreachable');
      expect(dlqList[0]?.accession).toBe('A20261108-099-llm-fallback');
      expect(dlqList[0]?.last_error).toContain('LLM 降级 2/2');
    });

    it('ModelGateway 抛非 LlmError → DLQ internal_error + AE ACK（异常透明传播，不静默改数据）', async () => {
      // mock：chatJSON 抛 TypeError（非 LlmError 子类）
      const modelGateway = new ModelGateway({
        baseUrl: 'https://llm.test.example/v1',
        apiKey: 'test-llm-key',
        model: 'test-model',
      });
      (modelGateway as unknown as { chatJSON: () => Promise<unknown> }).chatJSON =
        async () => {
          throw new TypeError('mock 编程错误');
        };

      const fhirMock = createMockFhirWriteClient({
        patientResponses: [{ kind: 'ok', id: 'pat-001' }],
        observationResponses: [],
        diagnosticReportResponses: [],
      });

      const base = makeBaseDeps(counters, dlqStore, rawDir);
      const deps = buildPipelineDeps({
        logger: base.logger,
        counters,
        dlqStore,
        mpiSearch: mockMpiSearchClient([RESOLVED_CANDIDATE]),
        modelGateway,
        fhirWriteClient: fhirMock.client,
        rawHl7Dir: rawDir,
        now: () => new Date('2026-11-08T13:00:00Z'),
      });

      const ctx: PipelineContext = {
        msh10: 'MSG00099',
        receivedAt: new Date('2026-11-08T13:00:00Z').toISOString(),
      };
      const raw = Buffer.from(UTF8_ORU, 'utf8');
      const result = await processMessage(raw, ctx, deps);

      expect(result.status).toBe('dlq');
      expect(result.dlq?.reason).toBe('internal_error');
      expect(result.ack?.kind).toBe('AE');
      expect(counters.snapshot().counters.internal_error).toBe(1);
    });

    afterEach(() => {
      dlqClose();
      rawDirCleanup();
    });
  });

  describe('场景 4：歧义 MPI 不写 FHIR', () => {
    let counters: RollingCounters;
    let dlqStore: DlqStore;
    let rawDir: string;
    let rawDirCleanup: () => void;
    let dlqClose: () => void;

    beforeEach(() => {
      counters = new RollingCounters({ windowSec: 60 });
      const dq = createTestDlq();
      dlqStore = dq.store;
      dlqClose = dq.close;
      const tmp = createTmpRawDir();
      rawDir = tmp.dir;
      rawDirCleanup = tmp.cleanup;
    });

    it('MPI ambiguous ≥2 candidates → 不调 FHIR writeClient → DLQ mpi_ambiguous + AA ACK', async () => {
      // mock MPI：返回 2 条同名同 DOB 的候选 —— ambiguous
      const ambiguousCandidates: PatientCandidate[] = [
        {
          id: 'Patient/region-001',
          identifierHash: 'h1',
          familyName: '李',
          givenName: '四',
          birthDate: '19900505',
        },
        {
          id: 'Patient/region-002',
          identifierHash: 'h2',
          familyName: '李',
          givenName: '四',
          birthDate: '19900505',
        },
      ];
      const mpiSearch = mockMpiSearchClient(ambiguousCandidates);

      // fhirWriteClient 不应被调用 —— 即便 mock 返回也会暴露在 calls.patient.length === 0
      const fhirMock = createMockFhirWriteClient({
        patientResponses: [{ kind: 'ok', id: 'should-not-call' }],
        observationResponses: [],
        diagnosticReportResponses: [],
      });

      const base = makeBaseDeps(counters, dlqStore, rawDir);
      const deps = buildPipelineDeps({
        logger: base.logger,
        counters,
        dlqStore,
        mpiSearch,
        modelGateway: base.modelGateway,
        fhirWriteClient: fhirMock.client,
        rawHl7Dir: rawDir,
        now: () => new Date('2026-11-08T13:00:00Z'),
      });

      const ctx: PipelineContext = {
        msh10: 'MSG00099',
        receivedAt: new Date('2026-11-08T13:00:00Z').toISOString(),
      };
      const raw = Buffer.from(UTF8_ORU, 'utf8');
      const result = await processMessage(raw, ctx, deps);

      // 不调 FHIR（避免歧义时自动合并 —— T15 Patient 构造器约束）
      expect(fhirMock.calls.patient.length).toBe(0);
      expect(fhirMock.calls.observation.length).toBe(0);
      expect(fhirMock.calls.diagnosticReport.length).toBe(0);

      expect(result.status).toBe('dlq');
      expect(result.dlq?.reason).toBe('mpi_ambiguous');
      expect(result.ack?.kind).toBe('AA');
      expect(result.mpi?.status).toBe('ambiguous');
      expect(result.fhir).toBeUndefined();

      // counters
      expect(counters.snapshot().counters.mpi_ambiguous).toBe(1);

      // DLQ 1 条
      const dlqList = dlqStore.read(
        new Date('2026-11-08T12:00:00Z').toISOString(),
        new Date('2026-11-08T14:00:00Z').toISOString(),
        10
      );
      expect(dlqList.length).toBe(1);
      expect(dlqList[0]?.reason).toBe('mpi_ambiguous');
      expect(dlqList[0]?.last_error).toContain('MPI ambiguous: 2 candidates');
    });

    it('MPI needs_review（证件号缺失）→ DLQ mpi_needs_review + AA ACK', async () => {
      const mpiSearch = mockMpiSearchClient([]); // search 返回空,但 needs_review 由 caller 字段缺失触发
      // 直接构造无 identifier 的 PID：
      // 由于现有 fixture identifier 固定,通过修改 fhirSearch 使其抛 MpiAuthError 不好模拟 needs_review
      // 此场景直接构造 raw：在 PID 段不放 identifier
      const noIdRaw = [
        'MSH|^~\\&|HOSP_LIS|FAC_A|REGIONAL_CDR|FAC_B|20261108130000||ORU^R01|MSG00088|P|2.5|||AL|NE||UTF-8',
        'PID|1||MRN-bypass|||19900505|F', // 这里 zod 校验会通过（PID-3 第一个 component='MRN-bypass' 不空）所以不会触发 needs_review
        'OBR|1||A20261108-088||||20261108123000||||||||||||||||||F',
        'OBX|1|ST|57021-8^临床印象文本^LN||尿常规|^text||N|||F|',
      ].join('\r');

      const fhirMock = createMockFhirWriteClient({
        patientResponses: [{ kind: 'ok', id: 'should-not-call' }],
        observationResponses: [],
        diagnosticReportResponses: [],
      });

      const base = makeBaseDeps(counters, dlqStore, rawDir);
      const deps = buildPipelineDeps({
        logger: base.logger,
        counters,
        dlqStore,
        mpiSearch,
        modelGateway: base.modelGateway,
        fhirWriteClient: fhirMock.client,
        rawHl7Dir: rawDir,
        now: () => new Date('2026-11-08T13:00:00Z'),
      });

      const ctx: PipelineContext = {
        msh10: 'MSG00088',
        receivedAt: new Date('2026-11-08T13:00:00Z').toISOString(),
      };
      const raw = Buffer.from(noIdRaw, 'utf8');
      const result = await processMessage(raw, ctx, deps);

      // 这里 identifier='MRN-bypass' 非空,不会触发 needs_review;测试走 happy path
      // 改为直接验证 needs_review 路径：构造 identifier 为空的 raw
      const emptyIdentRaw = UTF8_ORU.replace(
        /PID\|1\|\|MRN9001/,
        'PID|1|||'
      );
      const ctx2 = { ...ctx, msh10: 'MSG00087' };
      const result2 = await processMessage(
        Buffer.from(emptyIdentRaw, 'utf8'),
        ctx2,
        deps
      );

      // PID-3 整段空 → identifier=''
      expect(result2.status).toBe('dlq');
      expect(result2.dlq?.reason).toBe('mpi_needs_review');
      expect(result2.ack?.kind).toBe('AA');
      expect(result2.mpi?.status).toBe('needs_review');
      // 不调 FHIR
      expect(fhirMock.calls.patient.length).toBe(0);

      // 用 noIdRaw 的结果（不会触发 needs_review,只是说明场景没有完全阻断主路径）
      // 因为 'MRN-bypass' 是非空字符串,resolver 不会返回 needs_review
      // result 应该是 happy path 或者其他,这里不需断言
      void result;
    });

    afterEach(() => {
      dlqClose();
      rawDirCleanup();
    });
  });

  // ─── 防御性边界 ─────────────────────────────────────────────

  describe('防御边界', () => {
    let counters: RollingCounters;
    let dlqStore: DlqStore;
    let rawDir: string;
    let rawDirCleanup: () => void;
    let dlqClose: () => void;

    beforeEach(() => {
      counters = new RollingCounters({ windowSec: 60 });
      const dq = createTestDlq();
      dlqStore = dq.store;
      dlqClose = dq.close;
      const tmp = createTmpRawDir();
      rawDir = tmp.dir;
      rawDirCleanup = tmp.cleanup;
    });

    it('parse 失败（缺 MSH）→ DLQ parse_failed + AE ACK', async () => {
      const base = makeBaseDeps(counters, dlqStore, rawDir);
      const fhirMock = createMockFhirWriteClient({
        patientResponses: [{ kind: 'ok', id: 'should-not-call' }],
        observationResponses: [],
        diagnosticReportResponses: [],
      });
      const deps = buildPipelineDeps({
        logger: base.logger,
        counters,
        dlqStore,
        mpiSearch: mockMpiSearchClient([]),
        modelGateway: base.modelGateway,
        fhirWriteClient: fhirMock.client,
        rawHl7Dir: rawDir,
        now: () => new Date('2026-11-08T13:00:00Z'),
      });

      const malformed = Buffer.from('NOT_HL7_AT_ALL', 'utf8');
      const ctx: PipelineContext = {
        msh10: 'MSG00000',
        receivedAt: new Date('2026-11-08T13:00:00Z').toISOString(),
      };
      const result = await processMessage(malformed, ctx, deps);

      expect(result.status).toBe('dlq');
      expect(result.dlq?.reason).toMatch(/^parse_failed:/);
      expect(result.ack?.kind).toBe('AE');
      expect(fhirMock.calls.patient.length).toBe(0);
      expect(counters.snapshot().counters.parse_failed).toBe(1);
    });

    it('MPI search 抛 MpiAuthError → DLQ mpi_unreachable + AE ACK', async () => {
      const mpiSearch = mockMpiSearchClient(
        new (class extends Error {
          constructor() {
            super('mock mpi auth failed');
            this.name = 'MpiAuthError';
          }
        })()
      );
      const base = makeBaseDeps(counters, dlqStore, rawDir);
      const fhirMock = createMockFhirWriteClient({
        patientResponses: [{ kind: 'ok', id: 'should-not-call' }],
        observationResponses: [],
        diagnosticReportResponses: [],
      });
      const deps = buildPipelineDeps({
        logger: base.logger,
        counters,
        dlqStore,
        mpiSearch,
        modelGateway: base.modelGateway,
        fhirWriteClient: fhirMock.client,
        rawHl7Dir: rawDir,
        now: () => new Date('2026-11-08T13:00:00Z'),
      });

      const ctx: PipelineContext = {
        msh10: 'MSG00099',
        receivedAt: new Date('2026-11-08T13:00:00Z').toISOString(),
      };
      const raw = Buffer.from(UTF8_ORU, 'utf8');
      const result = await processMessage(raw, ctx, deps);

      expect(result.status).toBe('dlq');
      expect(result.dlq?.reason).toBe('mpi_unreachable');
      expect(result.ack?.kind).toBe('AE');
      expect(fhirMock.calls.patient.length).toBe(0);
      expect(counters.snapshot().counters.mpi_unreachable).toBe(1);
    });

    it('rawWriter 抛错 → AE ACK 不写 DLQ（运维排障）', async () => {
      const base = makeBaseDeps(counters, dlqStore, rawDir);
      const fhirMock = createMockFhirWriteClient({
        patientResponses: [{ kind: 'ok', id: 'should-not-call' }],
        observationResponses: [],
        diagnosticReportResponses: [],
      });
      const deps = buildPipelineDeps({
        logger: base.logger,
        counters,
        dlqStore,
        mpiSearch: mockMpiSearchClient([RESOLVED_CANDIDATE]),
        modelGateway: base.modelGateway,
        fhirWriteClient: fhirMock.client,
        rawHl7Dir: rawDir,
        rawWriter: async () => {
          throw new Error('mock disk full');
        },
        now: () => new Date('2026-11-08T13:00:00Z'),
      });

      const ctx: PipelineContext = {
        msh10: 'MSG00099',
        receivedAt: new Date('2026-11-08T13:00:00Z').toISOString(),
      };
      const raw = Buffer.from(UTF8_ORU, 'utf8');
      const result = await processMessage(raw, ctx, deps);

      expect(result.status).toBe('parsed_only');
      expect(result.ack?.kind).toBe('AE');
      expect(result.dlq).toBeUndefined();
      expect(result.error?.stage).toBe('raw_write_failed');
      // DLQ 不应有写入
      const dlqList = dlqStore.read(
        new Date('2026-11-08T12:00:00Z').toISOString(),
        new Date('2026-11-08T14:00:00Z').toISOString(),
        10
      );
      expect(dlqList.length).toBe(0);
    });

    it('"new" 状态：MPI 无匹配候选 → 仍写 FHIR（构造新 Patient）+ AA ACK + Patient 资源被实际创建', async () => {
      const mpiSearch = mockMpiSearchClient([]); // 无候选 → resolver 返回 new
      const base = makeBaseDeps(counters, dlqStore, rawDir);
      const fhirMock = createMockFhirWriteClient({
        patientResponses: [{ kind: 'ok', id: 'pat-new' }],
        observationResponses: [
          { kind: 'ok', id: 'obs-001' },
          { kind: 'ok', id: 'obs-002' },
        ],
        diagnosticReportResponses: [{ kind: 'ok', id: 'dr-new' }],
      });
      const deps = buildPipelineDeps({
        logger: base.logger,
        counters,
        dlqStore,
        mpiSearch,
        modelGateway: base.modelGateway,
        fhirWriteClient: fhirMock.client,
        rawHl7Dir: rawDir,
        now: () => new Date('2026-11-08T13:00:00Z'),
      });

      const ctx: PipelineContext = {
        msh10: 'MSG00099',
        receivedAt: new Date('2026-11-08T13:00:00Z').toISOString(),
      };
      const raw = Buffer.from(UTF8_ORU, 'utf8');
      const result = await processMessage(raw, ctx, deps);

      expect(result.status).toBe('written');
      expect(result.mpi?.status).toBe('new');
      expect(result.ack?.kind).toBe('AA');

      // Patient POST 实际被调用（patientRef 初始为 '' 但 Patient POST 后拿到 id）
      expect(fhirMock.calls.patient.length).toBe(1);
      // Observations 全部写入
      expect(fhirMock.calls.observation.length).toBe(2);
      // DiagnosticReport 收到 Patient/<patientFhirId> subject（因为 Patient POST 已成功）
      const drBody = fhirMock.calls.diagnosticReport[0]?.body as {
        subject?: { reference?: string };
      };
      expect(drBody?.subject?.reference).toBe('Patient/pat-new');
    });

    afterEach(() => {
      dlqClose();
      rawDirCleanup();
    });
  });

  // ─── 适配器 + 工厂函数 ──────────────────────────────────────

  describe('适配器与工厂', () => {
    it('toReplayResult: written → { written:true, fhir_id:DiagnosticReport/xxx }', () => {
      const result: PipelineResult = {
        status: 'written',
        latencyMs: 100,
        accession: 'A001',
        msh10: 'MSG00099',
        fhir: { patientId: 'pat-1', diagnosticReportId: 'dr-1', observationIds: [] },
        ack: { kind: 'AA' },
      };
      const replay: ReplayResult = toReplayResult(result);
      expect(replay.written).toBe(true);
      expect(replay.fhir_id).toBe('DiagnosticReport/dr-1');
      expect(replay.accession).toBe('A001');
      expect(replay.replayed_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('toReplayResult: dlq → { written:false, error, reason }', () => {
      const result: PipelineResult = {
        status: 'dlq',
        latencyMs: 50,
        accession: 'A001',
        msh10: 'MSG00099',
        dlq: { accession: 'A001', reason: 'fhir_unavailable', tableName: 'dlq_2026_11' },
        ack: { kind: 'AE' },
      };
      const replay: ReplayResult = toReplayResult(result);
      expect(replay.written).toBe(false);
      expect(replay.error).toBe('fhir_unavailable');
      expect(replay.reason).toBe('fhir_unavailable');
    });

    it('bindReplayPipeline: 把 deps 绑成 ReplayPipeline 形态 → DlqStore.replay 直接调用', async () => {
      const counters = new RollingCounters({ windowSec: 60 });
      const dq = createTestDlq();
      const dlqStore = dq.store;
      const tmp = createTmpRawDir();

      const fhirMock = createMockFhirWriteClient({
        patientResponses: [{ kind: 'ok', id: 'pat-001' }],
        observationResponses: [
          { kind: 'ok', id: 'obs-001' },
          { kind: 'ok', id: 'obs-002' },
        ],
        diagnosticReportResponses: [{ kind: 'ok', id: 'dr-replay' }],
      });

      const logger = createSilentLogger();
      const base = makeBaseDeps(counters, dlqStore, tmp.dir);
      const deps = buildPipelineDeps({
        logger,
        counters,
        dlqStore,
        mpiSearch: mockMpiSearchClient([RESOLVED_CANDIDATE]),
        modelGateway: base.modelGateway,
        fhirWriteClient: fhirMock.client,
        rawHl7Dir: tmp.dir,
        now: () => new Date('2026-11-08T13:00:00Z'),
      });

      const boundPipeline = bindReplayPipeline(deps);

      const rawReplay = Buffer.from(UTF8_ORU, 'utf8');
      const ctx = {
        accession: 'A20261108-099',
        msh10: 'MSG00099',
        receivedAt: new Date('2026-11-08T13:00:00Z').toISOString(),
        lastError: 'mock previous error',
        reason: 'fhir_unavailable',
      };
      const replayResult = await boundPipeline(rawReplay, ctx);

      expect(replayResult.written).toBe(true);
      expect(replayResult.accession).toBe('A20261108-099');
      expect(replayResult.fhir_id).toBe('DiagnosticReport/dr-replay');

      // 资源被实际写入
      expect(fhirMock.calls.patient.length).toBeGreaterThanOrEqual(1);
      expect(fhirMock.calls.observation.length).toBe(2);
      expect(fhirMock.calls.diagnosticReport.length).toBeGreaterThanOrEqual(1);

      dq.close();
      tmp.cleanup();
    });

    it('模块 marker + exports 完整性自检', () => {
      // 防止后续重构静默删除核心导出
      expect(__pipelineModuleMarker).toBe('lab-device-sync/src/pipeline');
      expect(__pipelineModuleVersion).toBe('0.1.0');
      expect(Array.isArray(__pipelineModuleExports)).toBe(true);
      expect(__pipelineModuleExports).toContain('processMessage');
      expect(__pipelineModuleExports).toContain('toReplayResult');
      expect(__pipelineModuleExports).toContain('bindReplayPipeline');
      expect(__pipelineModuleExports).toContain('buildPipelineDeps');
    });
  });
});
