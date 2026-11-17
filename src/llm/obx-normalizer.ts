/**
 * src/llm/obx-normalizer.ts
 * 区域检验互联互通 —— OBX 自由文本归一（ai_role=core 一等能力）。
 *
 * 业务定位（避免 lab-ops-console 教训 — LLM 调用停在文档层）：
 *   - 把 LIS 上送的 OBX 自由文本（如 "尿常规: 外观浑浊; 镜检 WBC +++; ..."）归一为
 *     结构化 {loinc_code, icd10_code, display_cn} 三字段
 *   - 协议：OpenAI-compatible /v1/chat/completions + response_format json_schema，
 *     走 src/llm/model-gateway.ts 的 ModelGateway，业务层不耦合厂商 SDK
 *   - zod 二次校验：模型返回的 JSON 必须满足 ObxNormalizedSchema；不满足抛 LlmUnavailableError
 *     由 pipeline 写 DLQ + AE ACK（详见 src/llm/model-gateway.ts 错误层级）
 *   - 字典守门（gateLoinc/gateIcd10）由 src/llm/loinc-gate.ts 承担，本模块只做模型调用 + 二次校验
 *   - **降级路径**（T14）由 normalizeObxWithFallback 实现：模型不可达时不抛错，
 *     返回 loinc_normalized=false 标记 + 原文，供 FHIR Observation.code.text 落地
 *
 * 关键不变量：
 *   - 模型返回的 JSON 字符串不合法或 schema 不匹配 → 抛 LlmUnavailableError（不静默默认）
 *   - 原文透传：obxText 在归一成功后保留在 result.originalText，便于审计与回查
 *   - callerTag 默认填入 accessionNumber（OBR-3+003），方便 pino 审计串联
 */

import { z } from 'zod';

import { ModelGateway, LlmError, LlmUnavailableError } from './model-gateway';

// ─── 输出契约 ────────────────────────────────────────────────
/**
 * OBX 归一结果。结构与 FHIR Observation.code.coding[0] 字段对齐：
 *   - loinc_code: LOINC 编码（6 位数字字母，如 "6690-2"）；可能为 null（模型不知道）
 *   - icd10_code: ICD-10 医保版编码（如 "D50.901"）；可能为 null（检验一般不直接出 ICD）
 *   - display_cn: 中文显示名（必填，作为 FHIR Observation.code.text 的兜底）
 *   - originalText: 原始 OBX 自由文本（透传，便于审计/复核/降级回放）
 *   - loinc_normalized: 模型归一是否成功（降级路径下为 false；FHIR 据此决定 code.coding 留空）
 *   - rawModelResponse: 模型原始 content（仅供审计/调试，不入 FHIR）
 */
export const obxNormalizedSchema = z.object({
  loinc_code: z.string().nullable(),
  icd10_code: z.string().nullable(),
  display_cn: z.string().min(1),
  originalText: z.string(),
  loinc_normalized: z.boolean(),
  rawModelResponse: z.string().optional(),
});

export type ObxNormalized = z.infer<typeof obxNormalizedSchema>;

/**
 * Schema **发给模型**的精简版（不含 originalText / loinc_normalized 等业务字段，
 * 减少模型生成噪音）。模型只输出它能负责的三字段。
 */
const modelResponseSchema = z.object({
  loinc_code: z
    .string()
    .regex(/^\d{3,6}-\d$/, 'LOINC 编码必须为 6 位数字字母形如 6690-2')
    .nullable(),
  icd10_code: z
    .string()
    .regex(/^[A-Z]\d{2}(\.\d{1,3})?$/, 'ICD-10 编码必须为医保版形如 D50.901')
    .nullable(),
  display_cn: z.string().min(1, '中文显示名不可为空'),
});

export type ObxModelResponse = z.infer<typeof modelResponseSchema>;

// ─── Prompt 模板 ─────────────────────────────────────────────
/**
 * 构造送入 chatJSON 的 prompt。要求：
 *   - 输入含 OBX 自由文本（HL7 OBX-5 原始值，已 UTF-8 解码）
 *   - 系统约束（system message 已在 model-gateway 中固定）要求只输出 JSON
 *   - 用户 prompt 给出业务约束：LOINC 编码形如 6690-2，ICD-10 医保版 D50.901，
 *     中文 display 不能空，无法确定填 null。
 */
export function buildObxNormalizerPrompt(obxText: string): string {
  return [
    '【任务】将检验科上送的 OBX 自由文本归一为结构化 LOINC + ICD-10 + 中文名。',
    '',
    '【输入 OBX 自由文本】',
    obxText,
    '',
    '【输出要求】',
    '- 只输出 JSON object，不要任何解释、Markdown 代码块、前后空白。',
    '- loinc_code：6 位数字-1 位字母 LOINC 编码（如 6690-2 白细胞计数 / 789-8 红细胞计数 / 777-3 血小板）。',
    '  无法确定时填 null，不要瞎猜。',
    '- icd10_code：医保版 ICD-10 编码（如 D50.901 缺铁性贫血 / E11.901 2 型糖尿病）。',
    '  检验项目一般无明确诊断；无诊断结论时填 null。',
    '- display_cn：检验项目中文名（必填）。示例：白细胞计数、红细胞计数、血小板计数、',
    '  尿蛋白定性、尿葡萄糖定性、丙氨酸氨基转移酶、天门冬氨酸氨基转移酶、总胆红素、直接胆红素。',
    '',
    '【常见 LOINC 速查（不完整列表，仅作提示）】',
    '- 6690-2 白细胞计数 WBC',
    '- 789-8 红细胞计数 RBC',
    '- 777-3 血小板计数 PLT',
    '- 718-7 血红蛋白 HGB',
    '- 4544-3 红细胞比容 HCT',
    '- 787-2 红细胞平均体积 MCV',
    '- 785-6 红细胞平均血红蛋白量 MCH',
    '- 786-4 红细胞平均血红蛋白浓度 MCHC',
    '- 904-5 尿蛋白定性',
    '- 2349-9 尿葡萄糖',
    '- 3024-7 尿酮体',
    '- 1751-7 白蛋白 ALB',
    '- 1742-6 丙氨酸氨基转移酶 ALT',
    '- 1920-8 天门冬氨酸氨基转移酶 AST',
    '- 1759-0 总胆红素 TBIL',
    '- 14631-7 直接胆红素 DBIL',
    '- 2160-0 肌酐 Cr',
    '- 1744-2 尿素氮 BUN',
    '- 2823-3 钾 K',
    '- 2951-2 钠 Na',
    '- 2075-0 氯 Cl',
    '- 1743-4 总胆固醇 TC',
    '- 2085-9 高密度脂蛋白胆固醇 HDL-C',
    '- 13457-7 低密度脂蛋白胆固醇 LDL-C',
    '- 2345-2 葡萄糖 GLU',
    '',
    '【最终输出（再次强调）】只输出 JSON，形如：',
    '{"loinc_code":"6690-2","icd10_code":null,"display_cn":"白细胞计数"}',
  ].join('\n');
}

// ─── 主入口：归一 OBX 自由文本 ────────────────────────────────
/**
 * 调 ModelGateway.chatJSON 归一 OBX 自由文本。
 *   - 二次校验（zod modelResponseSchema）失败 → 抛 LlmUnavailableError
 *   - 字典守门（LOINC / ICD-10 是否在已知集合）由 loinc-gate.ts 提供，本任务先不串联
 *   - callerTag 默认填 accessionNumber（如有），便于 pino 串联 audit
 *
 * 注意：本函数**不**做降级（详见 T14 normalizeObxWithFallback）。模型失败即抛错，
 * 由 pipeline 决定写 DLQ 或触发降级。
 */
export interface NormalizeObxOptions {
  /** OBX 所属 accession number（用于 callerTag 审计串联） */
  accessionNumber?: string;
  /** model 温度，0=确定性；默认 0（医保/临床文本归一要稳） */
  temperature?: number;
  /** 模型 max_tokens，默认 256 */
  maxTokens?: number;
}

export async function normalizeObx(
  obxText: string,
  gateway: ModelGateway,
  opts: NormalizeObxOptions = {}
): Promise<ObxNormalized> {
  const trimmed = (obxText ?? '').trim();
  if (!trimmed) {
    // 原文为空 —— 不调模型，直接给一个明确的失败结果（避免浪费 LLM 配额）
    throw new LlmUnavailableError(
      'OBX 原文为空，跳过模型归一',
      0,
      null
    );
  }

  const prompt = buildObxNormalizerPrompt(trimmed);

  const result = await gateway.chatJSON(prompt, modelResponseSchema, {
    temperature: opts.temperature ?? 0,
    maxTokens: opts.maxTokens ?? 256,
    callerTag: opts.accessionNumber ? `obx:${opts.accessionNumber}` : 'obx',
  });

  // result.data 已由 gateway.chatJSON 内的 zod.safeParse 通过；这里二次校验是为
  // 把可能的窄约束（如 LOINC 正则）一并断言（model-gateway 只校验顶层 zod 类型）。
  const strictParse = modelResponseSchema.safeParse(result.data);
  if (!strictParse.success) {
    // 极少见：model-gateway 已 safeParse 通过后又在此失败 ⇒ schema 不一致。
    // 仍按降级语义抛 LlmUnavailableError，由调用方走降级路径。
    throw new LlmUnavailableError(
      `OBX 模型归一二次校验失败: ${strictParse.error.issues
        .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
        .join('; ')}`,
      1,
      result.status
    );
  }

  return {
    loinc_code: strictParse.data.loinc_code,
    icd10_code: strictParse.data.icd10_code,
    display_cn: strictParse.data.display_cn,
    originalText: trimmed,
    loinc_normalized: true,
    rawModelResponse: result.rawContent,
  };
}

// ─── 降级路径：模型不可达时返回 loinc_normalized=false ─────────
/**
 * 降级版 normalizeObx —— 模型不可达 / 鉴权失败 / 请求被拒 / 空原文 时**不抛错**，
 * 返回 loinc_normalized=false 的 ObxNormalized，把 OBX 原文透传到 display_cn / originalText。
 *
 * 触发降级的条件（按 normalizeObx 抛错类型映射）：
 *   - LlmUnavailableError — 5xx 退避后仍失败 / 408 / 429 / 超时 / 网络错 / JSON 校验失败
 *   - LlmAuthError       — 401 / 403（凭证错误，不重试）
 *   - LlmBadRequestError — 4xx 中非鉴权类（prompt / schema 不被服务方接受）
 *   - 空字符串原文       — normalizeObx 直接抛 LlmUnavailableError 不调模型
 *
 * 返回的 ObxNormalized 字段契约（lab-ops-console 教训 — 不自动推进业务状态）：
 *   - loinc_code        → null
 *   - icd10_code        → null
 *   - display_cn        → 原文 trim 后（空串时空串，FHIR Observation.code.text 用）
 *   - originalText      → 原文 trim 后
 *   - loinc_normalized  → false（FHIR Observation 据此 code.coding 留空）
 *   - rawModelResponse  → undefined（未调模型）
 *
 * 非 LLM 错误（TypeError / 普通 Error）**透传**：不静默改数据，pipeline 据此写 DLQ reason=internal_error。
 *
 * 不重试：ModelGateway 内部已完成 maxRetries+1 次退避，本函数是最后一招；再重试不会改变事实。
 */
export async function normalizeObxWithFallback(
  obxText: string,
  gateway: ModelGateway,
  opts: NormalizeObxOptions = {}
): Promise<ObxNormalized> {
  const trimmed = (obxText ?? '').trim();
  try {
    return await normalizeObx(obxText, gateway, opts);
  } catch (err) {
    if (err instanceof LlmError) {
      return {
        loinc_code: null,
        icd10_code: null,
        display_cn: trimmed,
        originalText: trimmed,
        loinc_normalized: false,
        rawModelResponse: undefined,
      };
    }
    // 非 LLM 错误（程序员错误 / 未知异常）透传，pipeline 据此写 DLQ reason=internal_error
    throw err;
  }
}

// ─── 工厂：从 config 构造并直接归一（业务层单点入口）────────
import type { AppConfig } from '../config';
import { buildModelGatewayFromConfig } from './model-gateway';

export interface ObxNormalizerService {
  normalize(obxText: string, opts?: NormalizeObxOptions): Promise<ObxNormalized>;
}

/**
 * 从 cfg 构造带 ModelGateway 的归一服务。**业务模块（如 pipeline）只调此工厂**，避免到处 new ModelGateway。
 * 缺 OPENAI_BASE_URL / OPENAI_API_KEY 时抛 LlmConfigError（与 model-gateway 行为一致），
 * 由 pipeline 捕获并走降级路径（T14 / normalizeObxWithFallback）。
 */
export function buildObxNormalizerFromConfig(cfg: AppConfig): ObxNormalizerService {
  const gateway = buildModelGatewayFromConfig(cfg);
  return {
    normalize: (obxText, opts) => normalizeObx(obxText, gateway, opts),
  };
}

/**
 * 降级版工厂：从 cfg 构造归一服务，**模型不可达 / 缺凭据**时自动返回降级结果（loinc_normalized=false），
 * 不抛 LlmConfigError。这样业务模块（pipeline）只需：
 *
 *   const normalizer = buildObxNormalizerWithFallbackFromConfig(cfg);
 *   const result = await normalizer.normalize(obxText, opts);
 *   if (!result.loinc_normalized) {
 *     // 写 DLQ reason=llm_unreachable + FHIR Observation.code.text=原文
 *   }
 *
 * 与 buildObxNormalizerFromConfig 的区别：
 *   - 缺 OPENAI_BASE_URL / OPENAI_API_KEY 时 → 不抛错，返回 loinc_normalized=false
 *     （dev 环境没配模型凭据也可启动，故事 C 验证场景）
 *   - 模型调用抛任何 LlmError 时 → 不抛错，返回 loinc_normalized=false
 *   - 非 LLM 错误（TypeError 等）→ 透传（不静默改数据）
 *
 * overrides.gateway 允许测试注入 stub ModelGateway，避免真实出站 fetch。
 */
export function buildObxNormalizerWithFallbackFromConfig(
  cfg: AppConfig,
  overrides?: { gateway?: ModelGateway }
): ObxNormalizerService {
  return {
    normalize: async (obxText, opts) => {
      const trimmed = (obxText ?? '').trim();
      // 缺凭据 —— 直接走降级，不构造 ModelGateway
      if (!cfg.OPENAI_BASE_URL || !cfg.OPENAI_API_KEY) {
        return {
          loinc_code: null,
          icd10_code: null,
          display_cn: trimmed,
          originalText: trimmed,
          loinc_normalized: false,
          rawModelResponse: undefined,
        };
      }
      try {
        const gateway = overrides?.gateway ?? buildModelGatewayFromConfig(cfg);
        return await normalizeObxWithFallback(obxText, gateway, opts);
      } catch (err) {
        // 覆盖 LlmConfigError（理论上 cfg 校验已通过则不会抛）+ 其他意外 LlmError
        if (err instanceof LlmError) {
          return {
            loinc_code: null,
            icd10_code: null,
            display_cn: trimmed,
            originalText: trimmed,
            loinc_normalized: false,
            rawModelResponse: undefined,
          };
        }
        // 非 LLM 错误透传
        throw err;
      }
    },
  };
}

// ─── 占位导出避免 tree-shake ─────────────────────────────────
export const __obxNormalizerModuleMarker = 'lab-device-sync/src/llm/obx-normalizer';