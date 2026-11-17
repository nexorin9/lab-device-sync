/**
 * src/llm/model-gateway.ts
 * 区域检验互联互通 —— ModelGateway 单一类封装 OpenAI-compatible /chat/completions 协议。
 *
 * 业务定位（避免 lab-ops-console 教训 — 接口停在文档层 / 写死 OpenAI SDK）：
 *   - 这是产品级真实外发调用（出站 HTTP fetch），不是配置/文档占位
 *   - 业务层**只**调用 chatJSON，**绝不**直接耦合 OpenAI SDK；切换服务商（自建/Qwen/MiniMax）仅改 baseURL 即可
 *   - 协议契约固定为 OpenAI-compatible /v1/chat/completions + response_format json_schema
 *   - 结构化输出经 zod 二次校验 → 校验失败抛 LlmUnavailableError（由 obx-normalizer 走降级路径）
 *
 * 配置面（统一入口，避免厂商绑定）：
 *   - baseUrl(api_base_url, 必填 URL, 配置阶段校验 scheme 非 file/gopher)
 *   - apiKey(api_key, 必填;OpenAI-兼容协议允许 "" 占位用于本地 ollama)
 *   - model(model 名称, 必填, 例如 gpt-4o-mini / qwen2.5-7b)
 *   - timeoutMs(单次请求超时, 默认 4000ms)
 *   - maxRetries(网络层 5xx 重试次数, 默认 1=总共 2 次尝试)
 *
 * 错误层级：
 *   - LlmConfigError — baseUrl 非法 / scheme 禁止 / 缺关键字段（构造阶段抛）
 *   - LlmAuthError   — 401/403（不重试，由调用方写 DLQ llm_unreachable）
 *   - LlmUnavailableError — 5xx 退避后 / 408/429 / 超时 / 网络错 / JSON 校验失败
 *   - LlmBadRequestError — 4xx 中非鉴权类（请求参数问题，不重试）
 *
 * 审计契约：
 *   - 每次调用经 `onEvent({stage, fields})` 上报阶段；pino 通过订阅此事件写入结构化日志
 *   - 字段：stage / model / latency_ms / status / tokens / error
 *
 * 协议实现细节（OpenAI-compatible）：
 *   POST {baseUrl}/v1/chat/completions
 *   Headers: Authorization: Bearer {apiKey}, Content-Type: application/json
 *   Body: {
 *     model, messages: [{role:'system',content:'...'},{role:'user',content:prompt}],
 *     response_format: {type:'json_schema', json_schema:{name,schema,strict:true}},
 *     temperature, max_tokens
 *   }
 *   Response: { choices: [{message:{content: "json string"}}], usage:{prompt_tokens,completion_tokens,total_tokens} }
 */

import { z } from 'zod';

// ─── 错误类层级 ──────────────────────────────────────────────
/**
 * LLM 模块错误基类。
 * 业务侧仅需判断 error instanceof LlmAuthError / LlmUnavailableError / LlmBadRequestError / LlmConfigError。
 */
export class LlmError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'LlmError';
  }
}

/** 配置错误：baseUrl scheme 非法 / 缺 apiKey / 缺 model —— 立即失败，不重试 */
export class LlmConfigError extends LlmError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'LlmConfigError';
  }
}

/** 鉴权错误：401/403。重试不会改变鉴权状态。 */
export class LlmAuthError extends LlmError {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string
  ) {
    super(message);
    this.name = 'LlmAuthError';
  }
}

/**
 * 上游不可达：5xx 退避后仍失败 / 408 / 429 / 超时 / 网络错 / JSON 校验失败。
 * 不抛错（不重试无限），由调用方判断降级或写 DLQ。
 */
export class LlmUnavailableError extends LlmError {
  constructor(
    message: string,
    public readonly attempts: number,
    public readonly lastStatus: number | null,
    cause?: unknown
  ) {
    super(message, cause);
    this.name = 'LlmUnavailableError';
  }
}

/** 请求参数错误：4xx 中非鉴权（如 400/422）。调用方需检查 prompt 内容。 */
export class LlmBadRequestError extends LlmError {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string
  ) {
    super(message);
    this.name = 'LlmBadRequestError';
  }
}

// ─── 类型契约 ─────────────────────────────────────────────────
/**
 * chatJSON 输入契约。prompt 由业务层（obx-normalizer）准备；jsonSchema 必须是 zod schema，
 * 返回值经 schema.parse 二次校验，失败抛 LlmUnavailableError。
 *
 * opts 用于微调本次调用（temperature / maxTokens），不修改实例默认。
 */
export interface ChatJsonOptions {
  /** 0-2, 默认 0（确定性强） */
  temperature?: number;
  /** 最大生成 token; 默认 512 */
  maxTokens?: number;
  /** 本次调用的 caller-side 标记，便于日志追踪（obx accessionNumber 等） */
  callerTag?: string;
}

export interface ChatJsonResult<T> {
  /** zod 校验通过的解析对象 */
  data: T;
  /** 模型原始响应字符串（已 JSON.parse 通过） */
  rawContent: string;
  /** token 用量（若服务商返回 usage） */
  usage: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
  /** 本次耗时 ms */
  latencyMs: number;
  /** HTTP status */
  status: number;
  /** 调用模型名称 */
  model: string;
}

/**
 * 审计事件回调；不直接依赖 pino，业务层可注入将事件落到 pino。
 * 这样 ModelGateway 也方便在测试中不依赖 logger。
 */
export interface LlmAuditEvent {
  stage: 'llm_call_start' | 'llm_call_ok' | 'llm_auth_failed' | 'llm_bad_request' |
    'llm_unavailable' | 'llm_backoff' | 'llm_json_parse_failed' | 'llm_schema_invalid';
  fields?: Record<string, unknown>;
}

// ─── 配置 / 构造 ─────────────────────────────────────────────
export interface ModelGatewayDeps {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** 单次请求超时，默认 4000ms */
  timeoutMs?: number;
  /** 网络层 5xx 退避重试次数（首次之外的额外尝试数），默认 1（共 2 次） */
  maxRetries?: number;
  /** 首次退避等待 ms（之后指数退避），默认 250 */
  initialBackoffMs?: number;
  /** 测试注入：替代内置 fetch，便于 fake server 场景 */
  fetchImpl?: typeof fetch;
  /** 测试注入：替代 setTimeout */
  sleepFn?: (ms: number) => Promise<void>;
  /** 测试注入：审计事件回调 */
  onEvent?: (event: LlmAuditEvent) => void;
}

const defaultSleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    // 不 unref —— 此处为业务关键路径，不应让事件循环提前退出
  });

/**
 * URL scheme 白名单 —— 仅允许 http(s)，防御 SSRF 到 metadata / 内网。
 * 注意：这是出站 LLM 调用，需在配置层与 FHIR 调用一样把 origin 列入白名单。
 * 但 LLM 端点常为厂商托管 (api.openai.com / dashscope.aliyuncs.com ...)，
 * 可由运维在 cfg 中显式加入白名单。
 */
export function validateLlmBaseUrl(baseUrl: string, allowedOrigins: readonly string[] = []): URL {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch (err) {
    throw new LlmConfigError(`LLM baseUrl 不是合法 URL: ${baseUrl}`, err);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new LlmConfigError(
      `LLM baseUrl 仅允许 http(s) scheme，当前 ${parsed.protocol}: ${baseUrl}`
    );
  }
  // 若提供了 allowedOrigins 则严格比对；未提供则跳过（允许任意外部厂商端点）
  if (allowedOrigins.length > 0) {
    const origin = parsed.origin.toLowerCase();
    const whitelist = allowedOrigins.map((o) => o.toLowerCase());
    if (!whitelist.includes(origin)) {
      throw new LlmConfigError(
        `LLM baseUrl origin(${origin})不在白名单 ${JSON.stringify(whitelist)}内: ${baseUrl}`
      );
    }
  }
  return parsed;
}

// ─── 客户端类 ─────────────────────────────────────────────────
export class ModelGateway {
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly model: string;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly initialBackoffMs: number;
  private readonly baseOrigin: URL;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly onEvent: (event: LlmAuditEvent) => void;

  constructor(deps: ModelGatewayDeps) {
    if (!deps.baseUrl) throw new LlmConfigError('LLM baseUrl 不能为空');
    if (!deps.apiKey) throw new LlmConfigError('LLM apiKey 不能为空');
    if (!deps.model) throw new LlmConfigError('LLM model 不能为空');

    this.baseUrl = deps.baseUrl;
    this.apiKey = deps.apiKey;
    this.model = deps.model;
    this.timeoutMs = deps.timeoutMs ?? 4000;
    this.maxRetries = deps.maxRetries ?? 1;
    this.initialBackoffMs = deps.initialBackoffMs ?? 250;
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.sleepFn = deps.sleepFn ?? defaultSleep;
    this.onEvent = deps.onEvent ?? (() => undefined);

    // URL scheme 守门（fail-fast，避免请求出去才发现非法 scheme）
    this.baseOrigin = validateLlmBaseUrl(deps.baseUrl);
  }

  /** 主入口：发送 chat completions + 结构化 JSON 输出 + zod 校验。 */
  async chatJSON<TSchema extends z.ZodTypeAny>(
    prompt: string,
    jsonSchema: TSchema,
    opts: ChatJsonOptions = {}
  ): Promise<ChatJsonResult<z.infer<TSchema>>> {
    const url = this.buildCompletionUrl(this.baseOrigin);
    const totalAttempts = this.maxRetries + 1; // 首次 + 重试

    // 构造 JSON schema payload（OpenAI-compatible json_schema response_format 形态）
    const responseSchema = this.zodToJsonSchema(jsonSchema);

    const temperature = opts.temperature ?? 0;
    const maxTokens = opts.maxTokens ?? 512;

    let lastError: LlmUnavailableError | null = null;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      this.onEvent({
        stage: 'llm_call_start',
        fields: {
          attempt,
          url,
          model: this.model,
          timeoutMs: this.timeoutMs,
          callerTag: opts.callerTag ?? null,
        },
      });

      const outcome = await this.executeOneAttempt(url, prompt, responseSchema, temperature, maxTokens);

      if (outcome.kind === 'success') {
        // 二次校验：zod 解析模型返回的 JSON 字符串
        let parsedRaw: unknown;
        try {
          parsedRaw = JSON.parse(outcome.content);
        } catch (parseErr) {
          this.onEvent({
            stage: 'llm_json_parse_failed',
            fields: { attempt, model: this.model, latencyMs: outcome.latencyMs, status: outcome.status },
          });
          throw new LlmUnavailableError(
            `LLM 返回非 JSON 字符串: ${outcome.content.slice(0, 100)}`,
            attempt,
            outcome.status,
            parseErr
          );
        }

        const validation = jsonSchema.safeParse(parsedRaw);
        if (!validation.success) {
          this.onEvent({
            stage: 'llm_schema_invalid',
            fields: {
              attempt,
              model: this.model,
              latencyMs: outcome.latencyMs,
              status: outcome.status,
              issues: validation.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`),
            },
          });
          throw new LlmUnavailableError(
            `LLM 返回结构不符合 schema: ${validation.error.issues
              .map((i) => `${i.path.join('.') || '<root>'} ${i.message}`)
              .join('; ')}`,
            attempt,
            outcome.status
          );
        }

        this.onEvent({
          stage: 'llm_call_ok',
          fields: {
            attempt,
            model: this.model,
            latencyMs: outcome.latencyMs,
            status: outcome.status,
            tokens: outcome.usage?.total_tokens ?? null,
          },
        });

        return {
          data: validation.data,
          rawContent: outcome.content,
          usage: outcome.usage ?? {},
          latencyMs: outcome.latencyMs,
          status: outcome.status,
          model: this.model,
        };
      }

      if (outcome.kind === 'auth') {
        // 不可重试
        this.onEvent({
          stage: 'llm_auth_failed',
          fields: { attempt, status: outcome.status, url, model: this.model },
        });
        throw outcome.error;
      }

      if (outcome.kind === 'bad_request') {
        // 不可重试
        this.onEvent({
          stage: 'llm_bad_request',
          fields: { attempt, status: outcome.status, url, model: this.model },
        });
        throw outcome.error;
      }

      // outcome.kind === 'retryable'
      lastError = outcome.error;
      this.onEvent({
        stage: 'llm_unavailable',
        fields: {
          attempt,
          url,
          model: this.model,
          retryReason: outcome.reason,
          status: outcome.status,
          willRetry: attempt < totalAttempts,
        },
      });

      if (attempt < totalAttempts) {
        const backoffMs = this.initialBackoffMs * Math.pow(2, attempt - 1);
        this.onEvent({ stage: 'llm_backoff', fields: { attempt, backoffMs, model: this.model } });
        await this.sleepFn(backoffMs);
      }
    }

    // 重试用尽
    const wrapped =
      lastError ??
      new LlmUnavailableError('LLM 重试后仍失败（无具体错误）', totalAttempts, null);
    throw new LlmUnavailableError(
      `LLM 重试 ${totalAttempts} 次后仍失败: ${wrapped.message}`,
      totalAttempts,
      wrapped.lastStatus,
      wrapped.cause
    );
  }

  /**
   * 单次尝试结果（union 类型便于分支处理）。
   *   - success: 拿到 content 且 HTTP 2xx → 进入 zod 校验
   *   - auth: 401/403 → 立即抛 LlmAuthError
   *   - bad_request: 其他 4xx → 立即抛 LlmBadRequestError
   *   - retryable: 5xx/408/429/超时/网络错 → 进入退避重试
   */
  private async executeOneAttempt(
    url: string,
    prompt: string,
    responseSchema: unknown,
    temperature: number,
    maxTokens: number
  ): Promise<
    | { kind: 'success'; content: string; usage?: ChatJsonResult<unknown>['usage']; latencyMs: number; status: number }
    | { kind: 'auth'; status: number; error: LlmAuthError }
    | { kind: 'bad_request'; status: number; error: LlmBadRequestError }
    | { kind: 'retryable'; reason: string; status: number | null; error: LlmUnavailableError }
  > {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    const body = JSON.stringify({
      model: this.model,
      messages: [
        {
          role: 'system',
          content: '你是临床检验 OBX 自由文本归一助手，按 schema 严格返回 JSON，不输出解释。',
        },
        { role: 'user', content: prompt },
      ],
      response_format: {
        type: 'json_schema',
        json_schema: {
          name: 'obx_normalized',
          schema: responseSchema,
          strict: true,
        },
      },
      temperature,
      max_tokens: maxTokens,
    });

    const start = Date.now();
    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.apiKey}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'lab-device-sync/0.1.0',
        },
        body,
        signal: controller.signal,
      });

      clearTimeout(timer);
      const latencyMs = Date.now() - start;
      const status = response.status;

      // 1) 非 2xx —— 按错误类别分支
      if (status < 200 || status >= 300) {
        return await this.classifyHttpError(response, url, status, latencyMs);
      }

      // 2) 2xx —— 读 body，提取 choices[0].message.content
      const responseText = await response.text();
      let bodyJson: unknown;
      try {
        bodyJson = JSON.parse(responseText);
      } catch (parseErr) {
        return {
          kind: 'retryable',
          reason: 'non_json_2xx',
          status,
          error: new LlmUnavailableError(
            `LLM 返回 2xx 但 body 非 JSON: ${responseText.slice(0, 100)}`,
            1,
            status,
            parseErr
          ),
        };
      }

      const content = extractContent(bodyJson);
      const usage = extractUsage(bodyJson);

      if (typeof content !== 'string') {
        return {
          kind: 'retryable',
          reason: 'no_content_in_choices',
          status,
          error: new LlmUnavailableError(
            `LLM 返回的 choices[0].message.content 不是字符串: ${JSON.stringify(bodyJson).slice(0, 200)}`,
            1,
            status
          ),
        };
      }

      return { kind: 'success', content, usage, latencyMs, status };
    } catch (err) {
      clearTimeout(timer);
      const latencyMs = Date.now() - start;
      // 区分 AbortController 触发的超时 / 普通网络错
      if (err instanceof Error && (err.name === 'AbortError' || controller.signal.aborted)) {
        return {
          kind: 'retryable',
          reason: 'timeout',
          status: null,
          error: new LlmUnavailableError(
            `LLM 调用超时 (>${this.timeoutMs}ms)`,
            1,
            null,
            err
          ),
        };
      }
      return {
        kind: 'retryable',
        reason: 'network_error',
        status: null,
        error: new LlmUnavailableError(
          `LLM 调用网络错误: ${err instanceof Error ? err.message : String(err)}`,
          1,
          null,
          err
        ),
      };
    }
  }

  /**
   * 将单次 HTTP 错误按 status 分类：
   *   - 401/403 → auth（不重试）
   *   - 5xx / 408 / 429 → retryable（进入退避重试）
   *   - 其他 4xx（400/422）→ bad_request（不重试，由调用方查 prompt）
   */
  private async classifyHttpError(
    response: Response,
    url: string,
    status: number,
    latencyMs: number
  ): Promise<
    | { kind: 'auth'; status: number; error: LlmAuthError }
    | { kind: 'bad_request'; status: number; error: LlmBadRequestError }
    | { kind: 'retryable'; reason: string; status: number; error: LlmUnavailableError }
  > {
    let snippet = '';
    try {
      snippet = (await response.text()).slice(0, 200);
    } catch {
      // ignore
    }
    if (status === 401 || status === 403) {
      return {
        kind: 'auth',
        status,
        error: new LlmAuthError(
          `LLM 鉴权失败 (HTTP ${status}): ${snippet}`,
          status,
          url
        ),
      };
    }
    if (status >= 500 || status === 408 || status === 429) {
      return {
        kind: 'retryable',
        reason: status >= 500 ? `http_${status}` : `http_${status}`,
        status,
        error: new LlmUnavailableError(
          `LLM 上游不可达 (HTTP ${status}, ${latencyMs}ms): ${snippet}`,
          1,
          status
        ),
      };
    }
    // 其他 4xx：业务参数 / 不支持 schema 等 — 不重试
    return {
      kind: 'bad_request',
      status,
      error: new LlmBadRequestError(
        `LLM 请求被拒 (HTTP ${status}): ${snippet}`,
        status,
        url
      ),
    };
  }

  /**
   * 构造 chat completions URL。baseUrl 末尾可能带 /v1，需去掉避免重复。
   * 标准 OpenAI 兼容路径：POST {baseUrl}/v1/chat/completions
   */
  private buildCompletionUrl(base: URL): string {
    const path = base.pathname.replace(/\/+$/, '');
    // 若 base 已是 /v1 结尾，则直接拼 /chat/completions；否则补 /v1/chat/completions
    if (path.endsWith('/v1')) {
      return `${base.origin}${path}/chat/completions`;
    }
    return `${base.origin}${path}/v1/chat/completions`;
  }

  /**
   * 将 zod schema 简化为 OpenAI json_schema 兼容的形态。
   * 这里只处理 z.object / 字段类型；遇到 zod refine / transform 等不直接支持的，
   * 调用方应在 prompt 层约束，不依赖本转换器处理任意 zod 表达式。
   *
   * 如需更复杂转换，应接入 zod-to-json-schema 包；本任务保持零依赖以控制依赖面。
   */
  private zodToJsonSchema(schema: z.ZodTypeAny): Record<string, unknown> {
    const def = (schema as any)._def;
    const typeName: string | undefined = def?.typeName;
    if (typeName === 'ZodObject') {
      const shape = (schema as z.ZodObject<any>).shape as Record<string, z.ZodTypeAny>;
      const properties: Record<string, unknown> = {};
      const required: string[] = [];
      for (const [key, value] of Object.entries(shape)) {
        properties[key] = this.zodFieldToJsonSchema(value);
        if (!isOptional(value)) required.push(key);
      }
      return {
        type: 'object',
        properties,
        required,
        additionalProperties: false,
      };
    }
    // 非 ZodObject —— 顶层直接返回 type
    return this.zodFieldToJsonSchema(schema) as Record<string, unknown>;
  }

  private zodFieldToJsonSchema(field: z.ZodTypeAny): Record<string, unknown> {
    const def = (field as any)._def;
    const typeName: string | undefined = def?.typeName;
    switch (typeName) {
      case 'ZodString':
        return { type: 'string' };
      case 'ZodNumber':
        return { type: 'number' };
      case 'ZodBoolean':
        return { type: 'boolean' };
      case 'ZodNull':
        return { type: 'null' };
      case 'ZodOptional':
        return this.zodFieldToJsonSchema((field as z.ZodOptional<any>)._def.innerType);
      case 'ZodNullable':
        return this.zodFieldToJsonSchema((field as z.ZodNullable<any>)._def.innerType);
      case 'ZodEnum':
        return { type: 'string', enum: def.values };
      case 'ZodLiteral':
        return { type: typeof def.value, enum: [def.value] };
      case 'ZodArray': {
        const inner = (field as z.ZodArray<any>)._def.type;
        return { type: 'array', items: this.zodFieldToJsonSchema(inner) };
      }
      case 'ZodObject': {
        const shape = (field as z.ZodObject<any>).shape as Record<string, z.ZodTypeAny>;
        const properties: Record<string, unknown> = {};
        const required: string[] = [];
        for (const [key, value] of Object.entries(shape)) {
          properties[key] = this.zodFieldToJsonSchema(value);
          if (!isOptional(value)) required.push(key);
        }
        return { type: 'object', properties, required, additionalProperties: false };
      }
      default:
        // 不支持的类型 —— 留空对象让模型自己推断（仍走 zod 校验兜底）
        return { type: 'string' };
    }
  }
}

// ─── 辅助函数 ─────────────────────────────────────────────────
function isOptional(field: z.ZodTypeAny): boolean {
  const def = (field as any)._def;
  return def?.typeName === 'ZodOptional' || def?.typeName === 'ZodNullable';
}

/** 从 OpenAI-compatible 响应中提取 choices[0].message.content（兼容若干形态） */
function extractContent(body: unknown): unknown {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as Record<string, unknown>;
  const choices = b.choices;
  if (!Array.isArray(choices) || choices.length === 0) return undefined;
  const first = choices[0];
  if (!first || typeof first !== 'object') return undefined;
  const message = (first as Record<string, unknown>).message;
  if (!message || typeof message !== 'object') return undefined;
  return (message as Record<string, unknown>).content;
}

/** 从 OpenAI-compatible 响应中提取 usage 对象（可能缺失） */
function extractUsage(body: unknown): ChatJsonResult<unknown>['usage'] | undefined {
  if (!body || typeof body !== 'object') return undefined;
  const b = body as Record<string, unknown>;
  const u = b.usage;
  if (!u || typeof u !== 'object') return undefined;
  const usage = u as Record<string, unknown>;
  return {
    prompt_tokens: typeof usage.prompt_tokens === 'number' ? usage.prompt_tokens : undefined,
    completion_tokens: typeof usage.completion_tokens === 'number' ? usage.completion_tokens : undefined,
    total_tokens: typeof usage.total_tokens === 'number' ? usage.total_tokens : undefined,
  };
}

// ─── 工厂：基于 config 构造（业务模块单点入口，避免到处 new） ─────
import type { AppConfig } from '../config';

/**
 * 从 cfg 构建 ModelGateway —— 缺 OPENAI_BASE_URL / OPENAI_API_KEY 时抛 LlmConfigError。
 * 这样业务模块（如 obx-normalizer）只需：
 *   const gateway = buildModelGatewayFromConfig(cfg);
 *   const { data } = await gateway.chatJSON(prompt, schema);
 */
export function buildModelGatewayFromConfig(
  cfg: AppConfig,
  overrides?: Partial<ModelGatewayDeps>
): ModelGateway {
  if (!cfg.OPENAI_BASE_URL) {
    throw new LlmConfigError('OPENAI_BASE_URL 未配置，无法构造 ModelGateway');
  }
  if (!cfg.OPENAI_API_KEY) {
    throw new LlmConfigError('OPENAI_API_KEY 未配置，无法构造 ModelGateway');
  }
  return new ModelGateway({
    baseUrl: cfg.OPENAI_BASE_URL,
    apiKey: cfg.OPENAI_API_KEY,
    model: cfg.OPENAI_MODEL,
    timeoutMs: cfg.OPENAI_TIMEOUT_MS,
    maxRetries: cfg.OPENAI_MAX_RETRIES,
    ...overrides,
  });
}

// ─── 占位导出来避免被 tree-shake 误删 ──────────────────────────
export const __llmModuleMarker = 'lab-device-sync/src/llm/model-gateway';
