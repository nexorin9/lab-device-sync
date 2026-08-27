/**
 * API client — 对齐后端 /api/v1 OpenAPI。
 *
 * 设计要点（与参考仓 frontend/src/lib/api 等价结构）：
 *   - 单一 baseURL 解析（VITE_API_URL → 默认 http://localhost:8000）
 *   - 五个 client：channels / runs / dashboard / subscriptions / criticalRules
 *   - 统一错误：ApiError 携带 status / code / message / detail
 *   - 类型与后端 Pydantic schema 严格对齐（v2 from_attributes）
 */

const FALLBACK_API_URL = 'http://localhost:8000';

export function resolveApiUrl(): string {
  // import.meta.env.VITE_API_URL 在浏览器与构建时均可访问
  const envUrl =
    typeof import.meta !== 'undefined' && import.meta.env
      ? (import.meta.env.VITE_API_URL as string | undefined)
      : undefined;
  return envUrl || FALLBACK_API_URL;
}

// ----- 类型定义（与 backend/app/schemas/*.py 对齐） -----

export type ChannelProtocol = 'astm' | 'hl7_orm' | 'hl7_oru' | 'serial';
export type ChannelStatus = 'pending' | 'active' | 'disconnected' | 'error';
export type RunStatus = 'queued' | 'running' | 'success' | 'failed';
export type RunSource = 'pull' | 'webhook' | 'manual' | 'backfill';
export type EventType =
  | 'device.critical_value'
  | 'device.connected'
  | 'device.disconnected'
  | 'device.sync_failed';

export interface DeviceChannel {
  id: string;
  manufacturer: string;
  model: string;
  device_serial: string;
  protocol: ChannelProtocol;
  endpoint: string;
  status: ChannelStatus;
  timezone: string;
  last_synced_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface DeviceChannelCreate {
  manufacturer: string;
  model: string;
  device_serial: string;
  protocol: ChannelProtocol;
  endpoint?: string;
  timezone?: string;
}

export interface DeviceChannelUpdate {
  endpoint?: string;
  timezone?: string;
  status?: ChannelStatus;
}

export interface SyncRun {
  id: string;
  channel_id: string;
  source: RunSource;
  status: RunStatus;
  started_at: string;
  finished_at: string | null;
  items_in: number;
  items_out: number;
  duration_ms: number | null;
  last_error: string | null;
  payload_hash: string | null;
  payload_size: number | null;
}

export interface SyncRunRetry {
  original_run_id: string;
  new_run_id: string;
  channel_id: string;
  source: RunSource;
}

export interface RawPayload {
  id: string;
  channel_id: string;
  run_id: string;
  preview: string;
  payload_hash: string;
  payload_size: number;
  received_at: string;
}

export interface EventSubscription {
  id: string;
  target_url: string;
  event_type: EventType;
  enabled: boolean;
  created_at: string;
  last_delivery_at: string | null;
  last_delivery_status: number | null;
  last_dead_letter: string | null;
}

export interface EventSubscriptionCreate {
  target_url: string;
  event_type: EventType;
  secret: string;
  enabled?: boolean;
}

export interface DeliveryRecord {
  channel_id: string | null;
  run_id: string | null;
  subscription_id: string | null;
  event_type: string;
  attempt: number;
  status_code: number | null;
  dead_letter: boolean;
  payload: Record<string, unknown>;
  created_at: string;
}

export interface TestPushOutcome {
  subscription_id: string;
  event_type: EventType;
  delivered: boolean;
  status_code: number | null;
  attempt: number;
  dead_letter: boolean;
  error: string | null;
}

export interface CoverageByManufacturer {
  manufacturer: string;
  count: number;
}

export interface DashboardCoverage {
  total_active: number;
  total_error: number;
  total_disconnected: number;
  total_pending: number;
  total_channels: number;
  recently_synced_24h: number;
  by_manufacturer: CoverageByManufacturer[];
  generated_at: string;
}

export interface RulesSummary {
  global_rules: number;
  per_channel: Record<string, number>;
  total: number;
}

export interface HealthzResponse {
  status: string;
  db_ok: boolean;
  scheduler_running: boolean;
  version: string;
  server_time: string;
}

export interface PaginatedResponse<T> {
  items: T[];
  total: number;
  limit: number;
  offset: number;
}

export interface ErrorBody {
  code: string;
  message: string;
  detail?: Record<string, unknown>;
}

// ----- 错误类型 -----

export class ApiError extends Error {
  status: number;
  code: string;
  detail: Record<string, unknown> | undefined;

  constructor(status: number, body: ErrorBody | string) {
    const code = typeof body === 'string' ? 'UNKNOWN' : body.code;
    const message = typeof body === 'string' ? body : body.message;
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = typeof body === 'string' ? undefined : body.detail;
  }
}

// ----- HTTP 工具 -----

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  params?: Record<string, string | number | undefined>;
  signal?: AbortSignal;
}

export async function apiRequest<T>(
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const { method = 'GET', body, params, signal } = options;
  const url = new URL(path, resolveApiUrl());
  if (params) {
    for (const [k, v] of Object.entries(params)) {
      if (v !== undefined && v !== null) {
        url.searchParams.append(k, String(v));
      }
    }
  }

  const res = await fetch(url.toString(), {
    method,
    headers: body
      ? { 'Content-Type': 'application/json', Accept: 'application/json' }
      : { Accept: 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal,
  });

  if (!res.ok) {
    let parsed: ErrorBody | string;
    try {
      parsed = (await res.json()) as ErrorBody;
    } catch {
      parsed = await res.text();
    }
    throw new ApiError(res.status, parsed);
  }

  // 204 No Content
  if (res.status === 204) {
    return undefined as T;
  }

  return (await res.json()) as T;
}

// ----- channelsApi -----

export const channelsApi = {
  list: (filters?: { status?: ChannelStatus; manufacturer?: string }) =>
    apiRequest<PaginatedResponse<DeviceChannel> | DeviceChannel[]>(
      '/api/v1/channels',
      { params: filters as Record<string, string | undefined> },
    ),
  get: (id: string) =>
    apiRequest<DeviceChannel>(`/api/v1/channels/${id}`),
  create: (data: DeviceChannelCreate) =>
    apiRequest<DeviceChannel>('/api/v1/channels', {
      method: 'POST',
      body: data,
    }),
  update: (id: string, data: DeviceChannelUpdate) =>
    apiRequest<DeviceChannel>(`/api/v1/channels/${id}`, {
      method: 'PATCH',
      body: data,
    }),
  delete: (id: string) =>
    apiRequest<void>(`/api/v1/channels/${id}`, { method: 'DELETE' }),
  probe: (id: string) =>
    apiRequest<DeviceChannel>(`/api/v1/channels/${id}/probe`, {
      method: 'POST',
    }),
  reset: (id: string) =>
    apiRequest<DeviceChannel>(`/api/v1/channels/${id}/reset`, {
      method: 'POST',
    }),
};

// ----- runsApi -----

export const runsApi = {
  list: (filters?: {
    channel_id?: string;
    status?: RunStatus;
    source?: RunSource;
    since?: string;
    until?: string;
    limit?: number;
    offset?: number;
  }) =>
    apiRequest<PaginatedResponse<SyncRun>>('/api/v1/runs', {
      params: filters as Record<string, string | number | undefined>,
    }),
  get: (id: string) =>
    apiRequest<SyncRun>(`/api/v1/runs/${id}`),
  retry: (id: string) =>
    apiRequest<SyncRunRetry>(`/api/v1/runs/${id}/retry`, {
      method: 'POST',
    }),
  payloads: (id: string) =>
    apiRequest<RawPayload[]>(`/api/v1/runs/${id}/payloads`),
};

// ----- dashboardApi -----

export const dashboardApi = {
  coverage: () =>
    apiRequest<DashboardCoverage>('/api/v1/dashboard/coverage'),
  rulesSummary: () =>
    apiRequest<RulesSummary>('/api/v1/dashboard/rules-summary'),
  initDb: () =>
    apiRequest<{ status: string; tables: string[] }>(
      '/api/v1/dashboard/init-db',
      { method: 'POST' },
    ),
  healthz: () =>
    apiRequest<HealthzResponse>('/api/v1/healthz'),
};

// ----- subscriptionsApi -----

export const subscriptionsApi = {
  list: (filters?: { event_type?: EventType }) =>
    apiRequest<EventSubscription[]>('/api/v1/subscriptions', {
      params: filters as Record<string, string | undefined>,
    }),
  get: (id: string) =>
    apiRequest<EventSubscription>(`/api/v1/subscriptions/${id}`),
  create: (data: EventSubscriptionCreate) =>
    apiRequest<EventSubscription>('/api/v1/subscriptions', {
      method: 'POST',
      body: data,
    }),
  update: (
    id: string,
    data: Partial<{
      target_url: string;
      secret: string;
      enabled: boolean;
    }>,
  ) =>
    apiRequest<EventSubscription>(`/api/v1/subscriptions/${id}`, {
      method: 'PATCH',
      body: data,
    }),
  delete: (id: string) =>
    apiRequest<void>(`/api/v1/subscriptions/${id}`, { method: 'DELETE' }),
  testPush: (id: string) =>
    apiRequest<TestPushOutcome>(`/api/v1/subscriptions/${id}/test-push`, {
      method: 'POST',
    }),
  deliveries: (id: string, limit = 20) =>
    apiRequest<DeliveryRecord[]>(`/api/v1/subscriptions/${id}/deliveries`, {
      params: { limit },
    }),
};

// ----- criticalRulesApi -----

export interface CriticalRule {
  id: string;
  channel_id: string | null;
  test_code: string;
  operator: 'gt' | 'lt' | 'eq' | 'gte' | 'lte';
  threshold: number;
  severity: 'info' | 'warn' | 'critical';
  enabled: boolean;
  priority: number;
  note: string | null;
  created_at: string;
}

export interface CriticalRuleCreate {
  channel_id?: string | null;
  test_code: string;
  operator?: 'gt' | 'lt' | 'eq' | 'gte' | 'lte';
  threshold: number;
  severity?: 'info' | 'warn' | 'critical';
  enabled?: boolean;
  priority?: number;
  note?: string;
}

export const criticalRulesApi = {
  list: (filters?: { channel_id?: string }) =>
    apiRequest<CriticalRule[]>('/api/v1/critical-rules', {
      params: filters as Record<string, string | undefined>,
    }),
  get: (id: string) =>
    apiRequest<CriticalRule>(`/api/v1/critical-rules/${id}`),
  create: (data: CriticalRuleCreate) =>
    apiRequest<CriticalRule>('/api/v1/critical-rules', {
      method: 'POST',
      body: data,
    }),
  update: (
    id: string,
    data: Partial<{
      enabled: boolean;
      priority: number;
      note: string;
      severity: 'info' | 'warn' | 'critical';
    }>,
  ) =>
    apiRequest<CriticalRule>(`/api/v1/critical-rules/${id}`, {
      method: 'PATCH',
      body: data,
    }),
  delete: (id: string) =>
    apiRequest<void>(`/api/v1/critical-rules/${id}`, { method: 'DELETE' }),
};

// ----- STATUS_CLASSES（与 backend state_machine.RUN_STATUS_CLASSES 等价映射） -----

export const STATUS_BADGE_CLASS: Record<string, string> = {
  active: 'bg-green-100 text-green-800 border-green-200',
  pending: 'bg-amber-100 text-amber-800 border-amber-200',
  disconnected: 'bg-slate-100 text-slate-700 border-slate-200',
  error: 'bg-red-100 text-red-800 border-red-200',
  success: 'bg-green-100 text-green-800 border-green-200',
  failed: 'bg-red-100 text-red-800 border-red-200',
  running: 'bg-blue-100 text-blue-800 border-blue-200',
  queued: 'bg-slate-100 text-slate-700 border-slate-200',
};

export const STATUS_LABELS_ZH: Record<string, string> = {
  active: '在用',
  pending: '待激活',
  disconnected: '已断开',
  error: '异常',
  success: '成功',
  failed: '失败',
  running: '进行中',
  queued: '已排队',
};
