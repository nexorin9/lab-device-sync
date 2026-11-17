/**
 * src/config.ts
 * 全应用配置中心 —— 强制从环境变量读取，缺关键项即抛错。
 *
 * 设计要点（避免 lab-ops-console 教训 — 接口停在文档层）：
 *   - 所有凭据（FHIR token / OpenAI key / bearer token）**只**从环境变量读取
 *   - 任意必填项缺失：进程启动阶段抛 ConfigError，阻止带错配置的服务运行
 *   - 类型化导出 `config` 供业务模块读取，并提供 `parseConfig(env)` 单测入口
 */

import { z } from 'zod';

// ─── 错误类 ────────────────────────────────────────────────
export class ConfigError extends Error {
  constructor(message: string, public issues?: z.ZodIssue[]) {
    super(message);
    this.name = 'ConfigError';
  }
}

// ─── 端口号校核 ──────────────────────────────────────────
const portSchema = z
  .union([z.string(), z.number()])
  .transform((v) => (typeof v === 'string' ? parseInt(v, 10) : v))
  .pipe(z.number().int().min(1).max(65535));

const optionalPortSchema = portSchema.optional();

// ─── 必填 URL ─────────────────────────────────────────────
const requiredUrl = z.string().url();

// ─── 枚举字符集策略 ──────────────────────────────────────
const encodingEnum = z.enum(['auto-detect', 'GBK', 'GB18030', 'UTF-8']);

// ─── 全 schema ────────────────────────────────────────────
// 设计为：缺关键凭据则运行；缺关键网络/端口/路径则启动失败。
// 这样 dev 环境缺 OPENAI_API_KEY 仍可跑通（走降级路径，故事 C），
// 而缺 INBOUND_HL7_PORT / REGIONAL_FHIR_BASE_URL / DLQ_DB_PATH 一类则必失败。
const ConfigSchema = z.object({
  // ===== 入站 HL7 =====
  INBOUND_HL7_PORT: portSchema,
  INBOUND_HL7_PORT_RETRY: z
    .union([z.string(), z.number()])
    .transform((v) => (typeof v === 'string' ? parseInt(v, 10) : v))
    .pipe(z.number().int().min(0).max(50))
    .default(5),
  HL7_ENCODING: encodingEnum.default('auto-detect'),

  // ===== HTTP API =====
  HTTP_API_PORT: portSchema,
  // 凭据位 —— 可选；为空时跳过 bearer auth（dev-friendly）
  HTTP_API_TOKEN: z.string().min(1).optional(),

  // ===== 区域 FHIR 出站 =====
  REGIONAL_FHIR_BASE_URL: requiredUrl,
  REGIONAL_FHIR_TOKEN: z.string().min(1),
  // 白名单 origin 列表（防 SSRF）— 逗号分隔字符串，转为 string[]
  FHIR_ALLOWED_ORIGINS: z
    .string()
    .min(1)
    .transform((v) => v.split(',').map((s) => s.trim()).filter(Boolean)),

  // ===== MPI FHIR =====
  MPI_FHIR_BASE_URL: requiredUrl,
  MPI_FHIR_TOKEN: z.string().min(1),

  // ===== OpenAI-compatible LLM（ai_role=core，缺凭据走降级 —— 非必填）=====
  OPENAI_BASE_URL: z.string().url().optional(),
  OPENAI_API_KEY: z.string().min(1).optional(),
  OPENAI_MODEL: z.string().default('gpt-4o-mini'),
  OPENAI_TIMEOUT_MS: z
    .union([z.string(), z.number()])
    .transform((v) => (typeof v === 'string' ? parseInt(v, 10) : v))
    .pipe(z.number().int().min(100).max(120000))
    .default(4000),
  OPENAI_MAX_RETRIES: z
    .union([z.string(), z.number()])
    .transform((v) => (typeof v === 'string' ? parseInt(v, 10) : v))
    .pipe(z.number().int().min(0).max(5))
    .default(1),

  // ===== DLQ =====
  DLQ_DB_PATH: z.string().min(1),
  DLQ_RAW_HL7_DIR: z.string().min(1).default('./data/raw'),

  // ===== 观测 =====
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error', 'silent']).default('info'),
  COUNTER_WINDOW_SECONDS: z
    .union([z.string(), z.number()])
    .transform((v) => (typeof v === 'string' ? parseInt(v, 10) : v))
    .pipe(z.number().int().min(1).max(3600))
    .default(60),

  // ===== 服务自描述 =====
  SERVICE_VERSION: z.string().default('0.1.0'),
});

export type AppConfig = z.infer<typeof ConfigSchema>;

// ─── 入口 ─────────────────────────────────────────────────
export function parseConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const result = ConfigSchema.safeParse(env);
  if (!result.success) {
    const issues = result.error.issues;
    const summary = issues
      .map((i) => `${i.path.join('.') || '<root>'} — ${i.message}`)
      .join('; ');
    throw new ConfigError(`配置校验失败: ${summary}`, issues);
  }
  return result.data;
}

// ─── 派生标志（供业务模块选择降级路径）─────────────────
export interface ConfigFlavor {
  /** LLM 凭据齐备 —— 启用完整 OBX 归一 */
  hasLlmCredentials: boolean;
  /** 已配置 bearer token —— 启用 HTTP API 鉴权 */
  hasApiBearer: boolean;
}

export function configFlavor(cfg: AppConfig): ConfigFlavor {
  return {
    hasLlmCredentials: Boolean(cfg.OPENAI_BASE_URL && cfg.OPENAI_API_KEY),
    hasApiBearer: Boolean(cfg.HTTP_API_TOKEN),
  };
}

// ─── 进程启动期调一次，导出 frozen 单例 ─────────────────
let _cached: AppConfig | null = null;
export function loadConfig(): AppConfig {
  if (_cached) return _cached;
  _cached = parseConfig(process.env);
  return _cached;
}

/** 测试用 —— 清空缓存，让 parseConfig 重新执行 */
export function _resetConfigCache(): void {
  _cached = null;
}

// ─── 解析配置列表 ───────────────────────────────────────
export function loadConfigList(): AppConfig {
  // 同 loadConfig；保留命名空间区分，遵循规范（部分业务模块引用 loadConfigList）。
  return loadConfig();
}

// ─── 占位导出来避免被 tree-shake 误删 ──────────────────
export const __configModuleMarker = 'lab-device-sync/src/config';
