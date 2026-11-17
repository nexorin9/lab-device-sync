/**
 * src/index.ts
 * lab-device-sync 入口 —— 启动 HL7 v2 MLLP socket server + Express HTTP API +
 * 装配 pipeline deps + DLQ SQLite + 双进程级优雅关闭。
 *
 * 设计要点：
 *   - 凭据一律从环境变量读（config.loadConfig / config.configFlavor）
 *   - 启动顺序：loadConfig → DLQ init → 装配 clients → 启 HL7 → 启 HTTP → 装配 SIGINT/SIGTERM 关闭链
 *   - LLM 凭据缺失 → 走降级路径（processMessage 内部 normalizeObxWithFallback）
 *   - FHIR/MPI 必填端点必须能在白名单内命中，否则 FhirWriteClient / FhirSearchClient 构造期抛错
 *
 * 凭据位（与 .env.example 对齐）：
 *   INBOUND_HL7_PORT / HTTP_API_PORT / REGIONAL_FHIR_* / MPI_FHIR_* / FHIR_ALLOWED_ORIGINS / DLQ_DB_PATH / OPENAI_*
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';

import { loadConfig, configFlavor } from './config';
import { buildLogger, logStage, logStageError } from './observability/logger';
import { RollingCounters } from './observability/counters';
import { DlqStore, type DlqEntryOutput, type ReplayResult } from './dlq/store';
import { FhirWriteClient } from './fhir/write-client';
import { FhirSearchClient } from './mpi/fhir-search';
import { ModelGateway } from './llm/model-gateway';

import { startHl7Server, type StartedHl7Server } from './hl7/server';
import { buildAck, type AckCode } from './hl7/ack';
import { decodeHl7Content, type EncodingName } from './hl7/encoding';
import { parseHl7Message } from './hl7/parser';
import { buildPipelineDeps, processMessage, type PipelineContext, type PipelineDeps, bindReplayPipeline } from './pipeline';

import { buildApp, defaultRouteDeps } from './http/server';
import type { CountersSnapshot, RouteDeps, DlqEntryRow as RouteDlqEntryRow } from './http/routes';

// ─── HL7 字符集自动检测 ──────────────────────────────────────────
function detectEncodingFromFrame(frame: Buffer, fallback: 'auto-detect' | EncodingName): EncodingName {
  // 先按 fallback 策略
  if (fallback !== 'auto-detect') return fallback;
  const utf8Preview = decodeHl7Content(frame, 'UTF-8');
  const mshLine = utf8Preview.split(/\r|\n/)[0] ?? '';
  if (mshLine.startsWith('MSH|')) {
    const fields = mshLine.split('|');
    const msh18 = (fields[17] ?? '').toUpperCase().trim();
    if (msh18 === 'GBK' || msh18 === 'GB2312') return 'GBK';
    if (msh18 === 'GB18030') return 'GB18030';
    if (msh18 === 'UNICODE' || msh18 === 'UTF-8' || msh18 === 'UTF8') return 'UTF-8';
  }
  return 'UTF-8';
}

// ─── HL7 pipeline handler 工厂 ──────────────────────────────────
function makePipelineHandler(deps: PipelineDeps, defaultEncoding: 'auto-detect' | EncodingName) {
  return async (
    frame: Buffer
  ): Promise<{ success: boolean; ackBytes: Buffer; ackCode: AckCode }> => {
    const encoding: EncodingName = detectEncodingFromFrame(frame, defaultEncoding);
    const text = decodeHl7Content(frame, encoding);

    let hl7;
    try {
      hl7 = parseHl7Message(text);
    } catch {
      const ack = buildAck({
        success: false,
        msh10: 'UNKNOWN',
        encoding,
        errorCode: '206',
        errorMessage: 'parse_failed',
      });
      return { success: false, ackBytes: ack.payload, ackCode: 'AE' };
    }

    const receivedAt = new Date().toISOString();
    const ctx: PipelineContext = {
      msh10: hl7.msh.controlId,
      receivedAt,
      remoteAddress: '0.0.0.0',
    };
    const utf8Buffer = Buffer.from(text, 'utf-8');
    const result = await processMessage(utf8Buffer, ctx, deps);

    const ackCode: AckCode = result.ack?.kind ?? (result.status === 'written' ? 'AA' : 'AE');
    const ack = buildAck({
      success: ackCode === 'AA',
      msh10: ctx.msh10,
      encoding,
      errorCode: result.ack?.errorCode,
    });
    return { success: ackCode === 'AA', ackBytes: ack.payload, ackCode };
  };
}

// ─── main ────────────────────────────────────────────────────────
async function main(): Promise<void> {
  const cfg = loadConfig();
  const flavor = configFlavor(cfg);
  const logger = buildLogger(cfg);

  // 启动横幅
  logStage(logger, 'startup', {
    service: 'lab-device-sync',
    version: cfg.SERVICE_VERSION,
    hl7_port: cfg.INBOUND_HL7_PORT,
    http_port: cfg.HTTP_API_PORT,
    has_llm_credentials: flavor.hasLlmCredentials,
    has_api_bearer: flavor.hasApiBearer,
    regional_fhir: cfg.REGIONAL_FHIR_BASE_URL,
    mpi_fhir: cfg.MPI_FHIR_BASE_URL,
    dlq_db_path: cfg.DLQ_DB_PATH,
    raw_hl7_dir: cfg.DLQ_RAW_HL7_DIR,
  });

  // ─── DLQ SQLite ────────────────────────────────────────
  const dbDir = path.dirname(cfg.DLQ_DB_PATH);
  if (dbDir && dbDir !== '.' && !fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
  const rawDir = cfg.DLQ_RAW_HL7_DIR;
  if (!fs.existsSync(rawDir)) {
    fs.mkdirSync(rawDir, { recursive: true });
  }
  const db = new Database(cfg.DLQ_DB_PATH);
  const dlqStore = new DlqStore(db);
  const currentTable = dlqStore.init();
  logStage(logger, 'dlq_init', { table: currentTable, db_path: cfg.DLQ_DB_PATH });

  // ─── 业务依赖 ──────────────────────────────────────────
  const counters = new RollingCounters({ windowSec: cfg.COUNTER_WINDOW_SECONDS });

  const fhirWriteClient = new FhirWriteClient({
    baseUrl: cfg.REGIONAL_FHIR_BASE_URL,
    token: cfg.REGIONAL_FHIR_TOKEN,
    allowedOrigins: cfg.FHIR_ALLOWED_ORIGINS,
  });

  const mpiSearch = new FhirSearchClient({
    baseUrl: cfg.MPI_FHIR_BASE_URL,
    token: cfg.MPI_FHIR_TOKEN,
    allowedOrigins: cfg.FHIR_ALLOWED_ORIGINS,
  });

  const modelGateway = flavor.hasLlmCredentials
    ? new ModelGateway({
        baseUrl: cfg.OPENAI_BASE_URL!,
        apiKey: cfg.OPENAI_API_KEY!,
        model: cfg.OPENAI_MODEL,
        timeoutMs: cfg.OPENAI_TIMEOUT_MS,
        maxRetries: cfg.OPENAI_MAX_RETRIES,
      })
    : null;

  if (!modelGateway) {
    logStage(logger, 'llm_skip', { reason: 'no_credentials', msg: 'OPENAI_* not configured, OBX normalization will run in fallback mode (raw text → FHIR Observation.code.text)' });
  }

  const deps = buildPipelineDeps({
    logger,
    counters,
    dlqStore,
    mpiSearch,
    modelGateway: modelGateway as unknown as ModelGateway, // null 由 pipeline 内 normalizeObxWithFallback 接管
    fhirWriteClient,
    rawHl7Dir: rawDir,
  });

  // ─── HL7 server ────────────────────────────────────────
  const hl7Server: StartedHl7Server = await startHl7Server(cfg.INBOUND_HL7_PORT, {
    handler: makePipelineHandler(deps, cfg.HL7_ENCODING),
    onError: (err) => logStageError(logger, 'hl7_socket_error', { err: err.message, msg: `HL7 socket error: ${err.message}` }),
  });

  logStage(logger, 'hl7_listen', { port: hl7Server.port, msg: `HL7 MLLP listening on :${hl7Server.port}` });

  // ─── HTTP API ──────────────────────────────────────────
  const replayPipeline = bindReplayPipeline(deps);

  // 转换 DlqStore 内部形态 → RouteDeps 期望形态（缺 payload_json 时不输出）
  const listDlqRoute = async (
    from?: string,
    to?: string,
    limit?: number
  ): Promise<RouteDlqEntryRow[]> => {
    const rows = dlqStore.read(from, to, limit);
    return rows.map((r: DlqEntryOutput): RouteDlqEntryRow => {
      const out: RouteDlqEntryRow = {
        accession: r.accession,
        msh10: r.msh10,
        received_at: r.received_at,
        last_error: r.last_error,
        attempts: r.attempts,
        reason: r.reason,
      };
      if (r.raw_hl7_path !== undefined) out.raw_hl7_path = r.raw_hl7_path;
      if (r.payload_json !== undefined && r.payload_json !== null) out.payload_json = r.payload_json;
      return out;
    });
  };

  const replayDlqRoute = async (accession: string): Promise<ReplayResult> => {
    const entry = dlqStore.getByAccession(accession);
    if (!entry) {
      return {
        accession,
        written: false,
        error: 'not_found',
        replayed_at: new Date().toISOString(),
      };
    }
    return dlqStore.replay(accession, replayPipeline);
  };

  // 自定义 route deps（含 DLQ store 接入），覆盖 defaultRouteDeps 的 stub
  const baseDeps = defaultRouteDeps(cfg, path.resolve(process.cwd(), 'openapi.yaml'));
  const routeDeps: RouteDeps = {
    ...baseDeps,
    listDlq: listDlqRoute,
    replayDlq: replayDlqRoute,
    getCounters: (): CountersSnapshot => {
      const snap = counters.snapshot();
      return {
        received: snap.counters['received'] ?? 0,
        written: snap.counters['written'] ?? 0,
        dlq: snap.counters['dlq'] ?? 0,
        llm_unreachable: snap.counters['llm_unreachable'] ?? 0,
        mpi_ambiguous: snap.counters['mpi_ambiguous'] ?? 0,
      };
    },
  } as RouteDeps;

  // 启动 HTTP API —— 直接 listen，复用 server.ts 内 buildApp + listen
  const { app } = buildApp({
    cfg,
    logger,
    openApiPath: path.resolve(process.cwd(), 'openapi.yaml'),
    deps: routeDeps,
  });
  const httpServer = app.listen(cfg.HTTP_API_PORT, '0.0.0.0', () => {
    logStage(logger, 'http_listen', { port: cfg.HTTP_API_PORT, version: cfg.SERVICE_VERSION, msg: `HTTP API listening on http://0.0.0.0:${cfg.HTTP_API_PORT}` });
  });

  // ─── 优雅关闭 ──────────────────────────────────────────
  const shutdown = async (signal: string): Promise<void> => {
    logStage(logger, 'shutdown', { signal, msg: 'shutting down' });
    try {
      await hl7Server.stop();
    } catch (err) {
      logStageError(logger, 'shutdown_error', { stage: 'hl7', err: (err as Error).message });
    }
    try {
      httpServer.close();
    } catch (err) {
      logStageError(logger, 'shutdown_error', { stage: 'http', err: (err as Error).message });
    }
    try {
      db.close();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };

  process.on('SIGINT', () => {
    void shutdown('SIGINT');
  });
  process.on('SIGTERM', () => {
    void shutdown('SIGTERM');
  });
}

main().catch((err) => {
  // eslint-disable-next-line no-console
  console.error('[lab-device-sync] 启动失败:', err);
  process.exit(1);
});