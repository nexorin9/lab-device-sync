/**
 * src/dlq/store.ts
 * DLQ Store —— 失败闭环存储层。
 *
 * 业务定位:
 *   - HL7 → MPI → LLM → FHIR 主路径中,任何阶段失败的记录必须入 DLQ
 *   - 失败**不**可静默丢弃(避免 lab-ops-console 教训 — 数据丢失)
 *   - 失败**不**自动推进业务状态(避免 lab-ops-console 教训 — 静默改数据)
 *
 * T21 交付清单:
 *   1. class DlqStore:init()/write()/read()/getByAccession()
 * T22 增量:
 *   2. async replay(accession, pipeline, options?) —— 信息科值班排障入口
 *   3. ReplayContext / ReplayPipeline / ReplayResult 类型契约
 *
 * 设计要点:
 *   - 持 better-sqlite3 连接(DI 注入,便于测试用 :memory: 替换)
 *   - write(entry, date) 跨月自动选目标表,首次写入前自动 ensure partition
 *   - read(from, to, limit) UNION ALL 所有月份表,按 received_at DESC 排序
 *   - getByAccession(accession) 单条查询跨所有月份表
 *   - replay(accession, pipeline) 读 raw_hl7_path + 重新走 pipeline,捕获
 *     异常并翻译为结构化 ReplayResult(避免异常传播到 HTTP 层导致 500)
 *   - 表名白名单严格校验(isDlqMonthTableName 防 SQL 注入)
 *   - 模块 marker 自检,防止 export 被静默删除
 *
 * 与下游契约:
 *   - HTTP 路由 GET /dlq?from=...&to=... → DlqStore.read(from, to, limit)
 *   - HTTP 路由 POST /dlq/{accession}/replay → DlqStore.replay(accession, pipeline)
 *   - pipeline 写入失败 → DlqStore.write(entry)
 *   - 运维一键重放(replay 端点):值班信息科触发,避免手工拉文件再 POST
 */

import * as fs from 'node:fs';
import type Database from 'better-sqlite3';
import { z } from 'zod';
import {
  DlqEntry as DlqEntryRow,
  ensureCurrentMonthPartition,
  getCurrentMonthTableName,
  getMonthTableName,
  isDlqMonthTableName,
  listDlqMonthTables,
  dlqMonthTableExists,
  DLQ_TABLE_PREFIX,
} from './migrations';

// ─── 入参 zod schema(防御非法字段写入 SQLite) ─────────────
/**
 * DlqEntryInput —— pipeline 写入 DLQ 时的入参。
 * 与 DlqEntry(migrations 内)字段对齐,但 payload_json / attempts 可省略。
 */
export const DlqEntryInputSchema = z.object({
  accession: z.string().min(1),
  msh10: z.string().min(1),
  received_at: z.string().min(1), // ISO8601 字符串
  raw_hl7_path: z.string().min(1),
  last_error: z.string().min(1),
  attempts: z.number().int().min(0).default(0),
  payload_json: z.string().nullable().optional(),
  reason: z.string().optional(), // OpenAPI DlqEntry 含 reason 字段(失败分类标签),作为附加元数据
});

export type DlqEntryInput = z.infer<typeof DlqEntryInputSchema>;

/**
 * 完整 DlqEntry —— read/getByAccession 返回结构(与 SQLite 行同构)。
 * reason 字段是 OpenAPI DlqEntry 必填项,但 SQLite schema.sql 中未持久化
 * (避免 schema 演化被业务术语锁定),由 payload_json 内嵌或运行时注入。
 */
export interface DlqEntryOutput extends DlqEntryRow {
  /** 失败分类标签,fhir_5xx_after_3_retries / llm_unreachable / mpi_unreachable / parse_failed / mpi_ambiguous 等 */
  reason: string;
  /** 来自 SQLite row 的表名(便于 T25 路由调试) */
  source_table?: string;
}

/**
 * write() 返回值 —— 告知调用方实际写入哪张分区表,便于 pino 审计。
 */
export interface DlqWriteResult {
  tableName: string;
  accession: string;
}

// ─── Replay 契约(T22 信息科值班排障入口)────────────────────
/**
 * 上下文 —— pipeline 在重放时拿到的元信息。
 *
 * 字段对齐 DlqEntryOutput(replay 时已从 DLQ 读到),便于 pipeline:
 *   - accession 用于 FHIR DiagnosticReport.identifier 幂等键
 *   - msh10 用于 HL7 ACK 的 MSA-2 镜像
 *   - receivedAt 用于 HTTP 响应的 replayed_at / pino 审计
 *   - lastError 用于诊断归因(首次失败原因)
 *   - reason 用于 DLQ 失败分类标签(llm_unreachable / fhir_unavailable 等)
 */
export interface ReplayContext {
  accession: string;
  msh10: string;
  receivedAt: string;
  lastError: string;
  reason: string;
}

/**
 * pipeline 回调契约 —— DlqStore 把 raw HL7 字节流 + ReplayContext
 * 交给调用方重新走主路径(Hl7 parse → MPI → LLM → FHIR POST)。
 *
 * 调用方责任:
 *   - 返回 ReplayResult(写成 true/false 都行,pipeline 自行决策)
 *   - 抛错时 DlqStore 捕获并翻译为 ReplayResult.written=false + error
 *
 * 不直接耦合具体 pipeline 实现 —— T24 落地的 processMessage 可直接适配。
 */
export type ReplayPipeline = (
  raw: Buffer,
  ctx: ReplayContext
) => Promise<ReplayResult>;

/**
 * 重放结果 —— 与 openapi.yaml components/schemas/ReplayResponse 字段对齐:
 *   required: [accession, written]
 *   optional: [fhir_id, error, replayed_at]
 * 扩展字段 reason 仅作诊断/审计,不进 OpenAPI(DLQ 内部标签)。
 */
export interface ReplayResult {
  /** 请求中的 accession(贯穿整个响应,便于客户端无歧义匹配) */
  accession: string;
  /** true 表示 FHIR POST 成功 / false 表示仍失败 */
  written: boolean;
  /** FHIR R4 资源 id(写入成功时填充) */
  fhir_id?: string;
  /** written=false 时的错误描述(简短机器可读 code / 人类可读 message 都可) */
  error?: string;
  /** 重放动作发生的时间戳(ISO 8601) */
  replayed_at: string;
  /** 原始 DLQ 条目的失败分类标签(用于诊断追溯) */
  reason?: string;
}

// ─── 错误类层级 ─────────────────────────────────────────────
/**
 * DLQ store 模块错误基类 —— 与 src/fhir/write-client.ts 错误类分层同源。
 */
export class DlqStoreError extends Error {
  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'DlqStoreError';
  }
}

/**
 * 入参校验失败 —— zod safeParse 失败。
 */
export class DlqValidationError extends DlqStoreError {
  constructor(message: string, public readonly issues: z.ZodIssue[]) {
    super(message);
    this.name = 'DlqValidationError';
  }
}

/**
 * 重复主键 —— accession 已在 DLQ 中存在(Pipeline 写入应基于 OBR-3 幂等键)。
 */
export class DlqDuplicateError extends DlqStoreError {
  constructor(
    message: string,
    public readonly accession: string,
    public readonly tableName: string
  ) {
    super(message);
    this.name = 'DlqDuplicateError';
  }
}

// ─── DlqStore 类 ───────────────────────────────────────────
/**
 * DLQ 存储类 —— 持 better-sqlite3 连接,提供 init/write/read/getByAccession。
 *
 * 关键不变量:
 *   - 表名**只能**是 isDlqMonthTableName() 通过的 dlq_YYYY_MM,绝不拼接用户输入
 *   - write() 跨月时自动 ensure 分区表存在(幂等,不会重复建表)
 *   - read()/getByAccession() 跨所有月份表(UNION ALL),不遗漏任何月份
 *   - 任何抛错**不**静默改数据:validation error 不写库;duplicate 不覆盖
 */
export class DlqStore {
  private readonly db: Database.Database;
  private currentTable: string;

  constructor(db: Database.Database, date: Date = new Date()) {
    if (!db || typeof db.prepare !== 'function') {
      throw new DlqStoreError(
        'DlqStore 构造失败:db 必须是 better-sqlite3 Database 实例'
      );
    }
    this.db = db;
    this.currentTable = getCurrentMonthTableName(date);
  }

  /**
   * 初始化:确保 dlq_template + 当月分区表存在(幂等)。
   * 必须在首次 write() 前调用一次;后续 write() 会按需自动 ensure。
   */
  init(date: Date = new Date()): string {
    this.currentTable = ensureCurrentMonthPartition(this.db, date);
    return this.currentTable;
  }

  /**
   * 写入一条 DLQ 记录。
   *
   * 行为契约:
   *   - 入参 zod 校验失败 → 抛 DlqValidationError(不写库)
   *   - 跨月写入:按 received_at 解析所属月份 → 缺失时自动 ensure 分区表
   *   - accession 已存在(Pipeline 不应重复,代表有竞态)→ 抛 DlqDuplicateError
   *   - 写入成功 → 返回 { tableName, accession }(便于 pino 审计)
   *
   * 关键不变量(避免 lab-ops-console 教训):
   *   - 表名经 isDlqMonthTableName 强校验后才拼接,绝不接受 user 输入
   *   - 失败时数据库状态不变(主键冲突由 SQLite 自动回滚当前 statement)
   */
  write(input: unknown, receivedAtDate?: Date): DlqWriteResult {
    // 入参 zod 校验
    const parsed = DlqEntryInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new DlqValidationError(
        `DLQ write 入参校验失败: ${parsed.error.issues
          .map((i) => `${i.path.join('.') || '<root>'} — ${i.message}`)
          .join('; ')}`,
        parsed.error.issues
      );
    }
    const entry = parsed.data;

    // 决定目标月份:显式 receivedAtDate 优先;否则从 entry.received_at 解析
    let targetDate: Date;
    if (receivedAtDate instanceof Date && !Number.isNaN(receivedAtDate.getTime())) {
      targetDate = receivedAtDate;
    } else {
      targetDate = parseReceivedAtToDate(entry.received_at);
    }
    const targetTable = getCurrentMonthTableName(targetDate);

    // 防御:再次校验目标表名通过命名约定
    if (!isDlqMonthTableName(targetTable)) {
      throw new DlqStoreError(
        `DLQ write 目标表名非法(内部错误): ${targetTable}`
      );
    }

    // 跨月场景下自动 ensure 分区表存在
    if (!dlqMonthTableExists(this.db, targetTable)) {
      ensureCurrentMonthPartition(this.db, targetDate);
    }

    // 序列化 payload_json(reason 字段若提供,落 payload_json 头部一行,便于运维排障)
    let payloadJsonOut = entry.payload_json ?? null;
    if (entry.reason) {
      const meta = {
        reason: entry.reason,
      };
      if (payloadJsonOut) {
        // 已存在 payload_json 时,合并 reason 字段(避免覆盖原 payload)
        try {
          const existing = JSON.parse(payloadJsonOut) as Record<string, unknown>;
          payloadJsonOut = JSON.stringify({ ...existing, reason: entry.reason });
        } catch {
          // 原 payload 不是合法 JSON,包裹成对象
          payloadJsonOut = JSON.stringify({ reason: entry.reason, raw: payloadJsonOut });
        }
      } else {
        payloadJsonOut = JSON.stringify(meta);
      }
    }

    const sql = `INSERT INTO ${targetTable}
      (accession, msh10, received_at, raw_hl7_path, last_error, attempts, payload_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)`;

    try {
      this.db
        .prepare(sql)
        .run(
          entry.accession,
          entry.msh10,
          entry.received_at,
          entry.raw_hl7_path,
          entry.last_error,
          entry.attempts,
          payloadJsonOut
        );
    } catch (err) {
      if (err instanceof Error && /UNIQUE constraint failed/.test(err.message)) {
        throw new DlqDuplicateError(
          `DLQ 主键冲突: accession=${entry.accession} 在表 ${targetTable} 已存在`,
          entry.accession,
          targetTable
        );
      }
      throw new DlqStoreError(
        `DLQ write 执行失败 (table=${targetTable}): ${err instanceof Error ? err.message : String(err)}`,
        err
      );
    }

    this.currentTable = targetTable;
    return { tableName: targetTable, accession: entry.accession };
  }

  /**
   * 按时间范围查询 DLQ 失败明细(信息科值班排障)。
   * UNION ALL 所有月份表,按 received_at DESC 排序。
   *
   * 行为契约:
   *   - from 缺失 → 默认 1 小时前(now - 1h)
   *   - to 缺失 → 默认 now
   *   - limit 默认 100,最大 1000(防止 OOM)
   *   - 无月份表 → 返回空数组
   *   - from > to → 返回空数组(不抛错)
   */
  read(
    from: string | undefined,
    to: string | undefined,
    limit: number = 100
  ): DlqEntryOutput[] {
    // 边界:limit 截断 + 默认时间窗
    const safeLimit = Math.max(0, Math.min(1000, Math.floor(limit)));
    const toDate = to ? new Date(to) : new Date();
    const fromDate = from
      ? new Date(from)
      : new Date(toDate.getTime() - 60 * 60 * 1000); // 默认 1h
    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
      return [];
    }
    if (fromDate.getTime() > toDate.getTime()) {
      return [];
    }

    const tables = listDlqMonthTables(this.db);
    if (tables.length === 0) return [];

    // 跨月 UNION:每张表的 WHERE 各自绑定一份 from/to 参数
    const params: unknown[] = [];
    const selects = tables.map((t) => {
      params.push(fromDate.toISOString(), toDate.toISOString());
      return (
        `SELECT '${t}' AS source_table, accession, msh10, received_at, ` +
        `raw_hl7_path, last_error, attempts, payload_json ` +
        `FROM ${t} WHERE received_at >= ? AND received_at <= ?`
      );
    });

    const sql = `${selects.join(' UNION ALL ')} ORDER BY received_at DESC LIMIT ?`;
    params.push(safeLimit);

    const rows = this.db.prepare(sql).all(...params) as DlqEntryRow[];
    return rows.map((row) => decorateWithReason(row));
  }

  /**
   * 单条查询:按 accession 跨所有月份表查找。
   * 用于 POST /dlq/{accession}/replay 与诊断排查。
   *
   * 行为契约:
   *   - accession 缺失/空字符串 → 返回 null(不抛错)
   *   - 跨所有月份表 UNION ALL,匹配第一条返回(DLQ 中同一 accession 仅一份)
   *   - 未找到 → 返回 null
   */
  getByAccession(accession: string): DlqEntryOutput | null {
    if (typeof accession !== 'string' || accession.length === 0) {
      return null;
    }

    const tables = listDlqMonthTables(this.db);
    if (tables.length === 0) return null;

    // 每张表都需要一个 ? 占位
    const params = tables.map(() => accession);
    const selects = tables.map(
      (t) =>
        `SELECT '${t}' AS source_table, accession, msh10, received_at, ` +
        `raw_hl7_path, last_error, attempts, payload_json ` +
        `FROM ${t} WHERE accession = ?`
    );
    const sql = `${selects.join(' UNION ALL ')} LIMIT 1`;

    const row = this.db.prepare(sql).get(...params) as DlqEntryRow | undefined;
    if (!row) return null;
    return decorateWithReason(row);
  }

  /**
   * 当前活跃月份表(最后一次 write 或 init 决定的)。
   * 供 pino 审计与调试输出。
   */
  getCurrentTable(): string {
    return this.currentTable;
  }

  /**
   * 当前 db 中所有月份表名(只读视图,供运维/调试)。
   */
  listAllTables(): string[] {
    return listDlqMonthTables(this.db);
  }

  /**
   * 失败重放 —— 信息科值班排障一键入口。
   *
   * 行为契约:
   *   - accession 在 DLQ 中找不到 → 立即返回 {written:false, error:'not_found'}
   *     (不抛错,便于 HTTP 层映射 404 而非 500)
   *   - rawReader 读 raw_hl7_path 抛错(ENOENT / EACCES 等)→ 返回
   *     {written:false, error:'failed_to_read_raw_hl7: ...'}
   *     (raw_hl7_path 可能是 pipeline 写入时约定的本地路径,值班机器若重启
   *     文件可能已清;不抛 500,便于运维区分"文件丢失"vs"重放失败")
   *   - pipeline 抛错 → 捕获并翻译为 {written:false, error: <message>}
   *     (pipeline 是 async,caller 期望永不抛到 HTTP 层)
   *   - pipeline 返回的 written=false 但带 error → 透传,不再二次包装
   *   - 成功 → 透传 pipeline 返回的 fhir_id(若有)
   *   - 无论结果如何,response.reason 优先保留 pipeline 给出的 reason,
   *     兜底为原始 DLQ 条目的 reason,便于审计追溯
   *
   * 选项注入:
   *   - rawReader(path) → Buffer:便于测试注入(默认 fs.readFileSync)
   *   - now() → Date:便于测试固定时间戳(默认 () => new Date())
   *
   * 关键不变量:
   *   - 永不抛错到调用方(异常被翻译为 ReplayResult.written=false)
   *   - 永不静默丢失 DLQ 记录(replay 不会删除原 DLQ 条目;
   *     若要清除,需后续 DlqStore.purge 单独实现,与 replay 解耦)
   *   - 表名 / accession 仍走白名单路径,绝不在 SQL 拼接
   */
  async replay(
    accession: string,
    pipeline: ReplayPipeline,
    options?: {
      rawReader?: (path: string) => Buffer;
      now?: () => Date;
    }
  ): Promise<ReplayResult> {
    const nowFn = options?.now ?? ((): Date => new Date());
    const replayedAt = nowFn().toISOString();

    // 防御:空 accession 视同 not_found(getByAccession 已处理,但提前收敛可读性)
    if (typeof accession !== 'string' || accession.length === 0) {
      return {
        accession: typeof accession === 'string' ? accession : '',
        written: false,
        error: 'not_found',
        replayed_at: replayedAt,
      };
    }

    const entry = this.getByAccession(accession);
    if (!entry) {
      return {
        accession,
        written: false,
        error: 'not_found',
        replayed_at: replayedAt,
      };
    }

    // 读取 raw HL7 —— 默认 fs.readFileSync;测试可注入 in-memory 模拟
    const reader = options?.rawReader ?? ((p: string): Buffer => fs.readFileSync(p));
    let raw: Buffer;
    try {
      raw = reader(entry.raw_hl7_path);
    } catch (err) {
      return {
        accession,
        written: false,
        error: `failed_to_read_raw_hl7: ${
          err instanceof Error ? err.message : String(err)
        }`,
        replayed_at: replayedAt,
        reason: entry.reason,
      };
    }

    // 防御:reader 返回非 Buffer(理论不会发生但防 caller 误用)
    if (!Buffer.isBuffer(raw)) {
      return {
        accession,
        written: false,
        error: `invalid_raw_hl7: expected Buffer, got ${typeof raw}`,
        replayed_at: replayedAt,
        reason: entry.reason,
      };
    }

    const ctx: ReplayContext = {
      accession: entry.accession,
      msh10: entry.msh10,
      receivedAt: entry.received_at,
      lastError: entry.last_error,
      reason: entry.reason,
    };

    try {
      const pipelineResult = await pipeline(raw, ctx);
      // 防御:pipeline 未按契约返回 → 翻译为失败而非 undefined 透传
      if (
        !pipelineResult ||
        typeof pipelineResult !== 'object' ||
        typeof pipelineResult.written !== 'boolean'
      ) {
        return {
          accession,
          written: false,
          error: 'invalid_pipeline_result: missing {written:boolean}',
          replayed_at: replayedAt,
          reason: entry.reason,
        };
      }
      return {
        accession,
        written: pipelineResult.written,
        fhir_id: pipelineResult.fhir_id,
        error: pipelineResult.error,
        replayed_at: replayedAt,
        reason: pipelineResult.reason ?? entry.reason,
      };
    } catch (err) {
      return {
        accession,
        written: false,
        error: err instanceof Error ? err.message : String(err),
        replayed_at: replayedAt,
        reason: entry.reason,
      };
    }
  }

  /**
   * 关闭底层数据库连接(委托 better-sqlite3 close)。
   * 测试时 :memory: db 显式关闭便于资源回收。
   */
  close(): void {
    try {
      this.db.close();
    } catch {
      // 幂等关闭:已经关闭的不再抛错
    }
  }
}

// ─── 内部辅助函数 ────────────────────────────────────────
/**
 * 解析 received_at 字符串为 Date 对象。
 * 失败时返回当前时间(fallback);由 write() 据此选目标月份表。
 *
 * 不抛错原因:Pipeline 上游的 Hl7ParseError 已经把非法时间挡在外面,
 * DLQ 层只兜底"非预期但仍要落库"场景。
 */
function parseReceivedAtToDate(receivedAt: string): Date {
  const d = new Date(receivedAt);
  if (Number.isNaN(d.getTime())) {
    return new Date();
  }
  return d;
}

/**
 * 把 SQLite 行 + payload_json 内嵌 reason 字段合并为 DlqEntryOutput。
 * 若 payload_json 缺失或非 JSON,reason 默认为 last_error 前缀分类或 'unknown'。
 */
function decorateWithReason(row: DlqEntryRow): DlqEntryOutput {
  let reason: string | undefined;
  if (row.payload_json) {
    try {
      const parsed = JSON.parse(row.payload_json) as { reason?: unknown };
      if (typeof parsed.reason === 'string' && parsed.reason.length > 0) {
        reason = parsed.reason;
      }
    } catch {
      // payload_json 非合法 JSON:留 reason undefined,由默认值兜底
    }
  }
  if (!reason) {
    reason = deriveReasonFromLastError(row.last_error);
  }
  const out: DlqEntryOutput = {
    accession: row.accession,
    msh10: row.msh10,
    received_at: row.received_at,
    raw_hl7_path: row.raw_hl7_path,
    last_error: row.last_error,
    attempts: row.attempts,
    payload_json: row.payload_json,
    reason,
    source_table: (row as DlqEntryRow & { source_table?: string }).source_table,
  };
  return out;
}

/**
 * 从 last_error 文本推导 reason 分类(运维排障最常用)。
 * 规则:取 last_error 中第一个以小写字母+下划线开头的 token,作为 reason 兜底。
 * 若无法解析,返回 'unknown'。
 */
function deriveReasonFromLastError(lastError: string): string {
  if (typeof lastError !== 'string' || lastError.length === 0) {
    return 'unknown';
  }
  const m = lastError.match(/\b([a-z][a-z0-9_]{2,})\b/);
  return m?.[1] ?? 'unknown';
}

// ─── 模块完整性自检(marker 与版本号)─────────────────────
export const __dlqStoreModuleMarker = 'lab-device-sync/src/dlq/store';
export const __dlqStoreModuleVersion = '0.2.0';

// ─── 模块 exports 列表(便于测试断言一致性)─────────────────
export const __dlqStoreModuleExports = [
  'DlqStore',
  'DlqStoreError',
  'DlqValidationError',
  'DlqDuplicateError',
  'DlqEntryInput',
  'DlqEntryInputSchema',
  'DlqEntryOutput',
  'DlqWriteResult',
  'ReplayContext',
  'ReplayPipeline',
  'ReplayResult',
  'replayDlqEntry', // 工厂:从配置 + pipeline 构造 bound replay(给 T25 routes 用)
  '__dlqStoreModuleMarker',
  '__dlqStoreModuleVersion',
  '__dlqStoreModuleExports',
] as const;

// ─── 工厂:bound replay(给 HTTP 路由层使用)─────────────────
/**
 * 把 DlqStore 实例 + pipeline 绑成单一函数,签名与 HTTP 路由 handler
 * 解耦:
 *   POST /dlq/{accession}/replay
 *     → handleDlqReplay(req, res)
 *     → boundReplay(req.params.accession)
 *
 * 设计意图:T25 路由层只需注入一个 BoundReplay 函数,
 * 无需自己构造 options;options 由 DlqStore 内部默认值接管。
 */
export function replayDlqEntry(
  store: DlqStore,
  pipeline: ReplayPipeline,
  options?: {
    rawReader?: (path: string) => Buffer;
    now?: () => Date;
  }
): (accession: string) => Promise<ReplayResult> {
  return (accession: string): Promise<ReplayResult> =>
    store.replay(accession, pipeline, options);
}

// 防止 frozen prototype 引起 instanceof 检查异常(与 fhir-write-client 同源模式)
Object.freeze(DlqStoreError.prototype);
Object.freeze(DlqValidationError.prototype);
Object.freeze(DlqDuplicateError.prototype);