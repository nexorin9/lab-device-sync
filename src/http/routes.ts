/**
 * src/http/routes.ts
 * HTTP API 路由 stub —— T2 阶段定义 handler 接口签名，
 * 业务实现在 T23-T25 接入 counters / DLQ store / pipeline。
 *
 * 设计原则：
 *   - 五个路由：/healthz /stats /dlq GET /dlq/{accession}/replay POST /openapi.json
 *   - bearer auth 占位（HTTP_API_TOKEN 配置时校验，否则放行 dev 态）
 *   - 所有 handler 返回 Promise<route handler>，便于 supertest 异步驱动
 *   - 错误统一经过 sendError 包装为 ErrorResponse JSON
 */

import type { Request, Response, NextFunction } from 'express';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import YAML from 'yaml';
import type { AppConfig } from '../config';

// ─── 类型契约（与 openapi.yaml 一致）────────────────────
export interface CountersSnapshot {
  received: number;
  written: number;
  dlq: number;
  llm_unreachable: number;
  mpi_ambiguous: number;
}

export interface LatencyPercentiles {
  p50: number;
  p95: number;
  max: number;
}

export interface DlqEntryRow {
  accession: string;
  msh10: string;
  received_at: string;
  last_error: string;
  attempts: number;
  reason: string;
  raw_hl7_path?: string;
  payload_json?: string;
}

export interface ReplayResult {
  accession: string;
  written: boolean;
  fhir_id?: string;
  error?: string;
  replayed_at?: string;
}

export interface ErrorBody {
  error: string;
  message: string;
  details?: unknown;
}

// ─── Handler 接口注入（具体业务逻辑由后续 task 实现）──
export interface RouteDeps {
  config: AppConfig;
  /** 累计计数器快照 —— T23 实现 counters 后注入；本任务提供 default stub */
  getCounters: () => CountersSnapshot;
  /** 服务启动时间（ISO8601）—— 用于 /healthz.started_at */
  startedAt: string;
  /** DLQ 列表查询 —— T21 实现 DlqStore.read() 后注入 */
  listDlq: (from?: string, to?: string, limit?: number) => Promise<DlqEntryRow[]>;
  /** DLQ 重放 —— T22 实现 DlqStore.replay() 后注入 */
  replayDlq: (accession: string) => Promise<ReplayResult>;
  /** 60s 滚动窗口 —— T23 实现 counters 后注入 */
  getRollingStats: () => {
    window_sec: number;
    counters: Record<string, number>;
    latency_ms: LatencyPercentiles;
  };
  /** openapi.yaml 文件绝对路径 —— /openapi.json 读取并解析 */
  openApiPath: string;
}

// ─── 错误响应工具 ───────────────────────────────────────
export function sendError(
  res: Response,
  status: number,
  error: string,
  message: string,
  details?: unknown
): void {
  const body: ErrorBody = { error, message };
  if (details !== undefined) body.details = details;
  res.status(status).json(body);
}

// ─── bearer auth 中间件（占位）─────────────────────────
export function bearerAuthMiddleware(config: AppConfig) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!config.HTTP_API_TOKEN) {
      // 未配置 token 时放行（dev / 信任网络）
      next();
      return;
    }
    const auth = req.header('authorization') || req.header('Authorization');
    if (!auth || !auth.startsWith('Bearer ')) {
      sendError(res, 401, 'UNAUTHORIZED', '缺少 Bearer token');
      return;
    }
    const token = auth.slice('Bearer '.length).trim();
    if (token !== config.HTTP_API_TOKEN) {
      sendError(res, 401, 'UNAUTHORIZED', 'Bearer token 不匹配');
      return;
    }
    next();
  };
}

// ─── 路由 handler 实现（签名稳定，T25 接入业务）──────

/** GET /healthz — 服务存活 + 计数器瞬时快照 */
export async function handleHealthz(req: Request, res: Response, deps: RouteDeps): Promise<void> {
  const counters = deps.getCounters();
  const body = {
    status: 'ok' as const,
    version: deps.config.SERVICE_VERSION,
    uptime_sec: Math.max(0, Math.floor((Date.now() - new Date(deps.startedAt).getTime()) / 1000)),
    counters,
    started_at: deps.startedAt,
  };
  res.status(200).json(body);
}

/** GET /stats — 60s 滚动窗口统计 */
export async function handleStats(req: Request, res: Response, deps: RouteDeps): Promise<void> {
  const snap = deps.getRollingStats();
  const body = {
    ...snap,
    generated_at: new Date().toISOString(),
  };
  res.status(200).json(body);
}

/** GET /dlq — DLQ 时间范围查询（按 received_at DESC） */
export async function handleDlqList(req: Request, res: Response, deps: RouteDeps): Promise<void> {
  const from = typeof req.query.from === 'string' ? req.query.from : undefined;
  const to = typeof req.query.to === 'string' ? req.query.to : undefined;
  let limit = 100;
  if (typeof req.query.limit === 'string') {
    const n = parseInt(req.query.limit, 10);
    if (Number.isFinite(n) && n > 0) limit = Math.min(1000, n);
  }
  // 简化校验：from/to 必须是 ISO8601（zod 在 DlqStore.read 之前完成）
  if ((from && Number.isNaN(Date.parse(from))) || (to && Number.isNaN(Date.parse(to)))) {
    sendError(res, 400, 'BAD_REQUEST', 'from/to 必须为 ISO8601 时间');
    return;
  }
  try {
    const rows = await deps.listDlq(from, to, limit);
    res.status(200).json(rows);
  } catch (err) {
    sendError(res, 500, 'INTERNAL', err instanceof Error ? err.message : 'DLQ query failed');
  }
}

/** POST /dlq/{accession}/replay */
export async function handleDlqReplay(
  req: Request,
  res: Response,
  deps: RouteDeps
): Promise<void> {
  const accession = req.params.accession;
  if (!accession) {
    sendError(res, 400, 'BAD_REQUEST', 'accession 路径参数缺失');
    return;
  }
  try {
    const result = await deps.replayDlq(accession);
    if (!result.written && result.error === 'not_found') {
      sendError(res, 404, 'NOT_FOUND', `accession=${accession} 在 DLQ 中不存在`);
      return;
    }
    res.status(200).json(result);
  } catch (err) {
    sendError(res, 500, 'INTERNAL', err instanceof Error ? err.message : 'replay failed');
  }
}

/** GET /openapi.json — 契约 JSON */
export async function handleOpenApiJson(req: Request, res: Response, deps: RouteDeps): Promise<void> {
  try {
    const yamlText = readFileSync(deps.openApiPath, 'utf-8');
    const json = YAML.parse(yamlText);
    res.status(200).json(json);
  } catch (err) {
    sendError(res, 500, 'OPENAPI_LOAD_FAILED', err instanceof Error ? err.message : 'openapi load failed');
  }
}

// ─── 路由注册辅助（供 server.ts 调用）────────────────
import type { Express } from 'express';

export function registerRoutes(app: Express, deps: RouteDeps): void {
  app.get('/healthz', bearerAuthMiddleware(deps.config), (req, res, next) => {
    handleHealthz(req, res, deps).catch(next);
  });
  app.get('/stats', bearerAuthMiddleware(deps.config), (req, res, next) => {
    handleStats(req, res, deps).catch(next);
  });
  app.get('/dlq', bearerAuthMiddleware(deps.config), (req, res, next) => {
    handleDlqList(req, res, deps).catch(next);
  });
  app.post('/dlq/:accession/replay', bearerAuthMiddleware(deps.config), (req, res, next) => {
    handleDlqReplay(req, res, deps).catch(next);
  });
  app.get('/openapi.json', bearerAuthMiddleware(deps.config), (req, res, next) => {
    handleOpenApiJson(req, res, deps).catch(next);
  });
}

// ─── 解析路径辅助 ───────────────────────────────────────
export function resolveOpenApiPath(openApiYamlPath: string): string {
  return resolve(openApiYamlPath);
}
