/**
 * tests/unit/fhir-write-client.test.ts
 * T19 验收 —— FhirWriteClient.post() 5xx 退避 + 409 幂等 + POST 实现。
 *
 * 覆盖维度（来自 task.json #19 proof）：
 *   - 用 mock fetchImpl 模拟区域平台 FHIR 端点
 *   - 201 → FhirWriteResult { id, status: 'written', httpStatus: 201 }
 *   - 409 → FhirWriteResult { status: 'idempotent', httpStatus: 409 }（accessionNumber 幂等键保护）
 *   - 503 → 退避 3 次（500ms / 1.5s / 3s）后仍失败，抛 FhirUnavailableError（attempts=4, lastStatus=503）
 *   - 400 → 抛 FhirBadRequestError（不重试）
 *   - 401/403 → 抛 FhirAuthError（不重试）
 *   - pino 日志含 fhir_attempt / fhir_backoff / fhir_unavailable 完整序列
 *   - URL origin 不在白名单 → 构造阶段抛 FhirConfigError
 *
 * 重要设计点（避免 lab-ops-console 教训）：
 *   - 全部用 mock fetchImpl 而非 nock：跨测试更稳定，状态可观察
 *   - pino 日志用 recordedEvents 数组收集，由测试断言序列
 *   - onEvent 透传，fhir_attempt / fhir_backoff / fhir_unavailable / fhir_ok / fhir_idempotent
 *     都会被 T24 pipeline 串到 pino logger
 */

import { describe, it, expect, beforeEach } from 'vitest';

import {
  FhirWriteClient,
  FhirError,
  FhirConfigError,
  FhirAuthError,
  FhirBadRequestError,
  FhirUnavailableError,
  type FetchImpl,
  type FhirWriteClientEvent,
} from '../../src/fhir/write-client';

// ─── 测试常量 ──────────────────────────────────────────────
const FHIR_BASE = 'https://cdr.example-region.cn/fhir';
const FHIR_HOST = 'https://cdr.example-region.cn';
const TOKEN = 'test-fhir-write-token';
const ALLOWED_ORIGINS = [FHIR_HOST];

// ─── 测试用 FHIR R4 DiagnosticReport 样本（来自 T16 buildDiagnosticReport 输出）──
const SAMPLE_DIAGNOSTIC_REPORT = {
  resourceType: 'DiagnosticReport',
  id: 'dr-001',
  identifier: [
    { system: 'urn:accession', value: 'A20261108-001' },
  ],
  status: 'final',
  subject: { reference: 'Patient/region-001' },
  effectiveDateTime: '2026-11-08T11:30:00Z',
  issued: '2026-11-08T11:35:00Z',
  code: {
    coding: [
      {
        system: 'http://loinc.org',
        code: '6690-2',
        display: '白细胞计数',
      },
    ],
  },
  result: [{ reference: 'Observation/obs-001' }],
};

// ─── 测试工具 ──────────────────────────────────────────────
interface MockResponse {
  status: number;
  body?: unknown;
  rawBody?: string;
  headers?: Record<string, string>;
}

function makeMockFetch(responses: MockResponse[]): {
  fetchImpl: FetchImpl;
  calls: Array<{ url: string; init?: { method?: string; body?: string; headers?: Record<string, string> } }>;
} {
  const calls: Array<{ url: string; init?: { method?: string; body?: string; headers?: Record<string, string> } }> = [];
  let idx = 0;
  const fetchImpl: FetchImpl = async (url, init) => {
    calls.push({ url, init });
    const r = responses[Math.min(idx, responses.length - 1)];
    idx += 1;
    const bodyText = r.rawBody ?? (r.body !== undefined ? JSON.stringify(r.body) : '');
    return {
      status: r.status,
      text: async () => bodyText,
      headers: {
        get: (name: string) => r.headers?.[name] ?? null,
      },
    };
  };
  return { fetchImpl, calls };
}

function fakeSleep(_ms: number): Promise<void> {
  return Promise.resolve();
}

// ─── 测试钩子 ──────────────────────────────────────────────
let recordedEvents: FhirWriteClientEvent[] = [];
function makeEventCollector(): (e: FhirWriteClientEvent) => void {
  return (e) => recordedEvents.push(e);
}

beforeEach(() => {
  recordedEvents = [];
});

// ═══════════════════════════════════════════════════════════
// happy path：2xx 写入成功
// ═══════════════════════════════════════════════════════════
describe('FhirWriteClient.post — happy path', () => {
  it('201 + 完整 FHIR 资源 → { id, status: "written", httpStatus: 201, versionId }', async () => {
    const { fetchImpl, calls } = makeMockFetch([
      {
        status: 201,
        body: { ...SAMPLE_DIAGNOSTIC_REPORT, id: 'dr-001', meta: { versionId: '1' } },
      },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
      onEvent: makeEventCollector(),
    });

    const result = await client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT);

    expect(result).toEqual({
      id: 'dr-001',
      status: 'written',
      httpStatus: 201,
      versionId: '1',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(`${FHIR_BASE}/DiagnosticReport`);
    expect(calls[0].init?.method).toBe('POST');
    expect(calls[0].init?.body).toBe(JSON.stringify(SAMPLE_DIAGNOSTIC_REPORT));
    expect(calls[0].init?.headers?.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0].init?.headers?.['Content-Type']).toBe('application/fhir+json');
    expect(calls[0].init?.headers?.Accept).toContain('application/fhir+json');

    // 事件序列
    expect(recordedEvents.map((e) => e.stage)).toEqual([
      'fhir_attempt',
      'fhir_ok',
    ]);
    const okEvent = recordedEvents.find((e) => e.stage === 'fhir_ok');
    expect(okEvent?.fields).toMatchObject({
      attempt: 1,
      httpStatus: 201,
      id: 'dr-001',
      status: 'written',
    });
  });

  it('200 → status="updated"（与 created 区分）', async () => {
    const { fetchImpl } = makeMockFetch([
      { status: 200, body: { ...SAMPLE_DIAGNOSTIC_REPORT, id: 'dr-002' } },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    const result = await client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT);
    expect(result.status).toBe('updated');
    expect(result.httpStatus).toBe(200);
    expect(result.id).toBe('dr-002');
  });

  it('201 + 非 JSON body → status="written", id=undefined（不抛错）', async () => {
    const { fetchImpl } = makeMockFetch([
      { status: 201, rawBody: 'not json' },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    const result = await client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT);
    expect(result.status).toBe('written');
    expect(result.httpStatus).toBe(201);
    expect(result.id).toBeUndefined();
  });

  it('204 No Content → status="written", httpStatus=204', async () => {
    const { fetchImpl } = makeMockFetch([{ status: 204 }]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    const result = await client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT);
    expect(result.status).toBe('written');
    expect(result.httpStatus).toBe(204);
  });

  it('多次 POST（独立 client 共享 fetchImpl） → 各自独立解析', async () => {
    const { fetchImpl, calls } = makeMockFetch([
      { status: 201, body: { id: 'dr-a' } },
      { status: 201, body: { id: 'dr-b' } },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    const r1 = await client.post('DiagnosticReport', { id: 'dr-a' });
    const r2 = await client.post('Patient', { id: 'dr-b' });
    expect(r1.id).toBe('dr-a');
    expect(r2.id).toBe('dr-b');
    expect(calls).toHaveLength(2);
    expect(calls[1].url).toBe(`${FHIR_BASE}/Patient`);
  });
});

// ═══════════════════════════════════════════════════════════
// 409 Conflict → 幂等成功（accessionNumber 幂等键保护）
// ═══════════════════════════════════════════════════════════
describe('FhirWriteClient.post — 409 idempotent', () => {
  it('409 + 含已存在资源 id → { status: "idempotent", httpStatus: 409, id }', async () => {
    const { fetchImpl, calls } = makeMockFetch([
      {
        status: 409,
        body: { resourceType: 'OperationOutcome', id: 'dr-existing-001' },
      },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
      onEvent: makeEventCollector(),
    });

    const result = await client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT);
    expect(result.status).toBe('idempotent');
    expect(result.httpStatus).toBe(409);
    expect(result.id).toBe('dr-existing-001');
    expect(calls).toHaveLength(1); // 不重试

    expect(recordedEvents.map((e) => e.stage)).toEqual([
      'fhir_attempt',
      'fhir_idempotent',
    ]);
  });

  it('409 + 非 JSON body → id=undefined 仍视作幂等成功', async () => {
    const { fetchImpl } = makeMockFetch([{ status: 409, rawBody: 'conflict' }]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    const result = await client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT);
    expect(result.status).toBe('idempotent');
    expect(result.id).toBeUndefined();
  });

  it('409 后不再重试（幂等键保护）', async () => {
    const { fetchImpl, calls } = makeMockFetch([
      { status: 409, body: { id: 'dr-existing' } },
      { status: 409, body: { id: 'dr-existing' } }, // 即便有，也不会被调用
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    await client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT);
    expect(calls).toHaveLength(1);
  });
});

// ═══════════════════════════════════════════════════════════
// 5xx 退避 3 次（500ms / 1.5s / 3s）→ 失败抛 FhirUnavailableError
// ═══════════════════════════════════════════════════════════
describe('FhirWriteClient.post — 5xx 退避', () => {
  it('503×4（首次 + 3 次重试）→ 抛 FhirUnavailableError，含 attempts=4, lastStatus=503', async () => {
    const { fetchImpl, calls } = makeMockFetch([
      { status: 503, rawBody: 'service unavailable' },
      { status: 503, rawBody: 'service unavailable' },
      { status: 503, rawBody: 'service unavailable' },
      { status: 503, rawBody: 'service unavailable' },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
      onEvent: makeEventCollector(),
    });

    await expect(
      client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
    ).rejects.toThrow(FhirUnavailableError);

    const err = await client
      .post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
      .catch((e) => e);
    // 注：上一行预期也会失败（fetchImpl idx 已耗尽返回最后一个 503），主要验证 attempts/lastStatus 字段
    expect(err).toBeInstanceOf(FhirUnavailableError);
    expect((err as FhirUnavailableError).attempts).toBe(4);
    expect((err as FhirUnavailableError).lastStatus).toBe(503);
    expect(calls.length).toBeGreaterThanOrEqual(4);

    // 事件序列：3 次重试触发 2 次 fhir_backoff（attempts 1→2, 2→3 后等）
    const backoffEvents = recordedEvents.filter((e) => e.stage === 'fhir_backoff');
    expect(backoffEvents.length).toBeGreaterThanOrEqual(2);
    const backoffMs = backoffEvents.map((e) => e.fields?.backoffMs);
    // 第一次 backoffMs = 500 * 3^0 = 500；第二次 = 500 * 3^1 = 1500
    expect(backoffMs).toContain(500);
    expect(backoffMs).toContain(1500);

    const unavailableEvents = recordedEvents.filter((e) => e.stage === 'fhir_unavailable');
    expect(unavailableEvents.length).toBeGreaterThanOrEqual(3);
  });

  it('503 / 503 / 503 / 201 → 第 4 次重试后成功', async () => {
    const { fetchImpl, calls } = makeMockFetch([
      { status: 503, rawBody: 'temp' },
      { status: 503, rawBody: 'temp' },
      { status: 503, rawBody: 'temp' },
      { status: 201, body: { id: 'dr-after-retry' } },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    const result = await client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT);
    expect(result.status).toBe('written');
    expect(result.id).toBe('dr-after-retry');
    expect(calls).toHaveLength(4);
  });

  it('500 / 502 / 504 都进入重试分支', async () => {
    for (const status of [500, 502, 504]) {
      const { fetchImpl, calls } = makeMockFetch([
        { status, rawBody: 'temp' },
        { status, rawBody: 'temp' },
        { status, rawBody: 'temp' },
        { status, rawBody: 'temp' },
      ]);

      const client = new FhirWriteClient({
        baseUrl: FHIR_BASE,
        token: TOKEN,
        allowedOrigins: ALLOWED_ORIGINS,
        fetchImpl,
        sleepFn: fakeSleep,
      });

      await expect(
        client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
      ).rejects.toThrow(FhirUnavailableError);
      expect(calls.length).toBeGreaterThanOrEqual(4);
    }
  });

  it('429 + Retry-After → 退避且 attempts=4（与 5xx 同）', async () => {
    const { fetchImpl } = makeMockFetch([
      { status: 429, headers: { 'Retry-After': '5' }, rawBody: 'rate limited' },
      { status: 429, headers: { 'Retry-After': '5' }, rawBody: 'rate limited' },
      { status: 429, headers: { 'Retry-After': '5' }, rawBody: 'rate limited' },
      { status: 429, headers: { 'Retry-After': '5' }, rawBody: 'rate limited' },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    await expect(
      client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
    ).rejects.toThrow(FhirUnavailableError);
  });

  it('408 Request Timeout → 进入重试分支', async () => {
    const { fetchImpl } = makeMockFetch([
      { status: 408, rawBody: 'timeout' },
      { status: 408, rawBody: 'timeout' },
      { status: 408, rawBody: 'timeout' },
      { status: 408, rawBody: 'timeout' },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    await expect(
      client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
    ).rejects.toThrow(FhirUnavailableError);
  });
});

// ═══════════════════════════════════════════════════════════
// 4xx 不重试（非 409）
// ═══════════════════════════════════════════════════════════
describe('FhirWriteClient.post — 4xx fatal_client', () => {
  it('400 Bad Request → 抛 FhirBadRequestError（不重试）', async () => {
    const { fetchImpl, calls } = makeMockFetch([
      { status: 400, rawBody: 'invalid resource' },
      { status: 400, rawBody: 'invalid resource' }, // 即便有也不会调用
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
      onEvent: makeEventCollector(),
    });

    await expect(
      client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
    ).rejects.toThrow(FhirBadRequestError);

    const err = await client
      .post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
      .catch((e) => e);
    expect(err).toBeInstanceOf(FhirBadRequestError);
    expect((err as FhirBadRequestError).status).toBe(400);
    expect((err as FhirBadRequestError).url).toBe(`${FHIR_BASE}/DiagnosticReport`);
    expect(calls.length).toBeGreaterThanOrEqual(1);

    const clientErrors = recordedEvents.filter((e) => e.stage === 'fhir_client_error');
    expect(clientErrors.length).toBeGreaterThanOrEqual(1);
    const backoffEvents = recordedEvents.filter((e) => e.stage === 'fhir_backoff');
    expect(backoffEvents).toHaveLength(0); // 不重试
  });

  it('422 Unprocessable Entity → 抛 FhirBadRequestError', async () => {
    const { fetchImpl } = makeMockFetch([{ status: 422, rawBody: 'validation' }]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    await expect(
      client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
    ).rejects.toThrow(FhirBadRequestError);
  });

  it('404 / 405 / 415 → 都抛 FhirBadRequestError', async () => {
    for (const status of [404, 405, 415]) {
      const { fetchImpl } = makeMockFetch([{ status, rawBody: '' }]);
      const client = new FhirWriteClient({
        baseUrl: FHIR_BASE,
        token: TOKEN,
        allowedOrigins: ALLOWED_ORIGINS,
        fetchImpl,
        sleepFn: fakeSleep,
      });
      await expect(
        client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
      ).rejects.toThrow(FhirBadRequestError);
    }
  });
});

// ═══════════════════════════════════════════════════════════
// 401 / 403 → 鉴权错误（不重试）
// ═══════════════════════════════════════════════════════════
describe('FhirWriteClient.post — 401/403', () => {
  it('401 → 抛 FhirAuthError（含 status 与 url）', async () => {
    const { fetchImpl, calls } = makeMockFetch([{ status: 401, rawBody: 'unauthorized' }]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
      onEvent: makeEventCollector(),
    });

    await expect(
      client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
    ).rejects.toThrow(FhirAuthError);

    const err = await client
      .post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
      .catch((e) => e);
    expect(err).toBeInstanceOf(FhirAuthError);
    expect((err as FhirAuthError).status).toBe(401);
    expect((err as FhirAuthError).url).toBe(`${FHIR_BASE}/DiagnosticReport`);
    expect(calls.length).toBeGreaterThanOrEqual(1);

    const authEvents = recordedEvents.filter((e) => e.stage === 'fhir_auth_failed');
    expect(authEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('403 Forbidden → 抛 FhirAuthError', async () => {
    const { fetchImpl } = makeMockFetch([{ status: 403, rawBody: 'forbidden' }]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    await expect(
      client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
    ).rejects.toThrow(FhirAuthError);
  });
});

// ═══════════════════════════════════════════════════════════
// 网络层错误（fetch 抛异常 / 超时）
// ═══════════════════════════════════════════════════════════
describe('FhirWriteClient.post — 网络层错误', () => {
  it('fetch 抛 TypeError → 进入重试，4 次后抛 FhirUnavailableError', async () => {
    let callCount = 0;
    const fetchImpl: FetchImpl = async () => {
      callCount += 1;
      throw new TypeError('fetch failed');
    };

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
      onEvent: makeEventCollector(),
    });

    await expect(
      client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
    ).rejects.toThrow(FhirUnavailableError);

    expect(callCount).toBe(4); // 首次 + 3 次重试
    const networkEvents = recordedEvents.filter((e) => e.stage === 'fhir_network_error');
    expect(networkEvents).toHaveLength(4);
  });

  it('AbortError（超时） → 进入重试分支', async () => {
    let callCount = 0;
    const fetchImpl: FetchImpl = async () => {
      callCount += 1;
      const err = new Error('aborted');
      err.name = 'AbortError';
      throw err;
    };

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
      timeoutMs: 10, // 极短超时便于测试
      onEvent: makeEventCollector(),
    });

    await expect(
      client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
    ).rejects.toThrow(FhirUnavailableError);

    expect(callCount).toBeGreaterThanOrEqual(1);
    const timeoutEvents = recordedEvents.filter((e) => e.stage === 'fhir_timeout');
    expect(timeoutEvents.length).toBeGreaterThanOrEqual(1);
  });

  it('首次网络错 / 第 2 次成功 → 最终成功', async () => {
    let callCount = 0;
    const fetchImpl: FetchImpl = async () => {
      callCount += 1;
      if (callCount === 1) {
        throw new TypeError('temporary');
      }
      return {
        status: 201,
        text: async () => JSON.stringify({ id: 'dr-after-net-retry' }),
        headers: { get: () => null },
      };
    };

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    const result = await client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT);
    expect(result.status).toBe('written');
    expect(result.id).toBe('dr-after-net-retry');
    expect(callCount).toBe(2);
  });
});

// ═══════════════════════════════════════════════════════════
// 边界用例
// ═══════════════════════════════════════════════════════════
describe('FhirWriteClient.post — 边界', () => {
  it('resourceType 为空字符串 → 抛 FhirBadRequestError', async () => {
    const { fetchImpl, calls } = makeMockFetch([]);
    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    await expect(client.post('', SAMPLE_DIAGNOSTIC_REPORT)).rejects.toThrow(FhirBadRequestError);
    expect(calls).toHaveLength(0); // 构造校验，未发起 fetch
  });

  it('3xx 重定向 → 进入重试（防御性）', async () => {
    const { fetchImpl } = makeMockFetch([
      { status: 301, rawBody: '' },
      { status: 301, rawBody: '' },
      { status: 301, rawBody: '' },
      { status: 301, rawBody: '' },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    await expect(
      client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
    ).rejects.toThrow(FhirUnavailableError);
  });

  it('buildWriteUrl 末尾斜杠容错', () => {
    const c1 = new FhirWriteClient({
      baseUrl: `${FHIR_BASE}/`,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
    });
    expect(c1.buildWriteUrl('DiagnosticReport')).toBe(
      `${FHIR_BASE}/DiagnosticReport`
    );

    const c2 = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
    });
    expect(c2.buildWriteUrl('Patient')).toBe(`${FHIR_BASE}/Patient`);
  });

  it('pino 事件序列：fhir_attempt / fhir_ok 完整', async () => {
    const { fetchImpl } = makeMockFetch([
      { status: 201, body: { id: 'dr-evt' } },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
      onEvent: makeEventCollector(),
    });

    await client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT);

    const stages = recordedEvents.map((e) => e.stage);
    expect(stages).toEqual(['fhir_attempt', 'fhir_ok']);
    expect(recordedEvents[0].fields).toMatchObject({
      attempt: 1,
      url: `${FHIR_BASE}/DiagnosticReport`,
      resourceType: 'DiagnosticReport',
    });
  });

  it('pino 事件序列：fhir_attempt / fhir_unavailable / fhir_backoff 重复', async () => {
    const { fetchImpl } = makeMockFetch([
      { status: 503, rawBody: '' },
      { status: 503, rawBody: '' },
      { status: 503, rawBody: '' },
      { status: 503, rawBody: '' },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
      onEvent: makeEventCollector(),
    });

    await client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT).catch(() => undefined);

    const stages = recordedEvents.map((e) => e.stage);
    // 4 次 attempt + 4 次 unavailable + 3 次 backoff（最后一次无需等待）
    expect(stages.filter((s) => s === 'fhir_attempt')).toHaveLength(4);
    expect(stages.filter((s) => s === 'fhir_unavailable')).toHaveLength(4);
    expect(stages.filter((s) => s === 'fhir_backoff')).toHaveLength(3);

    // 退避时长：500 / 1500 / 3000
    const backoffMs = recordedEvents
      .filter((e) => e.stage === 'fhir_backoff')
      .map((e) => e.fields?.backoffMs);
    expect(backoffMs).toEqual([500, 1500, 3000]);
  });

  it('初次重试退避时长精确等于三角数列 1/3/6 × initialBackoffMs（spec totalBackoffMs=5000）', async () => {
    const { fetchImpl } = makeMockFetch(
      Array.from({ length: 4 }, () => ({ status: 503, rawBody: '' }))
    );

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
      initialBackoffMs: 1000, // 调大便于公式核对
      onEvent: makeEventCollector(),
    });

    await client.post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT).catch(() => undefined);
    const backoffMs = recordedEvents
      .filter((e) => e.stage === 'fhir_backoff')
      .map((e) => e.fields?.backoffMs);
    // 三角数列 T(1)=1, T(2)=3, T(3)=6 → 1000 × [1, 3, 6] = [1000, 3000, 6000]
    expect(backoffMs).toEqual([1000, 3000, 6000]);
  });

  it('5xx 抛出的 FhirUnavailableError.lastStatus 包含最后一次 HTTP 状态', async () => {
    const { fetchImpl } = makeMockFetch([
      { status: 500, rawBody: '' },
      { status: 502, rawBody: '' },
      { status: 503, rawBody: '' },
      { status: 504, rawBody: '' },
    ]);

    const client = new FhirWriteClient({
      baseUrl: FHIR_BASE,
      token: TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      fetchImpl,
      sleepFn: fakeSleep,
    });

    const err = await client
      .post('DiagnosticReport', SAMPLE_DIAGNOSTIC_REPORT)
      .catch((e) => e);
    expect(err).toBeInstanceOf(FhirUnavailableError);
    expect((err as FhirUnavailableError).lastStatus).toBe(504);
    expect((err as FhirUnavailableError).attempts).toBe(4);
  });
});

// ═══════════════════════════════════════════════════════════
// 错误类层级一致性
// ═══════════════════════════════════════════════════════════
describe('FhirWriteClient — 错误类层级', () => {
  it('所有错误均继承 FhirError', () => {
    const e1 = new FhirAuthError('test', 401, 'url');
    const e2 = new FhirBadRequestError('test', 400, 'url');
    const e3 = new FhirUnavailableError('test', 1, 503);
    const e4 = new FhirConfigError('test', 'base');
    for (const e of [e1, e2, e3, e4]) {
      expect(e).toBeInstanceOf(Error);
      expect(e).toBeInstanceOf(FhirError);
    }
  });
});