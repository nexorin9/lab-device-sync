/**
 * src/dlq/migrations.ts
 * 失败闭环存储 —— SQLite 按月分区表的迁移/创建工具
 *
 * 业务定位:
 *   - HL7 → MPI → LLM → FHIR 主路径中,任何阶段失败的记录必须入 DLQ,
 *     不可静默丢弃,也**不**自动推进业务状态(避免 lab-ops-console 教训)
 *   - DLQ 写入与重放都依赖稳定可推理的 schema;按月分区:
 *       1) 避免单表爆炸(每日几十~几百 HL7 流量,日积月累几十万行)
 *       2) 老月份可独立归档/导出(运维一月一次)
 *       3) 跨月查询用 UNION ALL 拼接,索引命中率高(每分区局部 idx_received_at)
 *
 * 命名约定:
 *   - dlq_template       — schema-only template(无数据,工程参考)
 *   - dlq_{YYYY}_{MM}     — 按月物理分区,YYYY=4 位年份,MM=01-12(补零)
 *
 * 与下游契约:
 *   - T21 DlqStore.write/read/getByAccession  使用相同表名规则
 *   - T22 replay(accession) 也通过本模块的命名约定定位 raw HL7 文件
 *
 * 设计要点:
 *   - 字节级的 DDL 由 buildMonthlyPartitionDdl(tableName) 生成,避免 LIKE 语法
 *     兼容性差异;schema.sql 仅作文档/可读版本
 *   - 命名约定用正则强校验(isDlqMonthTableName),防止 SQL 注入
 *   - 启动期仅确保当月分区存在(on-demand 按需建表,月初写入时即时建表)
 */

import type Database from 'better-sqlite3';

// ─── 常量 ──────────────────────────────────────────────────────
export const DLQ_TABLE_PREFIX = 'dlq_';
export const DLQ_TEMPLATE_TABLE = 'dlq_template';
export const DLQ_INDEX_RECEIVED_AT = 'idx_received_at';
export const DLQ_SCHEMA_FILE = 'src/dlq/schema.sql';

/**
 * DLQ 行字段契约 —— 与 schema.sql dlq_template 同构。
 * pipeline / store 层都用这个类型做序列化/反序列化,zod schema 在 store.ts 落,
 * 此处只暴露原始 string/number 给 better-sqlite3。
 */
export interface DlqEntry {
  accession: string;
  msh10: string;
  received_at: string;
  raw_hl7_path: string;
  last_error: string;
  attempts: number;
  payload_json: string | null;
}

// ─── 命名工具 ──────────────────────────────────────────────────
/**
 * 把 (year, month) 转成 dlq_YYYY_MM 物理表名。
 * 严格校验 month ∈ [1, 12],非法则抛错(防范围越界)。
 */
export function getMonthTableName(year: number, month: number): string {
  if (!Number.isInteger(year)) {
    throw new Error(`DLQ: year must be integer, got ${year}`);
  }
  if (!Number.isInteger(month) || month < 1 || month > 12) {
    throw new Error(`DLQ: month must be integer 1-12, got ${month}`);
  }
  const yyyy = String(year).padStart(4, '0');
  const mm = String(month).padStart(2, '0');
  return `${DLQ_TABLE_PREFIX}${yyyy}_${mm}`;
}

/**
 * 取某个 Date 对应的当月分区表名(本地时区:与院内值班一致)。
 * 默认 new Date();参数 date 主要给单测做时间边界。
 */
export function getCurrentMonthTableName(date: Date): string {
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new Error(`DLQ: invalid Date instance`);
  }
  return getMonthTableName(date.getFullYear(), date.getMonth() + 1);
}

/**
 * 校验表名严格遵守 dlq_YYYY_MM 命名约定(防 SQL 注入白名单外拼接)。
 */
export function isDlqMonthTableName(name: unknown): name is string {
  if (typeof name !== 'string') return false;
  return /^dlq_\d{4}_(0[1-9]|1[0-2])$/.test(name);
}

// ─── DDL 构建(避免 LIKE 语法兼容问题) ─────────────────────────
/**
 * 构造 dlq_template 的 CREATE TABLE IF NOT EXISTS DDL。
 * 模板表始终保持空;物理写入走分区表。
 */
export function buildTemplateTableDdl(): string {
  return [
    `CREATE TABLE IF NOT EXISTS ${DLQ_TEMPLATE_TABLE} (`,
    '  accession       TEXT     PRIMARY KEY,',
    '  msh10           TEXT     NOT NULL,',
    '  received_at     TEXT     NOT NULL,',
    '  raw_hl7_path    TEXT     NOT NULL,',
    '  last_error      TEXT     NOT NULL,',
    '  attempts        INTEGER  NOT NULL DEFAULT 0,',
    '  payload_json    TEXT',
    ')',
  ].join('\n');
}

/**
 * 构造指定表名的按月分区 DDL(包含 idx_received_at 索引)。
 * 输入表名必须通过 isDlqMonthTableName 校验,否则抛错(防 SQL 注入)。
 */
export function buildMonthlyPartitionDdl(tableName: string): string {
  if (!isDlqMonthTableName(tableName)) {
    throw new Error(
      `DLQ: invalid partition table name "${tableName}", must match dlq_YYYY_MM`
    );
  }
  return [
    `CREATE TABLE IF NOT EXISTS ${tableName} (`,
    '  accession       TEXT     PRIMARY KEY,',
    '  msh10           TEXT     NOT NULL,',
    '  received_at     TEXT     NOT NULL,',
    '  raw_hl7_path    TEXT     NOT NULL,',
    '  last_error      TEXT     NOT NULL,',
    '  attempts        INTEGER  NOT NULL DEFAULT 0,',
    '  payload_json    TEXT',
    ');',
    `CREATE INDEX IF NOT EXISTS ${DLQ_INDEX_RECEIVED_AT} ON ${tableName} (received_at);`,
  ].join('\n');
}

// ─── 迁移函数 ──────────────────────────────────────────────────
/**
 * 确保 dlq_template 表存在(幂等)。
 * 模板表始终为空,用于工程参考;每月分区表是该 DDL 的物理实例。
 */
export function ensureDlqTemplate(db: Database.Database): void {
  db.exec(buildTemplateTableDdl());
}

/**
 * 为指定 Date 所属月份创建物理分区表(幂等)。
 * 返回新建(或已存在)的表名,便于 caller 串到上层逻辑。
 */
export function createMonthlyPartition(
  db: Database.Database,
  date: Date
): string {
  const tableName = getCurrentMonthTableName(date);
  db.exec(buildMonthlyPartitionDdl(tableName));
  return tableName;
}

/**
 * 综合迁移:启动期确保 template + 当月分区存在。
 * 默认 date = new Date(2026, 9, 19) 等指定时刻可注入用于测试;不传则当前时刻。
 */
export function ensureCurrentMonthPartition(
  db: Database.Database,
  date: Date = new Date()
): string {
  ensureDlqTemplate(db);
  return createMonthlyPartition(db, date);
}

// ─── sqlite_master 反射 ────────────────────────────────────────
/**
 * 列出 db 内所有按月分区表(已排序,排除 dlq_template)。
 * 返回 schema 真实存在且遵守命名约定的表名,供 store.ts::read 跨月 UNION 用。
 *
 * LIKE pattern 选用宽松 'dlq_%_%'(dlq_ + 任意 + _% 后缀),严格匹配交由
 * isDlqMonthTableName 正则过滤。直接写严格 LIKE 需要 ESCAPE 子句 + 转义,
 * 与宽松+正则等价且可读性更好。
 */
export function listDlqMonthTables(db: Database.Database): string[] {
  const stmt = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'dlq_%_%' AND name != 'dlq_template'"
  );
  const rows = stmt.all() as Array<{ name: string }>;
  return rows
    .map((r) => r.name)
    .filter(isDlqMonthTableName)
    .sort();
}

/**
 * 判断某表名是否在 db 中真实存在(sqlite_master 查询)。
 */
export function dlqMonthTableExists(
  db: Database.Database,
  tableName: string
): boolean {
  if (!isDlqMonthTableName(tableName)) return false;
  const row = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name = ?")
    .get(tableName);
  return row !== undefined;
}

// ─── 模块 marker(自检,阻止 T21 增量代码被静默删除) ─────────────
export const __dlqMigrationsModuleMarker = 'lab-device-sync/src/dlq/migrations';
export const __dlqMigrationsModuleVersion = '0.1.0';
