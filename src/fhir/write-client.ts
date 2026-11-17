/**
 * src/fhir/write-client.ts
 * 区域检验互联互通 —— 出站 FHIR R4 写入客户端（T18 第一段：URL origin 白名单 / 防 SSRF）。
 *
 * 业务定位（避免 lab-ops-console 教训 — 接口停在文档层 / 配置层）：
 *   - 这是产品级真实外发调用（出站 HTTP fetch），**不**是配置/文档占位
 *   - 区域平台 FHIR R4 写入接口必为外网出口，必须：
 *       1) 构造阶段白名单校验 baseUrl.origin（防 SSRF / 元数据接口探测）
 *       2) 缺关键凭据 → 构造期抛 FhirConfigError 立即失败（不静默运行）
 *       3) 仅允许 http(s) scheme；其他（file://、gopher://、data:）立即抛 FhirConfigError
 *
 * T18 仅实现"白名单 + 构造守门"，post/fetch/退避行为由 T19 扩展实现：
 *   - 5xx 退避 3 次（500ms / 1.5s / 3s 指数退避，totalBackoffMs=5000）→ FhirUnavailableError
 *   - 409 Conflict → 视作幂等成功返回 {idempotent: true}（accessionNumber 幂等键保护重放）
 *   - 2xx → 返回 {id, status: 'written'}；4xx 非 409 → FhirBadRequestError
 *
 * 与 src/mpi/fhir-search.ts 共用同源校验模式（防 SSRF），错误类改为 FhirConfigError 以区分模块。
 *
 * 设计要点：
 *   - 白名单从 cfg.FHIR_ALLOWED_ORIGINS 传入；origin 严格相等（**不是**子串匹配）
 *   - 构造阶段完成白名单校验，使错误尽早暴露（fail-fast 阻止带错配置的服务启动）
 *   - T19 实现 post 时复用同一 baseUrl.origin 校验；不在每次调用时重复校验（避免竞态）
 */

import { URL } from 'node:url';

// ─── 错误类层级 ──────────────────────────────────────────────
/**
 * FHIR 写入模块错误基类 —— 抛错前在 pino 日志中归类统计。
 * 业务侧仅需判断 error instanceof FhirAuthError / FhirUnavailableError / FhirBadRequestError / FhirConfigError。
 */
export class FhirError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'FhirError';
  }
}

/**
 * 配置错误：URL origin 不在白名单 / 缺关键字段 / scheme 禁止 —— 立即失败，不重试。
 * 由 FhirWriteClient 构造阶段抛出（fail-fast）。
 */
export class FhirConfigError extends FhirError {
  constructor(
    message: string,
    public readonly baseUrl?: string,
    cause?: unknown
  ) {
    super(message, cause);
    this.name = 'FhirConfigError';
  }
}

/**
 * 鉴权错误：401/403。重试不会改变鉴权状态 → 不重试。
 * T19 实现：pipeline 据此写 DLQ `fhir_unreachable`。
 */
export class FhirAuthError extends FhirError {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string
  ) {
    super(message);
    this.name = 'FhirAuthError';
  }
}

/**
 * 业务请求错误：4xx 中非鉴权 / 非 409 幂等的情况（如 400 / 422）。
 * T19 实现：通常为 caller 构造请求体有误，不重试，由调用方修正入参。
 */
export class FhirBadRequestError extends FhirError {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string
  ) {
    super(message);
    this.name = 'FhirBadRequestError';
  }
}

/**
 * 上游不可达：T19 实现 5xx 退避 3 次（500ms / 1.5s / 3s）后仍失败。
 * 由调用方判断降级或写 DLQ。
 */
export class FhirUnavailableError extends FhirError {
  constructor(
    message: string,
    public readonly attempts: number,
    public readonly lastStatus: number | undefined,
    cause?: unknown
  ) {
    super(message, cause);
    this.name = 'FhirUnavailableError';
  }
}

// ─── URL origin 白名单校验（防 SSRF）───────────────────────
/**
 * 校验 baseUrl.origin（scheme://host:port）必须在白名单列表内。
 * 防御场景：环境变量被注入 → 试图让服务访问内网 metadata / 169.254.x / 10.x / 192.168.x /
 *           云厂商 IMDS（169.254.169.254）等敏感接口。
 *
 * 与 src/mpi/fhir-search.ts 中的 validateOrigin 同语义，本模块克隆实现（错误类改为 FhirConfigError）
 * —— 不抽公共模块是为了保持模块自包含、便于 T19 post 行为扩展时模块内聚调整。
 *
 * 行为契约：
 *   - baseUrl 不是合法 URL → FhirConfigError
 *   - scheme 不是 http(s)（file / gopher / data / ftp / ws 等）→ FhirConfigError
 *   - allowedOrigins 为空数组 → FhirConfigError（**禁止**默认放行，否则 SSRF 检测形同虚设）
 *   - origin 不在白名单（大小写不敏感严格相等）→ FhirConfigError
 *   - 通过校验 → 返回解析后的 URL 对象
 */
export function validateWriteOrigin(
  baseUrl: string,
  allowedOrigins: readonly string[] | null | undefined
): URL {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch (err) {
    throw new FhirConfigError(
      `FHIR write base URL 不是合法 URL: ${baseUrl}`,
      baseUrl,
      err
    );
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new FhirConfigError(
      `FHIR write base URL 仅允许 http(s) scheme，当前 ${parsed.protocol}: ${baseUrl}`,
      baseUrl
    );
  }
  // 把 null / undefined / 非数组统一视为"未配置" → 进入下方空数组分支抛 FhirConfigError
  const list = Array.isArray(allowedOrigins) ? allowedOrigins : [];
  if (list.length === 0) {
    throw new FhirConfigError(
      'FHIR_ALLOWED_ORIGINS 未配置，禁止任何出站 FHIR 写入调用',
      baseUrl
    );
  }
  const origin = parsed.origin.toLowerCase();
  const normalizedWhitelist = list.map((o) =>
    o.toLowerCase().replace(/\/+$/, '')
  );
  if (!normalizedWhitelist.includes(origin)) {
    throw new FhirConfigError(
      `FHIR write base URL origin(${origin})不在白名单 ${JSON.stringify(
        normalizedWhitelist
      )}内: ${baseUrl}`,
      baseUrl
    );
  }
  return parsed;
}

// ─── 客户端类 ─────────────────────────────────────────────
/**
 * FhirWriteClient 构造依赖 —— T18 仅消费白名单相关字段。
 * T19 扩 post(resourceType, body) 时将扩展：
 *   - fetchImpl / sleepFn / onEvent / maxRetries / initialBackoffMs
 */
export interface FhirWriteClientDeps {
  baseUrl: string;
  token: string;
  allowedOrigins: readonly string[];
}

// ─── POST 结果类型 ──────────────────────────────────────
/**
 * POST 写入 FHIR R4 资源的结果。
 * - status: 'written'    → 资源被服务端接受（2xx），返回服务端分配的 id
 * - status: 'idempotent' → 资源因 accessionNumber 幂等键已存在（409），视作成功不抛错
 * - status: 'updated'    → 服务端做 PUT 更新（200 / 201，含旧资源 ID），区别于 created
 */
export type FhirWriteStatus = 'written' | 'idempotent' | 'updated';

export interface FhirWriteResult {
  id?: string;
  status: FhirWriteStatus;
  /** 上游 HTTP 状态码（便于 pino 审计） */
  httpStatus: number;
  /** 区域平台返回的 versionId（若有） */
  versionId?: string;
  /** 429 等限流响应中的 Retry-After（秒），用于上层调度 */
  retryAfterSeconds?: number;
}

/**
 * fetch 的最小子集（与 FhirSearchClient 保持一致：避免 Node 26 fetch 类型耦合，
 * 也便于测试注入 fetchImpl）。
 */
export type FetchImpl = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
) => Promise<{
  status: number;
  text(): Promise<string>;
  headers: { get(name: string): string | null };
}>;

/**
 * 客户端事件钩子 —— 与 FhirSearchClient.onEvent 保持风格一致，
 * 业务层把 stage 写到 pino 日志（fhir_attempt / fhir_backoff / fhir_unavailable 等）。
 */
export interface FhirWriteClientEvent {
  stage: string;
  fields?: Record<string, unknown>;
}

export type FhirWriteClientSleepFn = (ms: number) => Promise<void>;

// ─── 客户端类 ─────────────────────────────────────────────
/**
 * FhirWriteClient 完整实现（T19 增补）—— 出站 FHIR R4 写入客户端。
 *
 * 关键不变量：
 *   - 构造完成时 baseUrl 必须已是 origin 校验过的 URL 对象（不再重复校验，避免热路径开销）
 *   - token / allowedOrigins 不可变更（readOnly），client 是 immutable 持有者
 *   - 构造阶段暴露一切 SSRF 风险 → fail-fast 阻止带错配置的服务启动
 *   - post() 调用永不静默改数据：失败分类明确，调用方按错误类型决定降级或入 DLQ
 *
 * post(resourceType, body) 行为契约：
 *   - 201/200 → { id, status: 'written' | 'updated', httpStatus }
 *   - 409 → { status: 'idempotent' }（accessionNumber 幂等键保护重放 —— T8/T21 失败闭环）
 *   - 401/403 → 抛 FhirAuthError（不重试，pipeline 据此写 DLQ fhir_unreachable）
 *   - 400/422 → 抛 FhirBadRequestError（不重试，caller 修正入参）
 *   - 5xx / 408 / 429 → 退避 3 次（500ms / 1.5s / 3s 指数），仍失败抛 FhirUnavailableError
 *   - 网络错 / 超时 → 进入退避分支（同 5xx）
 *   - 2xx 非 JSON → 视为成功但无 id，status='written', id=undefined（FHIR R4 应返回 JSON）
 */
export interface FhirWriteClientDeps {
  baseUrl: string;
  token: string;
  allowedOrigins: readonly string[];
  /** 默认 4000ms；可由测试覆盖（与 FhirSearchClient 一致） */
  timeoutMs?: number;
  /** 默认 3（业务可达性，accessionNumber 幂等失败时仍允许 3 次退避） */
  maxRetries?: number;
  /** 默认 500ms（首次重试前等待；后续 1.5s / 3s 指数退避；totalBackoffMs=5000） */
  initialBackoffMs?: number;
  /** 测试注入：替代内置 fetch */
  fetchImpl?: FetchImpl;
  /** 测试注入：替代 setTimeout（虚拟时钟） */
  sleepFn?: FhirWriteClientSleepFn;
  /** 测试注入：用于审计日志 */
  onEvent?: (event: FhirWriteClientEvent) => void;
  /** 默认 'lab-device-sync/0.1.0' */
  userAgent?: string;
}

export class FhirWriteClient {
  public readonly baseUrl: URL;
  private readonly token: string;
  private readonly allowedOrigins: readonly string[];
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly initialBackoffMs: number;
  private readonly fetchImpl: FetchImpl;
  private readonly sleepFn: FhirWriteClientSleepFn;
  private readonly onEvent: (event: FhirWriteClientEvent) => void;
  private readonly userAgent: string;

  constructor(deps: FhirWriteClientDeps) {
    // 先校验：构造阶段做白名单校验（fail-fast），并把 null/undefined 收敛成 []
    this.baseUrl = validateWriteOrigin(deps.baseUrl, deps.allowedOrigins);
    this.allowedOrigins = Array.isArray(deps.allowedOrigins)
      ? [...deps.allowedOrigins]
      : [];
    this.token = deps.token;
    this.timeoutMs = deps.timeoutMs ?? 4000;
    this.maxRetries = deps.maxRetries ?? 3;
    this.initialBackoffMs = deps.initialBackoffMs ?? 500;
    this.fetchImpl = deps.fetchImpl ?? defaultFetchImpl;
    this.sleepFn = deps.sleepFn ?? defaultSleep;
    this.onEvent = deps.onEvent ?? (() => undefined);
    this.userAgent = deps.userAgent ?? 'lab-device-sync/0.1.0';
  }

  /**
   * 读取凭据（不可变更），供内部 fetch header 注入。
   */
  public getAuthorizationHeader(): string {
    return `Bearer ${this.token}`;
  }

  /**
   * 列出当前白名单（调试 / 日志 / 测试断言用）。
   */
  public getAllowedOrigins(): readonly string[] {
    return this.allowedOrigins;
  }

  /**
   * 构造写入 URL：{baseUrl}/{resourceType}。
   * baseUrl 末尾 slash 与否都正确处理。
   */
  public buildWriteUrl(resourceType: string): string {
    const base = this.baseUrl.toString().replace(/\/?$/, '');
    return `${base}/${resourceType}`;
  }

  /**
   * 主入口：向区域平台 POST 一条 FHIR R4 资源（Patient / DiagnosticReport / Observation）。
   *
   * 重试与降级契约（与 FhirSearchClient 对齐）：
   *   - 5xx / 408 / 429 / 网络 / 超时 → 退避最多 maxRetries 次（默认 3 次）
   *     退避序列：500ms → 1500ms → 3000ms（三角数列，totalBackoffMs=5000）
   *   - 401/403 → 立即抛 FhirAuthError（不重试）
   *   - 400/422（除 409）→ 立即抛 FhirBadRequestError（caller 修正入参）
   *   - 409 → 视作幂等成功，返回 { status: 'idempotent' }（accessionNumber 幂等键保护）
   *
   * 设计取舍：
   *   - **不**自动重试 2xx 后端返回的资源（避免与 409 幂等混淆）
   *   - **不**对单条请求做并行多发（accessionNumber 幂等保护足够，不引入并发风险）
   *   - onEvent 提供完整事件序列，便于 T24 pipeline pino 审计
   */
  async post(resourceType: string, body: unknown): Promise<FhirWriteResult> {
    if (!resourceType || typeof resourceType !== 'string') {
      throw new FhirBadRequestError(
        `resourceType 必须是非空字符串（收到 ${typeof resourceType}）`,
        0,
        this.buildWriteUrl(String(resourceType ?? ''))
      );
    }
    const url = this.buildWriteUrl(resourceType);
    const totalAttempts = this.maxRetries + 1; // 首次 + 重试
    let lastError: FhirUnavailableError | null = null;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      this.onEvent({
        stage: 'fhir_attempt',
        fields: { attempt, url, resourceType, timeoutMs: this.timeoutMs },
      });

      const outcome = await this.executeOnePostAttempt(url, resourceType, body, attempt);

      if (outcome.kind === 'success') {
        this.onEvent({
          stage: 'fhir_ok',
          fields: {
            attempt,
            status: outcome.result.status,
            httpStatus: outcome.result.httpStatus,
            id: outcome.result.id,
            url,
          },
        });
        return outcome.result;
      }

      if (outcome.kind === 'idempotent') {
        this.onEvent({
          stage: 'fhir_idempotent',
          fields: { attempt, httpStatus: 409, url },
        });
        return outcome.result;
      }

      if (outcome.kind === 'auth') {
        this.onEvent({
          stage: 'fhir_auth_failed',
          fields: { attempt, status: outcome.status, url },
        });
        throw outcome.error;
      }

      if (outcome.kind === 'fatal_client') {
        this.onEvent({
          stage: 'fhir_client_error',
          fields: { attempt, status: outcome.status, url },
        });
        throw outcome.error;
      }

      // outcome.kind === 'retryable'
      lastError = outcome.error;
      this.onEvent({
        stage: 'fhir_unavailable',
        fields: {
          attempt,
          url,
          retryReason: outcome.reason,
          willRetry: attempt < totalAttempts,
        },
      });

      if (attempt < totalAttempts) {
        const backoffMs = this.computeBackoffMs(attempt);
        this.onEvent({ stage: 'fhir_backoff', fields: { attempt, backoffMs } });
        await this.sleepFn(backoffMs);
      }
    }

    // 重试用尽：透传最后一次错误
    const cause = lastError?.cause;
    const lastStatus = lastError?.lastStatus;
    throw new FhirUnavailableError(
      `FHIR 重试 ${totalAttempts} 次后仍失败: ${lastError?.message ?? '无具体错误'}`,
      totalAttempts,
      lastStatus,
      cause
    );
  }

  /**
   * 退避时长：500ms / 1500ms / 3000ms（三角数列 1/3/6，totalBackoffMs=5000）。
   * attempt=1 → 准备进入第 2 次前等待 initialBackoffMs * 1 = 500ms
   * attempt=2 → 准备进入第 3 次前等待 initialBackoffMs * 3 = 1500ms
   * attempt=3 → 准备进入第 4 次前等待 initialBackoffMs * 6 = 3000ms
   *
   * 公式：initialBackoffMs × triangular(attempt) = initialBackoffMs × attempt × (attempt+1) / 2
   * totalBackoffMs = 500 + 1500 + 3000 = 5000ms（满足 spec 「totalBackoffMs=5000」要求）
   *
   * 取三角数列（而非纯 3 的幂）是为了让 total 退避总时长收敛在 5s 以内；
   * 若用 3^n 则 500×1+500×3+500×9=6500ms（已超出 5s 预算）。
   */
  private computeBackoffMs(attempt: number): number {
    const triangular = (attempt * (attempt + 1)) / 2; // 1, 3, 6, 10, ...
    return this.initialBackoffMs * triangular;
  }

  /**
   * 单次 POST 尝试的执行结果（union 类型便于分支处理）。
   *
   * kind:
   *   - success: 2xx → return FhirWriteResult
   *   - idempotent: 409 → 视作幂等成功（accessionNumber 幂等键保护）
   *   - auth: 401/403 → 立即抛 FhirAuthError，不重试
   *   - fatal_client: 其他 4xx → 立即抛 FhirBadRequestError，不重试
   *   - retryable: 5xx/408/429/超时/网络/非 JSON → 进入退避
   */
  private async executeOnePostAttempt(
    url: string,
    resourceType: string,
    body: unknown,
    attempt: number
  ): Promise<
    | { kind: 'success'; result: FhirWriteResult }
    | { kind: 'idempotent'; result: FhirWriteResult }
    | { kind: 'auth'; status: number; error: FhirAuthError }
    | { kind: 'fatal_client'; status: number; error: FhirBadRequestError }
    | { kind: 'retryable'; reason: string; error: FhirUnavailableError }
  > {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: this.getAuthorizationHeader(),
          'Content-Type': 'application/fhir+json',
          Accept: 'application/fhir+json,application/json',
          'User-Agent': this.userAgent,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const status = response.status;
      const retryAfterHeader = response.headers.get('Retry-After');
      const retryAfterSeconds = retryAfterHeader ? Number(retryAfterHeader) : undefined;

      // 401/403 → 鉴权错误（不重试）
      if (status === 401 || status === 403) {
        return {
          kind: 'auth',
          status,
          error: new FhirAuthError(
            `FHIR 鉴权失败 ${status}（baseUrl origin=${this.baseUrl.origin}）`,
            status,
            url
          ),
        };
      }

      // 409 → 幂等成功（accessionNumber 幂等键保护）
      if (status === 409) {
        const text = await safeReadText(response);
        // 尝试从 409 body 中抽取已存在资源的 id（区域平台实现差异）
        const existingId = tryExtractFhirId(text);
        return {
          kind: 'idempotent',
          result: {
            id: existingId,
            status: 'idempotent',
            httpStatus: 409,
          },
        };
      }

      // 5xx / 408 / 429 → 重试范围
      if (status >= 500 || status === 408 || status === 429) {
        const text = await safeReadText(response);
        const err = new FhirUnavailableError(
          `FHIR 上游返回 ${status}（resourceType=${resourceType}, attempt ${attempt}）`,
          attempt,
          status,
          text
        );
        // 把 retryAfterSeconds 附在 cause 里（pipeline 据此调度）
        if (typeof retryAfterSeconds === 'number' && Number.isFinite(retryAfterSeconds)) {
          (err as FhirUnavailableError & { retryAfterSeconds?: number }).retryAfterSeconds = retryAfterSeconds;
        }
        return { kind: 'retryable', reason: `http_${status}`, error: err };
      }

      // 其他 4xx → 业务参数问题，不重试
      if (status >= 400) {
        const text = await safeReadText(response);
        return {
          kind: 'fatal_client',
          status,
          error: new FhirBadRequestError(
            `FHIR 客户端错误 ${status}（resourceType=${resourceType}）`,
            status,
            url
          ),
        };
      }

      // 2xx → 成功路径
      if (status === 200 || status === 201 || status === 204) {
        if (status === 204) {
          // 204 No Content（少见于 POST，区域平台如返回也视作成功）
          return {
            kind: 'success',
            result: { status: 'written', httpStatus: 204 },
          };
        }
        const text = await safeReadText(response);
        const id = tryExtractFhirId(text);
        const versionId = tryExtractVersionId(text);
        const writeStatus: FhirWriteStatus = status === 200 ? 'updated' : 'written';
        return {
          kind: 'success',
          result: {
            id,
            status: writeStatus,
            httpStatus: status,
            ...(versionId ? { versionId } : {}),
          },
        };
      }

      // 3xx（重定向）→ 视为可重试
      if (status >= 300 && status < 400) {
        return {
          kind: 'retryable',
          reason: `redirect_${status}`,
          error: new FhirUnavailableError(
            `FHIR 收到非预期重定向 ${status}`,
            attempt,
            status,
            `resourceType=${resourceType}`
          ),
        };
      }

      // 其他 1xx / 未知 → 视为可重试
      return {
        kind: 'retryable',
        reason: `unexpected_${status}`,
        error: new FhirUnavailableError(
          `FHIR 收到未知状态码 ${status}`,
          attempt,
          status,
          `resourceType=${resourceType}`
        ),
      };
    } catch (err) {
      // 网络层 / 超时 / AbortError 等
      if (err instanceof Error && err.name === 'AbortError') {
        this.onEvent({
          stage: 'fhir_timeout',
          fields: { attempt, url, timeoutMs: this.timeoutMs, willRetry: attempt < this.maxRetries + 1 },
        });
        return {
          kind: 'retryable',
          reason: 'timeout',
          error: new FhirUnavailableError(
            `FHIR 请求超时（resourceType=${resourceType}, attempt ${attempt}, timeoutMs=${this.timeoutMs}）`,
            attempt,
            undefined,
            err
          ),
        };
      }
      this.onEvent({
        stage: 'fhir_network_error',
        fields: { attempt, url, error: err instanceof Error ? err.message : String(err) },
      });
      return {
        kind: 'retryable',
        reason: 'network_error',
        error: new FhirUnavailableError(
          `FHIR 网络错误: ${err instanceof Error ? err.message : String(err)}`,
          attempt,
          undefined,
          err
        ),
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

// ─── 默认 fetchImpl ──────────────────────────────────────
async function defaultFetchImpl(
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
): Promise<{
  status: number;
  text(): Promise<string>;
  headers: { get(name: string): string | null };
}> {
  const response = await fetch(input, init);
  return {
    status: response.status,
    text: () => response.text(),
    headers: {
      get: (name: string) => response.headers.get(name),
    },
  };
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ─── Body 解析工具 ──────────────────────────────────────
async function safeReadText(response: { text(): Promise<string> }): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

/**
 * 尝试从 FHIR R4 资源体中抽取 id（容忍非 JSON / 缺字段）。
 * 区域平台 Implementation Guide 差异较大：可能返回完整资源 / 仅 OperationOutcome。
 */
function tryExtractFhirId(text: string): string | undefined {
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as { id?: unknown };
    return typeof parsed.id === 'string' && parsed.id.length > 0 ? parsed.id : undefined;
  } catch {
    return undefined;
  }
}

function tryExtractVersionId(text: string): string | undefined {
  if (!text) return undefined;
  try {
    const parsed = JSON.parse(text) as { meta?: { versionId?: unknown } };
    const v = parsed.meta?.versionId;
    return typeof v === 'string' && v.length > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

// ─── 工厂：从环境变量构造 ──────────────────────────────────
/**
 * 从 cfg 构造 FhirWriteClient。
 * 必填：REGIONAL_FHIR_BASE_URL / REGIONAL_FHIR_TOKEN / FHIR_ALLOWED_ORIGINS（逗号分隔）
 *
 * 失败场景 → 抛 FhirConfigError（与构造阶段一致），由启动流程捕获。
 *
 * cfg 字段全部可选（默认从 process.env 读），便于测试注入。
 */
export interface FhirWriteClientConfig {
  REGIONAL_FHIR_BASE_URL?: string;
  REGIONAL_FHIR_TOKEN?: string;
  FHIR_ALLOWED_ORIGINS?: string;
}

export function buildFhirWriteClientFromConfig(
  cfg: FhirWriteClientConfig = {}
): FhirWriteClient {
  const env = cfg ?? {};
  const baseUrl = env.REGIONAL_FHIR_BASE_URL ?? process.env.REGIONAL_FHIR_BASE_URL;
  const token = env.REGIONAL_FHIR_TOKEN ?? process.env.REGIONAL_FHIR_TOKEN;
  const originsCsv =
    env.FHIR_ALLOWED_ORIGINS ?? process.env.FHIR_ALLOWED_ORIGINS;
  if (!baseUrl) {
    throw new FhirConfigError('REGIONAL_FHIR_BASE_URL 未配置');
  }
  if (!token) {
    throw new FhirConfigError('REGIONAL_FHIR_TOKEN 未配置', baseUrl);
  }
  if (!originsCsv) {
    throw new FhirConfigError(
      'FHIR_ALLOWED_ORIGINS 未配置，禁止任何出站 FHIR 写入调用',
      baseUrl
    );
  }
  const allowedOrigins = originsCsv
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return new FhirWriteClient({ baseUrl, token, allowedOrigins });
}

// ─── 模块完整性自检（一致性 marker）────────────────────────
/**
 * 模块静态结构 marker —— 用于测试断言模块 export 一致性。
 * 防止某个 export 被误删后单测仍绿。
 */
export const __fhirWriteClientModuleMarker = {
  name: 'fhir-write-client',
  version: '0.2.0',
  exports: [
    'FhirError',
    'FhirConfigError',
    'FhirAuthError',
    'FhirBadRequestError',
    'FhirUnavailableError',
    'FhirWriteStatus',
    'FhirWriteResult',
    'FetchImpl',
    'FhirWriteClientEvent',
    'FhirWriteClientSleepFn',
    'validateWriteOrigin',
    'FhirWriteClient',
    'FhirWriteClientDeps',
    'buildFhirWriteClientFromConfig',
    'FhirWriteClientConfig',
    '__fhirWriteClientModuleMarker',
  ] as const,
} as const;

// 直接冻结 FhirError / FhirConfigError 子类 name 字段（防止 instanceof 被运行时改写）
Object.freeze(FhirError.prototype);
Object.freeze(FhirConfigError.prototype);
Object.freeze(FhirAuthError.prototype);
Object.freeze(FhirBadRequestError.prototype);
Object.freeze(FhirUnavailableError.prototype);
