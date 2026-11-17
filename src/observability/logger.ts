/**
 * src/observability/logger.ts
 * 区域检验互联互通 —— pino 结构化日志底座。
 *
 * 业务定位（lab-ops-console 教训对照 — 接口停在配置层/可观测性为零）：
 *   - 这是产品级运行时可观测性底座，不是配置占位
 *   - 所有 pipeline / DLQ / FHIR / LLM / MPI 阶段都通过本模块统一落到结构化 JSON 日志
 *   - 由 T24 pipeline + T25 路由接线消费；本任务仅产出基础设施
 *
 * 关键契约：
 *   - 默认字段（base）: service, version（pino 自动注入;time 由 timestamp 函数注入 ISO8601）
 *   - 业务常用 per-call 字段（由 caller 显式提供）: stage / accessionNumber / msh10 / fhir_id / latency
 *   - logStage(logger, stage, fields) 辅助：保证 stage 字段一定出现于日志条目
 *
 * 设计原则：
 *   - 凭据不入日志：base 不带 token / apiKey
 *   - 单一 pino 实例由 buildLogger(cfg) 工厂产出；后续模块按需 pino.child() 派生
 *   - 测试态可注入 destination stream 或 LOG_LEVEL=silent 抑制输出
 */

import pino, { type Logger, type DestinationStream } from 'pino';
import type { AppConfig } from '../config';

// ─── 模块契约 ──────────────────────────────────────────────

/**
 * 业务侧高频附加字段集合。
 * 注释约定：caller 在写日志时按本接口填字段，便于跨模块搜索 / Grafana 仪表盘聚合。
 */
export interface LogFields {
  /** 当前消息 accession 号（OBR-3），如 "A20261108-001" */
  accessionNumber?: string;
  /** MSH-10 消息控制 ID，便于对应单条 HL7 入站 */
  msh10?: string;
  /** FHIR 写入成功的资源 ID，如 "DiagnosticReport/abc123" */
  fhir_id?: string;
  /** 端到端处理时延毫秒 */
  latency?: number;
  /** pipeline 阶段标签 / HTTP 路径 / 失败分类标签等 */
  stage?: string;
  /** 任意附加字段 */
  [extra: string]: unknown;
}

// ─── logger 工厂 ──────────────────────────────────────────────

/**
 * 从 AppConfig 构建 pino 实例。
 *
 * 不耦合 pino-pretty（生产环境由 systemd/docker journald 接管 JSON 解析）；
 * dev 环境可由 `pino-pretty` CLI 后续管道拼接。
 *
 * @param cfg  全应用配置（LOG_LEVEL / SERVICE_VERSION 字段决定实例行为）
 * @param destination 可选 destination 流；缺省指向 stdout。
 *                    pino 要求 destination 作为构造期第二参数（不能放进 LoggerOptions），
 *                    因此 buildLogger 也只暴露这一种"测试用覆盖"通道。
 */
export function buildLogger(cfg: AppConfig, destination?: DestinationStream): Logger {
  const opts: pino.LoggerOptions = {
    level: cfg.LOG_LEVEL,
    base: {
      service: 'lab-device-sync',
      version: cfg.SERVICE_VERSION,
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };
  return destination ? pino(opts, destination) : pino(opts);
}

// ─── stage 字段辅助 ──────────────────────────────────────────────

/**
 * 统一写"阶段"日志 —— 业务模块推荐用法：
 *
 *   logStage(logger, 'hl7_received', { accessionNumber: 'A20261108-001', msh10: 'MSG00001' });
 *
 * 替代 `logger.info({ stage: 'hl7_received', ... }, '...')` 这种散落写法。
 *
 * - 不抛错（即便 logger 配置错误也最多沉默 — 由 pino 内部处理）
 * - 始终包含 stage 字段（便于 Grafana 按 stage 过滤聚合）
 * - message 字段默认等于 stage 字符串，避免双重信息；如需更具体可改用 logger.info 自行覆盖
 *
 * @param logger pino 实例
 * @param stage  阶段标签（如 'hl7_received' / 'mpi_resolved' / 'fhir_post' / 'ack_sent'）
 * @param fields 业务附加字段；如已包含 stage 字段将被覆盖（防止 caller 误传）
 */
export function logStage(logger: Logger, stage: string, fields: LogFields = {}): void {
  // 防御性：stage 必为非空字符串
  const safeStage = typeof stage === 'string' && stage.length > 0 ? stage : 'unknown_stage';
  // 防止 caller 误传 stage 字段覆盖本字段
  const { stage: _ignored, ...rest } = fields;
  void _ignored;
  logger.info({ stage: safeStage, ...rest }, safeStage);
}

/**
 * 写一条 stage=warning 日志 —— 与 logStage 同接口约定，仅日志级别为 warn。
 * 用途：模型不可达 / MPI ambiguous / 退避重试 等可恢复异常路径。
 */
export function logStageWarn(logger: Logger, stage: string, fields: LogFields = {}): void {
  const safeStage = typeof stage === 'string' && stage.length > 0 ? stage : 'unknown_stage';
  const { stage: _ignored, ...rest } = fields;
  void _ignored;
  logger.warn({ stage: safeStage, ...rest }, safeStage);
}

/**
 * 写一条 stage=error 日志 —— 与 logStage 同接口约定，仅日志级别为 error。
 * 用途：FHIR 5xx 退避后 / parse_failed / DLQ 写入失败等不可恢复异常。
 */
export function logStageError(logger: Logger, stage: string, fields: LogFields = {}): void {
  const safeStage = typeof stage === 'string' && stage.length > 0 ? stage : 'unknown_stage';
  const { stage: _ignored, ...rest } = fields;
  void _ignored;
  logger.error({ stage: safeStage, ...rest }, safeStage);
}

// ─── 模块完整性自检 ──────────────────────────────────────────────
export const __observabilityLoggerModuleMarker = 'lab-device-sync/src/observability/logger';
export const __observabilityLoggerModuleVersion = '0.1.0';
