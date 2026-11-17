/**
 * src/mpi/resolver.ts
 * 区域检验互联互通 —— 患者三要素 MPI 阈值打分规则（纯规则，ai_role=none）。
 *
 * 业务模型：
 *   1. 入站 HL7 v2 → HL7Message.pid 提取姓名 / DOB / 证件号
 *   2. 调 searchPatients 在区域 FHIR 上做 Patient?identifier|name|birthdate 检索
 *   3. 对候选逐条打分（姓名 Jaro-Winkler + 出生日期精确 + 证件 SHA-256 哈希匹配）
 *   4. 按阈值返回 MpiResult 状态
 *
 * 状态机：
 *   - resolved：单条候选 ≥ 三要素阈值；返回该候选
 *   - new：无任何候选匹配；返回标识符碎片（无 canonical ref）
 *   - ambiguous：≥2 候选同时 ≥ 姓名阈值；返回 candidates 列表，人工复核
 *   - needs_review：关键字段缺失（如证件号缺失），需人工建档/补全
 *
 * 阈值说明：
 *   - 姓名 Jaro-Winkler 默认 0.92（中文短姓名稳健区间）
 *   - 出生日期按 YYYYMMDD 字符串严格相等
 *   - 证件号 SHA-256 哈希相等；存在哈希候选但姓名不匹配 → 仍算 resolved
 *     （身份证/医保卡是机构权威字段，姓名拼写差异不应阻断挂接）
 */

import { z } from 'zod';
import { jaroWinklerDistance, sha256Hex, constantTimeEqual } from './jaro-winkler';

// ─── 业务类型 ────────────────────────────────────────
/**
 * 输入：解析后的 PID 段（已在 src/hl7/types.ts 约束为 UTF-8 字符串）。
 * - identifier：PID-3 解出的本地 ID（医院内唯一）
 * - familyName + givenName：PID-5 family + given（中文姓 / 名）
 * - birthDate：PID-7 YYYYMMDD 8 位
 * - sex / identifierIssuer：留作后续策略扩展，本任务只取三要素
 */
export const patientInputSchema = z.object({
  identifier: z.string(),
  familyName: z.string(),
  givenName: z.string(),
  birthDate: z.string(),
  sex: z.string().default(''),
  identifierIssuer: z.string().default(''),
});
export type PatientInput = z.infer<typeof patientInputSchema>;

/**
 * 候选：区域 FHIR Patient 资源脱敏后形态。
 * - id：canonical FHIR Patient.id（创建后即用，模糊态不下命）
 * - identifierHash：SHA-256(identifier)，供规则引擎比对，不上送明文
 * - familyName / givenName：UTF-8 解码后的字符串
 * - birthDate：YYYYMMDD
 */
export const patientCandidateSchema = z.object({
  id: z.string(),
  identifierHash: z.string(),
  familyName: z.string(),
  givenName: z.string(),
  birthDate: z.string(),
});
export type PatientCandidate = z.infer<typeof patientCandidateSchema>;

/**
 * MPI 解析结果（业务层据此决定后续 FHIR 行为）：
 *   - resolved：matched 命中，可挂 canonical ref
 *   - new：无匹配候选，请求创建新 Patient（不带 canonical ref）
 *   - ambiguous：候选过多，返回候选列表，人工合并
 *   - needs_review：关键字段缺失（如 PID-3 缺失），人工建档
 */
export const mpiResultSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('resolved'),
    matched: patientCandidateSchema,
    score: z.number(),
    /** 三要素得分明细（便于审计） */
    breakdown: z.object({
      nameScore: z.number(),
      birthDateExact: z.boolean(),
      identifierHashMatch: z.boolean(),
    }),
  }),
  z.object({
    status: z.literal('new'),
    input: z.unknown(),
    /** 候选均不满足阈值但有 ≥1 候选达到弱阈值 → 提示运营建档时复核 */
    softCandidates: z.array(patientCandidateSchema.extend({ score: z.number() })).default([]),
  }),
  z.object({
    status: z.literal('ambiguous'),
    candidates: z.array(patientCandidateSchema.extend({ score: z.number() })),
  }),
  z.object({
    status: z.literal('needs_review'),
    reason: z.enum(['missing_identifier', 'missing_birth_date', 'malformed_birth_date']),
    input: z.unknown(),
  }),
]);
export type MpiResult = z.infer<typeof mpiResultSchema>;

// ─── 阈值与策略配置 ─────────────────────────────────
export interface MpiThresholdConfig {
  /** 姓名 Jaro-Winkler 阈值（业务默认 0.92） */
  nameThreshold: number;
  /** "弱姓名阈值"：低于此分数的候选一律不计，用于 new 态 softCandidates 提示 */
  softNameThreshold: number;
  /** 出生日期严格相等 */
  requireExactBirthDate: boolean;
  /** 是否允许"仅证件号哈希匹配"也算 resolved */
  identifierOnlyMatch: boolean;
  /** 歧义阈值：超过此候选数 → ambiguous（业务默认 1 即 ≥2 候选同名即歧义） */
  ambiguousCandidateLimit: number;
}

export const DEFAULT_THRESHOLDS: MpiThresholdConfig = {
  nameThreshold: 0.92,
  softNameThreshold: 0.8,
  requireExactBirthDate: true,
  identifierOnlyMatch: true,
  ambiguousCandidateLimit: 1,
};

// ─── 评分 ──────────────────────────────────────────
interface CandidateScore {
  candidate: PatientCandidate;
  nameScore: number;
  birthDateExact: boolean;
  identifierHashMatch: boolean;
  totalScore: number;
}

/**
 * 对单条候选做三要素打分（无副作用，纯函数）。
 * 总分算法：
 *   - 姓名分数直接用 Jaro-Winkler 值（值域 [0,1]）
 *   - 出生日期匹配 +0.5 加成
 *   - 证件哈希匹配 +0.3 加成
 *   - 任一关键缺失：分数向下调整
 */
export function scoreCandidate(
  input: PatientInput,
  candidate: PatientCandidate,
  cfg: MpiThresholdConfig
): CandidateScore {
  // 姓名评分：family + given 拼接，宽松处理空白
  const inputFullName = `${input.familyName}${input.givenName}`.trim();
  const candFullName = `${candidate.familyName}${candidate.givenName}`.trim();
  const nameScore = inputFullName === '' || candFullName === ''
    ? 0
    : jaroWinklerDistance(inputFullName, candFullName);

  // 出生日期
  const birthDateExact = cfg.requireExactBirthDate
    ? input.birthDate === candidate.birthDate
    : true; // 不要求严格相等则视为通过

  // 证件哈希：输入证件 SHA-256 → 与 candidate.identifierHash 常量时间比较
  const inputHash = input.identifier ? sha256Hex(input.identifier) : '';
  const identifierHashMatch = inputHash !== '' && constantTimeEqual(inputHash, candidate.identifierHash);

  // 总分：nameScore 是主要权重（0..1），出生日期 +0.5，证件 +0.3
  // 缺失任一字段总分扣 0.1，便于审计时区分
  const totalScore =
    nameScore * 1.0 +
    (birthDateExact ? 0.5 : 0) +
    (identifierHashMatch ? 0.3 : 0) -
    (inputHash === '' ? 0.1 : 0);

  return {
    candidate,
    nameScore,
    birthDateExact,
    identifierHashMatch,
    totalScore,
  };
}

// ─── 主入口：resolvePatient ──────────────────────────
/**
 * MPI 主入口：解析患者三要素，返回 MpiResult。
 *
 * 依赖注入 searchPatients 由调用方提供（生产环境走 T10 fhir-search，
 * 测试中可注入 mock）。本任务只做规则引擎本体。
 */
export interface ResolveOptions {
  thresholds?: Partial<MpiThresholdConfig>;
  /** 可选注入，便于单测覆盖 today() */
  now?: () => Date;
}

export type SearchPatientsFn = (input: PatientInput) => Promise<PatientCandidate[]>;

export async function resolvePatient(
  input: PatientInput,
  searchPatients: SearchPatientsFn,
  opts: ResolveOptions = {}
): Promise<MpiResult> {
  const cfg: MpiThresholdConfig = { ...DEFAULT_THRESHOLDS, ...(opts.thresholds ?? {}) };

  // 1) 关键字段缺失 → needs_review
  if (!input.identifier) {
    return {
      status: 'needs_review',
      reason: 'missing_identifier',
      input,
    };
  }
  if (!input.birthDate) {
    return {
      status: 'needs_review',
      reason: 'missing_birth_date',
      input,
    };
  }
  if (!/^\d{8}$/.test(input.birthDate)) {
    return {
      status: 'needs_review',
      reason: 'malformed_birth_date',
      input,
    };
  }

  // 2) 调 searchPatients 取候选
  const candidates = await searchPatients(input);

  // 3) 评分所有候选
  const scored = candidates.map((c) => scoreCandidate(input, c, cfg));

  // 4) 阈值筛选 + 状态判定
  // 4.1 先按"姓名阈值 + 出生日期精确 + 证件哈希匹配"三要素全过 → resolved 单条
  const tripleMatch = scored.find(
    (s) =>
      s.nameScore >= cfg.nameThreshold &&
      s.birthDateExact &&
      s.identifierHashMatch
  );
  if (tripleMatch) {
    return {
      status: 'resolved',
      matched: tripleMatch.candidate,
      score: tripleMatch.totalScore,
      breakdown: {
        nameScore: tripleMatch.nameScore,
        birthDateExact: tripleMatch.birthDateExact,
        identifierHashMatch: tripleMatch.identifierHashMatch,
      },
    };
  }

  // 4.2 仅证件哈希匹配（允许姓名不匹配）→ resolved 单条
  if (cfg.identifierOnlyMatch) {
    const idOnly = scored.find((s) => s.identifierHashMatch);
    if (idOnly) {
      return {
        status: 'resolved',
        matched: idOnly.candidate,
        score: idOnly.totalScore,
        breakdown: {
          nameScore: idOnly.nameScore,
          birthDateExact: idOnly.birthDateExact,
          identifierHashMatch: idOnly.identifierHashMatch,
        },
      };
    }
  }

  // 4.3 候选全部不满足阈值 → 收集弱候选用于 new 态软提示
  const softCandidates = scored
    .filter((s) => s.nameScore >= cfg.softNameThreshold)
    .map((s) => ({ ...s.candidate, score: s.totalScore }));

  // 4.4 多候选同时过姓名阈值 → ambiguous
  const overNameThreshold = scored.filter((s) => s.nameScore >= cfg.nameThreshold);
  if (overNameThreshold.length > cfg.ambiguousCandidateLimit) {
    return {
      status: 'ambiguous',
      candidates: overNameThreshold.map((s) => ({ ...s.candidate, score: s.totalScore })),
    };
  }

  // 4.5 无候选 OR 全部低于阈值 → new
  return {
    status: 'new',
    input,
    softCandidates,
  };
}

// ─── 占位导出来避免被 tree-shake 误删 ────────────────
export const __mpiModuleMarker = 'lab-device-sync/src/mpi/resolver';