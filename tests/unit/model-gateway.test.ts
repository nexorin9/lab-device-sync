/**
 * tests/unit/model-gateway.test.ts
 * T11 验收 —— ModelGateway OpenAI-compatible 协议封装（5 场景 + 审计 + URL 构造 + zod 校验）。
 *
 * 覆盖维度（来自 task.json #11 proof）：
 *   - 5 场景：正常 200 / 4xx / 5xx / 超时 / JSON 校验失败
 *   - 每次 chatJSON 调用都触发 onEvent({stage:'llm_call_start'|'llm_call_ok'|'llm_*' , fields:{model, latency_ms, status, tokens, ...}})
 *   - 5xx 退避重试（maxRetries=1 → 共 2 次尝试 → 重试后仍失败抛 LlmUnavailableError）
 *   - URL 构造：baseUrl 已带 /v1 → POST {origin}/v1/chat/completions；未带 → 补 /v1
 *   - zod 二次校验：模型返回 string 不匹配 schema → 抛 LlmUnavailableError
 *   - URL scheme 守门：file:// / gopher:// → 构造阶段抛 LlmConfigError
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { z } from 'zod';

import {
  ModelGateway,
  validateLlmBaseUrl,
  buildModelGatewayFromConfig,
  LlmAuthError,
  LlmUnavailableError,
  LlmBadRequestError,
  LlmConfigError,
  type LlmAuditEvent,
} from '../../src/llm/model-gateway';
import { createNodeHttpsFetch } from '../utils/node-https-fetch';

const httpsFetch = createNodeHttpsFetch();

// ─── 测试常量 ───────────────────────────────────────────────
const BASE_URL = 'https://llm.test.local/v1';
const ORIGIN = 'https://llm.test.local';
const API_KEY = 'test-api-key';
const MODEL = 'gpt-4o-mini';

// ─── 测试用 zod schema（OBX 归一目标结构）────────────────
const obxSchema = z.object({
  loinc_code: z.string().regex(/^\d{3,6}-\d$/),
  icd10_code: z.string().nullable(),
  display_cn: z.string().min(1),
});

// ─── OpenAI-兼容响应工厂 ──────────────────────────────────
function makeOpenAISuccessResponse(contentObj: unknown, usage: {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
}) {
  return {
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 1234567890,
    model: MODEL,
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          content: JSON.stringify(contentObj),
        },
        finish_reason: 'stop',
      },
    ],
    usage,
  };
}

// ─── 测试钩子 ──────────────────────────────────────────────
let recordedEvents: LlmAuditEvent[] = [];
function recordEvent(event: LlmAuditEvent): void {
  recordedEvents.push(event);
}

function makeGateway(overrides?: {
  timeoutMs?: number;
  maxRetries?: number;
  initialBackoffMs?: number;
  baseUrl?: string;
  sleepFn?: (ms: number) => Promise<void>;
  fetchImpl?: typeof fetch;
}) {
  recordedEvents = [];
  return new ModelGateway({
    baseUrl: overrides?.baseUrl ?? BASE_URL,
    apiKey: API_KEY,
    model: MODEL,
    timeoutMs: overrides?.timeoutMs ?? 4000,
    maxRetries: overrides?.maxRetries ?? 1,
    initialBackoffMs: overrides?.initialBackoffMs ?? 1, // 1ms 加速测试
    fetchImpl: overrides?.fetchImpl ?? httpsFetch,
    sleepFn: overrides?.sleepFn ?? (async () => undefined),
    onEvent: recordEvent,
  });
}

/** 用 fake fetch —— 把"服务端响应"做成函数式，便于精确控制重试顺序 */
interface FakeResponseSpec {
  status: number;
  body: unknown;
  /** 若指定，第 N 次调用前 delay 多少 ms（模拟超时） */
  delayMs?: number;
}

function makeFakeFetch(responses: FakeResponseSpec[]): typeof fetch {
  let callIndex = 0;
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const resp = responses[callIndex] ?? responses[responses.length - 1];
    callIndex += 1;
    const signal = init?.signal as AbortSignal | undefined;
    if (resp.delayMs && resp.delayMs > 0) {
      // 用 setTimeout + abort signal：若 signal 触发则抛 AbortError
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, resp.delayMs!);
        if (signal) {
          const onAbort = () => {
            clearTimeout(timer);
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          };
          if (signal.aborted) onAbort();
          else signal.addEventListener('abort', onAbort, { once: true });
        }
      });
    } else if (signal) {
      // 即便没有 delay，如果 signal 已经 abort 也立即拒
      if (signal.aborted) {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
    }
    return new Response(
      typeof resp.body === 'string' ? resp.body : JSON.stringify(resp.body),
      {
        status: resp.status,
        headers: { 'content-type': 'application/json' },
      }
    );
  }) as unknown as typeof fetch;
}

function makeAbortingFakeFetch(timeoutMs: number, numCalls: number): typeof fetch {
  let callIndex = 0;
  return ((_input: RequestInfo | URL, init?: RequestInit) => {
    callIndex += 1;
    if (callIndex > numCalls) {
      return new Response('', { status: 504 });
    }
    return new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal) {
        signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
        });
      }
    });
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  recordedEvents = [];
});

// ─── 场景 1:正常 200 + zod 校验通过 ───────────────────────
describe('chatJSON — happy path (200)', () => {
  it('解析 choices[0].message.content 并 zod 校验 → 返回 data', async () => {
    const validLoinc = { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞计数' };
    const fetchImpl = makeFakeFetch([
      {
        status: 200,
        body: makeOpenAISuccessResponse(validLoinc, {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
        }),
      },
    ]);

    const gw = makeGateway({ fetchImpl });
    const result = await gw.chatJSON('测试 prompt', obxSchema);

    expect(result.data.loinc_code).toBe('6690-2');
    expect(result.data.display_cn).toBe('白细胞计数');
    expect(result.data.icd10_code).toBeNull();
    expect(result.usage.total_tokens).toBe(150);
    expect(result.status).toBe(200);
    expect(result.model).toBe(MODEL);
    expect(typeof result.latencyMs).toBe('number');
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);

    // 审计：start + ok 各一次
    const startEvents = recordedEvents.filter((e) => e.stage === 'llm_call_start');
    const okEvents = recordedEvents.filter((e) => e.stage === 'llm_call_ok');
    expect(startEvents).toHaveLength(1);
    expect(okEvents).toHaveLength(1);
    expect(okEvents[0].fields?.model).toBe(MODEL);
    expect(okEvents[0].fields?.status).toBe(200);
    expect(okEvents[0].fields?.tokens).toBe(150);
    expect(typeof okEvents[0].fields?.latencyMs).toBe('number');
  });

  it('构建请求 body 含 response_format.json_schema.strict=true', async () => {
    let capturedBody: any = null;
    let capturedHeaders: Record<string, string> = {};
    const fetchImpl = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      capturedBody = init?.body ? JSON.parse(String(init.body)) : null;
      const h = init?.headers as Record<string, string>;
      for (const [k, v] of Object.entries(h ?? {})) capturedHeaders[k.toLowerCase()] = v;
      return new Response(
        JSON.stringify(
          makeOpenAISuccessResponse(
            { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞计数' },
            { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          )
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const gw = makeGateway({ fetchImpl });
    await gw.chatJSON('PROMPT', obxSchema);

    expect(capturedBody.model).toBe(MODEL);
    expect(capturedBody.messages).toHaveLength(2);
    expect(capturedBody.messages[0].role).toBe('system');
    expect(capturedBody.messages[1].content).toBe('PROMPT');
    expect(capturedBody.response_format.type).toBe('json_schema');
    expect(capturedBody.response_format.json_schema.strict).toBe(true);
    expect(capturedBody.response_format.json_schema.name).toBe('obx_normalized');
    expect(capturedBody.response_format.json_schema.schema.type).toBe('object');

    // Authorization Bearer
    expect(capturedHeaders.authorization).toBe(`Bearer ${API_KEY}`);
    expect(capturedHeaders['content-type']).toBe('application/json');
  });
});

// ─── 场景 2:4xx 鉴权错误 (401) ──────────────────────────
describe('chatJSON — 401 auth error', () => {
  it('401 → 抛 LlmAuthError(status, url) 不重试', async () => {
    let calls = 0;
    const fetchImpl = ((_input: RequestInfo | URL, _init?: RequestInit) => {
      calls += 1;
      return new Response('{"error":{"message":"invalid api key"}}', {
        status: 401,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const gw = makeGateway({ fetchImpl });
    await expect(gw.chatJSON('p', obxSchema)).rejects.toBeInstanceOf(LlmAuthError);
    expect(calls).toBe(1); // 不重试

    const authEvents = recordedEvents.filter((e) => e.stage === 'llm_auth_failed');
    expect(authEvents).toHaveLength(1);
    const err = await gw.chatJSON('p', obxSchema).catch((e) => e);
    // 二次调用单独统计
    expect(err).toBeInstanceOf(LlmAuthError);
    if (err instanceof LlmAuthError) {
      expect(err.status).toBe(401);
      expect(err.url).toContain('/v1/chat/completions');
    }
  });

  it('403 → 抛 LlmAuthError', async () => {
    const fetchImpl = ((_input: RequestInfo | URL, _init?: RequestInit) => {
      return new Response('forbidden', { status: 403 });
    }) as unknown as typeof fetch;
    const gw = makeGateway({ fetchImpl });
    await expect(gw.chatJSON('p', obxSchema)).rejects.toBeInstanceOf(LlmAuthError);
  });
});

// ─── 场景 3:5xx 退避重试 + 最终抛 LlmUnavailableError ─────
describe('chatJSON — 5xx retry then give up', () => {
  it('503×3 → 退避 maxRetries=2 共 3 次尝试 → 抛 LlmUnavailableError(attempts=3)', async () => {
    let calls = 0;
    const fetchImpl = ((_input: RequestInfo | URL, _init?: RequestInit) => {
      calls += 1;
      return new Response('{"error":{"message":"upstream"}}', {
        status: 503,
        headers: { 'content-type': 'application/json' },
      });
    }) as unknown as typeof fetch;

    const gw = makeGateway({ maxRetries: 2, fetchImpl });
    await expect(gw.chatJSON('p', obxSchema)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(calls).toBe(3); // 首次 + 重试 2 次

    const startEvents = recordedEvents.filter((e) => e.stage === 'llm_call_start');
    expect(startEvents).toHaveLength(3);

    const unavailableEvents = recordedEvents.filter((e) => e.stage === 'llm_unavailable');
    expect(unavailableEvents.length).toBeGreaterThanOrEqual(2);

    const backoffEvents = recordedEvents.filter((e) => e.stage === 'llm_backoff');
    expect(backoffEvents).toHaveLength(2);

    const err = await gw.chatJSON('p', obxSchema).catch((e) => e);
    if (err instanceof LlmUnavailableError) {
      expect(err.attempts).toBe(3);
      expect(err.lastStatus).toBe(503);
    } else {
      throw new Error('expected LlmUnavailableError');
    }
  });

  it('503 → 200 → 第二次成功', async () => {
    let calls = 0;
    const fetchImpl = ((_input: RequestInfo | URL, _init?: RequestInit) => {
      calls += 1;
      if (calls === 1) {
        return new Response('{"error":{"message":"upstream"}}', { status: 503 });
      }
      return new Response(
        JSON.stringify(
          makeOpenAISuccessResponse(
            { loinc_code: '789-8', icd10_code: null, display_cn: '红细胞计数' },
            { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
          )
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const gw = makeGateway({ maxRetries: 2, fetchImpl });
    const result = await gw.chatJSON('p', obxSchema);
    expect(calls).toBe(2);
    expect(result.data.loinc_code).toBe('789-8');
  });

  it('429 → 5xx 同属 retryable', async () => {
    let calls = 0;
    const fetchImpl = ((_input: RequestInfo | URL, _init?: RequestInit) => {
      calls += 1;
      return new Response('rate limited', { status: 429 });
    }) as unknown as typeof fetch;
    const gw = makeGateway({ maxRetries: 1, fetchImpl });
    await expect(gw.chatJSON('p', obxSchema)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(calls).toBe(2);
  });

  it('408 → 5xx 同属 retryable', async () => {
    let calls = 0;
    const fetchImpl = ((_input: RequestInfo | URL, _init?: RequestInit) => {
      calls += 1;
      return new Response('timeout', { status: 408 });
    }) as unknown as typeof fetch;
    const gw = makeGateway({ maxRetries: 1, fetchImpl });
    await expect(gw.chatJSON('p', obxSchema)).rejects.toBeInstanceOf(LlmUnavailableError);
    expect(calls).toBe(2);
  });

  it('其他 4xx（400/422）→ 抛 LlmBadRequestError 不重试', async () => {
    let calls = 0;
    const fetchImpl = ((_input: RequestInfo | URL, _init?: RequestInit) => {
      calls += 1;
      return new Response('{"error":"bad request"}', { status: 400 });
    }) as unknown as typeof fetch;
    const gw = makeGateway({ maxRetries: 5, fetchImpl });
    await expect(gw.chatJSON('p', obxSchema)).rejects.toBeInstanceOf(LlmBadRequestError);
    expect(calls).toBe(1); // 400 不在重试范围
  });
});

// ─── 场景 4:超时（AbortController）──────────────────────
describe('chatJSON — timeout', () => {
  it('timeoutMs=50 + delayMs=200 → 抛 LlmUnavailableError(reason=timeout)', async () => {
    const fetchImpl = makeFakeFetch([
      { status: 200, body: {}, delayMs: 200 }, // 超过 50ms 触发 abort
    ]);
    const gw = makeGateway({ timeoutMs: 50, maxRetries: 0, fetchImpl });
    await expect(gw.chatJSON('p', obxSchema)).rejects.toBeInstanceOf(LlmUnavailableError);

    const events = recordedEvents.filter(
      (e) => e.stage === 'llm_unavailable' && e.fields?.retryReason === 'timeout'
    );
    expect(events.length).toBeGreaterThanOrEqual(1);
  });

  it('maxRetries=1 + 两次超时 → 抛 LlmUnavailableError(attempts=2)', async () => {
    const fetchImpl = makeFakeFetch([
      { status: 200, body: {}, delayMs: 200 },
      { status: 200, body: {}, delayMs: 200 },
    ]);
    const gw = makeGateway({ timeoutMs: 50, maxRetries: 1, fetchImpl });
    try {
      await gw.chatJSON('p', obxSchema);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(LlmUnavailableError);
      if (e instanceof LlmUnavailableError) {
        expect(e.attempts).toBe(2);
        expect(e.lastStatus).toBeNull(); // 超时无 HTTP status
      }
    }
  });
});

// ─── 场景 5:JSON / zod 校验失败 ────────────────────────
describe('chatJSON — JSON parse + schema validation failure', () => {
  it('choices[0].message.content 非 JSON 字符串 → 抛 LlmUnavailableError(stage=llm_json_parse_failed)', async () => {
    const fetchImpl = ((_input: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'not json at all' },
              finish_reason: 'stop',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const gw = makeGateway({ fetchImpl, maxRetries: 0 });
    await expect(gw.chatJSON('p', obxSchema)).rejects.toBeInstanceOf(LlmUnavailableError);

    const events = recordedEvents.filter((e) => e.stage === 'llm_json_parse_failed');
    expect(events).toHaveLength(1);
  });

  it('choices[0].message.content 是合法 JSON 但不符合 zod schema → 抛 LlmUnavailableError(stage=llm_schema_invalid)', async () => {
    const fetchImpl = ((_input: RequestInfo | URL, _init?: RequestInit) => {
      // loinc_code 错误（不匹配 /^\d{4,6}-\d$/）
      return new Response(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: JSON.stringify({ loinc_code: 'BAD', icd10_code: null, display_cn: '' }),
              },
              finish_reason: 'stop',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const gw = makeGateway({ fetchImpl, maxRetries: 0 });
    await expect(gw.chatJSON('p', obxSchema)).rejects.toBeInstanceOf(LlmUnavailableError);

    const events = recordedEvents.filter((e) => e.stage === 'llm_schema_invalid');
    expect(events).toHaveLength(1);
    expect(events[0].fields?.model).toBe(MODEL);
    // issues 字段含字段名提示
    const issues = events[0].fields?.issues as string[];
    expect(Array.isArray(issues)).toBe(true);
  });

  it('choices 数组为空 → 抛 LlmUnavailableError(retryable, reason=no_content_in_choices)', async () => {
    const fetchImpl = ((_input: RequestInfo | URL, _init?: RequestInit) => {
      return new Response(
        JSON.stringify({ choices: [], usage: {} }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const gw = makeGateway({ fetchImpl, maxRetries: 0 });
    try {
      await gw.chatJSON('p', obxSchema);
      throw new Error('should have thrown');
    } catch (e) {
      expect(e).toBeInstanceOf(LlmUnavailableError);
      if (e instanceof LlmUnavailableError) {
        expect((e as any).message).toContain('choices');
      }
    }
  });

  it('2xx 但 body 不是 JSON（如 HTML 错误页）→ retryable non_json_2xx', async () => {
    const fetchImpl = ((_input: RequestInfo | URL, _init?: RequestInit) => {
      return new Response('<html>not json</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      });
    }) as unknown as typeof fetch;

    const gw = makeGateway({ fetchImpl, maxRetries: 1 });
    await expect(gw.chatJSON('p', obxSchema)).rejects.toBeInstanceOf(LlmUnavailableError);
  });
});

// ─── 配置 / 构造阶段验证 ────────────────────────────
describe('ModelGateway constructor', () => {
  it('缺 baseUrl / apiKey / model → 抛 LlmConfigError', () => {
    expect(() => new ModelGateway({ baseUrl: '', apiKey: 'k', model: 'm' })).toThrow(LlmConfigError);
    expect(() => new ModelGateway({ baseUrl: 'https://x', apiKey: '', model: 'm' })).toThrow(LlmConfigError);
    expect(() => new ModelGateway({ baseUrl: 'https://x', apiKey: 'k', model: '' })).toThrow(LlmConfigError);
  });

  it('URL scheme 非 http/https → 抛 LlmConfigError', () => {
    expect(
      () =>
        new ModelGateway({
          baseUrl: 'file:///etc/passwd',
          apiKey: 'k',
          model: 'm',
        })
    ).toThrow(LlmConfigError);
    expect(
      () =>
        new ModelGateway({
          baseUrl: 'gopher://internal/x',
          apiKey: 'k',
          model: 'm',
        })
    ).toThrow(LlmConfigError);
  });

  it('URL 不是合法 URL → 抛 LlmConfigError', () => {
    expect(
      () =>
        new ModelGateway({
          baseUrl: 'not a url',
          apiKey: 'k',
          model: 'm',
        })
    ).toThrow(LlmConfigError);
  });

  it('allowedOrigins 提供时不在白名单 → 构造阶段抛 LlmConfigError', () => {
    expect(
      () =>
        validateLlmBaseUrl('https://evil.com', ['https://allowed.com'])
    ).toThrow(LlmConfigError);
  });

  it('allowedOrigins 提供且匹配 → 通过', () => {
    const u = validateLlmBaseUrl('https://allowed.com', ['https://allowed.com']);
    expect(u.origin).toBe('https://allowed.com');
  });
});

// ─── URL 构造 ─────────────────────────────────────────
describe('ModelGateway URL 构造', () => {
  it('baseUrl 已带 /v1 → POST {origin}/v1/chat/completions（不重复 /v1）', async () => {
    let capturedUrl = '';
    const fetchImpl = ((input: RequestInfo | URL, _init?: RequestInit) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify(
          makeOpenAISuccessResponse(
            { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞' },
            { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          )
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const gw = makeGateway({ baseUrl: 'https://llm.test.local/v1', fetchImpl });
    await gw.chatJSON('p', obxSchema);

    expect(capturedUrl).toBe('https://llm.test.local/v1/chat/completions');
  });

  it('baseUrl 未带 /v1 → POST {origin}/v1/chat/completions（自动补 /v1）', async () => {
    let capturedUrl = '';
    const fetchImpl = ((input: RequestInfo | URL, _init?: RequestInit) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify(
          makeOpenAISuccessResponse(
            { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞' },
            { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          )
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const gw = makeGateway({ baseUrl: 'https://llm.test.local', fetchImpl });
    await gw.chatJSON('p', obxSchema);

    expect(capturedUrl).toBe('https://llm.test.local/v1/chat/completions');
  });

  it('baseUrl 末尾多余 / → 去掉避免重复 /', async () => {
    let capturedUrl = '';
    const fetchImpl = ((input: RequestInfo | URL, _init?: RequestInit) => {
      capturedUrl = String(input);
      return new Response(
        JSON.stringify(
          makeOpenAISuccessResponse(
            { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞' },
            { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
          )
        ),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }) as unknown as typeof fetch;

    const gw = makeGateway({ baseUrl: 'https://llm.test.local///', fetchImpl });
    await gw.chatJSON('p', obxSchema);

    expect(capturedUrl).toBe('https://llm.test.local/v1/chat/completions');
  });
});

// ─── 工厂函数 buildModelGatewayFromConfig ─────────────
describe('buildModelGatewayFromConfig', () => {
  it('缺 OPENAI_BASE_URL → 抛 LlmConfigError', () => {
    expect(() =>
      buildModelGatewayFromConfig({
        OPENAI_BASE_URL: undefined,
        OPENAI_API_KEY: 'k',
        OPENAI_MODEL: 'm',
        OPENAI_TIMEOUT_MS: 4000,
        OPENAI_MAX_RETRIES: 1,
      } as any)
    ).toThrow(LlmConfigError);
  });

  it('缺 OPENAI_API_KEY → 抛 LlmConfigError', () => {
    expect(() =>
      buildModelGatewayFromConfig({
        OPENAI_BASE_URL: 'https://x',
        OPENAI_API_KEY: undefined,
        OPENAI_MODEL: 'm',
        OPENAI_TIMEOUT_MS: 4000,
        OPENAI_MAX_RETRIES: 1,
      } as any)
    ).toThrow(LlmConfigError);
  });

  it('完整 cfg → 构造成功', () => {
    const cfg = {
      OPENAI_BASE_URL: 'https://llm.test.local',
      OPENAI_API_KEY: 'k',
      OPENAI_MODEL: 'm',
      OPENAI_TIMEOUT_MS: 4000,
      OPENAI_MAX_RETRIES: 1,
    } as any;
    const gw = buildModelGatewayFromConfig(cfg);
    expect(gw).toBeInstanceOf(ModelGateway);
  });
});

// ─── 模块 marker ─────────────────────────────────────
describe('module marker', () => {
  it('exports a non-empty module marker constant', async () => {
    const mod = await import('../../src/llm/model-gateway');
    expect(mod.__llmModuleMarker).toBe('lab-device-sync/src/llm/model-gateway');
  });
});
