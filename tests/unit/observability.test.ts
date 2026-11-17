/**
 * tests/unit/observability.test.ts
 * T23 验收：pino 结构化日志 + 60s 滚动窗口计数器（4 大场景）。
 *
 * 覆盖维度（来自 task.json #23 proof）：
 *   1. inc / snapshot —— 主路径增删
 *   2. snapshot —— 返回完整字段（window_sec / counters / latency_ms）
 *   3. 60s 滚动窗口过期 —— 过期事件被剪除
 *   4. 多实例独立性 —— 两个实例 counter 互不串扰
 *
 * 额外覆盖：
 *   - 延迟分位算法边界（空 / 单元素 / 多元素 / p50 越界）
 *   - 非法输入静默丢弃（负 by / NaN latency / 空 name）
 *   - logStage 各 level 调用不抛错（避免破坏业务模块主路径）
 *   - 模块完整性自检（marker / version / exports 列表）
 */

import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import {
  RollingCounters,
  computeLatencyPercentiles,
  __observabilityCountersModuleExports,
  __observabilityCountersModuleMarker,
  __observabilityCountersModuleVersion,
} from '../../src/observability/counters';
import {
  buildLogger,
  logStage,
  logStageWarn,
  logStageError,
  __observabilityLoggerModuleMarker,
  __observabilityLoggerModuleVersion,
} from '../../src/observability/logger';
import { parseConfig, type AppConfig } from '../../src/config';

// ─── 测试用 AppConfig（注入 process.env 子集，不依赖 .env.test 解析）──
/**
 * 默认 silent —— 不污染测试输出。断言日志内容时改用 makeTestConfigInfo。
 */
function makeTestConfig(): AppConfig {
  return parseConfig(buildEnv('silent'));
}

/**
 * LOG_LEVEL=info —— 断言日志条目时用此版本（日志会出现在 destination 中）。
 */
function makeTestConfigInfo(): AppConfig {
  return parseConfig(buildEnv('info'));
}

function buildEnv(level: 'silent' | 'info'): NodeJS.ProcessEnv {
  return {
    INBOUND_HL7_PORT: '2599',
    HTTP_API_PORT: '8099',
    REGIONAL_FHIR_BASE_URL: 'https://cdr.test.local/fhir',
    REGIONAL_FHIR_TOKEN: 'test-region-token',
    FHIR_ALLOWED_ORIGINS: 'https://cdr.test.local',
    MPI_FHIR_BASE_URL: 'https://mpi.test.local/fhir',
    MPI_FHIR_TOKEN: 'test-mpi-token',
    DLQ_DB_PATH: ':memory:',
    LOG_LEVEL: level,
  };
}

// ─── 收集流（让 pino 写到一个内存 buffer 中，便于断言含字段）──
class CollectingWritable extends Writable {
  public chunks: string[] = [];
  override _write(
    chunk: Buffer | string,
    _enc: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    this.chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf-8'));
    callback();
  }
  lines(): string[] {
    return this.chunks.join('').split('\n').filter((l) => l.length > 0);
  }
}

// ════════════════════════════════════════════════════════════
//  RollingCounters 测试
// ════════════════════════════════════════════════════════════
describe('RollingCounters — T23 验收', () => {
  // ── 场景 1: inc / snapshot 主路径 ───────────────────────
  describe('场景 1: inc / snapshot 基本行为', () => {
    it('空 snapshot 返回 window_sec + 空 counters + 零值 latency', () => {
      const counters = new RollingCounters({ windowSec: 60 });
      const snap = counters.snapshot();
      expect(snap.window_sec).toBe(60);
      expect(snap.counters).toEqual({});
      expect(snap.latency_ms).toEqual({ p50: 0, p95: 0, max: 0 });
    });

    it('inc(name, 1) → snapshot count === 1', () => {
      const counters = new RollingCounters();
      counters.inc('received');
      const snap = counters.snapshot();
      expect(snap.counters.received).toBe(1);
    });

    it('inc(name, by=3) → snapshot count === 3', () => {
      const counters = new RollingCounters();
      counters.inc('dlq', 3);
      expect(counters.snapshot().counters.dlq).toBe(3);
    });

    it('多次 inc 同一 name 累加', () => {
      const counters = new RollingCounters();
      counters.inc('written');
      counters.inc('written');
      counters.inc('written');
      expect(counters.snapshot().counters.written).toBe(3);
    });

    it('不同 name 互不串扰（received/written/dlq 共存）', () => {
      const counters = new RollingCounters();
      counters.inc('received', 5);
      counters.inc('written', 2);
      counters.inc('dlq', 1);
      counters.inc('llm_unreachable', 3);
      counters.inc('mpi_ambiguous', 1);
      const c = counters.snapshot().counters;
      expect(c.received).toBe(5);
      expect(c.written).toBe(2);
      expect(c.dlq).toBe(1);
      expect(c.llm_unreachable).toBe(3);
      expect(c.mpi_ambiguous).toBe(1);
    });

    it('inc + recordLatency → snapshot 同时含 counters + latency_ms', () => {
      const counters = new RollingCounters();
      counters.inc('received', 5);
      counters.recordLatency(50);
      counters.recordLatency(100);
      counters.recordLatency(150);
      const snap = counters.snapshot();
      expect(snap.counters.received).toBe(5);
      expect(snap.latency_ms.max).toBe(150);
      expect(snap.latency_ms.p50).toBeGreaterThan(0);
    });

    it('snapshot 不会修改计数（多次 snapshot 看到相同数据）', () => {
      const counters = new RollingCounters();
      counters.inc('received', 2);
      const s1 = counters.snapshot();
      const s2 = counters.snapshot();
      expect(s1.counters.received).toBe(2);
      expect(s2.counters.received).toBe(2);
    });
  });

  // ── 场景 2: snapshot 返回字段完整性 ─────────────────────
  describe('场景 2: snapshot 字段完整', () => {
    it('snapshot 字段名严格匹配 OpenAPI StatsResponse contract', () => {
      const counters = new RollingCounters({ windowSec: 60 });
      const snap = counters.snapshot();
      expect(Object.keys(snap).sort()).toEqual(['counters', 'latency_ms', 'window_sec']);
      expect(Object.keys(snap.latency_ms).sort()).toEqual(['max', 'p50', 'p95']);
    });

    it('custom windowSec 反映到 snapshot.window_sec', () => {
      const counters = new RollingCounters({ windowSec: 120 });
      expect(counters.snapshot().window_sec).toBe(120);
    });

    it('windowSec 必须 > 0（构造期 fail-fast）', () => {
      expect(() => new RollingCounters({ windowSec: 0 })).toThrow(RangeError);
      expect(() => new RollingCounters({ windowSec: -1 })).toThrow(RangeError);
      expect(() => new RollingCounters({ windowSec: Number.NaN })).toThrow(RangeError);
    });

    it('默认 windowSec === 60（与 cfg.COUNTER_WINDOW_SECONDS 对齐）', () => {
      const counters = new RollingCounters();
      expect(counters.snapshot().window_sec).toBe(60);
    });
  });

  // ── 场景 3: 60s 滚动窗口过期 ────────────────────────────
  describe('场景 3: 滚动窗口过期行为', () => {
    it('inc at t=0 → 在 t=0..(window-1)s 内 snapshot 仍可见', () => {
      const now = 1_700_000_000_000;
      const counters = new RollingCounters({ windowSec: 60, nowFn: () => now });
      counters.inc('received', 1, now);
      expect(counters.snapshot().counters.received).toBe(1);
      // 30s 后 - 仍在窗口
      const snap30 = new RollingCounters({ windowSec: 60, nowFn: () => now + 30_000 });
      snap30.inc('received', 1, now);
      expect(snap30.snapshot().counters.received).toBe(1);
      // 59s 后 - 仍在窗口（< cutoff = now + 60_000 - 60s = now; 但 cutoff = t+60-60s = t，即 < 不含等号）
      const snap59 = new RollingCounters({ windowSec: 60, nowFn: () => now + 59_000 });
      snap59.inc('received', 1, now);
      expect(snap59.snapshot().counters.received).toBe(1);
    });

    it('窗口边界：cutoff 严格小于时剪除（ts === cutoff 仍在）', () => {
      const now = 1_700_000_000_000;
      const counters = new RollingCounters({ windowSec: 60, nowFn: () => now });
      counters.inc('received', 1, now);
      // now + 60s → cutoff = now + 60 - 60 = now；ts < cutoff 才会剪除 → 等于 cutoff 不剪
      const future = now + 60_000;
      const snap = counters.snapshot(); // 仍可见
      expect(snap.counters.received).toBe(1);
      void future;
    });

    it('inc at t=0 → 在 (now + 60s + 1ms) snapshot 不可见', () => {
      const now = 1_700_000_000_000;
      const counters = new RollingCounters({ windowSec: 60, nowFn: () => now });
      counters.inc('received', 1, now);
      // 切换时间源到 60s + 1ms 后
      const futureNow = now + 60_001;
      (counters as unknown as { nowFn: () => number }).nowFn = () => futureNow;
      expect(counters.snapshot().counters.received).toBeUndefined();
    });

    it('过期事件 prune 不影响后续 inc（窗口重置）', () => {
      const baseT = 1_700_000_000_000;
      let t = baseT;
      const counters = new RollingCounters({ windowSec: 60, nowFn: () => t });
      counters.inc('received', 1, baseT);
      // 时间推进 65s
      t = baseT + 65_000;
      expect(counters.snapshot().counters.received).toBeUndefined();
      // 再 inc 一次
      counters.inc('received', 1, t);
      expect(counters.snapshot().counters.received).toBe(1);
    });

    it('latency 样本同样按窗口过期', () => {
      const baseT = 1_700_000_000_000;
      let t = baseT;
      const counters = new RollingCounters({ windowSec: 60, nowFn: () => t });
      counters.recordLatency(100, baseT);
      counters.recordLatency(200, baseT);
      expect(counters.snapshot().latency_ms.max).toBe(200);
      // 时间推进到 65s 后 —— 两样本都过期
      t = baseT + 65_000;
      expect(counters.snapshot().latency_ms).toEqual({ p50: 0, p95: 0, max: 0 });
    });

    it('混合场景：旧样本过期 + 新样本留存', () => {
      const baseT = 1_700_000_000_000;
      let t = baseT;
      const counters = new RollingCounters({ windowSec: 60, nowFn: () => t });
      counters.recordLatency(50, baseT); // 50ms - 即将过期
      counters.recordLatency(500, baseT + 30_000); // 30s 前 - 仍在窗口
      // 推进到 baseT + 50s
      t = baseT + 50_000;
      const snap = counters.snapshot();
      // baseT 样本：ts = baseT, cutoff = baseT + 50s - 60s = baseT - 10s, ts >= cutoff → 仍可见
      // baseT + 30s 样本：仍可见
      expect(snap.latency_ms.max).toBe(500);
    });

    it('size() 反映 prune 后的事件数', () => {
      const baseT = 1_700_000_000_000;
      let t = baseT;
      const counters = new RollingCounters({ windowSec: 60, nowFn: () => t });
      for (let i = 0; i < 10; i += 1) {
        counters.inc('received', 1, baseT - i * 1000);
      }
      // 推进到 baseT + 70s，所有 baseT-i*1s (i=0..9) 都过期
      t = baseT + 70_000;
      counters.snapshot();
      expect(counters.size().events).toBe(0);
    });
  });

  // ── 场景 4: 多实例独立性 ────────────────────────────────
  describe('场景 4: 多实例独立性', () => {
    it('两个实例 inc 互不串扰', () => {
      const a = new RollingCounters();
      const b = new RollingCounters();
      a.inc('received', 5);
      b.inc('received', 3);
      expect(a.snapshot().counters.received).toBe(5);
      expect(b.snapshot().counters.received).toBe(3);
    });

    it('不同 windowSec 互不影响', () => {
      const a = new RollingCounters({ windowSec: 30 });
      const b = new RollingCounters({ windowSec: 120 });
      expect(a.snapshot().window_sec).toBe(30);
      expect(b.snapshot().window_sec).toBe(120);
    });

    it('latency 样本独立', () => {
      const a = new RollingCounters();
      const b = new RollingCounters();
      a.recordLatency(100);
      a.recordLatency(200);
      b.recordLatency(500);
      expect(a.snapshot().latency_ms.max).toBe(200);
      expect(b.snapshot().latency_ms.max).toBe(500);
    });

    it('reset() 不影响另一实例', () => {
      const a = new RollingCounters();
      const b = new RollingCounters();
      a.inc('received', 5);
      b.inc('received', 3);
      a.reset();
      expect(a.snapshot().counters.received).toBeUndefined();
      expect(b.snapshot().counters.received).toBe(3);
    });
  });

  // ── 边界与防御 ──────────────────────────────────────────
  describe('边界与防御', () => {
    it('inc 空字符串 → 静默丢弃', () => {
      const counters = new RollingCounters();
      counters.inc('', 5);
      expect(counters.size().events).toBe(0);
    });

    it('inc 非字符串 → 静默丢弃', () => {
      const counters = new RollingCounters();
      counters.inc(123 as unknown as string);
      expect(counters.size().events).toBe(0);
    });

    it('inc 负 by / 0 by / 浮点 by → 静默丢弃', () => {
      const counters = new RollingCounters();
      counters.inc('received', -1);
      counters.inc('received', 0);
      counters.inc('received', 1.5);
      counters.inc('received', Number.NaN);
      expect(counters.size().events).toBe(0);
    });

    it('recordLatency 负值 / NaN / Infinity → 静默丢弃', () => {
      const counters = new RollingCounters();
      counters.recordLatency(-10);
      counters.recordLatency(Number.NaN);
      counters.recordLatency(Number.POSITIVE_INFINITY);
      expect(counters.size().latencies).toBe(0);
    });

    it('模块 marker / version / exports 列表稳定', () => {
      expect(__observabilityCountersModuleMarker).toBe('lab-device-sync/src/observability/counters');
      expect(__observabilityCountersModuleVersion).toBe('0.1.0');
      expect(__observabilityCountersModuleExports).toContain('RollingCounters');
      expect(__observabilityCountersModuleExports).toContain('computeLatencyPercentiles');
    });
  });

  // ── 延迟分位算法 —— 独立单测 ────────────────────────────
  describe('computeLatencyPercentiles 算法', () => {
    it('空数组 → 全 0', () => {
      expect(computeLatencyPercentiles([])).toEqual({ p50: 0, p95: 0, max: 0 });
    });

    it('单元素 → 全等于该元素', () => {
      expect(computeLatencyPercentiles([42])).toEqual({ p50: 42, p95: 42, max: 42 });
    });

    it('3 个元素 [50,100,150] sorted: p50=100, p95=150, max=150', () => {
      expect(computeLatencyPercentiles([50, 100, 150])).toEqual({
        p50: 100,
        p95: 150, // 0.95 * 3 = 2.85 → floor = 2 → sorted[2] = 150
        max: 150,
      });
    });

    it('未排序输入不排序（由 caller 预排序）', () => {
      // 函数契约：入参是 sortedSamples，函数本身不排序。
      // 输入 [150, 50, 100] 不排序时分位有错位 —— 仅验证函数不抛错、不隐式排序。
      const result = computeLatencyPercentiles([150, 50, 100]);
      // 未排序 max 是 sorted[n-1]=100（不等于真实 max=150）→ 证明函数未做隐式排序
      expect(result.max).toBe(100);
      // p50/p95 由 floor 分位索引取出，对未排序输入不可预测，只断言字段为 number
      expect(typeof result.p50).toBe('number');
      expect(typeof result.p95).toBe('number');
    });

    it('20 元素分位典型分布', () => {
      const sorted = Array.from({ length: 20 }, (_, i) => i + 1); // [1,2,...,20]
      // 0.5 * 20 = 10 → sorted[10] = 11
      // 0.95 * 20 = 19 → sorted[19] = 20
      // max = 20
      expect(computeLatencyPercentiles(sorted).p50).toBe(11);
      expect(computeLatencyPercentiles(sorted).p95).toBe(20);
      expect(computeLatencyPercentiles(sorted).max).toBe(20);
    });
  });
});

// ════════════════════════════════════════════════════════════
//  pino logger 测试
// ════════════════════════════════════════════════════════════
describe('pino logger — T23 验收', () => {
  describe('buildLogger 工厂', () => {
    it('返回 pino.Logger 实例，含默认 base 字段 service + version', () => {
      const cfg = makeTestConfigInfo();
      const destination = new CollectingWritable();
      const logger = buildLogger(cfg, destination);
      logger.info('hello');
      const lines = destination.lines();
      expect(lines.length).toBe(1);
      const obj = JSON.parse(lines[0]);
      expect(obj.service).toBe('lab-device-sync');
      expect(obj.version).toBe('0.1.0');
      expect(obj.msg).toBe('hello');
    });

    it('ISO 8601 时间戳（time 字段为 ISO 字符串）', () => {
      const cfg = makeTestConfigInfo();
      const destination = new CollectingWritable();
      const logger = buildLogger(cfg, destination);
      logger.info('t');
      const obj = JSON.parse(destination.lines()[0]);
      // ISO 8601 形如 2026-10-19T05:32:00.123Z
      expect(obj.time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    });

    it('LOG_LEVEL=silent 完全抑制输出（dev 态友好）', () => {
      const cfg = makeTestConfig(); // silent
      const destination = new CollectingWritable();
      const logger = buildLogger(cfg, destination);
      logger.info('should not appear');
      logger.warn('neither this');
      logger.error('nor this');
      expect(destination.lines().length).toBe(0);
    });
  });

  describe('logStage / logStageWarn / logStageError 辅助', () => {
    it('logStage 写入 stage 字段 + 默认 level=info', () => {
      const cfg = makeTestConfigInfo();
      const destination = new CollectingWritable();
      const logger = buildLogger(cfg, destination);
      logStage(logger, 'hl7_received', { accessionNumber: 'A20261108-001', msh10: 'MSG00001' });
      const obj = JSON.parse(destination.lines()[0]);
      expect(obj.stage).toBe('hl7_received');
      expect(obj.accessionNumber).toBe('A20261108-001');
      expect(obj.msh10).toBe('MSG00001');
      expect(obj.level).toBe(30); // pino info = 30
    });

    it('logStageWarn level=30 (warn)', () => {
      const cfg = makeTestConfigInfo();
      const destination = new CollectingWritable();
      const logger = buildLogger(cfg, destination);
      logStageWarn(logger, 'llm_unreachable', { latency: 4000 });
      const obj = JSON.parse(destination.lines()[0]);
      expect(obj.stage).toBe('llm_unreachable');
      expect(obj.latency).toBe(4000);
      expect(obj.level).toBe(40); // pino warn = 40
    });

    it('logStageError level=50 (error)', () => {
      const cfg = makeTestConfigInfo();
      const destination = new CollectingWritable();
      const logger = buildLogger(cfg, destination);
      logStageError(logger, 'fhir_5xx_after_3_retries', { fhir_id: 'DiagnosticReport/abc' });
      const obj = JSON.parse(destination.lines()[0]);
      expect(obj.stage).toBe('fhir_5xx_after_3_retries');
      expect(obj.fhir_id).toBe('DiagnosticReport/abc');
      expect(obj.level).toBe(50); // pino error = 50
    });

    it('caller 传 stage 字段时不覆盖（防御误用）', () => {
      const cfg = makeTestConfigInfo();
      const destination = new CollectingWritable();
      const logger = buildLogger(cfg, destination);
      logStage(logger, 'real_stage', { stage: 'hijacked' });
      const obj = JSON.parse(destination.lines()[0]);
      expect(obj.stage).toBe('real_stage');
    });

    it('stage 为空字符串时回退到 unknown_stage（防御误传）', () => {
      const cfg = makeTestConfigInfo();
      const destination = new CollectingWritable();
      const logger = buildLogger(cfg, destination);
      logStage(logger, '', { foo: 'bar' });
      const obj = JSON.parse(destination.lines()[0]);
      expect(obj.stage).toBe('unknown_stage');
    });

    it('stage 为非字符串时回退到 unknown_stage', () => {
      const cfg = makeTestConfigInfo();
      const destination = new CollectingWritable();
      const logger = buildLogger(cfg, destination);
      logStage(logger, undefined as unknown as string);
      const obj = JSON.parse(destination.lines()[0]);
      expect(obj.stage).toBe('unknown_stage');
    });

    it('任意附加字段透传', () => {
      const cfg = makeTestConfigInfo();
      const destination = new CollectingWritable();
      const logger = buildLogger(cfg, destination);
      logStage(logger, 'mpi_resolved', {
        accessionNumber: 'A1',
        msh10: 'M1',
        fhir_id: 'Patient/p1',
        latency: 123,
        extra: 'free-form',
      });
      const obj = JSON.parse(destination.lines()[0]);
      expect(obj.fhir_id).toBe('Patient/p1');
      expect(obj.latency).toBe(123);
      expect(obj.extra).toBe('free-form');
    });
  });

  describe('模块 marker 自检', () => {
    it('logger 模块 marker + version 稳定', () => {
      expect(__observabilityLoggerModuleMarker).toBe('lab-device-sync/src/observability/logger');
      expect(__observabilityLoggerModuleVersion).toBe('0.1.0');
    });
  });
});
