/**
 * tests/unit/obx-normalizer-fallback.test.ts
 * T14 验收 —— ModelGateway 不可达降级路径（原文落 FHIR + DLQ）。
 *
 * 覆盖维度（来自 task.json #14 proof）：
 *   - mock ModelGateway 抛 LlmUnavailableError → normalizeObxWithFallback 返回
 *     loinc_normalized=false + display_cn=原文 + loinc_code=null + icd10_code=null
 *   - 调用方获取降级结果不抛错（业务层无需 try/catch 链）
 *   - mock 抛 LlmAuthError / LlmBadRequestError / LlmUnavailableError(timeout) → 均走降级
 *   - 空字符串原文 → 走降级，display_cn=空串
 *   - 非 LLM 错误（TypeError）→ 透传，不静默改数据
 *   - happy path（模型成功）→ 透传 normalizeObx 结果，loinc_normalized=true
 *   - factory buildObxNormalizerWithFallbackFromConfig：
 *       - 缺 OPENAI_BASE_URL / OPENAI_API_KEY → 不抛错，返回降级结果
 *       - overrides.gateway 注入 mock → 走 ModelGateway 路径
 *
 * 设计：测试不直接 new ModelGateway（避免依赖网络），注入 stub ModelGateway 精确控制返回/抛错；
 * 这是 obx-normalizer 单元测试的标准姿势，端到端协议正确性由 model-gateway.test.ts 单独保障。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  normalizeObxWithFallback,
  buildObxNormalizerWithFallbackFromConfig,
  type ObxNormalized,
} from '../../src/llm/obx-normalizer';
import {
  ModelGateway,
  LlmUnavailableError,
  LlmAuthError,
  LlmBadRequestError,
  LlmConfigError,
} from '../../src/llm/model-gateway';

// ─── 测试用 stub ModelGateway（同 obx-normalizer.test.ts） ─────
function makeStubGateway(behavior: {
  /** 直接返回的 data */
  data?: unknown;
  /** 直接抛出的错误 */
  throw?: Error;
  /** 记录每次调用的 prompt + callerTag 便于断言 */
  capture?: Array<{ prompt: string; callerTag?: string; maxTokens?: number }>;
  /** 模拟 usage token 计数 */
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}): ModelGateway {
  const stub: any = {
    chatJSON: vi.fn(async (prompt: string, _schema: unknown, opts: any = {}) => {
      behavior.capture?.push({
        prompt,
        callerTag: opts.callerTag,
        maxTokens: opts.maxTokens,
      });
      if (behavior.throw) throw behavior.throw;
      return {
        data: behavior.data,
        rawContent: JSON.stringify(behavior.data ?? {}),
        usage: behavior.usage ?? {
          prompt_tokens: 100,
          completion_tokens: 50,
          total_tokens: 150,
        },
        latencyMs: 12,
        status: 200,
        model: 'gpt-4o-mini',
      };
    }),
  };
  return stub as unknown as ModelGateway;
}

beforeEach(() => {
  vi.restoreAllMocks();
});

// ─── 场景 1：模型不可达 → 走降级 ─────────────────────────────
describe('normalizeObxWithFallback — model unreachable → degraded', () => {
  it('LlmUnavailableError(503 退避后仍失败) → 返回 loinc_normalized=false + display_cn=原文', async () => {
    const gw = makeStubGateway({
      throw: new LlmUnavailableError('LLM 重试 3 次后仍失败: upstream 503', 3, 503),
    });

    const result: ObxNormalized = await normalizeObxWithFallback(
      '尿常规: 外观浑浊; 镜检 WBC +++',
      gw,
      { accessionNumber: 'A20261108-001' }
    );

    expect(result.loinc_normalized).toBe(false);
    expect(result.loinc_code).toBeNull();
    expect(result.icd10_code).toBeNull();
    expect(result.display_cn).toBe('尿常规: 外观浑浊; 镜检 WBC +++');
    expect(result.originalText).toBe('尿常规: 外观浑浊; 镜检 WBC +++');
    expect(result.rawModelResponse).toBeUndefined();
  });

  it('LlmAuthError(401/403 凭证错) → 走降级', async () => {
    const gw = makeStubGateway({
      throw: new LlmAuthError(
        'LLM 鉴权失败 (HTTP 401): invalid api key',
        401,
        'https://api.openai.com/v1/chat/completions'
      ),
    });

    const result = await normalizeObxWithFallback('白细胞计数 6.8', gw);
    expect(result.loinc_normalized).toBe(false);
    expect(result.loinc_code).toBeNull();
    expect(result.display_cn).toBe('白细胞计数 6.8');
    expect(result.originalText).toBe('白细胞计数 6.8');
  });

  it('LlmBadRequestError(400/422 请求被拒) → 走降级', async () => {
    const gw = makeStubGateway({
      throw: new LlmBadRequestError(
        'LLM 请求被拒 (HTTP 400): schema not supported',
        400,
        'https://api.openai.com/v1/chat/completions'
      ),
    });

    const result = await normalizeObxWithFallback('血钾 3.2', gw);
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('血钾 3.2');
  });

  it('超时（LlmUnavailableError, lastStatus=null, reason=timeout）→ 走降级', async () => {
    const gw = makeStubGateway({
      throw: new LlmUnavailableError('LLM 调用超时 (>4000ms)', 1, null),
    });

    const result = await normalizeObxWithFallback('血红蛋白 120', gw);
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('血红蛋白 120');
  });

  it('JSON parse 失败（LlmUnavailableError stage=llm_json_parse_failed）→ 走降级', async () => {
    const gw = makeStubGateway({
      throw: new LlmUnavailableError(
        'LLM 返回非 JSON 字符串: not json{',
        1,
        200
      ),
    });

    const result = await normalizeObxWithFallback('test obx text', gw);
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('test obx text');
  });

  it('schema 校验失败 → 走降级', async () => {
    const gw = makeStubGateway({
      throw: new LlmUnavailableError(
        'LLM 返回结构不符合 schema: loinc_code 必须形如 6690-2',
        1,
        200
      ),
    });

    const result = await normalizeObxWithFallback('crp', gw);
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('crp');
  });

  it('网络错（retryable network_error）→ 走降级', async () => {
    const gw = makeStubGateway({
      throw: new LlmUnavailableError(
        'LLM 调用网络错误: ECONNREFUSED',
        2,
        null
      ),
    });

    const result = await normalizeObxWithFallback('ALT 偏高', gw);
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('ALT 偏高');
  });
});

// ─── 场景 2：空字符串原文 → 走降级 ─────────────────────────
describe('normalizeObxWithFallback — empty input', () => {
  it('空字符串原文 → normalizeObx 不调模型直接抛错 → 降级兜底', async () => {
    const capture: Array<unknown> = [];
    const gw = makeStubGateway({
      data: null,
      capture: capture as any,
    });

    const result = await normalizeObxWithFallback('', gw);
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('');
    expect(result.originalText).toBe('');
    // 没调到 chatJSON —— 节省 LLM 配额
    expect(capture).toHaveLength(0);
  });

  it('全空白字符串原文 → trim 后空串 → 降级', async () => {
    const gw = makeStubGateway({});
    const result = await normalizeObxWithFallback('   ', gw);
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('');
    expect(result.originalText).toBe('');
  });

  it('原文前后有空白 → trim 后保留为 display_cn', async () => {
    const gw = makeStubGateway({
      throw: new LlmUnavailableError('503', 2, 503),
    });
    const result = await normalizeObxWithFallback('  白细胞 6.8  ', gw);
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('白细胞 6.8');
    expect(result.originalText).toBe('白细胞 6.8');
  });

  it('null/undefined 输入 → trim 后空串 → 降级不抛错', async () => {
    const gw = makeStubGateway({});
    const result1 = await normalizeObxWithFallback(null as unknown as string, gw);
    expect(result1.loinc_normalized).toBe(false);
    expect(result1.display_cn).toBe('');

    const result2 = await normalizeObxWithFallback(undefined as unknown as string, gw);
    expect(result2.loinc_normalized).toBe(false);
    expect(result2.display_cn).toBe('');
  });
});

// ─── 场景 3：happy path 透传（不降级） ─────────────────────
describe('normalizeObxWithFallback — happy path through (no degradation)', () => {
  it('模型返回合法 JSON → 透传 normalizeObx 结果，loinc_normalized=true', async () => {
    const gw = makeStubGateway({
      data: { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞计数' },
    });

    const result = await normalizeObxWithFallback('白细胞 6.8', gw);
    expect(result.loinc_normalized).toBe(true);
    expect(result.loinc_code).toBe('6690-2');
    expect(result.icd10_code).toBeNull();
    expect(result.display_cn).toBe('白细胞计数');
    expect(result.originalText).toBe('白细胞 6.8');
  });

  it('模型返回含 icd10_code → 透传', async () => {
    const gw = makeStubGateway({
      data: { loinc_code: '1742-6', icd10_code: 'E11.901', display_cn: '丙氨酸氨基转移酶' },
    });

    const result = await normalizeObxWithFallback('ALT 偏高', gw);
    expect(result.loinc_normalized).toBe(true);
    expect(result.loinc_code).toBe('1742-6');
    expect(result.icd10_code).toBe('E11.901');
  });

  it('accessionNumber 透传到 callerTag', async () => {
    const capture: Array<{ callerTag?: string }> = [];
    const gw = makeStubGateway({
      data: { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞计数' },
      capture,
    });

    await normalizeObxWithFallback('text', gw, { accessionNumber: 'A20261108-099' });
    expect(capture).toHaveLength(1);
    expect(capture[0].callerTag).toBe('obx:A20261108-099');
  });
});

// ─── 场景 4：非 LLM 错误透传（不静默改数据） ─────────────────
describe('normalizeObxWithFallback — non-LLM error passthrough', () => {
  it('TypeError 等程序员错误 → 透传', async () => {
    const gw = makeStubGateway({
      throw: new TypeError('programmer error'),
    });

    await expect(normalizeObxWithFallback('test', gw)).rejects.toBeInstanceOf(TypeError);
  });

  it('普通 Error → 透传（不静默改数据）', async () => {
    const gw = makeStubGateway({
      throw: new Error('generic internal error'),
    });

    await expect(normalizeObxWithFallback('test', gw)).rejects.toThrow('generic internal error');
  });

  it('非 Error 抛出（如字符串）→ 透传', async () => {
    const stub: any = {
      chatJSON: vi.fn(async () => {
        throw 'string thrown';
      }),
    };
    const gw = stub as unknown as ModelGateway;

    await expect(normalizeObxWithFallback('test', gw)).rejects.toBe('string thrown');
  });
});

// ─── 场景 5：factory buildObxNormalizerWithFallbackFromConfig ──
describe('buildObxNormalizerWithFallbackFromConfig — config guard + 降级', () => {
  const baseCfg = {
    OPENAI_BASE_URL: 'https://api.openai.com',
    OPENAI_API_KEY: 'sk-test',
    OPENAI_MODEL: 'gpt-4o-mini',
    OPENAI_TIMEOUT_MS: 4000,
    OPENAI_MAX_RETRIES: 1,
  };

  it('缺 OPENAI_BASE_URL → 走降级，不抛 LlmConfigError', async () => {
    const svc = buildObxNormalizerWithFallbackFromConfig({
      ...baseCfg,
      OPENAI_BASE_URL: undefined as any,
    } as any);

    const result = await svc.normalize('白细胞 6.8');
    expect(result.loinc_normalized).toBe(false);
    expect(result.loinc_code).toBeNull();
    expect(result.display_cn).toBe('白细胞 6.8');
  });

  it('缺 OPENAI_API_KEY → 走降级', async () => {
    const svc = buildObxNormalizerWithFallbackFromConfig({
      ...baseCfg,
      OPENAI_API_KEY: undefined as any,
    } as any);

    const result = await svc.normalize('test');
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('test');
  });

  it('OPENAI_BASE_URL 为空字符串 → 走降级', async () => {
    const svc = buildObxNormalizerWithFallbackFromConfig({
      ...baseCfg,
      OPENAI_BASE_URL: '' as any,
    } as any);

    const result = await svc.normalize('crp 偏高');
    expect(result.loinc_normalized).toBe(false);
  });

  it('凭据完整 + overrides.gateway 注入 mock → 走 ModelGateway 成功路径', async () => {
    const capture: Array<{ callerTag?: string }> = [];
    const mockGateway = makeStubGateway({
      data: { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞计数' },
      capture,
    });

    const svc = buildObxNormalizerWithFallbackFromConfig(baseCfg as any, {
      gateway: mockGateway,
    });

    const result = await svc.normalize('白细胞 6.8', { accessionNumber: 'A20261108-001' });
    expect(result.loinc_normalized).toBe(true);
    expect(result.loinc_code).toBe('6690-2');
    expect(capture[0].callerTag).toBe('obx:A20261108-001');
  });

  it('凭据完整 + overrides.gateway throws → 走降级', async () => {
    const mockGateway = makeStubGateway({
      throw: new LlmUnavailableError('503', 2, 503),
    });

    const svc = buildObxNormalizerWithFallbackFromConfig(baseCfg as any, {
      gateway: mockGateway,
    });

    const result = await svc.normalize('test');
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('test');
  });

  it('凭据完整 + overrides.gateway throws LlmAuthError → 走降级', async () => {
    const mockGateway = makeStubGateway({
      throw: new LlmAuthError('401', 401, 'https://example.com/v1/chat/completions'),
    });

    const svc = buildObxNormalizerWithFallbackFromConfig(baseCfg as any, {
      gateway: mockGateway,
    });

    const result = await svc.normalize('alt');
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('alt');
  });

  it('不传 overrides → 构造真实 ModelGateway（无 mock 时真实 fetch 会失败 → 走降级）', async () => {
    const svc = buildObxNormalizerWithFallbackFromConfig(baseCfg as any);
    // 不传 overrides → 内部 buildModelGatewayFromConfig 构造真实 gateway
    // 真实 fetch 在 vitest 环境会失败（无网络） → 抛 LlmUnavailableError → 降级
    const result = await svc.normalize('test');
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('test');
  });

  it('空字符串原文 + factory → 降级 display_cn=空串', async () => {
    const svc = buildObxNormalizerWithFallbackFromConfig(baseCfg as any);
    const result = await svc.normalize('');
    expect(result.loinc_normalized).toBe(false);
    expect(result.display_cn).toBe('');
    expect(result.originalText).toBe('');
  });
});

// ─── 场景 6：典型业务场景（dev 环境无凭据 → FHIR 仍可发） ─────
describe('典型业务场景：dev 环境无模型凭据 → 主路径不阻塞', () => {
  it('缺 OPENAI_API_KEY 时 normalize 仍返回 ObxNormalized（pipeline 据此写 FHIR.code.text）', async () => {
    const svc = buildObxNormalizerWithFallbackFromConfig({
      OPENAI_BASE_URL: 'https://api.example.com',
      OPENAI_API_KEY: '' as any, // dev 环境空字符串
      OPENAI_MODEL: 'gpt-4o-mini',
      OPENAI_TIMEOUT_MS: 4000,
      OPENAI_MAX_RETRIES: 1,
    } as any);

    const result = await svc.normalize('尿蛋白 ++');
    expect(result.loinc_normalized).toBe(false);
    expect(result.loinc_code).toBeNull();
    expect(result.icd10_code).toBeNull();
    expect(result.display_cn).toBe('尿蛋白 ++');
    expect(result.originalText).toBe('尿蛋白 ++');
    // FHIR Observation 构造器据此填 code.text='尿蛋白 ++'，code.coding=[]
    // pipeline 同时写 DLQ reason=llm_unreachable 等人工补码
  });

  it('原文含特殊字符（换行 / 标点）→ 透传为 display_cn', async () => {
    const svc = buildObxNormalizerWithFallbackFromConfig({
      OPENAI_BASE_URL: '',
      OPENAI_API_KEY: '',
      OPENAI_MODEL: 'gpt-4o-mini',
      OPENAI_TIMEOUT_MS: 4000,
      OPENAI_MAX_RETRIES: 1,
    } as any);

    const complexText = '尿常规:\n外观浑浊;\n镜检 WBC +++;\n镜检 RBC 偶见';
    const result = await svc.normalize(complexText);
    expect(result.display_cn).toBe(complexText);
    expect(result.loinc_normalized).toBe(false);
  });
});

// ─── 模块 marker 自检 ─────────────────────────────────────
describe('module marker — T14 增量导出', () => {
  it('导出 normalizeObxWithFallback 函数', async () => {
    const mod = await import('../../src/llm/obx-normalizer');
    expect(typeof mod.normalizeObxWithFallback).toBe('function');
  });

  it('导出 buildObxNormalizerWithFallbackFromConfig 工厂', async () => {
    const mod = await import('../../src/llm/obx-normalizer');
    expect(typeof mod.buildObxNormalizerWithFallbackFromConfig).toBe('function');
  });

  it('既有 obxNormalizedSchema / normalizeObx / buildObxNormalizerFromConfig 仍存在', async () => {
    const mod = await import('../../src/llm/obx-normalizer');
    expect(typeof mod.normalizeObx).toBe('function');
    expect(typeof mod.buildObxNormalizerFromConfig).toBe('function');
    expect(mod.obxNormalizedSchema).toBeDefined();
    expect(mod.__obxNormalizerModuleMarker).toContain('obx-normalizer');
  });
});

// 触发 LlmConfigError / LlmAuthError / LlmBadRequestError 实际引用，避免 tree-shake
expect(LlmConfigError).toBeDefined();
expect(LlmAuthError).toBeDefined();
expect(LlmBadRequestError).toBeDefined();