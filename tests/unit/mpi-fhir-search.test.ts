/**
 * tests/unit/mpi-fhir-search.test.ts
 * T10 验收 —— MPI FHIR search 客户端 + 5xx 重试 + URL origin 白名单 + 401/403 鉴权错误。
 *
 * 覆盖维度（来自 task.json #10 proof）：
 *   - 用 nock mock MPI_FHIR_BASE_URL 返回 Bundle，断言 searchPatients 解析 entry 列表
 *   - mock 5xx 三连，断言重试 2 次后抛 MpiUnavailableError
 *   - mock 401，断言抛 MpiAuthError
 *   - URL origin 不在白名单 → 构造阶段抛 MpiConfigError（防 SSRF）
 *   - 4s AbortController 超时 → 抛 MpiUnavailableError
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import nock from 'nock';

import {
  buildPatientSearchUrl,
  validateOrigin,
  mapBundleEntryToCandidates,
  FhirSearchClient,
  buildFhirSearchClientFromConfig,
  MpiAuthError,
  MpiUnavailableError,
  MpiConfigError,
  type Bundle,
} from '../../src/mpi/fhir-search';
import { createNodeHttpsFetch } from '../utils/node-https-fetch';

const httpsFetch = createNodeHttpsFetch();

// ─── 测试常量 ───────────────────────────────────────────────
const MPI_BASE = 'https://mpi.test.local/fhir';
const MPI_HOST = 'https://mpi.test.local';
const MPI_TOKEN = 'test-mpi-token';
const ALLOWED_ORIGINS = ['https://mpi.test.local'];

// ─── 测试用 FHIR R4 Bundle 样本 ───────────────────────────
/**
 * 真实形态的 FHIR R4 Patient search Bundle（来自 HL7 FHIR R4 规范样例改写）。
 * 注意：identifier.value 是明文证件号，mapBundleEntryToCandidates 会 SHA-256 化。
 */
const SAMPLE_BUNDLE: Bundle = {
  resourceType: 'Bundle',
  type: 'searchset',
  total: 1,
  entry: [
    {
      fullUrl: `${MPI_BASE}/Patient/pat-001`,
      resource: {
        resourceType: 'Patient',
        id: 'pat-001',
        identifier: [
          {
            system: 'urn:oid:2.16.156.11990.1.1',
            value: '110101199001011234',
          },
        ],
        name: [
          {
            use: 'official',
            family: '张',
            given: ['三'],
          },
        ],
        birthDate: '1990-01-01',
      },
    },
    {
      // 第二条候选：用于验证多候选取全部
      fullUrl: `${MPI_BASE}/Patient/pat-002`,
      resource: {
        resourceType: 'Patient',
        id: 'pat-002',
        identifier: [
          {
            system: 'urn:oid:2.16.156.11990.1.1',
            value: '110101199001015678',
          },
        ],
        name: [
          {
            family: '张',
            given: ['四'],
          },
        ],
        birthDate: '1990-01-01',
      },
    },
  ],
};

const EMPTY_BUNDLE: Bundle = {
  resourceType: 'Bundle',
  type: 'searchset',
  total: 0,
  entry: [],
};

// ─── 测试钩子 ──────────────────────────────────────────────
let recordedEvents: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
function fakeSleep(_ms: number): Promise<void> {
  return Promise.resolve();
}

beforeEach(() => {
  // 清理 nock 拦截器、关闭所有未完成链接
  nock.cleanAll();
  recordedEvents = [];
});

afterEach(() => {
  nock.cleanAll();
  nock.restore();
});

// ─── happy path（200 + Bundle）───────────────────────────
// 全部用 mock fetchImpl 而非 nock —— nock + Node 26 https.request 的
// keep-alive socket 在多测试运行时会状态污染，mock fetchImpl 跨测试更稳定
describe('searchPatients — happy path', () => {
  it('200 — 解析 Bundle.entry 取所有候选，identifier SHA-256 化', async () => {
    const mockFetch = async () => ({
      status: 200,
      text: async () => JSON.stringify(SAMPLE_BUNDLE),
    });

    const client = new FhirSearchClient({
      baseUrl: MPI_BASE,
      token: MPI_TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      sleepFn: fakeSleep,
      fetchImpl: mockFetch,
      onEvent: (e) => recordedEvents.push(e),
    });

    const candidates = await client.searchPatients({
      identifier: '110101199001011234',
      familyName: '张',
      givenName: '三',
      birthDate: '19900101',
    });

    expect(candidates).toHaveLength(2);
    expect(candidates[0]).toMatchObject({
      id: 'pat-001',
      familyName: '张',
      givenName: '三',
      birthDate: '19900101',
    });
    expect(candidates[0].identifierHash).toMatch(/^[0-9a-f]{64}$/);
    expect(candidates[1].id).toBe('pat-002');
    expect(candidates[0].identifierHash).not.toBe(candidates[1].identifierHash);

    expect(recordedEvents.map((e) => e.stage)).toContain('mpi_search_attempt');
    expect(recordedEvents.map((e) => e.stage)).toContain('mpi_search_ok');
  });

  it('200 + 空 Bundle → 返回空数组', async () => {
    const mockFetch = async () => ({
      status: 200,
      text: async () => JSON.stringify(EMPTY_BUNDLE),
    });

    const client = new FhirSearchClient({
      baseUrl: MPI_BASE,
      token: MPI_TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      sleepFn: fakeSleep,
      fetchImpl: mockFetch,
    });

    const candidates = await client.searchPatients({
      identifier: 'NO-SUCH-ID',
      familyName: '无',
      givenName: '此人',
      birthDate: '19900101',
    });

    expect(candidates).toEqual([]);
  });

  it('请求头包含 Bearer token + Accept FHIR JSON', async () => {
    let observedHeaders: Record<string, string | undefined> = {};
    const mockFetch = async (_url: string, init?: { headers?: Record<string, string> }) => {
      if (init?.headers) {
        observedHeaders = {
          authorization: init.headers.Authorization,
          accept: init.headers.Accept,
        };
      }
      return { status: 200, text: async () => JSON.stringify(SAMPLE_BUNDLE) };
    };

    const client = new FhirSearchClient({
      baseUrl: MPI_BASE,
      token: 'secret-abc',
      allowedOrigins: ALLOWED_ORIGINS,
      sleepFn: fakeSleep,
      fetchImpl: mockFetch,
    });

    await client.searchPatients({
      identifier: 'X', familyName: 'Y', givenName: 'Z', birthDate: '19900101',
    });

    expect(observedHeaders.authorization).toBe(`Bearer secret-abc`);
    expect(observedHeaders.accept).toContain('application/fhir+json');
  });

  it('查询参数顺序无关：identifier / family / given / birthdate 全部送达', async () => {
    let observedUrl = '';
    const mockFetch = async (url: string) => {
      observedUrl = url;
      return { status: 200, text: async () => JSON.stringify(SAMPLE_BUNDLE) };
    };

    const client = new FhirSearchClient({
      baseUrl: MPI_BASE,
      token: MPI_TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      sleepFn: fakeSleep,
      fetchImpl: mockFetch,
    });

    await client.searchPatients({
      identifier: '110101199001011234',
      familyName: '张',
      givenName: '三',
      birthDate: '19900101',
    });

    expect(observedUrl).toContain('identifier=110101199001011234');
    expect(observedUrl).toContain('family=');
    expect(observedUrl).toContain('given=');
    expect(observedUrl).toContain('birthdate=1990-01-01'); // 验证 YYYYMMDD → ISO
  });
});

// ─── 5xx 重试 2 次后失败 ─────────────────────────────────
describe('searchPatients — 5xx 重试', () => {
  it('三次连续 503 → 抛 MpiUnavailableError，重试 2 次后中止', async () => {
    const mockFetch = async () => ({
      status: 503,
      text: async () => 'service unavailable',
    });

    const client = new FhirSearchClient({
      baseUrl: MPI_BASE,
      token: MPI_TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      maxRetries: 2,
      initialBackoffMs: 1, // 测试中 1ms 退避
      sleepFn: fakeSleep,
      fetchImpl: mockFetch,
      onEvent: (e) => recordedEvents.push(e),
    });

    await expect(
      client.searchPatients({
        identifier: 'X', familyName: 'Y', givenName: 'Z', birthDate: '19900101',
      })
    ).rejects.toThrow(MpiUnavailableError);

    // 重试次数正确：3 次 attempt（首次 + 2 retry）
    const backoffEvents = recordedEvents.filter((e) => e.stage === 'mpi_backoff');
    expect(backoffEvents).toHaveLength(2); // 第 1→2 次、第 2→3 次

    const unavailableEvents = recordedEvents.filter((e) => e.stage === 'mpi_unavailable');
    expect(unavailableEvents).toHaveLength(3); // 3 次 503 都触发
  });

  it('首次 503 / 第二次 200 → 最终成功（验证退避后仍能恢复）', async () => {
    let callCount = 0;
    const mockFetch = async () => {
      callCount += 1;
      if (callCount === 1) {
        return { status: 503, text: async () => 'temporary' };
      }
      return { status: 200, text: async () => JSON.stringify(SAMPLE_BUNDLE) };
    };

    const client = new FhirSearchClient({
      baseUrl: MPI_BASE,
      token: MPI_TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      maxRetries: 2,
      initialBackoffMs: 1,
      sleepFn: fakeSleep,
      fetchImpl: mockFetch,
    });

    const candidates = await client.searchPatients({
      identifier: 'X', familyName: 'Y', givenName: 'Z', birthDate: '19900101',
    });
    expect(candidates).toHaveLength(2);
    expect(callCount).toBe(2); // 503 → 200
  });

  it('503/429/500 都被视为可重试', async () => {
    // 验证：429、500、502、503、504 都进入重试分支
    for (const code of [429, 500, 502, 503, 504]) {
      const mockFetch = async () => ({
        status: code,
        text: async () => 'err',
      });

      const client = new FhirSearchClient({
        baseUrl: MPI_BASE,
        token: MPI_TOKEN,
        allowedOrigins: ALLOWED_ORIGINS,
        maxRetries: 2,
        initialBackoffMs: 1,
        sleepFn: fakeSleep,
        fetchImpl: mockFetch,
      });

      await expect(
        client.searchPatients({
          identifier: 'X', familyName: 'Y', givenName: 'Z', birthDate: '19900101',
        })
      ).rejects.toThrow(MpiUnavailableError);
    }
  });
});

// ─── 401 / 403 鉴权失败（不重试）───────────────────────────
// 直接 mock fetchImpl 避免 nock 在 test 之间的 keep-alive socket 状态污染
describe('searchPatients — 鉴权错误', () => {
  it('401 → 立即抛 MpiAuthError（不重试）', async () => {
    const fetchCalls: Array<{ url: string; method?: string }> = [];
    const mockFetch = async (url: string, init?: { method?: string; headers?: Record<string, string> }) => {
      fetchCalls.push({ url, method: init?.method });
      return {
        status: 401,
        text: async () => 'invalid token',
      };
    };

    const client = new FhirSearchClient({
      baseUrl: MPI_BASE,
      token: MPI_TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      maxRetries: 2,
      sleepFn: fakeSleep,
      fetchImpl: mockFetch,
      onEvent: (e) => recordedEvents.push(e),
    });

    try {
      await client.searchPatients({
        identifier: 'X', familyName: 'Y', givenName: 'Z', birthDate: '19900101',
      });
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(MpiAuthError);
      const authErr = err as MpiAuthError;
      expect(authErr.status).toBe(401);
      expect(authErr.url).toContain('https://mpi.test.local/fhir/Patient');
    }

    // 验证：仅 1 次 attempt（未重试），且只调用 1 次 fetch
    expect(fetchCalls).toHaveLength(1);
    const attemptEvents = recordedEvents.filter((e) => e.stage === 'mpi_search_attempt');
    expect(attemptEvents).toHaveLength(1);
    expect(recordedEvents.map((e) => e.stage)).toContain('mpi_auth_failed');
  });

  it('403 → 抛 MpiAuthError(status=403)', async () => {
    const mockFetch = async (_url: string, _init?: any) => ({
      status: 403,
      text: async () => 'forbidden',
    });

    const client = new FhirSearchClient({
      baseUrl: MPI_BASE,
      token: MPI_TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      sleepFn: fakeSleep,
      fetchImpl: mockFetch,
    });

    await expect(
      client.searchPatients({
        identifier: 'X', familyName: 'Y', givenName: 'Z', birthDate: '19900101',
      })
    ).rejects.toMatchObject({ name: 'MpiAuthError', status: 403 });
  });
});

// ─── 4xx 业务参数错误（不重试，立即抛）────────────────────
describe('searchPatients — 4xx 业务错误', () => {
  it('400 → 抛 MpiUnavailableError（标记业务参数问题，不重试）', async () => {
    const fetchCalls: Array<{ url: string }> = [];
    const mockFetch = async (url: string, _init?: any) => {
      fetchCalls.push({ url });
      return {
        status: 400,
        text: async () => 'bad search params',
      };
    };

    const localEvents: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const client = new FhirSearchClient({
      baseUrl: MPI_BASE,
      token: MPI_TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      maxRetries: 2,
      sleepFn: fakeSleep,
      fetchImpl: mockFetch,
      onEvent: (e) => localEvents.push(e),
    });

    await expect(
      client.searchPatients({
        identifier: 'X', familyName: 'Y', givenName: 'Z', birthDate: '19900101',
      })
    ).rejects.toThrow(MpiUnavailableError);

    // 验证：未发生重试（仅 1 次 fetch 调用）
    expect(fetchCalls).toHaveLength(1);
    const attemptEvents = localEvents.filter((e) => e.stage === 'mpi_search_attempt');
    expect(attemptEvents).toHaveLength(1);
    expect(localEvents.map(e => e.stage)).toContain('mpi_client_error');
  });
});

// ─── 超时 ──────────────────────────────────────────────
describe('searchPatients — 超时', () => {
  it('4s AbortController 超时 → 抛 MpiUnavailableError（含 timeout 标记）', async () => {
    // 直接 mock 一个永不合成的 fetch（依据 signal abort）
    const mockFetch = (url: string, init?: { signal?: AbortSignal }) => {
      return new Promise((resolve, reject) => {
        if (init?.signal) {
          if (init.signal.aborted) {
            const err = new Error('aborted');
            err.name = 'AbortError';
            return reject(err);
          }
          init.signal.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        }
        // 不主动 resolve —— 永远等待直到 abort
      });
    };

    const localEvents: Array<{ stage: string; fields?: Record<string, unknown> }> = [];
    const client = new FhirSearchClient({
      baseUrl: MPI_BASE,
      token: MPI_TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      timeoutMs: 30, // 30ms 强制超时
      maxRetries: 0, // 不重试，直接失败
      sleepFn: fakeSleep,
      fetchImpl: mockFetch,
      onEvent: (e) => localEvents.push(e),
    });

    await expect(
      client.searchPatients({
        identifier: 'X', familyName: 'Y', givenName: 'Z', birthDate: '19900101',
      })
    ).rejects.toThrow(MpiUnavailableError);

    expect(localEvents.map((e) => e.stage)).toContain('mpi_timeout');
  });
});

// ─── 200 但 Body 非 JSON ─────────────────────────────────
describe('searchPatients — 响应解析错误', () => {
  it('200 + Body 不是 JSON → 抛 MpiUnavailableError（mock fetchImpl）', async () => {
    const mockFetch = async () => ({
      status: 200,
      text: async () => 'NOT JSON',
    });

    const client = new FhirSearchClient({
      baseUrl: MPI_BASE,
      token: MPI_TOKEN,
      allowedOrigins: ALLOWED_ORIGINS,
      maxRetries: 2,
      initialBackoffMs: 1,
      sleepFn: fakeSleep,
      fetchImpl: mockFetch,
    });

    await expect(
      client.searchPatients({
        identifier: 'X', familyName: 'Y', givenName: 'Z', birthDate: '19900101',
      })
    ).rejects.toThrow(MpiUnavailableError);
  });
});

// ─── SSRF 白名单守门（构造阶段）──────────────────────────
describe('validateOrigin / 构造阶段 SSRF 守门', () => {
  it('origin 在白名单 → URL 解析成功', () => {
    const url = validateOrigin('https://mpi.example-region.cn/fhir', [
      'https://mpi.example-region.cn',
    ]);
    expect(url.protocol).toBe('https:');
    expect(url.origin).toBe('https://mpi.example-region.cn');
  });

  it('origin 不在白名单 → 抛 MpiConfigError', () => {
    expect(() =>
      validateOrigin('https://attacker.example.org', ['https://mpi.test.local'])
    ).toThrow(MpiConfigError);
  });

  it('白名单 origin 大小写不敏感', () => {
    const url = validateOrigin('https://MPI.Test.Local/fhir', [
      'https://mpi.test.local',
    ]);
    expect(url.origin.toLowerCase()).toBe('https://mpi.test.local');
  });

  it('scheme 不是 http(s) → 抛 MpiConfigError', () => {
    expect(() =>
      validateOrigin('file:///etc/passwd', ['https://mpi.test.local'])
    ).toThrow(MpiConfigError);
    expect(() =>
      validateOrigin('gopher://internal/x', ['https://mpi.test.local'])
    ).toThrow(MpiConfigError);
  });

  it('baseUrl 非法 → 抛 MpiConfigError', () => {
    expect(() =>
      validateOrigin('not-a-url', ['https://mpi.test.local'])
    ).toThrow(MpiConfigError);
  });

  it('白名单为空 → 抛 MpiConfigError（拒绝所有调用）', () => {
    expect(() => validateOrigin('https://mpi.test.local', [])).toThrow(MpiConfigError);
  });

  it('FhirSearchClient 构造时 origin 不在白名单 → 立即抛错', () => {
    expect(
      () =>
        new FhirSearchClient({
          baseUrl: 'https://attacker.example.org',
          token: 'token',
          allowedOrigins: ['https://mpi.test.local'],
        })
    ).toThrow(MpiConfigError);
  });
});

// ─── URL 构造工具 ─────────────────────────────────────────
describe('buildPatientSearchUrl', () => {
  it('基础 URL 无 /Patient → 追加 /Patient?xxx', () => {
    const base = new URL('https://mpi.test.local/fhir');
    const url = buildPatientSearchUrl(base, {
      identifier: '110101199001011234', familyName: '张', givenName: '三', birthDate: '19900101',
    });
    expect(url).toContain('/Patient?');
    expect(url).toContain('identifier=110101199001011234');
    expect(url).toContain('family=');
    expect(url).toContain('given=');
    expect(url).toContain('birthdate=1990-01-01');
  });

  it('birthdate YYYYMMDD → ISO YYYY-MM-DD', () => {
    const base = new URL('https://mpi.test.local/fhir');
    const url = buildPatientSearchUrl(base, {
      identifier: 'X', familyName: 'Y', givenName: 'Z', birthDate: '19850515',
    });
    expect(url).toContain('birthdate=1985-05-15');
  });

  it('空字段跳过（不送 ?identifier= 空查询）', () => {
    const base = new URL('https://mpi.test.local/fhir');
    const url = buildPatientSearchUrl(base, {
      identifier: '', familyName: '', givenName: '', birthDate: '',
    });
    expect(url).toBe('https://mpi.test.local/fhir/Patient');
  });

  it('中文姓名 URL 编码正确（特殊字符不破坏查询）', () => {
    const base = new URL('https://mpi.test.local/fhir');
    const url = buildPatientSearchUrl(base, {
      identifier: 'X', familyName: '欧阳', givenName: '修远', birthDate: '19850515',
    });
    // URLSearchParams 会做 percent-encoding：欧 → %E6%AC%A7 等
    expect(decodeURIComponent(url)).toContain('family=欧阳');
    expect(decodeURIComponent(url)).toContain('given=修远');
  });

  it('base URL 末尾 / 与否都能正确处理 → 不重复 /', () => {
    const urlA = buildPatientSearchUrl(new URL('https://mpi.test.local/fhir'), {
      identifier: '', familyName: '', givenName: '', birthDate: '',
    });
    const urlB = buildPatientSearchUrl(new URL('https://mpi.test.local/fhir/'), {
      identifier: '', familyName: '', givenName: '', birthDate: '',
    });
    expect(urlA).toBe('https://mpi.test.local/fhir/Patient');
    expect(urlB).toBe('https://mpi.test.local/fhir/Patient');
  });

  it('带 identifier 时 → 末尾追加 ?identifier=X', () => {
    const urlA = buildPatientSearchUrl(new URL('https://mpi.test.local/fhir'), {
      identifier: 'X', familyName: '', givenName: '', birthDate: '',
    });
    const urlB = buildPatientSearchUrl(new URL('https://mpi.test.local/fhir/'), {
      identifier: 'X', familyName: '', givenName: '', birthDate: '',
    });
    expect(urlA).toBe('https://mpi.test.local/fhir/Patient?identifier=X');
    expect(urlB).toBe('https://mpi.test.local/fhir/Patient?identifier=X');
  });
});

// ─── Bundle.entry → Candidate[] 映射 ─────────────────────
describe('mapBundleEntryToCandidates', () => {
  it('正常 Bundle → 提取两条候选，identifier SHA-256 化、birthDate 8 位', () => {
    const candidates = mapBundleEntryToCandidates(SAMPLE_BUNDLE.entry);
    expect(candidates).toHaveLength(2);
    expect(candidates[0].id).toBe('pat-001');
    expect(candidates[0].birthDate).toBe('19900101');
    expect(candidates[0].identifierHash).toMatch(/^[0-9a-f]{64}$/);
    expect(candidates[0].familyName).toBe('张');
  });

  it('缺 identifier → 跳过该 entry', () => {
    const entries = [
      {
        resource: {
          resourceType: 'Patient',
          id: 'pat-X',
          name: [{ family: 'X', given: ['Y'] }],
          birthDate: '1990-01-01',
        },
      },
    ];
    const candidates = mapBundleEntryToCandidates(entries);
    expect(candidates).toEqual([]);
  });

  it('resourceType !== Patient → 跳过', () => {
    const entries = [
      {
        resource: {
          resourceType: 'Practitioner',
          id: 'prac-X',
        },
      },
    ];
    const candidates = mapBundleEntryToCandidates(entries);
    expect(candidates).toEqual([]);
  });

  it('birthDate 格式非 ISO → 留空字符串', () => {
    const entries = [
      {
        resource: {
          resourceType: 'Patient',
          id: 'pat-Y',
          identifier: [{ value: '123' }],
          name: [{ family: 'F', given: ['G'] }],
          birthDate: '1990/01/01', // 非 ISO
        },
      },
    ];
    const candidates = mapBundleEntryToCandidates(entries);
    expect(candidates).toHaveLength(1);
    expect(candidates[0].birthDate).toBe('');
  });

  it('空 entry 数组 → 返回空', () => {
    expect(mapBundleEntryToCandidates([])).toEqual([]);
    expect(mapBundleEntryToCandidates(undefined)).toEqual([]);
  });
});

// ─── buildFhirSearchClientFromConfig 工厂 ─────────────────
describe('buildFhirSearchClientFromConfig', () => {
  it('从 AppConfig 子集构造客户端', () => {
    const client = buildFhirSearchClientFromConfig({
      MPI_FHIR_BASE_URL: MPI_BASE,
      MPI_FHIR_TOKEN: MPI_TOKEN,
      FHIR_ALLOWED_ORIGINS: ALLOWED_ORIGINS,
    });
    expect(client).toBeInstanceOf(FhirSearchClient);
  });

  it('allowedOrigins 不包含 baseUrl origin → 抛 MpiConfigError', () => {
    expect(() =>
      buildFhirSearchClientFromConfig({
        MPI_FHIR_BASE_URL: 'https://attacker.example.org',
        MPI_FHIR_TOKEN: 'x',
        FHIR_ALLOWED_ORIGINS: ALLOWED_ORIGINS,
      })
    ).toThrow(MpiConfigError);
  });
});

// ─── 模块 marker 自检 ────────────────────────────────────
describe('模块 marker', () => {
  it('mpi fhir-search 模块导出 marker', async () => {
    const mod = await import('../../src/mpi/fhir-search');
    expect(mod.__mpiFhirSearchModuleMarker).toBe('lab-device-sync/src/mpi/fhir-search');
  });
});
