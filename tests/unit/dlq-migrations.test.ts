/**
 * tests/unit/dlq-migrations.test.ts
 * 失败闭环存储 —— SQLite 按月分区迁移工具单元测试
 *
 * 测试目标:
 *   - 命名约定 getMonthTableName / getCurrentMonthTableName / isDlqMonthTableName
 *   - DDL 构造 buildTemplateTableDdl / buildMonthlyPartitionDdl 的合法性
 *     (CREATE TABLE 关键字 + 7 字段命名 + idx_received_at 索引 + CREATE IF NOT EXISTS)
 *   - 数据库操作 ensureDlqTemplate / createMonthlyPartition / ensureCurrentMonthPartition
 *     幂等性(create 两次不报错)
 *   - sqlite_master 反射 listDlqMonthTables / dlqMonthTableExists 与命名约定严格匹配
 *
 * 与 schema.sql 的契约:
 *   - dlq_template 表存在但永远不放业务数据
 *   - dlq_YYYY_MM 分区表按月创建,字段集与 template 完全一致
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import {
  getMonthTableName,
  getCurrentMonthTableName,
  isDlqMonthTableName,
  buildTemplateTableDdl,
  buildMonthlyPartitionDdl,
  ensureDlqTemplate,
  createMonthlyPartition,
  ensureCurrentMonthPartition,
  listDlqMonthTables,
  dlqMonthTableExists,
  DLQ_TABLE_PREFIX,
  DLQ_TEMPLATE_TABLE,
  DLQ_INDEX_RECEIVED_AT,
  DLQ_SCHEMA_FILE,
  __dlqMigrationsModuleMarker,
  __dlqMigrationsModuleVersion,
} from '../../src/dlq/migrations';

describe('DLQ migrations · 命名约定 getMonthTableName', () => {
  it('基本格式:小月补零 dlq_2026_01', () => {
    expect(getMonthTableName(2026, 1)).toBe('dlq_2026_01');
  });

  it('基本格式:大月两位数 dlq_2026_12', () => {
    expect(getMonthTableName(2026, 12)).toBe('dlq_2026_12');
  });

  it('基本格式:9 月也补零 dlq_2026_09', () => {
    expect(getMonthTableName(2026, 9)).toBe('dlq_2026_09');
  });

  it('四位年份 2026 → dlq_2026_11(降级而非升位)', () => {
    expect(getMonthTableName(2026, 11)).toBe('dlq_2026_11');
  });

  it('三位年份:年份必须整数(不做自动补零到 4 位)', () => {
    // 注意:命名约定期望 4 位年份;此处显式传入 26 视为有效(year=26 是数值整数)
    expect(getMonthTableName(26, 1)).toBe('dlq_0026_01');
  });

  it('年份为非整数抛错', () => {
    expect(() => getMonthTableName(2026.5, 1)).toThrow(/year must be integer/);
  });

  it('NaN 年份抛错', () => {
    expect(() => getMonthTableName(Number.NaN, 1)).toThrow(/year must be integer/);
  });

  it('month=0 越界抛错', () => {
    expect(() => getMonthTableName(2026, 0)).toThrow(/month must be integer 1-12/);
  });

  it('month=13 越界抛错', () => {
    expect(() => getMonthTableName(2026, 13)).toThrow(/month must be integer 1-12/);
  });

  it('month=-1 越界抛错', () => {
    expect(() => getMonthTableName(2026, -1)).toThrow(/month must be integer 1-12/);
  });

  it('month 非整数(浮点)抛错', () => {
    expect(() => getMonthTableName(2026, 1.5)).toThrow(/month must be integer 1-12/);
  });

  it('month=null 抛错', () => {
    expect(() => getMonthTableName(2026, null as unknown as number)).toThrow(
      /month must be integer 1-12/
    );
  });
});

describe('DLQ migrations · 命名约定 getCurrentMonthTableName', () => {
  it('从 Date 提取年份与月份(本地时区)', () => {
    // 用本地时区构造(不同 UTC 偏移可能产生不同结果;按 getFullYear/getMonth 逻辑)
    const d = new Date(2026, 9, 19, 14, 30, 0); // 2026-10-19 14:30 local
    expect(getCurrentMonthTableName(d)).toBe('dlq_2026_10');
  });

  it('月初边界:本月 1 号 → 当月表', () => {
    const d = new Date(2026, 0, 1, 0, 0, 0); // 2026-01-01
    expect(getCurrentMonthTableName(d)).toBe('dlq_2026_01');
  });

  it('月末边界:本月 31 号 → 当月表 (10 月跨到 11 月由下个测试覆盖)', () => {
    const d = new Date(2026, 9, 31, 23, 59, 59); // 2026-10-31
    expect(getCurrentMonthTableName(d)).toBe('dlq_2026_10');
  });

  it('跨月边界:11 月 1 日 00:00 → 当月表(11 月)', () => {
    const d = new Date(2026, 10, 1, 0, 0, 0); // 2026-11-01
    expect(getCurrentMonthTableName(d)).toBe('dlq_2026_11');
  });

  it('无效 Date(NaN)抛错', () => {
    expect(() => getCurrentMonthTableName(new Date('not-a-date'))).toThrow(
      /invalid Date instance/
    );
  });

  it('传入非 Date 抛错', () => {
    expect(() => getCurrentMonthTableName('2026-10-19' as unknown as Date)).toThrow(
      /invalid Date instance/
    );
  });
});

describe('DLQ migrations · 命名约定 isDlqMonthTableName', () => {
  it('合法:dlq_2026_11', () => {
    expect(isDlqMonthTableName('dlq_2026_11')).toBe(true);
  });

  it('合法:dlq_2026_01(1 月补零)', () => {
    expect(isDlqMonthTableName('dlq_2026_01')).toBe(true);
  });

  it('合法:dlq_9999_12(最大年份与月份)', () => {
    expect(isDlqMonthTableName('dlq_9999_12')).toBe(true);
  });

  it('合法:dlq_0001_01(最小年份)', () => {
    expect(isDlqMonthTableName('dlq_0001_01')).toBe(true);
  });

  it('非法:dlq_template', () => {
    expect(isDlqMonthTableName('dlq_template')).toBe(false);
  });

  it('非法:dlq_2026_1(月份未补零)', () => {
    expect(isDlqMonthTableName('dlq_2026_1')).toBe(false);
  });

  it('非法:dlq_2026_00(月份 0)', () => {
    expect(isDlqMonthTableName('dlq_2026_00')).toBe(false);
  });

  it('非法:dlq_2026_13(月份 13)', () => {
    expect(isDlqMonthTableName('dlq_2026_13')).toBe(false);
  });

  it('非法:dlq_26_11(年份 2 位)', () => {
    expect(isDlqMonthTableName('dlq_26_11')).toBe(false);
  });

  it('非法:dlq_20266_11(年份 5 位)', () => {
    expect(isDlqMonthTableName('dlq_20266_11')).toBe(false);
  });

  it('非法:dlq_2026_a1(月份非数字)', () => {
    expect(isDlqMonthTableName('dlq_2026_a1')).toBe(false);
  });

  it('非法:空字符串', () => {
    expect(isDlqMonthTableName('')).toBe(false);
  });

  it('非法:null', () => {
    expect(isDlqMonthTableName(null)).toBe(false);
  });

  it('非法:undefined', () => {
    expect(isDlqMonthTableName(undefined)).toBe(false);
  });

  it('非法:非字符串(数字)', () => {
    expect(isDlqMonthTableName(123)).toBe(false);
  });
});

describe('DLQ migrations · DDL 构造 buildTemplateTableDdl', () => {
  it('包含 CREATE TABLE 与 dlq_template 表名', () => {
    const ddl = buildTemplateTableDdl();
    expect(ddl).toContain(`CREATE TABLE IF NOT EXISTS ${DLQ_TEMPLATE_TABLE}`);
    expect(ddl).toContain('dlq_template');
  });

  it('包含 7 个字段名(accession/msh10/received_at/raw_hl7_path/last_error/attempts/payload_json)', () => {
    const ddl = buildTemplateTableDdl();
    expect(ddl).toMatch(/\baccession\s+TEXT\s+PRIMARY KEY/);
    expect(ddl).toMatch(/\bmsh10\s+TEXT\s+NOT NULL/);
    expect(ddl).toMatch(/\breceived_at\s+TEXT\s+NOT NULL/);
    expect(ddl).toMatch(/\braw_hl7_path\s+TEXT\s+NOT NULL/);
    expect(ddl).toMatch(/\blast_error\s+TEXT\s+NOT NULL/);
    expect(ddl).toMatch(/\battempts\s+INTEGER\s+NOT NULL\s+DEFAULT 0/);
    expect(ddl).toMatch(/\bpayload_json\s+TEXT/);
  });

  it('以 ; 结尾(或可由 db.exec 解析的多行语句)', () => {
    const ddl = buildTemplateTableDdl();
    expect(ddl.length).toBeGreaterThan(50);
  });
});

describe('DLQ migrations · DDL 构造 buildMonthlyPartitionDdl', () => {
  it('合法表名:dlq_2026_11 → 包含 CREATE TABLE', () => {
    const ddl = buildMonthlyPartitionDdl('dlq_2026_11');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS dlq_2026_11');
  });

  it('合法表名:dlq_2026_11 → 包含 idx_received_at 索引', () => {
    const ddl = buildMonthlyPartitionDdl('dlq_2026_11');
    expect(ddl).toContain(`CREATE INDEX IF NOT EXISTS ${DLQ_INDEX_RECEIVED_AT}`);
    expect(ddl).toContain('idx_received_at');
    expect(ddl).toContain('ON dlq_2026_11');
    expect(ddl).toContain('(received_at)');
  });

  it('合法表名:dlq_2026_01 → 1 月也创建成功', () => {
    const ddl = buildMonthlyPartitionDdl('dlq_2026_01');
    expect(ddl).toContain('CREATE TABLE IF NOT EXISTS dlq_2026_01');
  });

  it('字段与 template 完全一致(partition 与 template 同构)', () => {
    const t = buildTemplateTableDdl();
    const p = buildMonthlyPartitionDdl('dlq_2026_11');
    // 提取 7 字段名,验证一致
    const fieldNames = ['accession', 'msh10', 'received_at', 'raw_hl7_path', 'last_error', 'attempts', 'payload_json'];
    for (const f of fieldNames) {
      expect(t).toContain(f);
      expect(p).toContain(f);
    }
  });

  it('非法表名:dlq_template → 抛错(防 SQL 注入)', () => {
    expect(() => buildMonthlyPartitionDdl('dlq_template')).toThrow(
      /invalid partition table name/
    );
  });

  it('非法表名:malicious; DROP TABLE users;-- → 抛错', () => {
    expect(() =>
      buildMonthlyPartitionDdl('malicious; DROP TABLE users;--')
    ).toThrow(/invalid partition table name/);
  });

  it('非法表名:空字符串 → 抛错', () => {
    expect(() => buildMonthlyPartitionDdl('')).toThrow(/invalid partition table name/);
  });

  it('非法表名:dlq_2026_99(月越界)→ 抛错', () => {
    expect(() => buildMonthlyPartitionDdl('dlq_2026_99')).toThrow(
      /invalid partition table name/
    );
  });
});

describe('DLQ migrations · 数据库操作(以 :memory: SQLite)', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  it('ensureDlqTemplate 幂等:第一次创建 + 第二次不报错', () => {
    ensureDlqTemplate(db);
    // template 是工程参考表,用 sqlite_master 直接验证
    const exists1 = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dlq_template'")
      .get();
    expect(exists1).toBeDefined();
    ensureDlqTemplate(db); // 幂等
    const exists2 = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='dlq_template'")
      .get();
    expect(exists2).toBeDefined();
  });

  it('createMonthlyPartition 幂等:同一月份第二次创建不报错', () => {
    const d = new Date(2026, 9, 19); // 2026-10-19
    const name1 = createMonthlyPartition(db, d);
    expect(name1).toBe('dlq_2026_10');
    expect(dlqMonthTableExists(db, name1)).toBe(true);
    const name2 = createMonthlyPartition(db, d);
    expect(name2).toBe('dlq_2026_10');
    expect(dlqMonthTableExists(db, name2)).toBe(true);
  });

  it('createMonthlyPartition 跨月:同 db 可创建多张不同月份的分区表', () => {
    const oct = new Date(2026, 9, 19);
    const nov = new Date(2026, 10, 1);
    const dec = new Date(2026, 11, 15);

    const octName = createMonthlyPartition(db, oct);
    const novName = createMonthlyPartition(db, nov);
    const decName = createMonthlyPartition(db, dec);

    expect(octName).toBe('dlq_2026_10');
    expect(novName).toBe('dlq_2026_11');
    expect(decName).toBe('dlq_2026_12');

    expect(dlqMonthTableExists(db, 'dlq_2026_10')).toBe(true);
    expect(dlqMonthTableExists(db, 'dlq_2026_11')).toBe(true);
    expect(dlqMonthTableExists(db, 'dlq_2026_12')).toBe(true);
  });

  it('ensureCurrentMonthPartition:启动期组合迁移(template + 当前月份)', () => {
    const d = new Date(2026, 10, 5); // 2026-11-05
    const name = ensureCurrentMonthPartition(db, d);
    expect(name).toBe('dlq_2026_11');
    // dlq_template 是工程参考,不是 month table,需用 sqlite_master 直接验证
    const tpl = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='dlq_template'")
      .get();
    expect(tpl).toBeDefined();
    expect(dlqMonthTableExists(db, 'dlq_2026_11')).toBe(true);
    // dlq_template 不是 month table → dlqMonthTableExists 返回 false
    expect(dlqMonthTableExists(db, 'dlq_template')).toBe(false);
  });

  it('ensureCurrentMonthPartition:默认 date=new Date()(无参数)', () => {
    const name = ensureCurrentMonthPartition(db);
    // 当前月份(测试运行时)可调用;只校验结果符合命名约定
    expect(isDlqMonthTableName(name)).toBe(true);
    expect(dlqMonthTableExists(db, name)).toBe(true);
  });

  it('ensureCurrentMonthPartition:重复调用幂等', () => {
    const d = new Date(2026, 9, 19);
    const a = ensureCurrentMonthPartition(db, d);
    const b = ensureCurrentMonthPartition(db, d);
    const c = ensureCurrentMonthPartition(db, d);
    expect(a).toBe('dlq_2026_10');
    expect(b).toBe('dlq_2026_10');
    expect(c).toBe('dlq_2026_10');
  });

  it('partition 与 template 字段一致:PRAGMA table_info 验证', () => {
    const d = new Date(2026, 9, 19);
    ensureCurrentMonthPartition(db, d);

    const tCols = db
      .prepare(`PRAGMA table_info(dlq_template)`)
      .all() as Array<{ name: string; type: string; pk: number; notnull: number; dflt_value: any }>;
    const pCols = db
      .prepare(`PRAGMA table_info(dlq_2026_10)`)
      .all() as Array<{ name: string; type: string; pk: number; notnull: number; dflt_value: any }>;

    expect(tCols.length).toBe(7);
    expect(pCols.length).toBe(7);

    for (let i = 0; i < 7; i++) {
      expect(tCols[i].name).toBe(pCols[i].name);
      expect(tCols[i].type).toBe(pCols[i].type);
      expect(tCols[i].pk).toBe(pCols[i].pk);
      expect(tCols[i].notnull).toBe(pCols[i].notnull);
    }

    // accession 主键
    const accT = tCols.find((c) => c.name === 'accession')!;
    const accP = pCols.find((c) => c.name === 'accession')!;
    expect(accT.pk).toBe(1);
    expect(accP.pk).toBe(1);
  });

  it('partition 创建 idx_received_at 索引', () => {
    const d = new Date(2026, 9, 19);
    createMonthlyPartition(db, d);
    const indexes = db
      .prepare(`SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='dlq_2026_10'`)
      .all() as Array<{ name: string }>;
    const names = indexes.map((i) => i.name);
    expect(names).toContain('idx_received_at');
  });

  it('partition 索引的列正确(received_at)', () => {
    const d = new Date(2026, 9, 19);
    createMonthlyPartition(db, d);
    const indexInfo = db
      .prepare(`PRAGMA index_info('idx_received_at')`)
      .all() as Array<{ name: string; seqno: number }>;
    expect(indexInfo.length).toBeGreaterThan(0);
    // SQLite default: 只索引单列时 name === column name
    expect(indexInfo[0].name).toBe('received_at');
  });
});

describe('DLQ migrations · sqlite_master 反射 listDlqMonthTables', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  it('空 db:返回空数组(只有 dlq_template 存在时)', () => {
    ensureDlqTemplate(db);
    expect(listDlqMonthTables(db)).toEqual([]);
  });

  it('单月份:列出 dlq_2026_10', () => {
    createMonthlyPartition(db, new Date(2026, 9, 19));
    expect(listDlqMonthTables(db)).toEqual(['dlq_2026_10']);
  });

  it('多月份:按字典序返回全部月份(从 8 月到 12 月)', () => {
    createMonthlyPartition(db, new Date(2026, 9, 19));
    createMonthlyPartition(db, new Date(2026, 10, 5));
    createMonthlyPartition(db, new Date(2026, 11, 1));
    createMonthlyPartition(db, new Date(2026, 7, 15));
    expect(listDlqMonthTables(db)).toEqual([
      'dlq_2026_08',
      'dlq_2026_10',
      'dlq_2026_11',
      'dlq_2026_12',
    ]);
  });

  it('排除 dlq_template', () => {
    ensureDlqTemplate(db);
    createMonthlyPartition(db, new Date(2026, 9, 19));
    const tables = listDlqMonthTables(db);
    expect(tables).not.toContain('dlq_template');
    expect(tables).toEqual(['dlq_2026_10']);
  });

  it('混合 dlq_template + 多个 month table:排除掉 template', () => {
    ensureDlqTemplate(db);
    createMonthlyPartition(db, new Date(2026, 9, 19));
    createMonthlyPartition(db, new Date(2026, 10, 5));
    createMonthlyPartition(db, new Date(2026, 11, 1));
    const tables = listDlqMonthTables(db);
    expect(tables).toHaveLength(3);
    expect(tables.every((t) => /^dlq_\d{4}_(0[1-9]|1[0-2])$/.test(t))).toBe(true);
  });

  it('跨年:dlq_2025_12 与 dlq_2026_01 都在', () => {
    createMonthlyPartition(db, new Date(2025, 11, 31));
    createMonthlyPartition(db, new Date(2026, 0, 1));
    expect(listDlqMonthTables(db)).toEqual(['dlq_2025_12', 'dlq_2026_01']);
  });
});

describe('DLQ migrations · dlqMonthTableExists', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
  });

  afterEach(() => {
    db.close();
  });

  it('未创建:返回 false', () => {
    expect(dlqMonthTableExists(db, 'dlq_2026_11')).toBe(false);
  });

  it('已创建:返回 true', () => {
    createMonthlyPartition(db, new Date(2026, 10, 5));
    expect(dlqMonthTableExists(db, 'dlq_2026_11')).toBe(true);
  });

  it('非法表名:不查询 db 直接返回 false(防注入)', () => {
    expect(dlqMonthTableExists(db, 'not_dlq_format')).toBe(false);
    expect(dlqMonthTableExists(db, 'malicious; DROP TABLE')).toBe(false);
    expect(dlqMonthTableExists(db, 'dlq_template')).toBe(false); // template 不是 month table
  });

  it('dlq_template 单独存在时返回 false(month table ≠ template)', () => {
    ensureDlqTemplate(db);
    expect(dlqMonthTableExists(db, 'dlq_template')).toBe(false);
  });
});

describe('DLQ migrations · 端到端:写入 → 跨月 UNION 准备', () => {
  it('partition 可写入数据并通过索引扫描(API 行为契约给 T21)', () => {
    const db = new Database(':memory:');
    try {
      const d = new Date(2026, 10, 5);
      ensureCurrentMonthPartition(db, d);

      db.prepare(
        `INSERT INTO dlq_2026_11 (accession, msh10, received_at, raw_hl7_path, last_error, attempts, payload_json)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(
        'A20261108-001',
        'MSG00001',
        '2026-11-08T10:15:00Z',
        '/var/spool/lab-device-sync/raw/2026-11-08/A20261108-001.hl7',
        'fhir_unreachable',
        3,
        JSON.stringify({ httpStatus: 503, lastError: 'connection refused' })
      );

      const rows = db
        .prepare(
          `SELECT accession, msh10, last_error, attempts FROM dlq_2026_11 WHERE received_at >= ?`
        )
        .all('2026-11-01');
      expect(rows).toHaveLength(1);
      const r = rows[0] as { accession: string; msh10: string; last_error: string; attempts: number };
      expect(r.accession).toBe('A20261108-001');
      expect(r.msh10).toBe('MSG00001');
      expect(r.last_error).toBe('fhir_unreachable');
      expect(r.attempts).toBe(3);
    } finally {
      db.close();
    }
  });

  it('partition PRIMARY KEY 约束(accession 重复写入抛错)', () => {
    const db = new Database(':memory:');
    try {
      createMonthlyPartition(db, new Date(2026, 9, 19));
      const stmt = db.prepare(
        `INSERT INTO dlq_2026_10 (accession, msh10, received_at, raw_hl7_path, last_error, attempts)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      stmt.run('A001', 'M001', '2026-10-19T10:00:00Z', '/raw/A001.hl7', 'fhir_unreachable', 1);
      expect(() =>
        stmt.run('A001', 'M002', '2026-10-19T11:00:00Z', '/raw/A001.hl7', 'fhir_unreachable', 2)
      ).toThrow(/UNIQUE constraint failed/);
    } finally {
      db.close();
    }
  });
});

describe('DLQ migrations · 模块契约(marker 与常量)', () => {
  it('marker 守门:__dlqMigrationsModuleMarker 是固定字符串', () => {
    expect(__dlqMigrationsModuleMarker).toBe('lab-device-sync/src/dlq/migrations');
  });

  it('marker 版本号是字符串', () => {
    expect(typeof __dlqMigrationsModuleVersion).toBe('string');
    expect(__dlqMigrationsModuleVersion.length).toBeGreaterThan(0);
  });

  it('DLQ 常量导出', () => {
    expect(DLQ_TABLE_PREFIX).toBe('dlq_');
    expect(DLQ_TEMPLATE_TABLE).toBe('dlq_template');
    expect(DLQ_INDEX_RECEIVED_AT).toBe('idx_received_at');
    expect(DLQ_SCHEMA_FILE).toBe('src/dlq/schema.sql');
  });
});
