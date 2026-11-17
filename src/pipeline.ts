/**
 * src/pipeline.ts
 * 区域检验互联互通 —— 产品级主路径编排（Phase 1-3 已论证的 HL7 → MPI → LLM → FHIR 主路径在此收口）。
 *
 * 业务定位（T24）：
 *   - 这是 lab-device-sync 的核心业务流 —— 所有真实 HL7 入站消息必经 processMessage 编排
 *   - 阶段序列：received → parsed → mpi_resolved → normalized → written | dlq
 *   - 每阶段写 pino 结构化日志（stage 字段统一），便于 Grafana 按 stage 过滤聚合
 *   - 失败不静默改数据：所有失败 → DlqStore.write() + HL7 AE ACK（或 AA ACK 用于分歧态）
 *   - 5xx 走 FhirWriteClient 内置退避（500ms/1.5s/3s 三角数列）；退避后仍失败 → DLQ
 *   - 模型不可达走 normalizeObxWithFallback 降级路径 → 主路径不阻塞 → DLQ llm_unreachable
 *   - 歧义 MPI（ambiguous / needs_review）不写 FHIR 主资源 → DLQ mpi_ambiguous / mpi_needs_review 等待人工复核
 *
 * 设计要点（避免 lab-ops-console 教训 — 接口停在文档层 / 静默改数据）：
 *   - 所有依赖通过 deps 注入：logger / counters / dlqStore / mpiSearch / obxNormalizer / fhirWriteClient / writeRawHl7
 *   - raw HL7 字节先存盘到 cfg.DLQ_RAW_HL7_DIR，再走 pipeline；写入失败 → 立即 AE ACK 不写 DLQ（运维排障时原始字节可回放）
 *   - 全链路 latency 记录到 RollingCounters（inc/recordLatency），/stats 暴露 p50/p95/max
 *   - pipeline 不直接耦合 pino / ModelGateway / FhirWriteClient SDK —— 业务层通过依赖注入对接
 *   - 异常路径全部走 DLQ + ACK，不静默 swallow；2xx 走 AA ACK + counters.written++
 *
 * 与上下游契约（T22 replay / T25 routes）：
 *   - dlqReplayResult 形态与 src/dlq/store.ts → ReplayResult 对齐
 *   - pipeline result 形态与业务契约对齐（status/latencyMs/parsed/mpi/normalized/fhir/dlq/ack）
 *   - processMessage(raw, ctx) 签名适配 ReplayPipeline（msh10/receivedAt 与 ReplayContext 兼容）
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Logger } from 'pino';

import { buildPatient } from './fhir/patient';
import { buildDiagnosticReport } from './fhir/diagnostic-report';
import {
  batchBuildObservations,
} from './fhir/observation';
import {
  FhirWriteClient,
  FhirError,
  FhirUnavailableError,
} from './fhir/write-client';
import {
  DlqStore,
  type ReplayResult,
} from './dlq/store';
import { logStage, logStageWarn, logStageError } from './observability/logger';
import type { RollingCounters } from './observability/counters';

import {
  Hl7ParseError,
  type HL7Message,
  type OBXSegment,
} from './hl7/types';
import { parseHl7Message } from './hl7/parser';
import {
  resolvePatient,
  type MpiResult,
  type PatientInput,
} from './mpi/resolver';
import type { FhirSearchClient } from './mpi/fhir-search';
import {
  normalizeObxWithFallback,
  type ObxNormalized,
} from './llm/obx-normalizer';
import type { ModelGateway } from './llm/model-gateway';

// ─── 业务类型与契约 ──────────────────────────────────────────

/**
 * pipeline 上下文 —— 跨阶段串联的元信息。
 * 字段对齐 DlqStore.replay 时的 ReplayContext，便于重放路径复用同一签名。
 */
export interface PipelineContext {
  /** MSH-10 control id（HL7 ACK MSA-2 镜像） */
  msh10: string;
  /** HL7 入站接收时间（ISO 8601） */
  receivedAt: string;
  /** 远端 socket 标识（便于审计追溯，可选） */
  remoteAddress?: string;
  /** 重放时携带的原始 DLQ 元信息（replay 路径才存在，避免主路径污染） */
  replay?: {
    accession: string;
    receivedAt: string;
    lastError: string;
    reason: string;
  };
}

/**
 * PipelineResult —— 阶段结果汇总（业务层 + /healthz 可见）。
 * - status: 'written' | 'dlq' | 'parsed_only'（parse 失败但仍需 ACK）
 * - 分阶段字段：parsed / mpi / normalized / fhir（FHIR 资源 + id）/ dlq / ack
 */
export interface PipelineResult {
  status: 'written' | 'dlq' | 'parsed_only';
  /** 全链路 latency ms（received → ack/dlq） */
  latencyMs: number;
  accession?: string;
  msh10: string;
  parsed?: { hl7: HL7Message };
  mpi?: { status: MpiResult['status']; candidateCount?: number };
  normalized?: { obxCount: number; fallbackCount: number; loincNormalizedCount: number };
  fhir?: {
    patientId?: string;
    diagnosticReportId?: string;
    observationIds: string[];
  };
  dlq?: { accession: string; reason: string; tableName: string };
  ack?: { kind: 'AA' | 'AE'; errorCode?: string };
  error?: { stage: string; message: string };
}

/**
 * Pipeline 依赖注入 —— 业务模块只依赖 deps（不直连环境变量）。
 *
 * 设计要点：
 *   - 所有客户端（mpiSearch / fhirWrite / modelGateway）由调用方构造并注入
 *   - 本模块不耦合 Express / HL7 server / DLQ store 的具体实现，仅消费契约
 *   - raw HL7 写入 rawWriter 注入（默认 fs.writeFileSync），测试可注入 in-memory 模拟
 */
export interface PipelineDeps {
  logger: Logger;
  counters: RollingCounters;
  dlqStore: DlqStore;
  mpiSearch: FhirSearchClient;
  modelGateway: ModelGateway;
  fhirWriteClient: FhirWriteClient;
  /** raw HL7 字节落地（用于 replay 端点读取），默认 fs.writeFileSync */
  rawWriter?: (accession: string, raw: Buffer) => Promise<string>;
  /** raw HL7 目录（用于 rawWriter 默认实现），default = cfg.DLQ_RAW_HL7_DIR */
  rawHl7Dir?: string;
  /** 时间源（测试可注入） */
  now?: () => Date;
}

/**
 * Adapter —— 把 FhirSearchClient.searchPatients 转成 resolver 期望的 SearchPatientsFn。
 * 签名对齐 resolver.ts:`(input: PatientInput) => Promise<PatientCandidate[]>`
 */
async function adaptMpiSearch(
  client: FhirSearchClient,
  input: PatientInput
): Promise<Awaited<ReturnType<FhirSearchClient['searchPatients']>>> {
  return client.searchPatients({
    identifier: input.identifier,
    familyName: input.familyName,
    givenName: input.givenName,
    birthDate: input.birthDate,
  });
}

// ─── HL7 → PatientInput 适配 ──────────────────────────────────

/**
 * 从解析后的 HL7Message 构造 PatientInput（resolver 入参）。
 * PID-3 identifier 缺失时 identifier 为空串，由 resolver 走 needs_review 路径。
 */
function buildPatientInputFromHl7(hl7: HL7Message): PatientInput {
  return {
    identifier: hl7.pid.identifier ?? '',
    familyName: hl7.pid.familyName ?? '',
    givenName: hl7.pid.givenName ?? '',
    birthDate: hl7.pid.birthDate ?? '',
    sex: hl7.pid.sex ?? '',
    identifierIssuer: '',
  };
}

// ─── raw HL7 落盘（replay 数据基础）───────────────────────────

/**
 * 把 raw HL7 字节落到 rawHl7Dir 下，文件名 = accession + 时间戳。
 * 文件路径写入 DLQ 行 raw_hl7_path，T22 replay 时读回。
 *
 * 返回 raw_hl7_path 字符串；落盘失败抛错（Pipeline 据此走 AE ACK 不写 DLQ）。
 */
async function defaultRawWriter(
  accession: string,
  raw: Buffer,
  dir: string
): Promise<string> {
  // 防 unsafe：表名/文件名仅允许 [-_a-zA-Z0-9]
  const safe =
    accession.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'unnamed';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const fileName = `${safe}-${stamp}.hl7`;
  const fullPath = path.join(dir, fileName);
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(fullPath, raw);
  return fullPath;
}

// ─── 主入口：processMessage ──────────────────────────────────

/**
 * 处理一条 HL7 v2 入站消息（产品级主路径编排）。
 *
 * 阶段序列与契约：
 *   1. received     —— counters.received++ + logStage('hl7_received')
 *   2. parsed       —— 调 parseHl7Message；抛 Hl7ParseError → DLQ parse_failed + AE ACK
 *   3. mpi_resolved —— 调 resolvePatient；ambiguous/needs_review 状态分流
 *   4. normalized   —— 调 normalizeObxWithFallback（每条 OBX）
 *      loinc_normalized=false → 主路径仍走 FHIR + DLQ llm_unreachable（追加 DLQ 提醒）
 *   5. fhir_build   —— 构造 Patient / DiagnosticReport / Observation 三类 FHIR 资源
 *   6. written      —— FhirWriteClient.post 成功
 *   7. ack          —— 写 AA / AE ACK
 *
 * 异常矩阵：
 *   - parse_failed          → DLQ reason='parse_failed'        + AE ACK
 *   - mpi_unreachable       → DLQ reason='mpi_unreachable'     + AE ACK（重试退避后仍失败）
 *   - mpi_ambiguous         → DLQ reason='mpi_ambiguous'       + AA ACK（仍 ACK 告知对端已收到但需人工复核）
 *   - mpi_needs_review      → DLQ reason='mpi_needs_review'    + AA ACK（同上）
 *   - llm_unreachable       → 主路径仍走 FHIR + DLQ reason='llm_unreachable' (副 DLQ 记录) + AA ACK
 *   - fhir_unavailable      → DLQ reason='fhir_unavailable'    + AE ACK（退避后仍 5xx）
 *   - fhir_client_error     → DLQ reason='fhir_client_error'   + AE ACK（4xx 业务请求错误）
 *
 * 关键不变量：
 *   - 任一阶段失败**不**静默丢数据（除 raw 落盘失败这种机械故障 —— 记录后报 AE ACK）
 *   - 任何失败**不**写 HL7 AA ACK；测试可借 HL7 ACK kind 断言降级路径是否走通
 *   - 全链路 latency 落到 counters.recordLatency，便于 /stats 暴露
 *   - processMessage 不抛错到 caller（caller 通常是 HL7 socket handler，吞错会丢消息）；
 *     永远返回 PipelineResult
 */
export async function processMessage(
  raw: Buffer,
  ctx: PipelineContext,
  deps: PipelineDeps
): Promise<PipelineResult> {
  const startedAt = (deps.now ?? ((): Date => new Date()))().getTime();
  const counters = deps.counters;
  const logger = deps.logger;

  counters.inc('received');
  logStage(logger, 'hl7_received', {
    msh10: ctx.msh10,
    remoteAddress: ctx.remoteAddress,
  });

  // ── raw HL7 落盘：失败立即 AE ACK 不写 DLQ（运维排障）──
  let rawPath = '';
  try {
    rawPath = await (deps.rawWriter ?? defaultRawHl7Writer)(
      ctx.replay?.accession ?? ctx.msh10,
      raw,
      deps.rawHl7Dir ?? './data/raw'
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logStageError(logger, 'raw_write_failed', {
      msh10: ctx.msh10,
      error: message,
    });
    counters.inc('parse_failed');
    return finalizeFailure({
      counters,
      logger,
      startedAt,
      msh10: ctx.msh10,
      errorStage: 'raw_write_failed',
      errorMessage: message,
      ackKind: 'AE',
      errorCode: '206',
      dlq: false,
    });
  }

  // ── Stage 2: parse（zod 二验 + 段分发）──────────────
  let hl7: HL7Message;
  try {
    hl7 = parseHl7Message(raw.toString('utf8'));
    logStage(logger, 'hl7_parsed', {
      msh10: ctx.msh10,
      accession: hl7.obr.accessionNumber,
      obxCount: hl7.obxSegments.length,
    });
  } catch (err) {
    const parseErr = err instanceof Hl7ParseError
      ? err
      : new Hl7ParseError(
          err instanceof Error ? err.message : String(err),
          'structure_error'
        );
    const reason = `parse_failed:${parseErr.reason}`;
    const message = parseErr.message;
    logStageError(logger, 'parse_failed', {
      msh10: ctx.msh10,
      error: message,
      reason: parseErr.reason,
    });
    counters.inc('parse_failed');
    return await recordDlqAndAck({
      counters,
      logger,
      startedAt,
      msh10: ctx.msh10,
      dlqStore: deps.dlqStore,
      rawPath,
      reason,
      lastError: message,
      ackKind: 'AE',
      errorCode: '206',
      errorStage: 'parse_failed',
      now: deps.now,
    });
  }

  const accession = hl7.obr.accessionNumber;

  // 防御：OBR-3 accession 缺失（zod schema 已 guarantee；双保险）
  if (!accession) {
    logStageError(logger, 'parse_failed', {
      msh10: ctx.msh10,
      error: 'OBR-3 accession number missing after parse',
    });
    counters.inc('parse_failed');
    return finalizeFailure({
      counters,
      logger,
      startedAt,
      msh10: ctx.msh10,
      errorStage: 'parse_failed',
      errorMessage: 'OBR-3 accession number missing',
      ackKind: 'AE',
      errorCode: '206',
      dlq: false,
    });
  }

  // ── Stage 3: MPI resolve（三要素 + 区域 FHIR search）────
  const patientInput = buildPatientInputFromHl7(hl7);
  let mpi: MpiResult;
  try {
    mpi = await resolvePatient(patientInput, (input) =>
      adaptMpiSearch(deps.mpiSearch, input)
    );
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logStageError(logger, 'mpi_unreachable', {
      msh10: ctx.msh10,
      accession,
      error: message,
    });
    counters.inc('mpi_unreachable');
    return await recordDlqAndAck({
      counters,
      logger,
      startedAt,
      msh10: ctx.msh10,
      dlqStore: deps.dlqStore,
      rawPath,
      reason: 'mpi_unreachable',
      lastError: message,
      ackKind: 'AE',
      errorCode: '500',
      accession,
      hl7,
      errorStage: 'mpi_unreachable',
      now: deps.now,
    });
  }

  const mpiStatus = mpi.status;
  logStage(logger, 'mpi_resolved', {
    msh10: ctx.msh10,
    accession,
    status: mpiStatus,
    candidateCount:
      mpi.status === 'resolved'
        ? 1
        : mpi.status === 'ambiguous'
          ? mpi.candidates.length
          : mpi.status === 'new'
            ? mpi.softCandidates.length
            : 0,
  });

  // MPI 状态分流：ambiguous / needs_review 不写 FHIR 主资源（人工复核）
  if (mpiStatus === 'ambiguous') {
    counters.inc('mpi_ambiguous');
    return await recordDlqAndAck({
      counters,
      logger,
      startedAt,
      msh10: ctx.msh10,
      dlqStore: deps.dlqStore,
      rawPath,
      reason: 'mpi_ambiguous',
      lastError: `MPI ambiguous: ${mpi.candidates.length} candidates require manual merge`,
      ackKind: 'AA',
      accession,
      hl7,
      mpi,
      errorStage: 'mpi_ambiguous',
      now: deps.now,
    });
  }
  if (mpiStatus === 'needs_review') {
    counters.inc('mpi_needs_review');
    return await recordDlqAndAck({
      counters,
      logger,
      startedAt,
      msh10: ctx.msh10,
      dlqStore: deps.dlqStore,
      rawPath,
      reason: 'mpi_needs_review',
      lastError: `MPI needs_review: ${mpi.reason}`,
      ackKind: 'AA',
      accession,
      hl7,
      mpi,
      errorStage: 'mpi_needs_review',
      now: deps.now,
    });
  }
  // 'new' 与 'resolved' 均可构造 Patient；只在 resolved 时挂 canonical ref
  const patientRef = mpiStatus === 'resolved' ? `Patient/${mpi.matched.id}` : '';

  // ── Stage 4: OBX 归一（normalizeObxWithFallback 不阻塞主路径）──
  const obxList: OBXSegment[] = hl7.obxSegments;
  const normalized: ObxNormalized[] = [];
  let fallbackCount = 0;
  let loincNormalizedCount = 0;
  for (const obx of obxList) {
    const obxText = (obx.observationDisplay || obx.observationIdentifier || '').trim();
    let result: ObxNormalized;
    try {
      result = await normalizeObxWithFallback(obxText, deps.modelGateway, {
        accessionNumber: accession,
      });
    } catch (err) {
      // 非 LLM 错误（TypeError / 编程错误）→ 直接落 DLQ
      const message = err instanceof Error ? err.message : String(err);
      logStageError(logger, 'obx_normalize_failed', {
        msh10: ctx.msh10,
        accession,
        error: message,
      });
      counters.inc('internal_error');
      return await recordDlqAndAck({
        counters,
        logger,
        startedAt,
        msh10: ctx.msh10,
        dlqStore: deps.dlqStore,
        rawPath,
        reason: 'internal_error',
        lastError: message,
        ackKind: 'AE',
        errorCode: '500',
        accession,
        hl7,
        mpi,
        errorStage: 'obx_normalize_failed',
        now: deps.now,
      });
    }
    normalized.push(result);
    if (result.loinc_normalized) loincNormalizedCount += 1;
    else fallbackCount += 1;
  }

  // 统计 loinc_normalized=false 个数 → 写 DLQ 标记（pipeline 主路径不阻塞）
  if (fallbackCount > 0) {
    counters.inc('llm_unreachable', fallbackCount);
  }
  logStage(logger, 'obx_normalized', {
    msh10: ctx.msh10,
    accession,
    obxCount: obxList.length,
    fallbackCount,
    loincNormalizedCount,
  });

  // ── Stage 5: FHIR 资源构造 + 写入区域平台 ─────────
  const patient = buildPatient({ mpi, hl7 });
  const observations = batchBuildObservations(hl7, patientRef, obxList, normalized);
  const observationRefs: string[] = [];
  let patientFhirId = '';
  let diagReportFhirId = '';

  // 5a. POST Patient
  try {
    const patientWrite = await deps.fhirWriteClient.post('Patient', patient);
    if (patientWrite.id) patientFhirId = patientWrite.id;
    logStage(logger, 'patient_written', {
      msh10: ctx.msh10,
      accession,
      fhir_id: patientFhirId || undefined,
      writeStatus: patientWrite.status,
    });
  } catch (err) {
    return await handleFhirError({
      counters, logger, startedAt,
      msh10: ctx.msh10, dlqStore: deps.dlqStore, rawPath,
      accession, hl7, mpi, normalized,
      err, stage: 'patient_written', errorStage: 'fhir_patient_post_failed',
      now: deps.now,
    });
  }

  // 5b. POST 每个 Observation
  for (let i = 0; i < observations.length; i += 1) {
    const obs = observations[i];
    if (!obs) continue;
    try {
      const obsWrite = await deps.fhirWriteClient.post('Observation', obs);
      if (obsWrite.id) observationRefs.push(`Observation/${obsWrite.id}`);
      logStage(logger, 'observation_written', {
        msh10: ctx.msh10,
        accession,
        fhir_id: obsWrite.id || undefined,
        index: i,
        writeStatus: obsWrite.status,
      });
    } catch (err) {
      return await handleFhirError({
        counters, logger, startedAt,
        msh10: ctx.msh10, dlqStore: deps.dlqStore, rawPath,
        accession, hl7, mpi, normalized,
        err, stage: 'observation_written', errorStage: 'fhir_observation_post_failed',
        now: deps.now,
      });
    }
  }

  // 5c. POST DiagnosticReport（accession 是 identifier 幂等键）
  const diagnosticReport = buildDiagnosticReport({
    hl7,
    patientRef: patientFhirId ? `Patient/${patientFhirId}` : patientRef,
    observationRefs,
    obxNormalized: normalized,
  });
  try {
    const diagWrite = await deps.fhirWriteClient.post(
      'DiagnosticReport',
      diagnosticReport
    );
    if (diagWrite.id) diagReportFhirId = diagWrite.id;
    logStage(logger, 'diagnostic_report_written', {
      msh10: ctx.msh10,
      accession,
      fhir_id: diagReportFhirId || undefined,
      writeStatus: diagWrite.status,
    });
  } catch (err) {
    return await handleFhirError({
      counters, logger, startedAt,
      msh10: ctx.msh10, dlqStore: deps.dlqStore, rawPath,
      accession, hl7, mpi, normalized,
      err, stage: 'diagnostic_report_written', errorStage: 'fhir_diagnostic_report_post_failed',
      now: deps.now,
    });
  }

  // ── Stage 6: 成功收尾 ─────────────────────────────
  counters.inc('written');
  if (fallbackCount > 0) {
    // 模型降级但 FHIR 仍 201 → DLQ 落 llm_unreachable 提醒值班人工补码
    // 这是「主路径成功 + 部分资源降级」的典型 case，不阻塞 FHIR 写入
    const llmDlqEntry = {
      accession: `${accession}-llm-fallback`,
      msh10: ctx.msh10,
      received_at: ctx.receivedAt,
      raw_hl7_path: rawPath,
      last_error: `LLM 降级 ${fallbackCount}/${obxList.length} 条; FHIR 主资源已 201`,
      attempts: 0,
      reason: 'llm_unreachable',
    };
    try {
      const wroteDlq = deps.dlqStore.write(llmDlqEntry);
      logStageWarn(logger, 'llm_unreachable', {
        msh10: ctx.msh10,
        accession,
        table: wroteDlq.tableName,
        fallbackCount,
        obxCount: obxList.length,
      });
    } catch (err) {
      logStageError(logger, 'dlq_write_failed_for_llm', {
        msh10: ctx.msh10,
        accession,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  const fhir = {
    patientId: patientFhirId || undefined,
    diagnosticReportId: diagReportFhirId || undefined,
    observationIds: observationRefs.map((r) => r.replace(/^Observation\//, '')),
  };

  logStage(logger, 'pipeline_complete', {
    msh10: ctx.msh10,
    accession,
    fallbackCount,
    writtenAt: (deps.now ?? ((): Date => new Date()))().toISOString(),
  });

  const endedAt = (deps.now ?? ((): Date => new Date()))().getTime();
  counters.recordLatency(endedAt - startedAt);
  return {
    status: 'written',
    latencyMs: endedAt - startedAt,
    accession,
    msh10: ctx.msh10,
    parsed: { hl7 },
    mpi: { status: mpiStatus, candidateCount: mpiStatus === 'resolved' ? 1 : undefined },
    normalized: { obxCount: obxList.length, fallbackCount, loincNormalizedCount },
    fhir,
    ack: { kind: 'AA' },
  };
}

// ─── 内部辅助：rawWriter 默认值（DI 失败回退）───────────────
/**
 * 默认 rawWriter —— 把 raw 字节写到 deps.rawHl7Dir 下；
 * 被 deps.rawWriter 覆盖时该函数不被调用。
 */
async function defaultRawHl7Writer(
  accession: string,
  raw: Buffer,
  dir: string
): Promise<string> {
  return defaultRawWriter(accession, raw, dir);
}

// ─── 内部辅助：失败收尾 + DLQ 写入 + ACK 包装 ──────────────────

interface FinalizeFailureInput {
  counters: RollingCounters;
  logger: Logger;
  startedAt: number;
  msh10: string;
  errorStage: string;
  errorMessage: string;
  ackKind: 'AA' | 'AE';
  errorCode?: string;
  dlq: boolean;
}

/**
 * 失败路径收尾（不写 DLQ 的场景，如 raw 落盘失败 / accession 缺失）：
 *   - recordLatency
 *   - 返回 status='parsed_only' 或 'dlq'（由 caller 决定 dlq 字段）
 *   - ack 用 ackKind
 */
function finalizeFailure(input: FinalizeFailureInput): PipelineResult {
  const endedAt = Date.now();
  input.counters.recordLatency(endedAt - input.startedAt);
  return {
    status: input.dlq ? 'dlq' : 'parsed_only',
    latencyMs: endedAt - input.startedAt,
    msh10: input.msh10,
    ack: input.errorCode
      ? { kind: input.ackKind, errorCode: input.errorCode }
      : { kind: input.ackKind },
    error: { stage: input.errorStage, message: input.errorMessage },
  };
}

interface RecordDlqAndAckInput {
  counters: RollingCounters;
  logger: Logger;
  startedAt: number;
  msh10: string;
  dlqStore: DlqStore;
  rawPath: string;
  reason: string;
  lastError: string;
  ackKind: 'AA' | 'AE';
  errorCode?: string;
  accession?: string;
  hl7?: HL7Message;
  mpi?: MpiResult;
  normalized?: ObxNormalized[];
  /** 错误阶段标签（若调用方希望暴露 result.error.stage） */
  errorStage?: string;
  /** 时间源（测试可注入固定 now） */
  now?: () => Date;
}

/**
 * 写 DLQ + 配 ACK 的统一收尾（避免每个 catch 分支重复样板代码）。
 *
 * 关键不变量：
 *   - DLQ 写入失败也**不**抛错到 caller（异常情况下 ACK 仍发出，仅在 logStageError 报警）
 *   - ackKind=AA 表示"消息已接收（无需重传）；存在歧义待人工"（MPI 分歧场景）
 *   - ackKind=AE 表示"消息接收错误；对端需人工复核 / 重发"（FHIR 失败 / parse 失败）
 */
async function recordDlqAndAck(
  input: RecordDlqAndAckInput
): Promise<PipelineResult> {
  const endedAt = Date.now();
  const accession = input.accession ?? input.msh10;
  const nowFn = input.now ?? ((): Date => new Date());

  let tableName = '';
  try {
    const wrote = input.dlqStore.write({
      accession,
      msh10: input.msh10,
      received_at: nowFn().toISOString(),
      raw_hl7_path: input.rawPath,
      last_error: input.lastError,
      attempts: 0,
      reason: input.reason,
    });
    tableName = wrote.tableName;
    logStageWarn(input.logger, 'dlq_recorded', {
      msh10: input.msh10,
      accession,
      table: tableName,
      reason: input.reason,
    });
  } catch (err) {
    logStageError(input.logger, 'dlq_write_failed', {
      msh10: input.msh10,
      accession,
      reason: input.reason,
      error: err instanceof Error ? err.message : String(err),
    });
    input.counters.inc('dlq_write_failed');
  }

  input.counters.recordLatency(endedAt - input.startedAt);

  return {
    status: 'dlq',
    latencyMs: endedAt - input.startedAt,
    accession,
    msh10: input.msh10,
    parsed: input.hl7 ? { hl7: input.hl7 } : undefined,
    mpi: input.mpi
      ? {
          status: input.mpi.status,
          candidateCount: input.mpi.status === 'resolved' ? 1 : undefined,
        }
      : undefined,
    normalized: input.normalized
      ? {
          obxCount: input.normalized.length,
          fallbackCount: input.normalized.filter((n) => !n.loinc_normalized).length,
          loincNormalizedCount: input.normalized.filter((n) => n.loinc_normalized).length,
        }
      : undefined,
    dlq: { accession, reason: input.reason, tableName },
    ack: input.errorCode
      ? { kind: input.ackKind, errorCode: input.errorCode }
      : { kind: input.ackKind },
    error: input.errorStage
      ? { stage: input.errorStage, message: input.lastError }
      : undefined,
  };
}

interface HandleFhirErrorInput {
  counters: RollingCounters;
  logger: Logger;
  startedAt: number;
  msh10: string;
  dlqStore: DlqStore;
  rawPath: string;
  accession: string;
  hl7: HL7Message;
  mpi: MpiResult;
  normalized?: ObxNormalized[];
  err: unknown;
  stage: string;
  errorStage: string;
  now?: () => Date;
}

/**
 * FHIR 上传失败统一处理：
 *   - 5xx 退避后仍失败 → DLQ reason='fhir_unavailable' + AE ACK
 *   - 4xx 业务错误     → DLQ reason='fhir_client_error' + AE ACK
 *   - 鉴权 401/403     → DLQ reason='fhir_unavailable' + AE ACK（pipeline 不细分；运维可看 pino 日志）
 *   - 网络错 / Abort   → DLQ reason='fhir_unavailable' + AE ACK
 */
async function handleFhirError(
  input: HandleFhirErrorInput
): Promise<PipelineResult> {
  const err = input.err;
  let reason = 'fhir_unavailable';
  let lastError = '';
  let errorCode: string | undefined;

  if (err instanceof FhirUnavailableError) {
    lastError = `FHIR 退避 ${err.attempts} 次后仍不可达: ${err.message}`;
    input.counters.inc('fhir_unavailable');
  } else if (err instanceof FhirError) {
    reason = 'fhir_client_error';
    lastError = err.message;
    if ('status' in err && typeof err.status === 'number') {
      errorCode = String(err.status);
    }
    input.counters.inc('fhir_client_error');
  } else {
    lastError = err instanceof Error ? err.message : String(err);
    input.counters.inc('fhir_unreachable_generic');
  }

  logStageError(input.logger, input.errorStage, {
    msh10: input.msh10,
    accession: input.accession,
    error: lastError,
  });

  return await recordDlqAndAck({
    counters: input.counters,
    logger: input.logger,
    startedAt: input.startedAt,
    msh10: input.msh10,
    dlqStore: input.dlqStore,
    rawPath: input.rawPath,
    accession: input.accession,
    hl7: input.hl7,
    mpi: input.mpi,
    normalized: input.normalized,
    reason,
    lastError,
    ackKind: 'AE',
    errorCode,
    errorStage: input.errorStage,
    now: input.now,
  });
}

// ─── 公共工厂：buildPipelineDeps ──────────────────────────────

/**
 * 从具体依赖构造 pipeline deps（业务模块可直接调 processMessage）。
 * 便于单元测试与生产启动期构造。
 */
export interface PipelineFactoryInput {
  logger: Logger;
  counters: RollingCounters;
  dlqStore: DlqStore;
  mpiSearch: FhirSearchClient;
  modelGateway: ModelGateway;
  fhirWriteClient: FhirWriteClient;
  rawHl7Dir?: string;
  rawWriter?: (accession: string, raw: Buffer) => Promise<string>;
  now?: () => Date;
}

export function buildPipelineDeps(input: PipelineFactoryInput): PipelineDeps {
  return {
    logger: input.logger,
    counters: input.counters,
    dlqStore: input.dlqStore,
    mpiSearch: input.mpiSearch,
    modelGateway: input.modelGateway,
    fhirWriteClient: input.fhirWriteClient,
    rawHl7Dir: input.rawHl7Dir,
    rawWriter: input.rawWriter,
    now: input.now,
  };
}

// ─── T22 replay 适配：从 PipelineResult 提取 ReplayResult ─────

/**
 * 适配器：把 PipelineResult 翻译成 DlqStore.ReplayResult 形态，
 * 便于 DlqStore.replay 的 pipeline 回调返回类型对齐。
 */
export function toReplayResult(result: PipelineResult): ReplayResult {
  const replayedAt = new Date().toISOString();
  if (result.status === 'written') {
    return {
      accession: result.accession ?? '',
      written: true,
      fhir_id: result.fhir?.diagnosticReportId
        ? `DiagnosticReport/${result.fhir.diagnosticReportId}`
        : result.fhir?.patientId
          ? `Patient/${result.fhir.patientId}`
          : undefined,
      replayed_at: replayedAt,
    };
  }
  return {
    accession: result.accession ?? '',
    written: false,
    error: result.error?.message ?? result.dlq?.reason ?? 'pipeline_failed',
    replayed_at: replayedAt,
    reason: result.dlq?.reason,
  };
}

/**
 * 工厂：把 deps 绑成 processMessage 形态的 ReplayPipeline 回调，
 * 便于 DlqStore.replay(accession, pipeline) 直接使用。
 */
export function bindReplayPipeline(
  deps: PipelineDeps
): (
  raw: Buffer,
  ctx: import('./dlq/store').ReplayContext
) => Promise<ReplayResult> {
  return async (raw, ctx) => {
    const pipelineCtx: PipelineContext = {
      msh10: ctx.msh10,
      receivedAt: ctx.receivedAt,
      remoteAddress: undefined,
      replay: {
        accession: ctx.accession,
        receivedAt: ctx.receivedAt,
        lastError: ctx.lastError,
        reason: ctx.reason,
      },
    };
    const result = await processMessage(raw, pipelineCtx, deps);
    return toReplayResult(result);
  };
}

// ─── 模块完整性自检 ────────────────────────────────────────
export const __pipelineModuleMarker = 'lab-device-sync/src/pipeline';
export const __pipelineModuleVersion = '0.1.0';
export const __pipelineModuleExports = [
  'processMessage',
  'PipelineContext',
  'PipelineDeps',
  'PipelineFactoryInput',
  'PipelineResult',
  'buildPipelineDeps',
  'toReplayResult',
  'bindReplayPipeline',
  '__pipelineModuleMarker',
  '__pipelineModuleVersion',
  '__pipelineModuleExports',
] as const;
