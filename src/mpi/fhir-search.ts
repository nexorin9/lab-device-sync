/**
 * src/mpi/fhir-search.ts
 * 区域检验互联互通 —— MPI FHIR R4 search 客户端。
 *
 * 业务定位（避免 lab-ops-console 教训）：
 *   - 这是产品级真实外发调用（出站 HTTP fetch），不是配置/文档占位
 *   - 三要素（证件号 / 姓名 / 出生日期）在 HL7 入站侧已经 GBK→UTF-8 归一化
 *   - 区域平台 FHIR R4 Patient search 接口必然存在网络/凭据风险，必须：
 *       1) 构造阶段白名单校验 base URL origin（防 SSRF）
 *       2) 5xx 退避重试（业务可达性，2 次重试）
 *       3) 4xx 401/403 抛 MpiAuthError（让 pipeline 写 DLQ `mpi_unreachable`）
 *       4) 4s AbortController 超时（区域链路延迟 ≥ 1s 视为不可达）
 *
 * 与 resolver.ts 的契约：
 *   - 输入：PatientInput（resolver 准备好的字段，已 UTF-8 字符串）
 *   - 输出：PatientCandidate[]（含 id / identifierHash / familyName / givenName / birthDate）
 *   - 不暴露明文证件号（FHIR R4 通常 identifier 系统字段可读，仅用作查询词；
 *     区域端返回若含 identifier 明文，本模块 SHA-256 化后再下传）
 */

import { sha256Hex } from './jaro-winkler';

// ─── 错误类层级 ──────────────────────────────────────────────
/**
 * MPI 模块错误基类 —— 抛错前在 pino 日志中归类统计。
 * 业务侧仅需判断 error instanceof MpiAuthError / MpiUnavailableError。
 */
export class MpiError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'MpiError';
  }
}

/** 配置错误：URL origin 不在白名单、缺关键字段 —— 立即失败，不重试 */
export class MpiConfigError extends MpiError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'MpiConfigError';
  }
}

/**
 * 鉴权错误：401/403。pipeline 据此写 DLQ `mpi_unreachable` + HL7 AE ACK。
 * 不重试（重试也还是 401/403）。
 */
export class MpiAuthError extends MpiError {
  constructor(
    message: string,
    public readonly status: number,
    public readonly url: string
  ) {
    super(message);
    this.name = 'MpiAuthError';
  }
}

/**
 * 上游不可达：5xx 退避 2 次后仍失败 / 超时 / 网络层错误。
 * 不抛错（不重试无限），由调用方判断降级或写 DLQ。
 */
export class MpiUnavailableError extends MpiError {
  constructor(message: string, public readonly attempts: number, cause?: unknown) {
    super(message, cause);
    this.name = 'MpiUnavailableError';
  }
}

// ─── 类型契约 ─────────────────────────────────────────────────
/**
 * 与 resolver.ts 一致 —— 输入由该模块构造（已 UTF-8）。
 * 这里**不**复用 zod schema 以避免循环依赖（resolver.ts 已 zod 校验过，
 * fhir-search 只是 outbound 查询，沿用同名字段保证契约对齐即可）。
 */
export interface PatientQuery {
  identifier: string;
  familyName: string;
  givenName: string;
  birthDate: string; // YYYYMMDD
  /** 可选：凭据注入（生产环境从 cfg.MPI_FHIR_TOKEN 注入） */
  token?: string;
}

/**
 * FHIR R4 Bundle 入口最小形态（仅取 resolver 关心的字段，
 * 避免引入完整 FHIR 类型依赖，便于单测）。
 */
export interface BundleEntry {
  resource?: BundleResource;
  fullUrl?: string;
}

export interface BundleResource {
  resourceType?: string;
  id?: string;
  identifier?: Array<{ system?: string; value?: string }>;
  name?: Array<{ family?: string; given?: string[]; use?: string }>;
  birthDate?: string; // FHIR 默认 YYYY-MM-DD
}

/** 与 resolver.ts 中的 PatientCandidate 同字段约定 */
export interface PatientCandidate {
  id: string;
  identifierHash: string;
  familyName: string;
  givenName: string;
  birthDate: string;
}

export interface Bundle {
  resourceType?: string;
  type?: string;
  total?: number;
  entry?: BundleEntry[];
}

// ─── URL origin 白名单校验（防 SSRF）───────────────────────
/**
 * 校验 baseUrl.origin（scheme://host:port）必须在白名单列表内。
 * 防御场景：环境变量被注入 → 试图让服务访问内网 metadata / 169.254.x / 10.x / 192.168.x。
 *
 * 设计要点：
 *   - 白名单从 cfg.FHIR_ALLOWED_ORIGINS 传入；origin 严格相等（不是子串匹配）
 *   - 仅允许 http / https scheme；其他（如 file://、gopher://）立即抛 MpiConfigError
 *   - 与 write-client 共用同源校验模式（FhirWriteClient T18 实现）
 */
export function validateOrigin(
  baseUrl: string,
  allowedOrigins: readonly string[]
): URL {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch (err) {
    throw new MpiConfigError(`MPI base URL 不是合法 URL: ${baseUrl}`, err);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new MpiConfigError(
      `MPI base URL 仅允许 http(s) scheme，当前 ${parsed.protocol}: ${baseUrl}`
    );
  }
  if (allowedOrigins.length === 0) {
    throw new MpiConfigError('FHIR_ALLOWED_ORIGINS 未配置，禁止任何出站 FHIR 调用');
  }
  const origin = parsed.origin.toLowerCase();
  const normalizedWhitelist = allowedOrigins.map((o) => o.toLowerCase());
  if (!normalizedWhitelist.includes(origin)) {
    throw new MpiConfigError(
      `MPI base URL origin(${origin})不在白名单 ${JSON.stringify(normalizedWhitelist)}内: ${baseUrl}`
    );
  }
  return parsed;
}

// ─── URL 查询字符串构造（FHIR R4 Patient search）─────────
/**
 * 构造 FHIR R4 Patient search URL（URLSearchParams 正确处理特殊字符转义）：
 *   {baseUrl}/Patient
 *       ?identifier={id}
 *       &family={familyName}
 *       &given={givenName}
 *       &birthdate={birthDate|FHIR-ISO}
 *
 * - 出生日期 YYYYMMDD → YYYY-MM-DD（FHIR R4 birthdate 参数期望 ISO）
 * - 证件号在 URL 上是查询词；FHIR R4 通常按 identifier 系统匹配，
 *   若要限定发码机构，加 &identifier={id}|{system}（本任务单条 identifier 即可）
 * - 空字段跳过（不送 ?identifier= 之类的空查询）
 */
export function buildPatientSearchUrl(base: URL, query: PatientQuery): string {
  const sp = new URLSearchParams();
  if (query.identifier) sp.append('identifier', query.identifier);
  if (query.familyName) sp.append('family', query.familyName);
  if (query.givenName) sp.append('given', query.givenName);
  if (query.birthDate) {
    // YYYYMMDD → YYYY-MM-DD；长度不符原样下发（让 FHIR 服务端给出相应错误码）
    const iso = query.birthDate.length === 8 && /^\d{8}$/.test(query.birthDate)
      ? `${query.birthDate.slice(0, 4)}-${query.birthDate.slice(4, 6)}-${query.birthDate.slice(6, 8)}`
      : query.birthDate;
    sp.append('birthdate', iso);
  }

  const params = sp.toString();
  // base.toString() 末尾可能带 / —— URLSearchParams 用 ? 拼接即可
  return params ? `${base.toString().replace(/\/?$/, '')}/Patient?${params}` : `${base.toString().replace(/\/?$/, '')}/Patient`;
}

// ─── Bundle.entry → PatientCandidate[] 映射 ──────────────────────
/**
 * 把 FHIR Bundle.entry[] 转成 resolver 期望的 PatientCandidate[]。
 * - 仅取 identifier 数组的第一项（多数区域平台一条 Patient 仅一个 identifier）
 * - identifier.value → SHA-256（不暴露明文，遵循 resolver 协议）
 * - name[0] 取 family / given（中文姓名 Family=姓、Given=名）
 * - birthDate YYYY-MM-DD → YYYYMMDD（与 PID-7 一致）
 * - 缺关键字段的 entry 直接跳过（不在返回列表中），保留结构化日志
 */
export function mapBundleEntryToCandidates(entries: BundleEntry[] | undefined): PatientCandidate[] {
  if (!entries || entries.length === 0) return [];
  const out: PatientCandidate[] = [];
  for (const e of entries) {
    const r = e.resource;
    if (!r) continue;
    if (r.resourceType && r.resourceType !== 'Patient') continue;

    const id = typeof r.id === 'string' && r.id.length > 0 ? r.id : '';
    if (!id) continue; // 没有 FHIR id 直接跳过

    const identifiers = r.identifier ?? [];
    const firstIdValue = identifiers.length > 0 && typeof identifiers[0]?.value === 'string'
      ? identifiers[0].value
      : '';
    if (!firstIdValue) continue; // 缺 identifier 没法做哈希，跳过

    const names = r.name ?? [];
    const familyName = names.length > 0 && typeof names[0]?.family === 'string'
      ? names[0]?.family ?? ''
      : '';
    const givenName = names.length > 0 && Array.isArray(names[0]?.given) && typeof names[0]?.given?.[0] === 'string'
      ? names[0]?.given?.[0] ?? ''
      : '';

    let birthDate = '';
    if (typeof r.birthDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.birthDate)) {
      birthDate = r.birthDate.replace(/-/g, '');
    }

    out.push({
      id,
      identifierHash: sha256Hex(firstIdValue),
      familyName,
      givenName,
      birthDate,
    });
  }
  return out;
}

// ─── 客户端类 ─────────────────────────────────────────────
export interface FhirSearchClientDeps {
  baseUrl: string;
  token: string;
  allowedOrigins: readonly string[];
  /** 默认 4000ms；可由测试覆盖 */
  timeoutMs?: number;
  /** 默认 2（业务可达性）；可由测试覆盖 */
  maxRetries?: number;
  /** 默认 250ms（首次重试前等待）；可由测试覆盖 */
  initialBackoffMs?: number;
  /** 测试注入：替代内置 fetch（用于 fake 服务器场景） */
  fetchImpl?: typeof fetch;
  /** 测试注入：替代 setTimeout（虚拟时钟） */
  sleepFn?: (ms: number) => Promise<void>;
  /** 测试注入：用于审计日志 */
  onEvent?: (event: { stage: string; fields?: Record<string, unknown> }) => void;
}

export class FhirSearchClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly allowedOrigins: readonly string[];
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly initialBackoffMs: number;
  private readonly baseOrigin: URL;
  private readonly fetchImpl: typeof fetch;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly onEvent: (event: { stage: string; fields?: Record<string, unknown> }) => void;

  constructor(deps: FhirSearchClientDeps) {
    if (!deps.baseUrl) throw new MpiConfigError('MPI baseUrl 不能为空');
    if (!deps.token) throw new MpiConfigError('MPI token 不能为空');
    this.baseUrl = deps.baseUrl;
    this.token = deps.token;
    this.allowedOrigins = deps.allowedOrigins;
    this.timeoutMs = deps.timeoutMs ?? 4000;
    this.maxRetries = deps.maxRetries ?? 2;
    this.initialBackoffMs = deps.initialBackoffMs ?? 250;
    this.fetchImpl = deps.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.sleepFn = deps.sleepFn ?? defaultSleep;
    this.onEvent = deps.onEvent ?? (() => undefined);

    // SSRF 守门：构造阶段校验 baseUrl origin
    this.baseOrigin = validateOrigin(deps.baseUrl, deps.allowedOrigins);
  }

  /**
   * 主入口：按 Patient 三要素查询区域 FHIR 服务，
   * 返回 PatientCandidate[]（resolver 直接消费）。
   *
   * 重试策略（practical 默认）：
   *   - 5xx、408、429、network/timeout → 退避重试最多 maxRetries 次（250ms / 500ms 指数）
   *   - 401/403 → 立即抛 MpiAuthError（重试不会改变鉴权状态）
   *   - 其他 4xx（400/404/422）→ 立即抛 MpiUnavailableError（业务参数问题，不重试）
   *   - 200 + 非 JSON Body → 视为不可用，可重试
   */
  async searchPatients(query: PatientQuery): Promise<PatientCandidate[]> {
    const url = buildPatientSearchUrl(this.baseOrigin, query);
    const totalAttempts = this.maxRetries + 1; // 首次 + 重试
    let lastError: MpiUnavailableError | null = null;

    for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
      this.onEvent({
        stage: 'mpi_search_attempt',
        fields: { attempt, url, hasIdentifier: Boolean(query.identifier), timeoutMs: this.timeoutMs },
      });

      // 单次尝试：成功 → 直接返回；按错误类别分别走 抛/重试 路径
      const outcome = await this.executeOneAttempt(url, attempt, totalAttempts);

      if (outcome.kind === 'success') {
        this.onEvent({
          stage: 'mpi_search_ok',
          fields: { attempt, status: outcome.status, url, candidatesCount: outcome.candidates.length },
        });
        return outcome.candidates;
      }

      if (outcome.kind === 'auth') {
        // MpiAuthError —— 不可重试，立即抛出
        this.onEvent({
          stage: 'mpi_auth_failed',
          fields: { attempt, status: outcome.status, url },
        });
        throw outcome.error;
      }

      if (outcome.kind === 'fatal_client') {
        // 其他 4xx（如 400/404）—— 业务参数问题，不重试
        this.onEvent({
          stage: 'mpi_client_error',
          fields: { attempt, status: outcome.status, url },
        });
        throw outcome.error;
      }

      // outcome.kind === 'retryable' —— 5xx / 408 / 429 / 超时 / 网络错 / 非 JSON
      lastError = outcome.error;
      this.onEvent({
        stage: 'mpi_unavailable',
        fields: {
          attempt,
          url,
          retryReason: outcome.reason,
          willRetry: attempt < totalAttempts,
        },
      });

      if (attempt < totalAttempts) {
        const backoffMs = this.initialBackoffMs * Math.pow(2, attempt - 1);
        this.onEvent({ stage: 'mpi_backoff', fields: { attempt, backoffMs } });
        await this.sleepFn(backoffMs);
      }
    }

    // 重试用尽：透传最后一次错误，统一包成 MpiUnavailableError
    const err = lastError ?? new MpiUnavailableError(
      `MPI 重试 ${totalAttempts} 次后仍失败（无具体错误）`,
      totalAttempts
    );
    throw new MpiUnavailableError(
      `MPI 重试 ${totalAttempts} 次后仍失败: ${err.message}`,
      totalAttempts,
      err.cause
    );
  }

  /**
   * 单次尝试的执行结果（union 类型便于分支处理）。
   *
   * kind:
   *   - success: 拿到候选 → return
   *   - auth: 401/403 → 立即抛 MpiAuthError，不重试
   *   - fatal_client: 其他 4xx → 立即抛 MpiUnavailableError，不重试
   *   - retryable: 5xx/408/429/超时/网络/非 JSON → 进入重试
   */
  private async executeOneAttempt(
    url: string,
    attempt: number,
    totalAttempts: number
  ): Promise<
    | { kind: 'success'; status: number; candidates: PatientCandidate[] }
    | { kind: 'auth'; status: number; error: MpiAuthError }
    | { kind: 'fatal_client'; status: number; error: MpiUnavailableError }
    | { kind: 'retryable'; reason: string; error: MpiUnavailableError }
  > {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: 'application/fhir+json,application/json',
          'User-Agent': 'lab-device-sync/0.1.0',
        },
        signal: controller.signal,
      });

      const status = response.status;

      // 401/403 → 鉴权错误（不重试）
      if (status === 401 || status === 403) {
        return {
          kind: 'auth',
          status,
          error: new MpiAuthError(
            `MPI 鉴权失败 ${status}（baseUrl origin=${this.baseOrigin.origin}）`,
            status,
            url
          ),
        };
      }

      // 5xx / 408 / 429 → 重试范围
      if (status >= 500 || status === 408 || status === 429) {
        const body = await safeReadText(response);
        return {
          kind: 'retryable',
          reason: `http_${status}`,
          error: new MpiUnavailableError(
            `MPI 上游返回 ${status}（attempt ${attempt}/${totalAttempts}）`,
            attempt,
            body
          ),
        };
      }

      // 其他 4xx → 业务参数问题，不重试
      if (status >= 400) {
        const body = await safeReadText(response);
        return {
          kind: 'fatal_client',
          status,
          error: new MpiUnavailableError(
            `MPI 客户端错误 ${status}（不重试）`,
            1,
            body
          ),
        };
      }

      // 204 No Content
      if (status === 204) {
        return { kind: 'success', status, candidates: [] };
      }

      // 2xx/3xx：解析 Body
      const text = await response.text();
      let parsed: Bundle | undefined;
      let parseErr: unknown = null;
      try {
        parsed = JSON.parse(text) as Bundle;
      } catch (err) {
        parseErr = err;
      }
      if (!parsed) {
        return {
          kind: 'retryable',
          reason: 'invalid_json_body',
          error: new MpiUnavailableError(
            `MPI 响应非 JSON（attempt ${attempt}/${totalAttempts}）`,
            attempt,
            parseErr ?? text
          ),
        };
      }
      const candidates = mapBundleEntryToCandidates(parsed.entry);
      return { kind: 'success', status, candidates };
    } catch (err) {
      // 网络层 / 超时 / AbortError 等
      if (err instanceof MpiAuthError) {
        return { kind: 'auth', status: 0, error: err };
      }
      if (err instanceof MpiUnavailableError) {
        // 来自抛错的 4xx 业务错误（防御性保留，正常路径不会到这）
        return { kind: 'retryable', reason: 'inner_mpi_unavailable', error: err };
      }
      if (err instanceof Error && err.name === 'AbortError') {
        this.onEvent({
          stage: 'mpi_timeout',
          fields: { attempt, url, timeoutMs: this.timeoutMs, willRetry: attempt < totalAttempts },
        });
        return {
          kind: 'retryable',
          reason: 'timeout',
          error: new MpiUnavailableError(
            `MPI 请求超时（attempt ${attempt}/${totalAttempts}, timeoutMs=${this.timeoutMs}）`,
            attempt,
            err
          ),
        };
      }
      this.onEvent({
        stage: 'mpi_network_error',
        fields: { attempt, url, errorName: err instanceof Error ? err.name : 'unknown', willRetry: attempt < totalAttempts },
      });
      return {
        kind: 'retryable',
        reason: 'network',
        error: new MpiUnavailableError(
          `MPI 网络层错误（attempt ${attempt}/${totalAttempts}）`,
          attempt,
          err
        ),
      };
    } finally {
      clearTimeout(timeout);
    }
  }
}

// ─── 工具函数 ────────────────────────────────────────────
async function safeReadText(response: Response): Promise<string> {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function truncate(input: string, max: number): string {
  return input.length <= max ? input : `${input.slice(0, max)}…`;
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 业务友好的便捷构造 —— 从 AppConfig 直接读所有依赖。
 * pipeline.ts（T24 实现）调用此函数把客户端注入 resolver。
 */
export function buildFhirSearchClientFromConfig(
  cfg: {
    MPI_FHIR_BASE_URL: string;
    MPI_FHIR_TOKEN: string;
    FHIR_ALLOWED_ORIGINS: readonly string[];
  },
  overrides: Partial<Omit<FhirSearchClientDeps, 'baseUrl' | 'token' | 'allowedOrigins'>> = {}
): FhirSearchClient {
  return new FhirSearchClient({
    baseUrl: cfg.MPI_FHIR_BASE_URL,
    token: cfg.MPI_FHIR_TOKEN,
    allowedOrigins: cfg.FHIR_ALLOWED_ORIGINS,
    ...overrides,
  });
}

/**
 * 与 resolver.ts.SearchPatientsFn 同签名适配 —— pipeline 拿到的 SearchPatientsFn
 * 即"调 FHIR search → 返回 PatientCandidate[]"。
 */
export const _searchPatientsAdapter = async (
  client: FhirSearchClient,
  input: import('./resolver').PatientInput
): Promise<PatientCandidate[]> => {
  return client.searchPatients({
    identifier: input.identifier,
    familyName: input.familyName,
    givenName: input.givenName,
    birthDate: input.birthDate,
  });
};

// ─── 占位 marker，避免被 tree-shake 误删 ──────────────────────
export const __mpiFhirSearchModuleMarker = 'lab-device-sync/src/mpi/fhir-search';
