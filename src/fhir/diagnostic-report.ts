/**
 * src/fhir/diagnostic-report.ts
 * 区域检验互联互通 —— 从 HL7Message + observationRefs + ObxNormalized 构造 FHIR R4 DiagnosticReport。
 *
 * 业务定位（T16）：
 *   - 落实 accessionNumber（OBR-3 检验申请号）作为 FHIR DiagnosticReport.identifier 幂等键，
 *     FhirWriteClient.post 据此确保重复提交不创建多条 DiagnosticReport（409 → 视作幂等成功）
 *   - code.coding[0].code = 第一条 OBX 归一结果中的 LOINC；LLM 降级时 code.coding 留空 + code.text = 原文
 *     （即 T17 Observation 同时落 code.text=原文 但本 DiagnosticReport 不再重复表达单条检验编码，
 *      保留 panel-level 视角）
 *   - subject ref 由 caller 提供（pipeline 拿到 MPI resolved/new/ambiguous 状态后自行决定 ref 形态）
 *   - effectiveDateTime ← OBR-7（采样时间），issued ← MSH-7（消息出报告时间）
 *
 * 兜底约束（避免 lab-ops-console 教训 — 接口停在文档层）：
 *   - identifier 永不为空数组：HL7.obr.accessionNumber 即便空串也保留为 identifier.value ''
 *     ——这样 FhirWriteClient 的 409 idempotency 仍可命中（pipeline 上层已在 Hl7ParseError 拦截）
 *   - 当 LLM 降级（loinc_normalized=false）/ 字段缺失时，code.coding 省略（FHIR R4 合法），
 *     不输出非法空字符串 code.coding = []
 *   - 状态机合法状态严格枚举：registered | preliminary | final | amended | entered-in-error
 *
 * 字段映射（field-mapping.example.yaml 已锁定）：
 *   OBR-3 (accessionNumber)        → identifier[0].value（**FHIR 幂等键**）
 *   OBR-25 (resultsStatus F/P/C/X) → status (final / preliminary / amended / entered-in-error)
 *   MSH-7 (messageDatetime)        → issued
 *   OBR-7 (observationDateTime)    → effectiveDateTime
 *   obxNormalized[0].loinc_code    → code.coding[0].code（LOINC 系统）
 *   obxNormalized[0].display_cn    → code.coding[0].display + code.text
 *   patientRef + observationRefs   → subject + result[*]
 */

import type { HL7Message } from '../hl7/types';
import type { ObxNormalized } from '../llm/obx-normalizer';

// ─── FHIR 命名空间 OID ────────────────────────────────────
/**
 * DiagnosticReport.identifier 系统侧 OID。
 * OID 段 2.16.156.1.1000.1.6 与 field-mapping.example.yaml 中
 * `urn:oid:2.16.156.0.11340.0.1.6` 同义层级（卫健委既定 OID 段）。
 * 测试可注入覆盖。
 */
export const DIAGNOSTIC_REPORT_ACCESSION_SYSTEM_OID =
  'urn:oid:2.16.156.1.1000.1.6';

// ─── FHIR R4 DiagnosticReport 资源结构（仅用到的字段）─────────
/** FHIR R4 Reference 类型（指向 Patient / Observation 等） */
export interface FhirReference {
  /** "ResourceType/id" 形式的本地引用 */
  reference: string;
  /** 可选显示文本（区域 UI 用） */
  display?: string;
}

/** FHIR R4 Coding 类型 */
export interface FhirCoding {
  system: string;
  code: string;
  display?: string;
}

/** FHIR R4 CodeableConcept 类型 */
export interface FhirCodeableConcept {
  coding?: FhirCoding[];
  text?: string;
}

/** FHIR R4 identifier 类型（与 Patient 共用一份 contract） */
export interface FhirIdentifier {
  system: string;
  value: string;
}

/** FHIR R4 DiagnosticReport.status 合法枚举 */
export type FhirDiagnosticReportStatus =
  | 'registered'
  | 'preliminary'
  | 'final'
  | 'amended'
  | 'entered-in-error';

/** FHIR R4 DiagnosticReport 资源（仅本项目用到的字段） */
export interface FhirDiagnosticReport {
  resourceType: 'DiagnosticReport';
  identifier: FhirIdentifier[];
  status: FhirDiagnosticReportStatus;
  code: FhirCodeableConcept;
  subject?: FhirReference;
  effectiveDateTime?: string;
  issued?: string;
  result?: FhirReference[];
}

// ─── 辅助函数 ──────────────────────────────────────────
/**
 * HL7 v2 OBR-25 结果状态 → FHIR R4 DiagnosticReport.status。
 * F → final / P → preliminary / C → amended / X → entered-in-error
 * 未知 / 空 / 大小写不一致 → 'final'（按检验科主流业务报表语义），由 pipeline 实测校对
 */
export function mapObr25ToFhirStatus(hl7ResultsStatus: string): FhirDiagnosticReportStatus {
  if (typeof hl7ResultsStatus !== 'string') return 'final';
  const trimmed = hl7ResultsStatus.trim().toUpperCase();
  switch (trimmed) {
    case 'F':
      return 'final';
    case 'P':
      return 'preliminary';
    case 'C':
      return 'amended';
    case 'X':
      return 'entered-in-error';
    default:
      return 'final';
  }
}

/**
 * HL7 v2 OBR-7 / MSH-7 YYYYMMDDHHMMSS 转 ISO 8601（YYYY-MM-DDTHH:mm:ssZ）。
 * - 非 12 位数字（部分时段省秒）尝试裁剪为 8/10/12 位后再转
 * - 非数字或长度不合规返回 undefined（不输出非法日期）
 * - 仅当 8 位及以上且前 4 位是合理年份（19xx / 20xx）时输出 ISO
 */
export function formatHl7DateTimeAsIso(hl7DateTime: string): string | undefined {
  if (typeof hl7DateTime !== 'string') return undefined;
  // 仅保留数字；容忍分隔符 / 时区后缀（>-14 位部分截断，避免误伤 +HHMM / 秒尾缀）
  const digits = hl7DateTime.replace(/\D/g, '').slice(0, 14);
  if (digits.length < 8) return undefined;
  const year = parseInt(digits.slice(0, 4), 10);
  // 19xx / 20xx / 21xx 都可以接受（HIS 历史数据从 1970 起算罕见，超出 30 年即视为非法）
  if (!Number.isFinite(year) || year < 1900 || year > 2100) return undefined;

  const yyyy = digits.slice(0, 4);
  const mm = digits.slice(4, 6);
  const dd = digits.slice(6, 8);
  let iso = `${yyyy}-${mm}-${dd}`;
  if (digits.length >= 10) {
    iso += `T${digits.slice(8, 10)}:`;
    iso += digits.length >= 12 ? `${digits.slice(10, 12)}` : '00';
    iso += digits.length >= 14 ? `:${digits.slice(12, 14)}` : ':00';
    iso += 'Z';
  }
  return iso;
}

// ─── 构造器签名 ──────────────────────────────────────────
/**
 * buildDiagnosticReport 入参。
 *
 * 字段来源（生产实链路）：
 *   - hl7              ← parseHl7Message（src/hl7/parser.ts），ORU^R01 解析结果
 *   - patientRef       ← FhirWriteClient 写入 Patient 区域 FHIR 后返回的 "Patient/<id>" 形式
 *                        （resolved 状态由 caller 传入；ambiguous / new 状态可传空字符串表示
 *                        "本条不挂 subject 引用"，由 buildPatient 决策不在本模块内）
 *   - observationRefs  ← T17 Observation 构造器串好（"Observation/<id>" 数组，与 OBX 段一一对应）
 *   - obxNormalized    ← normalizeObxWithFallback（src/llm/obx-normalizer.ts）并行数组，
 *                        与 HL7.obxSegments 一一对应
 */
export interface BuildDiagnosticReportInput {
  hl7: HL7Message;
  patientRef: string;
  observationRefs: string[];
  obxNormalized: ObxNormalized[];
  /** 可选：覆盖默认 accession OID；测试 / 多机构现场配置可注入 */
  accessionIdentifierSystem?: string;
}

// ─── 主入口：buildDiagnosticReport ──────────────────────────────────
/**
 * 从 HL7Message + observationRefs + ObxNormalized 构造 FHIR R4 DiagnosticReport。
 *
 * 行为契约：
 *   - identifier[0].value = hl7.obr.accessionNumber（HL7 业务必填，zod schema 已保证 ≥ 1）
 *     → FhirWriteClient 凭此幂等键确保 409 视作幂等成功
 *   - status = mapObr25ToFhirStatus(OBR-25) — final / preliminary / amended / entered-in-error
 *   - code.coding[0] 来自第一条 obxNormalized（loinc_code + display_cn）；
 *     缺 LOINC（loinc_normalized=false 或 loinc_code=null）→ code.coding 字段**省略**，
 *     code.text = obxNormalized[0].originalText 或 OBR-4 universal service id 兜底
 *   - subject.reference = patientRef（caller 可传入 "Patient/abc" 或空字符串表示本条不挂 ref；
 *     空串时**省略** subject 字段，由 caller 在更上层的 MPI 状态机决定是否省略）
 *   - effectiveDateTime ← OBR-7（采样时间）；issued ← MSH-7（出报告时间）；
 *     两字段非 12 位数字时**省略**而非抛错（避免破坏 FHIR 资源整体可发）
 *   - result = observationRefs 转 FhirReference 数组；observationRefs 长度 < obxSegments 时
 *     不自动补齐（caller T17 已经在 OBX 段级别做了一一对应；这里直接传引用）
 *
 * 不变量（避免 lab-ops-console 教训 — 接口停在文档层）：
 *   - 不构造空字符串 identifier.value；HL7.obr.accessionNumber 由 Hl7ParseError 在 parser 层
 *     校验通过，所以这里至少是 1 字符
 *   - 不构造空字符串 code.text；originalText 与 OBR-4 都空时**省略** code.text
 *   - 不挂 self-loop / canonical ref 在 DiagnosticReport 上（Patient 端也不挂；本模块输出
 *     "可发出但等待 caller 决定 ref 类型" 的资源）
 *
 * @throws 永不抛错（构造器对所有非法字段统一省略，保证 caller 拿到"可发出"的资源）
 */
export function buildDiagnosticReport(input: BuildDiagnosticReportInput): FhirDiagnosticReport {
  const { hl7, patientRef, observationRefs, obxNormalized, accessionIdentifierSystem } = input;

  // 1. identifier — OBR-3 accession（FHIR 幂等键根基）
  const accession = (hl7?.obr?.accessionNumber ?? '').trim();
  const identifierSystem =
    accessionIdentifierSystem ?? DIAGNOSTIC_REPORT_ACCESSION_SYSTEM_OID;

  const report: FhirDiagnosticReport = {
    resourceType: 'DiagnosticReport',
    identifier: [
      {
        system: identifierSystem,
        value: accession,
      },
    ],
    status: mapObr25ToFhirStatus(hl7?.obr?.resultsStatus ?? ''),
    code: {},
  };

  // 2. code.coding — 第一条 OBX 归一出的 LOINC（panel-level summary）
  // 降级路径（loinc_normalized=false）或 LOINC 缺失时省去 coding，code.text 填原文兜底
  const firstObx =
    obxNormalized && obxNormalized.length > 0 ? obxNormalized[0] : undefined;
  if (firstObx) {
    const loincCode = firstObx.loinc_code;
    const displayCn = (firstObx.display_cn ?? '').trim();
    if (firstObx.loinc_normalized && loincCode) {
      const coding: FhirCoding = {
        system: 'http://loinc.org',
        code: loincCode,
      };
      if (displayCn) coding.display = displayCn;
      report.code.coding = [coding];
      report.code.text = displayCn || loincCode;
    } else {
      // 降级 / 缺 LOINC：code.text 用 OBX 原文，code.coding 整段省略
      const fallbackText =
        (firstObx.originalText ?? '').trim() ||
        (hl7?.obr?.universalServiceId ?? '').trim() ||
        displayCn;
      if (fallbackText) {
        report.code.text = fallbackText;
      }
    }
  } else {
    // obxNormalized 为空数组 —— 极少（仅当上游 HL7 完全无 OBX 段，且 parser 通过）
    // 兜底用 OBR-4 universal service id
    const fallbackText = (hl7?.obr?.universalServiceId ?? '').trim();
    if (fallbackText) {
      report.code.text = fallbackText;
    }
  }

  // 3. subject — patientRef 非空才挂（caller 决定 MPI 状态下是否省略 ref）
  if (typeof patientRef === 'string' && patientRef.trim().length > 0) {
    report.subject = { reference: patientRef.trim() };
  }

  // 4. effectiveDateTime ← OBR-7 / issued ← MSH-7（YYYYMMDDHHMMSS → ISO 8601）
  const effective = formatHl7DateTimeAsIso(hl7?.obr?.observationDateTime ?? '');
  if (effective !== undefined) {
    report.effectiveDateTime = effective;
  }
  const issued = formatHl7DateTimeAsIso(hl7?.msh?.messageDatetime ?? '');
  if (issued !== undefined) {
    report.issued = issued;
  }

  // 5. result — observationRefs 转 FhirReference 数组
  // 空串 / undefined 元素直接过滤（caller 已保证非空字符串形式 "Observation/x"）
  if (Array.isArray(observationRefs)) {
    const refs = observationRefs
      .filter((r): r is string => typeof r === 'string' && r.trim().length > 0)
      .map((r) => ({ reference: r.trim() }));
    if (refs.length > 0) {
      report.result = refs;
    }
  }

  return report;
}

// ─── 占位导出来避免被 tree-shake 误删 ─────────────────────
export const __diagnosticReportBuilderModuleMarker =
  'lab-device-sync/src/fhir/diagnostic-report';
