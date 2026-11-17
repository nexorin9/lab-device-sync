/**
 * tests/unit/dlq-replay.test.ts
 * DLQ Store · replay() 重放端点 —— T22 信息科值班一键重放入口
 *
 * 测试目标:
 *   1. 单条 replay:写 DLQ → replay → pipeline 被调一次 + 拿到 raw + ctx
 *   2. pipeline 返回 written=true + fhir_id → result 透传 + reason 兜底
 *   3. pipeline 返回 written=false + error → result 透传 error
 *   4. pipeline 抛错 → 捕获并翻译为 {written:false, error:msg}
 *   5. accession 不存在 → {written:false, error:'not_found'}
 *   6. rawReader 抛错(ENOENT 等)→ {written:false, error:'failed_to_read_raw_hl7:...'}
 *   7. rawReader 返回非 Buffer → {written:false, error:'invalid_raw_hl7:...'}
 *   8. pipeline 返回非法对象 → {written:false, error:'invalid_pipeline_result:...'}
 *   9. replayed_at 是合法 ISO 8601(由 now() 注入固定时间)
 *   10. 跨月 replay:getByAccession 跨月份命中正确分区表
 *   11. 工厂 replayDlqEntry(store, pipeline) 绑定签名(给 T25 路由层使用)
 *
 * 与 T21 dlq-store 的契约:
 *   - 复用 buildEntry() + :memory: SQLite + DlqStore 工厂
 *   - 不依赖真实文件系统(rawReader 注入 in-memory 模拟)
 */

import { describe, it, expect, beforeEach } from 'vitest';
import Database from 'better-sqlite3';
import {
  DlqStore,
  ReplayPipeline,
  ReplayResult,
  ReplayContext,
  replayDlqEntry,
  __dlqStoreModuleMarker,
  __dlqStoreModuleVersion,
  __dlqStoreModuleExports,
} from '../../src/dlq/store';

// ─── 测试夹具 ──────────────────────────────────────────────
function buildEntry(overrides: Partial<{
  accession: string;
  msh10: string;
  received_at: string;
  raw_hl7_path: string;
  last_error: string;
  attempts: number;
  payload_json: string | null;
  reason: string;
}> = {}) {
  const accession = overrides.accession ?? 'A20261108-001';
  return {
    accession,
    msh10: overrides.msh10 ?? 'MSG00001',
    received_at: overrides.received_at ?? '2026-11-08T10:15:00Z',
    raw_hl7_path:
      overrides.raw_hl7_path ?? `/var/spool/lab-device-sync/raw/${accession}.hl7`,
    last_error: overrides.last_error ?? 'fhir_unavailable_after_3_retries',
    attempts: overrides.attempts ?? 0,
    payload_json: overrides.payload_json ?? null,
    reason: overrides.reason ?? 'fhir_unavailable',
  };
}

/**
 * 构造一个"按 path 查 Buffer"的 in-memory rawReader。
 * 用 Map 模拟文件系统,path → Buffer 一一对应。
 */
function buildMemoryRawReader(
  files: Record<string, Buffer | string>
): (path: string) => Buffer {
  return (path: string): Buffer => {
    const v = files[path];
    if (v === undefined) {
      const err = new Error(`ENOENT: no such file or directory, open '${path}'`);
      (err as Error & { code?: string }).code = 'ENOENT';
      throw err;
    }
    return Buffer.isBuffer(v) ? v : Buffer.from(v, 'utf8');
  };
}

/**
 * 记录 pipeline 每次调用入参,便于断言调用次数与参数。
 */
function buildSpyPipeline(
  impl?: (raw: Buffer, ctx: ReplayContext) => Promise<ReplayResult>
): {
  pipeline: ReplayPipeline;
  calls: Array<{ raw: Buffer; ctx: ReplayContext }>;
} {
  const calls: Array<{ raw: Buffer; ctx: ReplayContext }> = [];
  const pipeline: ReplayPipeline = async (raw, ctx) => {
    calls.push({ raw, ctx });
    if (impl) {
      return impl(raw, ctx);
    }
    return {
      accession: ctx.accession,
      written: true,
      fhir_id: 'DiagnosticReport/replay-success',
      replayed_at: '2099-01-01T00:00:00Z',
    };
  };
  return { pipeline, calls };
}

// ─── 1. 模块契约与 marker(T22 增量)─────────────────────
describe('DlqStore · replay 模块契约', () => {
  it('marker 守门:__dlqStoreModuleMarker 是固定字符串', () => {
    expect(__dlqStoreModuleMarker).toBe('lab-device-sync/src/dlq/store');
  });

  it('版本号含 T22 增量', () => {
    expect(typeof __dlqStoreModuleVersion).toBe('string');
    // T22 应至少是 0.2.0(原 0.1.0 + T22 增量)
    expect(__dlqStoreModuleVersion).not.toBe('0.1.0');
  });

  it('exports 列表新增 ReplayContext / ReplayPipeline / ReplayResult / replayDlqEntry', () => {
    expect(__dlqStoreModuleExports).toContain('ReplayContext');
    expect(__dlqStoreModuleExports).toContain('ReplayPipeline');
    expect(__dlqStoreModuleExports).toContain('ReplayResult');
    expect(__dlqStoreModuleExports).toContain('replayDlqEntry');
  });
});

// ─── 2. 单条 replay happy path ─────────────────────────────
describe('DlqStore · replay 单条重放', () => {
  let db: Database.Database;
  let store: DlqStore;

  beforeEach(() => {
    db = new Database(':memory:');
    store = new DlqStore(db, new Date(2026, 10, 8, 10, 15, 0));
    store.init();
  });

  it('happy path:写 DLQ → replay → pipeline 被调用一次,拿到 raw Buffer + ctx', async () => {
    const rawBytes = Buffer.from('MSH|^~\\&|LIS|HOSP|REGION|REGION_HOSP|20261108101500||ORU^R01|MSG00001|P|2.5|||AL|NE||UNICODE\rPID|||MRN001||张^三||19850315|M\rOBR|1||A20261108-001|||20261108103000\r', 'utf8');
    const rawReader = buildMemoryRawReader({
      '/var/spool/lab-device-sync/raw/A20261108-001.hl7': rawBytes,
    });
    const { pipeline, calls } = buildSpyPipeline();

    store.write(buildEntry({ accession: 'A20261108-001' }));

    const result = await store.replay('A20261108-001', pipeline, { rawReader });

    expect(calls.length).toBe(1);
    expect(calls[0].raw.equals(rawBytes)).toBe(true);
    expect(calls[0].ctx.accession).toBe('A20261108-001');
    expect(calls[0].ctx.msh10).toBe('MSG00001');
    expect(calls[0].ctx.receivedAt).toBe('2026-11-08T10:15:00Z');
    expect(calls[0].ctx.lastError).toBe('fhir_unavailable_after_3_retries');
    expect(calls[0].ctx.reason).toBe('fhir_unavailable');

    expect(result.accession).toBe('A20261108-001');
    expect(result.written).toBe(true);
    expect(result.fhir_id).toBe('DiagnosticReport/replay-success');
    expect(result.reason).toBe('fhir_unavailable');
    expect(result.error).toBeUndefined();
    expect(typeof result.replayed_at).toBe('string');
    expect(Number.isNaN(new Date(result.replayed_at).getTime())).toBe(false);
  });

  it('pipeline 返回 written=false + error:透传', async () => {
    const rawReader = buildMemoryRawReader({
      '/var/spool/lab-device-sync/raw/A20261108-002.hl7': Buffer.from('raw'),
    });
    const pipeline: ReplayPipeline = async () => ({
      accession: 'A20261108-002',
      written: false,
      error: 'fhir_still_unavailable',
      replayed_at: '2099-01-01T00:00:00Z',
    });

    store.write(buildEntry({ accession: 'A20261108-002', last_error: 'retry_exhausted', reason: 'fhir_unavailable' }));

    const result = await store.replay('A20261108-002', pipeline, { rawReader });
    expect(result.written).toBe(false);
    expect(result.error).toBe('fhir_still_unavailable');
    expect(result.reason).toBe('fhir_unavailable'); // 兜底保留 DLQ 原始 reason
  });

  it('pipeline 抛 Error:DlqStore 捕获并翻译,绝不传播到调用方', async () => {
    const rawReader = buildMemoryRawReader({
      '/var/spool/lab-device-sync/raw/A20261108-003.hl7': Buffer.from('raw'),
    });
    const pipeline: ReplayPipeline = async () => {
      throw new Error('fhir_post_500_after_retry');
    };

    store.write(buildEntry({ accession: 'A20261108-003' }));

    const result = await store.replay('A20261108-003', pipeline, { rawReader });
    expect(result.written).toBe(false);
    expect(result.error).toBe('fhir_post_500_after_retry');
    expect(result.accession).toBe('A20261108-003');
  });

  it('pipeline 抛非 Error(字符串):翻译为字符串原值', async () => {
    const rawReader = buildMemoryRawReader({
      '/var/spool/lab-device-sync/raw/A20261108-004.hl7': Buffer.from('raw'),
    });
    const pipeline: ReplayPipeline = async () => {
      // eslint-disable-next-line @typescript-eslint/no-throw-literal
      throw 'pipeline_oom_killed';
    };

    store.write(buildEntry({ accession: 'A20261108-004' }));

    const result = await store.replay('A20261108-004', pipeline, { rawReader });
    expect(result.written).toBe(false);
    expect(result.error).toBe('pipeline_oom_killed');
  });
});

// ─── 3. 边界:accession / rawReader / pipeline 返回值 ──────
describe('DlqStore · replay 边界与降级', () => {
  let db: Database.Database;
  let store: DlqStore;

  beforeEach(() => {
    db = new Database(':memory:');
    store = new DlqStore(db, new Date(2026, 10, 8, 10, 15, 0));
    store.init();
  });

  it('accession 在 DLQ 中不存在 → not_found', async () => {
    const rawReader = buildMemoryRawReader({});
    const { pipeline, calls } = buildSpyPipeline();

    const result = await store.replay('A_NOT_EXISTS', pipeline, { rawReader });
    expect(result.written).toBe(false);
    expect(result.error).toBe('not_found');
    expect(result.accession).toBe('A_NOT_EXISTS');
    expect(calls.length).toBe(0); // pipeline 不被调用
  });

  it('accession 为空字符串 → not_found', async () => {
    const { pipeline, calls } = buildSpyPipeline();
    const result = await store.replay('', pipeline, {
      rawReader: buildMemoryRawReader({}),
    });
    expect(result.written).toBe(false);
    expect(result.error).toBe('not_found');
    expect(result.accession).toBe('');
    expect(calls.length).toBe(0);
  });

  it('rawReader 抛错(模拟 ENOENT)→ failed_to_read_raw_hl7', async () => {
    const rawReader = buildMemoryRawReader({}); // path 不命中
    const { pipeline, calls } = buildSpyPipeline();

    store.write(buildEntry({ accession: 'A20261108-005' }));
    const result = await store.replay('A20261108-005', pipeline, { rawReader });
    expect(result.written).toBe(false);
    expect(result.error).toMatch(/^failed_to_read_raw_hl7:/);
    expect(result.error).toContain('ENOENT');
    expect(result.reason).toBe('fhir_unavailable'); // 保留原始 reason
    expect(calls.length).toBe(0);
  });

  it('rawReader 返回 string(非 Buffer)→ invalid_raw_hl7', async () => {
    // 故意返回 string 绕过 Buffer.isBuffer 校验
    const badReader = (_path: string): Buffer => 'not-a-buffer' as unknown as Buffer;
    const { pipeline, calls } = buildSpyPipeline();

    store.write(buildEntry({ accession: 'A20261108-006' }));
    const result = await store.replay('A20261108-006', pipeline, {
      rawReader: badReader,
    });
    expect(result.written).toBe(false);
    expect(result.error).toMatch(/^invalid_raw_hl7:/);
    expect(calls.length).toBe(0);
  });

  it('pipeline 返回 undefined / null / 缺 written → invalid_pipeline_result', async () => {
    const rawReader = buildMemoryRawReader({
      '/var/spool/lab-device-sync/raw/A20261108-007.hl7': Buffer.from('raw'),
    });
    store.write(buildEntry({ accession: 'A20261108-007' }));

    // undefined
    const pipelineUndef: ReplayPipeline = async () => undefined as unknown as ReplayResult;
    const r1 = await store.replay('A20261108-007', pipelineUndef, { rawReader });
    expect(r1.written).toBe(false);
    expect(r1.error).toMatch(/^invalid_pipeline_result/);

    // 缺 written
    const pipelineNoWritten: ReplayPipeline = async () =>
      ({ accession: 'A20261108-007', replayed_at: '2099-01-01' } as unknown as ReplayResult);
    const r2 = await store.replay('A20261108-007', pipelineNoWritten, { rawReader });
    expect(r2.written).toBe(false);
    expect(r2.error).toMatch(/^invalid_pipeline_result/);
  });

  it('pipeline 返回 written=string(非 boolean)→ invalid_pipeline_result', async () => {
    const rawReader = buildMemoryRawReader({
      '/var/spool/lab-device-sync/raw/A20261108-008.hl7': Buffer.from('raw'),
    });
    store.write(buildEntry({ accession: 'A20261108-008' }));

    const badPipeline: ReplayPipeline = async () =>
      ({ accession: 'A20261108-008', written: 'yes', replayed_at: '2099' } as unknown as ReplayResult);
    const r = await store.replay('A20261108-008', badPipeline, { rawReader });
    expect(r.written).toBe(false);
    expect(r.error).toMatch(/^invalid_pipeline_result/);
  });
});

// ─── 4. 时间戳注入与 reason 字段 ────────────────────────────
describe('DlqStore · replay 时间戳与 reason 字段', () => {
  let db: Database.Database;
  let store: DlqStore;

  beforeEach(() => {
    db = new Database(':memory:');
    store = new DlqStore(db, new Date(2026, 10, 8, 10, 15, 0));
    store.init();
  });

  it('now() 注入固定时间:replayed_at 等于注入的时间', async () => {
    const rawReader = buildMemoryRawReader({
      '/var/spool/lab-device-sync/raw/A20261108-009.hl7': Buffer.from('raw'),
    });
    store.write(buildEntry({ accession: 'A20261108-009' }));

    const fixedDate = new Date('2026-11-08T11:00:00Z');
    const result = await store.replay('A20261108-009', buildSpyPipeline().pipeline, {
      rawReader,
      now: () => fixedDate,
    });
    expect(result.replayed_at).toBe('2026-11-08T11:00:00.000Z');
  });

  it('pipeline 返回的 reason 优先于 DLQ 原始 reason', async () => {
    const rawReader = buildMemoryRawReader({
      '/var/spool/lab-device-sync/raw/A20261108-010.hl7': Buffer.from('raw'),
    });
    store.write(buildEntry({ accession: 'A20261108-010', reason: 'fhir_unavailable' }));

    const pipeline: ReplayPipeline = async () => ({
      accession: 'A20261108-010',
      written: true,
      fhir_id: 'DiagnosticReport/x',
      reason: 'replayed_via_manual_review',
      replayed_at: '2099-01-01T00:00:00Z',
    });
    const result = await store.replay('A20261108-010', pipeline, { rawReader });
    expect(result.reason).toBe('replayed_via_manual_review'); // pipeline 优先
  });

  it('pipeline 不返回 reason → 兜底为 DLQ 原始 reason', async () => {
    const rawReader = buildMemoryRawReader({
      '/var/spool/lab-device-sync/raw/A20261108-011.hl7': Buffer.from('raw'),
    });
    store.write(buildEntry({ accession: 'A20261108-011', reason: 'llm_unreachable' }));

    const pipeline: ReplayPipeline = async () => ({
      accession: 'A20261108-011',
      written: true,
      fhir_id: 'DiagnosticReport/y',
      replayed_at: '2099-01-01T00:00:00Z',
    });
    const result = await store.replay('A20261108-011', pipeline, { rawReader });
    expect(result.reason).toBe('llm_unreachable'); // 兜底
  });
});

// ─── 5. 跨月 replay ────────────────────────────────────────
describe('DlqStore · replay 跨月查找', () => {
  it('10 月写的 DLQ,11 月调 replay 仍能找到(getByAccession 跨月)', async () => {
    // 10 月写
    const db10 = new Database(':memory:');
    const store10 = new DlqStore(db10, new Date(2026, 9, 25, 10, 0, 0));
    store10.init();
    const rawReader10 = buildMemoryRawReader({
      '/var/spool/lab-device-sync/raw/A20261025-001.hl7': Buffer.from('oct-raw'),
    });
    store10.write(
      buildEntry({
        accession: 'A20261025-001',
        received_at: '2026-10-25T10:00:00Z',
        raw_hl7_path: '/var/spool/lab-device-sync/raw/A20261025-001.hl7',
      })
    );

    // 11 月调 replay(同 db 不同月份)
    const store11 = new DlqStore(db10, new Date(2026, 10, 8, 10, 0, 0));
    store11.init();

    const { pipeline, calls } = buildSpyPipeline();
    const result = await store11.replay('A20261025-001', pipeline, { rawReader: rawReader10 });
    expect(result.written).toBe(true);
    expect(calls.length).toBe(1);
    expect(calls[0].raw.toString('utf8')).toBe('oct-raw');
    expect(calls[0].ctx.receivedAt).toBe('2026-10-25T10:00:00Z');
  });
});

// ─── 6. 工厂 replayDlqEntry ─────────────────────────────────
describe('replayDlqEntry · 工厂绑定', () => {
  it('绑定后可直接当 (accession) → Promise<ReplayResult> 用', async () => {
    const db = new Database(':memory:');
    const store = new DlqStore(db, new Date(2026, 10, 8, 10, 0, 0));
    store.init();
    const rawReader = buildMemoryRawReader({
      '/var/spool/lab-device-sync/raw/A20261108-100.hl7': Buffer.from('raw'),
    });
    store.write(buildEntry({ accession: 'A20261108-100' }));

    const { pipeline } = buildSpyPipeline();
    const replay = replayDlqEntry(store, pipeline, { rawReader });
    const result = await replay('A20261108-100');
    expect(result.written).toBe(true);
    expect(result.accession).toBe('A20261108-100');
  });

  it('工厂 options 在 replay 内部生效(传递给 store.replay)', async () => {
    const db = new Database(':memory:');
    const store = new DlqStore(db, new Date(2026, 10, 8, 10, 0, 0));
    store.init();
    const rawReader = buildMemoryRawReader({
      '/var/spool/lab-device-sync/raw/A20261108-101.hl7': Buffer.from('raw'),
    });
    store.write(buildEntry({ accession: 'A20261108-101' }));

    const fixed = new Date('2026-11-08T12:34:56Z');
    const replay = replayDlqEntry(store, buildSpyPipeline().pipeline, {
      rawReader,
      now: () => fixed,
    });
    const result = await replay('A20261108-101');
    expect(result.replayed_at).toBe('2026-11-08T12:34:56.000Z');
  });
});
