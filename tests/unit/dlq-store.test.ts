/**
 * tests/unit/dlq-store.test.ts
 * DLQ Store —— 失败闭环存储层单元测试
 *
 * 测试目标(T21):
 *   1. class DlqStore:init()/write()/read()/getByAccession() 行为契约
 *   2. write() 跨月自动 ensure 分区表
 *   3. read() 跨月 UNION ALL 查询
 *   4. getByAccession() 跨月查找
 *   5. 入参 zod 校验 + 主键冲突错误类
 *   6. raw_hl7_path 字段可被 replay 重放(T22 实现真正 replay 逻辑)
 *
 * 与 T20 dlq-migrations 的契约:
 *   - DlqEntry 字段与 dlq_template 同构
 *   - 命名约定 dlq_YYYY_MM 由 isDlqMonthTableName 严格校验
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import {
  DlqStore,
  DlqStoreError,
  DlqValidationError,
  DlqDuplicateError,
  DlqEntryInputSchema,
  __dlqStoreModuleMarker,
  __dlqStoreModuleVersion,
  __dlqStoreModuleExports,
} from '../../src/dlq/store';

// ─── 测试夹具 ──────────────────────────────────────────────
/**
 * 构造一条合法的 DLQ 入参。
 */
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
  return {
    accession: overrides.accession ?? 'A20261108-001',
    msh10: overrides.msh10 ?? 'MSG00001',
    received_at: overrides.received_at ?? '2026-11-08T10:15:00Z',
    raw_hl7_path:
      overrides.raw_hl7_path ?? '/var/spool/lab-device-sync/raw/A20261108-001.hl7',
    last_error: overrides.last_error ?? 'fhir_unreachable',
    attempts: overrides.attempts ?? 0,
    payload_json: overrides.payload_json ?? null,
    reason: overrides.reason,
  };
}

// ─── 基础结构与契约 ─────────────────────────────────────────
describe('DlqStore · 模块契约与 marker', () => {
  it('marker 守门:__dlqStoreModuleMarker 是固定字符串', () => {
    expect(__dlqStoreModuleMarker).toBe('lab-device-sync/src/dlq/store');
  });

  it('版本号是字符串', () => {
    expect(typeof __dlqStoreModuleVersion).toBe('string');
    expect(__dlqStoreModuleVersion.length).toBeGreaterThan(0);
  });

  it('exports 列表完整(防静默删除)', () => {
    expect(__dlqStoreModuleExports).toContain('DlqStore');
    expect(__dlqStoreModuleExports).toContain('DlqStoreError');
    expect(__dlqStoreModuleExports).toContain('DlqValidationError');
    expect(__dlqStoreModuleExports).toContain('DlqDuplicateError');
    expect(__dlqStoreModuleExports).toContain('DlqEntryInputSchema');
  });
});

// ─── 构造与 init ──────────────────────────────────────────
describe('DlqStore · 构造与 init', () => {
  let db: Database.Database;
  let store: DlqStore;

  beforeEach(() => {
    db = new Database(':memory:');
  });

  afterEach(() => {
    try {
      store?.close();
    } catch {
      // 幂等关闭
    }
    try {
      db.close();
    } catch {
      // 幂等关闭
    }
  });

  it('构造时未调 init → getCurrentTable() 返回基于默认 date 的当月表名', () => {
    const d = new Date(2026, 9, 19); // 2026-10
    store = new DlqStore(db, d);
    expect(store.getCurrentTable()).toBe('dlq_2026_10');
  });

  it('构造后 init() 创建模板表 + 当月分区表', () => {
    store = new DlqStore(db);
    const tableName = store.init(new Date(2026, 9, 19));
    expect(tableName).toBe('dlq_2026_10');
    // 模板表存在
    const tpl = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dlq_template'")
      .get();
    expect(tpl).toBeDefined();
    // 当月分区表存在
    const monthly = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dlq_2026_10'")
      .get();
    expect(monthly).toBeDefined();
    // getCurrentTable 与 init 返回一致
    expect(store.getCurrentTable()).toBe('dlq_2026_10');
  });

  it('非法 db 参数(非 better-sqlite3 实例)抛 DlqStoreError', () => {
    expect(() => new DlqStore({} as unknown as Database.Database)).toThrow(
      /DlqStore 构造失败/
    );
  });

  it('close() 幂等:重复关闭不抛错', () => {
    store = new DlqStore(db);
    store.close();
    expect(() => store.close()).not.toThrow();
  });
});

// ─── write ───────────────────────────────────────────────
describe('DlqStore · write', () => {
  let db: Database.Database;
  let store: DlqStore;

  beforeEach(() => {
    db = new Database(':memory:');
    store = new DlqStore(db, new Date(2026, 10, 5)); // 2026-11
    store.init(new Date(2026, 10, 5));
  });

  afterEach(() => {
    store.close();
    db.close();
  });

  it('主路径:写入合法 entry → 落当月表 + 返回 tableName + accession', () => {
    const result = store.write(buildEntry());
    expect(result.tableName).toBe('dlq_2026_11');
    expect(result.accession).toBe('A20261108-001');

    const rows = db.prepare('SELECT * FROM dlq_2026_11').all();
    expect(rows).toHaveLength(1);
    const row = rows[0] as Record<string, unknown>;
    expect(row.accession).toBe('A20261108-001');
    expect(row.msh10).toBe('MSG00001');
    expect(row.received_at).toBe('2026-11-08T10:15:00Z');
    expect(row.raw_hl7_path).toBe(
      '/var/spool/lab-device-sync/raw/A20261108-001.hl7'
    );
    expect(row.last_error).toBe('fhir_unreachable');
    expect(row.attempts).toBe(0);
  });

  it('payload_json 字段透传存储(JSON 字符串原样落库)', () => {
    const payload = JSON.stringify({ httpStatus: 503, body: 'connection refused' });
    store.write(buildEntry({ payload_json: payload }));
    const row = db
      .prepare('SELECT payload_json FROM dlq_2026_11 WHERE accession = ?')
      .get('A20261108-001') as { payload_json: string };
    expect(row.payload_json).toBe(payload);
  });

  it('attempts 默认 0,可显式覆盖', () => {
    store.write(buildEntry({ attempts: 3 }));
    const row = db
      .prepare('SELECT attempts FROM dlq_2026_11 WHERE accession = ?')
      .get('A20261108-001') as { attempts: number };
    expect(row.attempts).toBe(3);
  });

  it('reason 字段若提供,落 payload_json 的 reason 键(replay/排障可读)', () => {
    store.write(buildEntry({ reason: 'fhir_5xx_after_3_retries' }));
    const row = db
      .prepare('SELECT payload_json FROM dlq_2026_11 WHERE accession = ?')
      .get('A20261108-001') as { payload_json: string };
    const parsed = JSON.parse(row.payload_json) as { reason: string };
    expect(parsed.reason).toBe('fhir_5xx_after_3_retries');
  });

  it('reason + payload_json 同时提供时合并(不覆盖原 payload)', () => {
    const original = JSON.stringify({ loinc_code: null, display_cn: '白细胞' });
    store.write(
      buildEntry({
        reason: 'llm_unreachable',
        payload_json: original,
      })
    );
    const row = db
      .prepare('SELECT payload_json FROM dlq_2026_11 WHERE accession = ?')
      .get('A20261108-001') as { payload_json: string };
    const parsed = JSON.parse(row.payload_json) as Record<string, unknown>;
    expect(parsed.reason).toBe('llm_unreachable');
    expect(parsed.loinc_code).toBeNull();
    expect(parsed.display_cn).toBe('白细胞');
  });

  it('跨月写入:按 received_at 解析月份 → 自动 ensure 分区表(2026-10 → 2026-11)', () => {
    // 当前 store 初始化在 11 月
    expect(store.getCurrentTable()).toBe('dlq_2026_11');

    // 写入一条 received_at 在 10 月的 entry
    const result = store.write(
      buildEntry({
        accession: 'A20261019-099',
        received_at: '2026-10-19T08:00:00Z',
      })
    );
    expect(result.tableName).toBe('dlq_2026_10');

    // 10 月分区表被自动 ensure 出来
    const tables = store.listAllTables();
    expect(tables).toContain('dlq_2026_10');
    expect(tables).toContain('dlq_2026_11');

    // 数据落在 10 月表(非 11 月)
    const octRows = db.prepare('SELECT * FROM dlq_2026_10').all();
    expect(octRows).toHaveLength(1);
    expect((octRows[0] as Record<string, unknown>).accession).toBe('A20261019-099');
  });

  it('非法入参(缺 accession)抛 DlqValidationError(不写库)', () => {
    const before = db.prepare('SELECT COUNT(*) AS c FROM dlq_2026_11').get() as {
      c: number;
    };
    expect(() =>
      store.write({
        msh10: 'MSG001',
        received_at: '2026-11-08T10:00:00Z',
        raw_hl7_path: '/raw/M001.hl7',
        last_error: 'parse_failed',
      })
    ).toThrow(DlqValidationError);
    const after = db.prepare('SELECT COUNT(*) AS c FROM dlq_2026_11').get() as {
      c: number;
    };
    expect(after.c).toBe(before.c);
  });

  it('重复 accession 抛 DlqDuplicateError(不覆盖已存在记录)', () => {
    store.write(buildEntry({ accession: 'DUP-001' }));
    expect(() => store.write(buildEntry({ accession: 'DUP-001' }))).toThrow(
      DlqDuplicateError
    );
    // 数据库里仍只有 1 条(主键约束阻止覆盖)
    const count = db
      .prepare('SELECT COUNT(*) AS c FROM dlq_2026_11 WHERE accession = ?')
      .get('DUP-001') as { c: number };
    expect(count.c).toBe(1);
  });

  it('DlqEntryInputSchema 独立 zod 校验:合法 / 非法字段', () => {
    expect(DlqEntryInputSchema.safeParse(buildEntry()).success).toBe(true);
    const bad = DlqEntryInputSchema.safeParse({
      accession: '',
      msh10: 'MSG',
      received_at: '2026-11-08T10:00:00Z',
      raw_hl7_path: '/raw/M.hl7',
      last_error: 'x',
    });
    expect(bad.success).toBe(false);
  });
});

// ─── read ────────────────────────────────────────────────
describe('DlqStore · read', () => {
  let db: Database.Database;
  let store: DlqStore;

  beforeEach(() => {
    db = new Database(':memory:');
    store = new DlqStore(db);
    // 同时建 10/11 两个月分区,模拟跨月 UNION 场景
    store.init(new Date(2026, 9, 19));
    store.write(
      buildEntry({
        accession: 'A-OCT-001',
        received_at: '2026-10-05T08:00:00Z',
      }),
      new Date(2026, 9, 5)
    );
    store.write(
      buildEntry({
        accession: 'A-OCT-002',
        received_at: '2026-10-15T14:30:00Z',
      }),
      new Date(2026, 9, 15)
    );
    store.init(new Date(2026, 10, 5));
    store.write(
      buildEntry({
        accession: 'A-NOV-001',
        received_at: '2026-11-02T09:00:00Z',
      }),
      new Date(2026, 10, 2)
    );
    store.write(
      buildEntry({
        accession: 'A-NOV-002',
        received_at: '2026-11-20T16:45:00Z',
      }),
      new Date(2026, 10, 20)
    );
  });

  afterEach(() => {
    store.close();
    db.close();
  });

  it('基础时间范围:跨月 UNION ALL → 返回范围内所有记录', () => {
    const rows = store.read('2026-10-01T00:00:00Z', '2026-11-30T23:59:59Z');
    expect(rows).toHaveLength(4);
    const accessions = rows.map((r) => r.accession).sort();
    expect(accessions).toEqual([
      'A-NOV-001',
      'A-NOV-002',
      'A-OCT-001',
      'A-OCT-002',
    ]);
  });

  it('按 received_at DESC 排序(最新在前)', () => {
    const rows = store.read('2026-10-01T00:00:00Z', '2026-11-30T23:59:59Z');
    expect(rows[0].accession).toBe('A-NOV-002');
    expect(rows[rows.length - 1].accession).toBe('A-OCT-001');
  });

  it('过滤:只看 11 月 → 只返 A-NOV-*', () => {
    const rows = store.read('2026-11-01T00:00:00Z', '2026-11-30T23:59:59Z');
    expect(rows.every((r) => r.accession.startsWith('A-NOV-'))).toBe(true);
    expect(rows).toHaveLength(2);
  });

  it('limit 截断:limit=1 只返 1 条(最新)', () => {
    const rows = store.read('2026-10-01T00:00:00Z', '2026-11-30T23:59:59Z', 1);
    expect(rows).toHaveLength(1);
    expect(rows[0].accession).toBe('A-NOV-002');
  });

  it('limit 上限 1000(超限自动截断,防止 OOM)', () => {
    const rows = store.read(
      '2026-10-01T00:00:00Z',
      '2026-11-30T23:59:59Z',
      99999
    );
    expect(rows.length).toBeLessThanOrEqual(1000);
  });

  it('from 缺失 → 默认 1 小时前;to 缺失 → 默认 now', () => {
    // 4 条数据都远早于 1h 前 → 默认窗口返回空
    const rows = store.read(undefined, undefined);
    expect(rows).toHaveLength(0);
  });

  it('from > to → 返回空数组(不抛错)', () => {
    const rows = store.read('2026-11-30T00:00:00Z', '2026-10-01T00:00:00Z');
    expect(rows).toEqual([]);
  });

  it('非法时间字符串 → 返回空数组(不抛错)', () => {
    const rows = store.read('not-a-date', 'also-not-a-date');
    expect(rows).toEqual([]);
  });

  it('无月份表(空 db)→ 返回空数组', () => {
    const emptyDb = new Database(':memory:');
    const emptyStore = new DlqStore(emptyDb);
    try {
      const rows = emptyStore.read('2026-10-01T00:00:00Z', '2026-11-30T23:59:59Z');
      expect(rows).toEqual([]);
    } finally {
      emptyStore.close();
      emptyDb.close();
    }
  });

  it('输出结构含 source_table + reason(replay 调试用)', () => {
    const rows = store.read('2026-11-01T00:00:00Z', '2026-11-30T23:59:59Z');
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.source_table).toBe('dlq_2026_11');
      expect(typeof row.reason).toBe('string');
      expect(row.reason.length).toBeGreaterThan(0);
    }
  });
});

// ─── getByAccession ───────────────────────────────────────
describe('DlqStore · getByAccession', () => {
  let db: Database.Database;
  let store: DlqStore;

  beforeEach(() => {
    db = new Database(':memory:');
    store = new DlqStore(db);
    store.init(new Date(2026, 9, 19));
    store.write(
      buildEntry({ accession: 'A-OCT-001', received_at: '2026-10-05T08:00:00Z' }),
      new Date(2026, 9, 5)
    );
    store.init(new Date(2026, 10, 5));
    store.write(
      buildEntry({ accession: 'A-NOV-001', received_at: '2026-11-02T09:00:00Z' }),
      new Date(2026, 10, 2)
    );
  });

  afterEach(() => {
    store.close();
    db.close();
  });

  it('命中:跨月查找 11 月记录 → 返回完整 DlqEntryOutput', () => {
    const found = store.getByAccession('A-NOV-001');
    expect(found).not.toBeNull();
    expect(found!.accession).toBe('A-NOV-001');
    expect(found!.msh10).toBe('MSG00001');
    expect(found!.received_at).toBe('2026-11-02T09:00:00Z');
    expect(found!.source_table).toBe('dlq_2026_11');
    expect(typeof found!.reason).toBe('string');
  });

  it('命中:跨月查找 10 月记录 → 返回 dlq_2026_10 行', () => {
    const found = store.getByAccession('A-OCT-001');
    expect(found).not.toBeNull();
    expect(found!.accession).toBe('A-OCT-001');
    expect(found!.source_table).toBe('dlq_2026_10');
  });

  it('未命中:accession 不存在 → 返回 null', () => {
    expect(store.getByAccession('NON-EXIST')).toBeNull();
  });

  it('空字符串 accession → 返回 null(不抛错)', () => {
    expect(store.getByAccession('')).toBeNull();
  });

  it('非字符串 accession → 返回 null', () => {
    expect(store.getByAccession(123 as unknown as string)).toBeNull();
    expect(store.getByAccession(null as unknown as string)).toBeNull();
    expect(store.getByAccession(undefined as unknown as string)).toBeNull();
  });

  it('raw_hl7_path 字段保留(replay 重放时读取)', () => {
    const found = store.getByAccession('A-NOV-001');
    expect(found!.raw_hl7_path).toBe(
      '/var/spool/lab-device-sync/raw/A20261108-001.hl7'
    );
  });
});

// ─── 端到端:写入 → 跨月 → 读取 → 重放前查询 ─────────────────
describe('DlqStore · 端到端(分阶段写 → 跨月查 → 重放前查)', () => {
  let db: Database.Database;
  let store: DlqStore;

  beforeEach(() => {
    db = new Database(':memory:');
    store = new DlqStore(db);
  });

  afterEach(() => {
    store.close();
    db.close();
  });

  it('多月份多次写入 → read 按时间范围精确覆盖所有月份', () => {
    store.init(new Date(2026, 7, 15)); // 8 月
    store.write(
      buildEntry({ accession: 'A-AUG', received_at: '2026-08-15T10:00:00Z' }),
      new Date(2026, 7, 15)
    );
    store.init(new Date(2026, 8, 15)); // 9 月
    store.write(
      buildEntry({ accession: 'A-SEP', received_at: '2026-09-15T10:00:00Z' }),
      new Date(2026, 8, 15)
    );
    store.init(new Date(2026, 9, 15)); // 10 月
    store.write(
      buildEntry({ accession: 'A-OCT', received_at: '2026-10-15T10:00:00Z' }),
      new Date(2026, 9, 15)
    );
    store.init(new Date(2026, 10, 15)); // 11 月
    store.write(
      buildEntry({ accession: 'A-NOV', received_at: '2026-11-15T10:00:00Z' }),
      new Date(2026, 10, 15)
    );

    // 列出所有月份表
    const tables = store.listAllTables().sort();
    expect(tables).toEqual([
      'dlq_2026_08',
      'dlq_2026_09',
      'dlq_2026_10',
      'dlq_2026_11',
    ]);

    // 跨月 UNION:4 个月份 4 条全部命中
    const all = store.read('2026-08-01T00:00:00Z', '2026-11-30T23:59:59Z');
    expect(all).toHaveLength(4);
    expect(all.map((r) => r.accession).sort()).toEqual([
      'A-AUG',
      'A-NOV',
      'A-OCT',
      'A-SEP',
    ]);

    // 单条 getByAccession:每个月份表都能命中
    expect(store.getByAccession('A-AUG')?.source_table).toBe('dlq_2026_08');
    expect(store.getByAccession('A-SEP')?.source_table).toBe('dlq_2026_09');
    expect(store.getByAccession('A-OCT')?.source_table).toBe('dlq_2026_10');
    expect(store.getByAccession('A-NOV')?.source_table).toBe('dlq_2026_11');
  });

  it('跨月表数据隔离:A-NOV 不出现在 read(只看 10 月)里', () => {
    store.init(new Date(2026, 9, 19)); // 10 月
    store.write(
      buildEntry({ accession: 'A-OCT', received_at: '2026-10-19T10:00:00Z' }),
      new Date(2026, 9, 19)
    );
    store.init(new Date(2026, 10, 19)); // 11 月
    store.write(
      buildEntry({ accession: 'A-NOV', received_at: '2026-11-19T10:00:00Z' }),
      new Date(2026, 10, 19)
    );
    const onlyOct = store.read('2026-10-01T00:00:00Z', '2026-10-31T23:59:59Z');
    expect(onlyOct).toHaveLength(1);
    expect(onlyOct[0].accession).toBe('A-OCT');
  });
});

// ─── 错误类层级 ──────────────────────────────────────────
describe('DlqStore · 错误类层级', () => {
  it('DlqDuplicateError instanceof DlqStoreError', () => {
    const e = new DlqDuplicateError('msg', 'A001', 'dlq_2026_11');
    expect(e).toBeInstanceOf(DlqStoreError);
    expect(e.name).toBe('DlqDuplicateError');
    expect(e.accession).toBe('A001');
    expect(e.tableName).toBe('dlq_2026_11');
  });

  it('DlqValidationError instanceof DlqStoreError + issues 字段', () => {
    const e = new DlqValidationError('msg', []);
    expect(e).toBeInstanceOf(DlqStoreError);
    expect(e.name).toBe('DlqValidationError');
    expect(Array.isArray(e.issues)).toBe(true);
  });

  it('DlqStoreError.name 守门', () => {
    const e = new DlqStoreError('x');
    expect(e.name).toBe('DlqStoreError');
  });
});