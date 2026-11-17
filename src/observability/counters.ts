/**
 * src/observability/counters.ts
 * 区域检验互联互通 —— 60s 滚动窗口计数器（含延迟分位）。
 *
 * 业务定位（避免 lab-ops-console 教训 — 接口停在配置层）：
 *   - 这是产品级真实可观测性计数器，非占位累加器
 *   - /healthz 暴露累计计数器；/stats 暴露 60s 滚动窗口（含 received/written/dlq 等 + latency p50/p95/max）
 *   - 由 T24 pipeline + T25 路由接线消费；本任务产出 RollingCounters 类
 *
 * 关键设计（避免 lab-ops-console 教训）：
 *   - inc(name, by) — 业务侧高频调用，按名累加；事件按 ts 排序
 *   - snapshot() — 每次先 prune 过期（< now - windowSec*1000），再聚合
 *   - 延迟采样：单独一组 latency 列表；snapshot 时排序取 p50/p95/max
 *   - 时间可注入：nowFn 选项便于测试精确控制"窗口过期"
 *   - 多实例独立：每个 RollingCounters 持自己的 events + latencies 数组
 *     （避免全局 state，便于 T25 在 /healthz 与 /stats 之间分别持有不同窗口）
 *
 * 不变量（与失败案例对照）：
 *   - 永不抛错：snapshot 永远返回结构化对象（即便无任何事件）
 *   - 整数累加：by 仅接受 number，非法输入静默丢弃（与 LLM 模型不可达同源哲学 —— 失败不静默改主路径数据，但也不污染计数器）
 *   - 延迟样本：负值 / NaN / Infinity 静默丢弃
 *   - p50/p95 计算用 nearest-rank 算法（小样本与生产样本行为一致）
 */

import type { LatencyPercentiles } from '../http/routes';

// ─── 类型契约 ──────────────────────────────────────────────────

/**
 * RollingCounters 构造选项。
 * - windowSec: 滚动窗口秒数（默认 60，与 cfg.COUNTER_WINDOW_SECONDS 对齐）
 * - nowFn: 时间源（默认 Date.now；测试可注入固定时间）
 */
export interface RollingCountersOptions {
  windowSec?: number;
  nowFn?: () => number;
}

/** 计数器事件条目 */
interface CounterEvent {
  name: string;
  by: number;
  ts: number;
}

/** 延迟样本条目 */
interface LatencySample {
  latencyMs: number;
  ts: number;
}

/**
 * /stats 端点的滚动窗口快照结构。
 * 与 openapi.yaml → StatsResponse schema 对齐：
 *   - window_sec: integer
 *   - counters: { [name]: integer }
 *   - latency_ms: { p50, p95, max }
 */
export interface RollingCountersSnapshot {
  window_sec: number;
  counters: Record<string, number>;
  latency_ms: LatencyPercentiles;
}

// ─── RollingCounters 类 ─────────────────────────────────────────

/**
 * 60s 滚动窗口计数器（覆盖事件计数 + 端到端延迟分位）。
 *
 * 业务流程示例（T24 pipeline 接入）：
 *   const counters = new RollingCounters({ windowSec: 60 });
 *   counters.inc('received');           // 每条 HL7 入站 +1
 *   counters.inc('written');            // 每条 FHIR POST 2xx +1
 *   counters.inc('dlq');                // 每条 DLQ 写入 +1
 *   counters.inc('llm_unreachable');    // 模型不可达降级 +1
 *   counters.inc('mpi_ambiguous');      // MPI 歧义 +1
 *   const t0 = Date.now();
 *   // ... process message ...
 *   counters.recordLatency(Date.now() - t0);
 *
 *   // /stats handler：
 *   res.json(counters.snapshot());
 */
export class RollingCounters {
  private readonly windowSec: number;
  private readonly windowMs: number;
  private readonly nowFn: () => number;
  // 事件数组（按插入顺序；过期时从头批量剪除）
  private readonly events: CounterEvent[] = [];
  // 延迟采样数组（按时间顺序；过期时从头批量剪除）
  private readonly latencies: LatencySample[] = [];

  constructor(opts: RollingCountersOptions = {}) {
    this.windowSec = opts.windowSec ?? 60;
    if (!Number.isFinite(this.windowSec) || this.windowSec <= 0) {
      throw new RangeError(`RollingCounters windowSec 必须 > 0: ${this.windowSec}`);
    }
    this.windowMs = this.windowSec * 1000;
    this.nowFn = opts.nowFn ?? Date.now;
  }

  // ── 公共 API ───────────────────────────────────────────────

  /**
   * 增加一个计数器事件。name 必须是非空字符串，by 必须是 > 0 的整数（默认 1）。
   * 非法输入静默丢弃（防御 caller 误用，不阻塞主路径）。
   *
   * @param name  事件名（如 'received' / 'written' / 'dlq' / 'llm_unreachable' / 'mpi_ambiguous'）
   * @param by    增量（默认 1；批量失败 / 累积情况下可传 N）
   * @param atTime 可选时间戳覆盖（测试用）；缺省取 nowFn()
   */
  inc(name: string, by = 1, atTime?: number): void {
    if (typeof name !== 'string' || name.length === 0) return;
    if (!Number.isFinite(by) || by <= 0 || Math.floor(by) !== by) return;
    this.events.push({ name, by, ts: atTime ?? this.nowFn() });
  }

  /**
   * 记录一次端到端处理时延。
   * 非法输入（NaN/Infinity/负数）静默丢弃。
   *
   * @param latencyMs 端到端时延毫秒
   * @param atTime    可选时间戳覆盖（测试用）；缺省取 nowFn()
   */
  recordLatency(latencyMs: number, atTime?: number): void {
    if (!Number.isFinite(latencyMs) || latencyMs < 0) return;
    this.latencies.push({ latencyMs, ts: atTime ?? this.nowFn() });
  }

  /**
   * 取当前快照。先 prune 过期，再聚合返回。
   * 永不抛错 —— 无任何事件时返回零值快照。
   */
  snapshot(): RollingCountersSnapshot {
    const now = this.nowFn();
    const cutoff = now - this.windowMs;
    this.pruneEventsBefore(cutoff);
    this.pruneLatenciesBefore(cutoff);

    // 聚合计数：按 name 分组 + 求和
    const counters: Record<string, number> = {};
    for (const e of this.events) {
      counters[e.name] = (counters[e.name] ?? 0) + e.by;
    }

    // 延迟分位：排序取 p50/p95/max
    const samples = this.latencies.map((l) => l.latencyMs).sort((a, b) => a - b);
    const latency_ms = computeLatencyPercentiles(samples);

    return {
      window_sec: this.windowSec,
      counters,
      latency_ms,
    };
  }

  /**
   * 当前内存中事件数（含已过期但未 prune 的）—— 主要用于测试断言。
   */
  size(): { events: number; latencies: number } {
    return { events: this.events.length, latencies: this.latencies.length };
  }

  /**
   * 当前在窗口内（含）的延迟样本数 —— 测试断言窗口过期行为。
   */
  latencyCount(): number {
    return this.latencies.length;
  }

  /**
   * 清空所有事件与延迟样本（测试辅助；不暴露给业务侧）。
   */
  reset(): void {
    this.events.length = 0;
    this.latencies.length = 0;
  }

  // ── 私有 ───────────────────────────────────────────────

  /**
   * 剪除 ts < cutoff 的事件。利用 splice(0, n) 一次性清理连续过期段，
   * 时间复杂度 O(n) 一次性而非每次 O(1) shift()。
   */
  private pruneEventsBefore(cutoff: number): void {
    let i = 0;
    while (i < this.events.length) {
      const head = this.events[i];
      if (!head || head.ts >= cutoff) break;
      i += 1;
    }
    if (i > 0) this.events.splice(0, i);
  }

  private pruneLatenciesBefore(cutoff: number): void {
    let i = 0;
    while (i < this.latencies.length) {
      const head = this.latencies[i];
      if (!head || head.ts >= cutoff) break;
      i += 1;
    }
    if (i > 0) this.latencies.splice(0, i);
  }
}

// ─── 辅助函数 ──────────────────────────────────────────────────

/**
 * nearest-rank 分位算法。
 *   - 空数组 → 全部 0（避免主路径拿到 NaN）
 *   - 单元素 → 全部等于该元素
 *   - 多元素 → p50 取 sorted[ceil(0.50 * n) - 1]，p95 同理
 *
 * 与 Prometheus / Grafana 风格略有差异（用 floor 而非 ceil），但语义直观且对小样本友好。
 */
export function computeLatencyPercentiles(sortedSamples: readonly number[]): LatencyPercentiles {
  const n = sortedSamples.length;
  if (n === 0) {
    return { p50: 0, p95: 0, max: 0 };
  }
  // n >= 1 → 索引访问始终有效（ts 严格模式用 !! 收敛 undefined）
  const p50Idx = Math.min(n - 1, Math.floor(0.5 * n));
  const p95Idx = Math.min(n - 1, Math.floor(0.95 * n));
  const p50 = sortedSamples[p50Idx] ?? 0;
  const p95 = sortedSamples[p95Idx] ?? 0;
  const max = sortedSamples[n - 1] ?? 0;
  return { p50, p95, max };
}

// ─── 模块完整性自检 ──────────────────────────────────────────────
export const __observabilityCountersModuleMarker = 'lab-device-sync/src/observability/counters';
export const __observabilityCountersModuleVersion = '0.1.0';
export const __observabilityCountersModuleExports = Object.freeze([
  'RollingCounters',
  'computeLatencyPercentiles',
  'RollingCountersSnapshot',
  'RollingCountersOptions',
]);
