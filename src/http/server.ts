/**
 * src/http/server.ts
 * Express HTTP API 应用骨架 —— 承载 5 个路由 + JSON 错误 + pino-http 结构化日志。
 *
 * T2 阶段：
 *   - 创建 Express app，挂载 pino-http 与 JSON body 解析
 *   - 注册 5 个路由（business logic 后续 task 接入）
 *   - 暴露 listen(port) 函数（systemd / Docker 守护）
 *   - 全局错误处理：任何 next(err) → 500 ErrorResponse JSON
 *
 * 关键不变量：
 *   - 凭据一律从环境变量读（不在请求体/query 中接受）
 *   - 全应用异常路径收口（不再泄漏堆栈给客户端）
 */

import express, { type Express, type Request, type Response, type NextFunction } from 'express';
import pinoHttp from 'pino-http';
import pino from 'pino';
import type { AppConfig } from '../config';
import {
  registerRoutes,
  sendError,
  type RouteDeps,
  type CountersSnapshot,
  type LatencyPercentiles,
  type DlqEntryRow,
  type ReplayResult,
} from './routes';
import { RollingCounters } from '../observability/counters';

// ─── 默认 logger ────────────────────────────────────────
export function buildLogger(cfg: AppConfig) {
  return pino({
    level: cfg.LOG_LEVEL,
    base: {
      service: 'lab-device-sync',
      version: cfg.SERVICE_VERSION,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  });
}

// ─── 默认 deps（含 stub 计数器 / DLQ 占位）────────────
/**
 * 业务 stub 函数 ——
 * T2 阶段返回占位值；T23 / T25 接入真实 counters 与 DlqStore 后被替换。
 * 这保证 T2 的 supertest 路由契约测试可独立通过，不被业务模块阻塞。
 *
 * T25 升级：默认 wiring 使用真实 RollingCounters（进程级单例 + 可被外部 deps 覆盖）。
 * - getCounters() 从 RollingCounters.snapshot() 取累计视图（聚合所有 60s 窗口事件）
 * - getRollingStats() 直接返回 snapshot() 的 60s 滚动视图
 * - listDlq/replayDlq 仍为 stub（具体 DlqStore 实例需由调用方注入）
 */
export function defaultRouteDeps(cfg: AppConfig, openApiPath: string): RouteDeps {
  const startedAt = new Date().toISOString();
  const rollingCounters = new RollingCounters({ windowSec: cfg.COUNTER_WINDOW_SECONDS });

  // 累计计数器视图（不是 60s 滚动；聚合所有事件，便于 /healthz 一次性看总数）
  const getCountersSnapshot = (): CountersSnapshot => {
    const snap = rollingCounters.snapshot();
    return {
      received: snap.counters['received'] ?? 0,
      written: snap.counters['written'] ?? 0,
      dlq: snap.counters['dlq'] ?? 0,
      llm_unreachable: snap.counters['llm_unreachable'] ?? 0,
      mpi_ambiguous: snap.counters['mpi_ambiguous'] ?? 0,
    };
  };

  return {
    config: cfg,
    startedAt,
    getCounters: getCountersSnapshot,
    getRollingStats: () => {
      const snap = rollingCounters.snapshot();
      return {
        window_sec: snap.window_sec,
        counters: snap.counters,
        latency_ms: snap.latency_ms,
      };
    },
    listDlq: async (_from?: string, _to?: string, _limit?: number): Promise<DlqEntryRow[]> => {
      // 默认 stub：调用方未注入 DlqStore 时返回空。T21+ 路径由调用方注入真实 DlqStore。
      return [];
    },
    replayDlq: async (accession: string): Promise<ReplayResult> => {
      // 默认 stub：调用方未注入 DlqStore 时返回 not_found。T22+ 路径由调用方注入 boundReplay。
      return { accession, written: false, error: 'not_found', replayed_at: new Date().toISOString() };
    },
    openApiPath,
  };
}

// ─── 应用工厂 ───────────────────────────────────────────
export interface BuildAppOptions {
  cfg: AppConfig;
  logger?: pino.Logger;
  openApiPath: string;
  /** 注入业务依赖；缺省用 defaultRouteDeps */
  deps?: Partial<RouteDeps>;
}

export function buildApp(opts: BuildAppOptions): { app: Express; deps: RouteDeps } {
  const cfg = opts.cfg;
  const logger = opts.logger ?? buildLogger(cfg);
  const baseDeps = defaultRouteDeps(cfg, opts.openApiPath);
  const deps: RouteDeps = {
    ...baseDeps,
    ...opts.deps,
    config: cfg, // config 字段不可被 override 替换
  } as RouteDeps;

  const app: Express = express();

  // 日志中间件
  app.use(
    pinoHttp({
      logger,
      customLogLevel: (_req, res, err) => {
        if (err || res.statusCode >= 500) return 'error';
        if (res.statusCode >= 400) return 'warn';
        return 'info';
      },
      customProps: (req) => ({
        stage: 'http_in',
        path: req.url,
        method: req.method,
      }),
    })
  );

  // JSON body 解析
  app.use(express.json({ limit: '256kb' }));

  // 路由挂载（5 个 paths）
  registerRoutes(app, deps);

  // 404（兜底）
  app.use((req: Request, res: Response) => {
    sendError(res, 404, 'NOT_FOUND', `路径 ${req.method} ${req.path} 不存在`);
  });

  // 全局错误处理
  app.use((err: unknown, req: Request, res: Response, _next: NextFunction) => {
    logger.error({ err, path: req.path }, 'HTTP request failed');
    if (res.headersSent) {
      // 已写过头部，交给 express 默认处理
      return;
    }
    sendError(res, 500, 'INTERNAL', err instanceof Error ? err.message : 'unknown error');
  });

  return { app, deps };
}

// ─── 服务启动 ───────────────────────────────────────────
export interface ListenOptions extends BuildAppOptions {
  host?: string;
}

export function listen(opts: ListenOptions) {
  const { app } = buildApp(opts);
  const host = opts.host ?? '0.0.0.0';
  const port = opts.cfg.HTTP_API_PORT;

  const server = app.listen(port, host, () => {
    opts.logger?.info(
      { stage: 'http_listen', host, port, version: opts.cfg.SERVICE_VERSION },
      `HTTP API listening on http://${host}:${port}`
    );
  });

  // 优雅关闭
  const shutdown = (signal: string) => {
    opts.logger?.info({ stage: 'http_shutdown', signal }, 'shutting down HTTP API');
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));

  return server;
}

// ─── 业务累计算法（供未来 T23 替换）──占位导出 ────────
/**
 * 进程级累计计数器 —— 当前模块内最简单的实现，
 * 后续 T23 由 RollingCounters 类替换。此处导出供其他模块 unit test 使用。
 */
export const __cumulativeStore = (() => {
  let s: CountersSnapshot = {
    received: 0,
    written: 0,
    dlq: 0,
    llm_unreachable: 0,
    mpi_ambiguous: 0,
  };
  return {
    inc(name: keyof CountersSnapshot, by = 1): void {
      s[name] = (s[name] ?? 0) + by;
    },
    snapshot(): CountersSnapshot {
      return { ...s };
    },
    reset(): void {
      s = { received: 0, written: 0, dlq: 0, llm_unreachable: 0, mpi_ambiguous: 0 };
    },
  };
})();
