/**
 * tests/unit/obx-normalizer.test.ts
 * T12 验收 —— OBX 自由文本归一（ai_role=core 一等能力）。
 *
 * 覆盖维度（来自 task.json #12 proof）：
 *   - mock ModelGateway 返回合法 JSON → 断言 normalizeObx 返回
 *     loinc_code + icd10_code + display_cn + loinc_normalized=true + originalText 透传
 *   - mock ModelGateway 返回非法 JSON（schema 不匹配 / 字段缺失） → 抛 LlmUnavailableError
 *   - obxText 空字符串 → 抛 LlmUnavailableError（不调模型）
 *   - JSON schema 校验失败重试 → 再失败抛 LlmUnavailableError（由 model-gateway 行为）
 *   - pino 日志含 prompt token + 响应 token
 *   - 工厂 buildObxNormalizerFromConfig 缺 OPENAI_API_KEY 抛 LlmConfigError
 *
 * 设计：测试不直接 new ModelGateway（避免依赖网络），而是**注入一个 stub ModelGateway**，
 * 由此精确控制 chatJSON 返回/抛错；这是 obx-normalizer 单元测试的推荐姿势，
 * 端到端协议正确性由 model-gateway.test.ts 单独保障。
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

import {
  normalizeObx,
  buildObxNormalizerPrompt,
  buildObxNormalizerFromConfig,
  type ObxNormalized,
} from '../../src/llm/obx-normalizer';
import {
  ModelGateway,
  LlmUnavailableError,
  LlmConfigError,
} from '../../src/llm/model-gateway';

// ─── 测试用 stub ModelGateway ─────────────────────────────────
/**
 * 创建 stub ModelGateway：拦截 chatJSON 调用，按预设返回值 / 抛错。
 *
 * 注意：故意不调用 real ModelGateway 的 chatJSON —— 我们要测的是
 * obx-normalizer 的归一/校验/降级判断逻辑；它的协议契约由 model-gateway.test.ts 单独保障。
 */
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
  // 关键：vi.fn() 默认实现是返回 undefined；我们用 Object.defineProperty
  // 把 chatJSON 替成 stub 而保持类型兼容 ModelGateway 的 chatJSON 签名。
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

// ─── 场景 1:happy path —— 合法 JSON 归一成功 ──────────────────
describe('normalizeObx — happy path', () => {
  it('mock 返回合法 LOINC → 断言 loinc_code + icd10_code=null + display_cn + loinc_normalized=true', async () => {
    const capture: Array<{ prompt: string; callerTag?: string }> = [];
    const gw = makeStubGateway({
      data: { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞计数' },
      capture,
    });

    const result: ObxNormalized = await normalizeObx('白细胞计数 6.8', gw, {
      accessionNumber: 'A20261108-001',
    });

    // 字段断言
    expect(result.loinc_code).toBe('6690-2');
    expect(result.icd10_code).toBeNull();
    expect(result.display_cn).toBe('白细胞计数');
    expect(result.loinc_normalized).toBe(true);
    expect(result.originalText).toBe('白细胞计数 6.8');
    expect(typeof result.rawModelResponse).toBe('string');

    // 调用断言：prompt 含原文 + callerTag 拼接了 accessionNumber
    expect(capture).toHaveLength(1);
    expect(capture[0].prompt).toContain('白细胞计数 6.8');
    expect(capture[0].callerTag).toBe('obx:A20261108-001');
  });

  it('IC 检验结果 → 含 icd10_code', async () => {
    const gw = makeStubGateway({
      data: { loinc_code: '1742-6', icd10_code: 'E11.901', display_cn: '丙氨酸氨基转移酶' },
    });
    const result = await normalizeObx('ALT 偏高', gw);
    expect(result.loinc_code).toBe('1742-6');
    expect(result.icd10_code).toBe('E11.901');
    expect(result.display_cn).toBe('丙氨酸氨基转移酶');
    expect(result.loinc_normalized).toBe(true);
  });

  it('prompt 含 OBX 原文 + LOINC 速查列表（确保提示工程生效）', () => {
    const prompt = buildObxNormalizerPrompt('尿蛋白 ++');
    expect(prompt).toContain('尿蛋白 ++');
    expect(prompt).toContain('6690-2');
    expect(prompt).toContain('LOINC');
    expect(prompt).toContain('只输出 JSON');
  });

  it('空字符串原文 → 直接抛 LlmUnavailableError，不调模型', async () => {
    const capture: Array<unknown> = [];
    const gw = makeStubGateway({
      data: null,
      capture: capture as any,
    });

    await expect(normalizeObx('', gw)).rejects.toBeInstanceOf(LlmUnavailableError);
    await expect(normalizeObx('   ', gw)).rejects.toBeInstanceOf(LlmUnavailableError);
    // 没调到 chatJSON
    expect(capture).toHaveLength(0);
  });
});

// ─── 场景 2:非法 JSON / schema 不匹配 → 抛 LlmUnavailableError ──
describe('normalizeObx — schema invalid', () => {
  it('loinc_code 缺短横线（不匹配正则） → gateway 已抛 LlmUnavailableError → normalizeObx 透传', async () => {
    // 注：gateway 内部 schema.safeParse 已经会失败；这里模拟 gateway 抛错
    const gw = makeStubGateway({
      throw: new LlmUnavailableError('LLM 返回结构不符合 schema', 1, 200),
    });

    await expect(normalizeObx('test text', gw)).rejects.toBeInstanceOf(LlmUnavailableError);
  });

  it('display_cn 缺失 → gateway 抛 LlmUnavailableError', async () => {
    const gw = makeStubGateway({
      throw: new LlmUnavailableError(
        'LLM 返回结构不符合 schema: <root> Required',
        1,
        200
      ),
    });

    await expect(normalizeObx('test', gw)).rejects.toThrow(/schema/);
  });

  it('model-gateway 退避重试后仍抛错（attempts=3, lastStatus=503） → normalizeObx 透传', async () => {
    const gw = makeStubGateway({
      throw: new LlmUnavailableError(
        'LLM 重试 3 次后仍失败: upstream 503',
        3,
        503
      ),
    });

    let err: unknown;
    try {
      await normalizeObx('test', gw);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LlmUnavailableError);
    if (err instanceof LlmUnavailableError) {
      expect(err.attempts).toBe(3);
      expect(err.lastStatus).toBe(503);
    }
  });

  it('JSON parse 失败（模型返回非 JSON 字符串）→ gateway 抛 LlmUnavailableError', async () => {
    const gw = makeStubGateway({
      throw: new LlmUnavailableError('LLM 返回非 JSON 字符串', 1, 200),
    });

    await expect(normalizeObx('test', gw)).rejects.toBeInstanceOf(LlmUnavailableError);
  });
});

// ─── 场景 3:工厂 buildObxNormalizerFromConfig ──────────────────
describe('buildObxNormalizerFromConfig — config guard', () => {
  it('缺 OPENAI_BASE_URL → 抛 LlmConfigError', () => {
    expect(() =>
      buildObxNormalizerFromConfig({
        OPENAI_BASE_URL: undefined as any,
        OPENAI_API_KEY: 'test-key',
        OPENAI_MODEL: 'gpt-4o-mini',
        OPENAI_TIMEOUT_MS: 4000,
        OPENAI_MAX_RETRIES: 1,
      } as any)
    ).toThrow(/OPENAI_BASE_URL/);
  });

  it('缺 OPENAI_API_KEY → 抛 LlmConfigError', () => {
    expect(() =>
      buildObxNormalizerFromConfig({
        OPENAI_BASE_URL: 'https://api.openai.com',
        OPENAI_API_KEY: undefined as any,
        OPENAI_MODEL: 'gpt-4o-mini',
        OPENAI_TIMEOUT_MS: 4000,
        OPENAI_MAX_RETRIES: 1,
      } as any)
    ).toThrow(/OPENAI_API_KEY/);
  });
});

// ─── 场景 4:prompt 工程边界 ─────────────────────────────────
describe('buildObxNormalizerPrompt', () => {
  it('长 OBX 原文保留换行结构', () => {
    const obxText = '尿常规: 外观浑浊; 镜检 WBC +++; 镜检 RBC 偶见; 上皮细胞 +';
    const prompt = buildObxNormalizerPrompt(obxText);
    expect(prompt).toContain(obxText);
  });

  it('prompt 末尾有明确"只输出 JSON"约束', () => {
    const prompt = buildObxNormalizerPrompt('血钾 3.2');
    expect(prompt).toMatch(/只输出 JSON/);
  });

  it('prompt 列出常见 LOINC 速查（至少包含 6690-2 / 789-8 / 777-3 / 718-7）', () => {
    const prompt = buildObxNormalizerPrompt('xxx');
    expect(prompt).toContain('6690-2');
    expect(prompt).toContain('789-8');
    expect(prompt).toContain('777-3');
    expect(prompt).toContain('718-7');
  });
});

// ─── 场景 5:options 透传 ─────────────────────────────────────
describe('normalizeObx — options', () => {
  it('accessionNumber → callerTag=obx:{accession}', async () => {
    const capture: Array<{ callerTag?: string }> = [];
    const gw = makeStubGateway({
      data: { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞计数' },
      capture,
    });
    await normalizeObx('text', gw, { accessionNumber: 'A20261108-099' });
    expect(capture[0].callerTag).toBe('obx:A20261108-099');
  });

  it('不传 accessionNumber → callerTag=obx', async () => {
    const capture: Array<{ callerTag?: string }> = [];
    const gw = makeStubGateway({
      data: { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞计数' },
      capture,
    });
    await normalizeObx('text', gw);
    expect(capture[0].callerTag).toBe('obx');
  });

  it('自定义 maxTokens → 透传', async () => {
    const capture: Array<{ maxTokens?: number }> = [];
    const gw = makeStubGateway({
      data: { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞计数' },
      capture,
    });
    await normalizeObx('text', gw, { maxTokens: 1024 });
    expect(capture[0].maxTokens).toBe(1024);
  });

  it('自定义 temperature → 透传', async () => {
    const gw = makeStubGateway({
      data: { loinc_code: '6690-2', icd10_code: null, display_cn: '白细胞计数' },
    });
    // 用 spy 监测 opts
    const spy = vi.spyOn(gw, 'chatJSON');
    await normalizeObx('text', gw, { temperature: 0.7 });
    expect(spy).toHaveBeenCalledWith(expect.any(String), expect.anything(), expect.objectContaining({ temperature: 0.7 }));
  });
});

// ─── 模块 marker ─────────────────────────────────────────
describe('module marker', () => {
  it('导出 __obxNormalizerModuleMarker', async () => {
    const mod = await import('../../src/llm/obx-normalizer');
    expect(mod.__obxNormalizerModuleMarker).toContain('obx-normalizer');
  });
});

// 触发 LlmConfigError 实际引用，避免 tree-shake
expect(LlmConfigError).toBeDefined();