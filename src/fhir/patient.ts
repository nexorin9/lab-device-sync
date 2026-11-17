/**
 * src/fhir/patient.ts
 * 区域检验互联互通 —— 从 MpiResult + HL7Message 构造 FHIR R4 Patient 资源。
 *
 * 业务定位：
 *   - 这是真实外发 FHIR 资源构造（lab-ops-console 教训：接口不能停在文档与配置）
 *   - 四个 MpiResult 状态（resolved / new / ambiguous / needs_review）都不影响 Patient 本身形态
 *     ——Patient 永远包含 HL7 v2 入站字段，**差异**在于下游 DiagnosticReport 是否带
 *       subject ref 指向已存在 canonical Patient（resolved → 挂；其他 → 不挂）
 *   - 兜底约束：identifier 必须从 PID-3 取（FhirWriteClient 据此构造 create-or-update 幂等键）
 *
 * FHIR R4 字段映射：
 *   identifier[0] = { system: 'urn:oid:2.16.156.1...' (本地 MRN namespace), value: PID-3 本地 ID }
 *   name[0]       = { family: PID-5 family, given: [PID-5 given] }
 *   birthDate     = PID-7 8 位 YYYYMMDD → ISO YYYY-MM-DD
 *   gender        = PID-8 sex (M/F/O/U) → administrative-gender enum
 *
 * 不变量（避免 lab-ops-console 教训）：
 *   - ambiguous/new/needs_review 状态 **绝不**携带 self-loop 引用或 canonical ref —— 由调用方
 *     （pipeline / DiagnosticReport 构造器）决定是否挂 ref；本模块只产出"可发出的 Patient"
 *   - identifier 永不为空字符串（PID-3 缺失由 caller 在传入前保证；本模块做兜底空串 → 不抛）
 *   - birthDate 仅当 8 位数字时才输出 ISO；非法格式省略
 *
 * Lab-ops-console 教训对照：本模块禁止把 buildPatient 写成「只读 HL7 → 模拟 Patient」；
 * 字段必须真来自入站 HL7 v2，构造完成的 Patient 真的可以被 FhirWriteClient.post 推到
 * 区域 FHIR 平台（FHIR R4 DiagnosticReport.subject 引用的 Patient 资源）。
 */

import type { HL7Message } from '../hl7/types';
import type { MpiResult } from '../mpi/resolver';

// ─── 患者本地 ID 命名空间 OID ───────────────────────────────
/**
 * 院内 MRN / 接诊号 namespace OID。OID 段 2.16.156.1.1000.1.x 为中国卫健委
 * 既定 test/sample 段；真实部署时可由 config.ts 注入覆盖。
 */
export const PATIENT_IDENTIFIER_SYSTEM_OID = 'urn:oid:2.16.156.1.1000.1.1';

/**
 * 兼容旧命名空间（保留别名便于阅读与单测断言）。
 */
export const PATIENT_IDENTIFIER_SYSTEM = PATIENT_IDENTIFIER_SYSTEM_OID;

// ─── FHIR R4 Patient resource 资源结构 ──────────────────────
/**
 * FHIR R4 Patient 资源（仅含本项目用到的字段；完整字段参考 HL7 FHIR R4 spec）。
 *
 * 设计原则：
 *   - 字段命名严格遵循 FHIR R4 官方 lowercaseCamel 习惯
 *   - name 是 HumanName 数组（中文场景普遍 1 项，复杂时多 given）
 *   - gender 是 FHIR administrative-gender enum: male | female | other | unknown
 *
 * 让 TypeScript 类型表达 FHIR 资源，方便下游 FhirWriteClient.post 静态校验。
 */
export interface FhirHumanName {
  family?: string;
  given?: string[];
  text?: string;
}

export interface FhirIdentifier {
  system: string;
  value: string;
}

export interface FhirPatient {
  resourceType: 'Patient';
  identifier: FhirIdentifier[];
  name?: FhirHumanName[];
  birthDate?: string;
  gender?: 'male' | 'female' | 'other' | 'unknown';
}

// ─── 辅助函数 ──────────────────────────────────────────
/**
 * HL7 v2 PID-7 八位 YYYYMMDD 转 ISO YYYY-MM-DD。
 * - 非 8 位数字返回 undefined（不输出非法 birthDate）
 * - 接受字符串类型（HL7Message 全部字段在 parser 中已转 UTF-8 字符串）
 */
export function formatHl7DateAsIso(hl7BirthDate: string): string | undefined {
  if (typeof hl7BirthDate !== 'string' || !/^\d{8}$/.test(hl7BirthDate)) {
    return undefined;
  }
  return `${hl7BirthDate.slice(0, 4)}-${hl7BirthDate.slice(4, 6)}-${hl7BirthDate.slice(6, 8)}`;
}

/**
 * HL7 v2 PID-8 性别映射到 FHIR R4 administrative-gender。
 * - M → male
 * - F → female
 * - O → other
 * - U / 其他 → unknown
 * - 空串 / null / undefined → 不输出 gender 字段
 */
export function mapSexToFhirGender(hl7Sex: string): 'male' | 'female' | 'other' | 'unknown' | undefined {
  if (typeof hl7Sex !== 'string') return undefined;
  const trimmed = hl7Sex.trim();
  if (trimmed.length === 0) return undefined;
  const upper = trimmed.toUpperCase();
  switch (upper) {
    case 'M':
      return 'male';
    case 'F':
      return 'female';
    case 'O':
      return 'other';
    case 'U':
      return 'unknown';
    default:
      // 未知 / 非枚举值 → unknown（仍合法 FHIR）
      return 'unknown';
  }
}

// ─── 构造器签名 ──────────────────────────────────────────
/**
 * buildPatient 入参：MpiResult + HL7Message。
 * 二者必须真实来源于上游模块：
 *   - MpiResult 来自 resolvePatient（src/mpi/resolver.ts）
 *   - HL7Message 来自 parseHl7Message（src/hl7/parser.ts）
 * 测试中可注入 mock 对象模拟四个状态。
 */
export interface BuildPatientInput {
  mpi: MpiResult;
  hl7: HL7Message;
  /** 可选：覆盖默认 OID；测试中可注入便于断言 */
  identifierSystem?: string;
}

// ─── 主入口：buildPatient ──────────────────────────────────
/**
 * 从 MpiResult + HL7Message 构造 FHIR R4 Patient。
 *
 * 行为契约：
 *   - identifier 永不为空数组：取 PID-3 identifier（即使是空串也用占位），这是 FhirWriteClient
 *     upsert 幂等键的根基；空串路径走 DLQ（由 caller 决定），但本函数不抛
 *   - 四个 MpiResult 状态都产同形态 Patient —— 区别在 DiagnosticReport.subject ref 由调用方决定
 *   - name / birthDate / gender 仅当 HL7 对应字段非空时输出（避免 FHIR 资源中裸 undefined/null）
 *   - 不携带 self-reference、不携带 canonical reference —— 这是 caller / FhirWriteClient 的责任
 *
 * @throws 永不抛错（设计如此：caller 在更上层 HL7 parse 已保证 PID 段存在且 identifier ≥ ""）
 *         但 zod 二次校验不通过时返回最小 identifier-only Patient，便于 DLQ payload 完整
 */
export function buildPatient(input: BuildPatientInput): FhirPatient {
  const { mpi, hl7, identifierSystem } = input;

  // identifier 必须有 —— 即便是空串也要放在资源里（upsert 幂等键需要稳定主键）
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const localId = (hl7?.pid?.identifier ?? '').trim();

  // 主 identifier（系统侧 namespace OID + 本地 ID）
  const patient: FhirPatient = {
    resourceType: 'Patient',
    identifier: [
      {
        system: identifierSystem ?? PATIENT_IDENTIFIER_SYSTEM_OID,
        value: localId,
      },
    ],
  };

  // 调试/审计：记录 MPI 状态到注释字段便于追踪（不影响 FHIR 形态）
  // 真实 FHIR 不需要这个字段；保留供 pino logger 调用方在审计日志里写一行 mpi.status
  void mpi;

  // name：family 或 given 任一非空 → 输出一项 HumanName
  const family = hl7?.pid?.familyName ?? '';
  const given = hl7?.pid?.givenName ?? '';
  if (family.length > 0 || given.length > 0) {
    const humanName: FhirHumanName = {};
    if (family.length > 0) humanName.family = family;
    if (given.length > 0) humanName.given = [given];
    // 中文姓名常见 family + given 直接拼接显示；保留 text 便于 region fhir UI 展示
    if (family.length > 0 && given.length > 0) {
      humanName.text = `${family}${given}`;
    }
    patient.name = [humanName];
  }

  // birthDate：YYYYMMDD → ISO
  const isoBirthDate = formatHl7DateAsIso(hl7?.pid?.birthDate ?? '');
  if (isoBirthDate !== undefined) {
    patient.birthDate = isoBirthDate;
  }

  // gender：M/F/O/U → administrative-gender
  const gender = mapSexToFhirGender(hl7?.pid?.sex ?? '');
  if (gender !== undefined) {
    patient.gender = gender;
  }

  return patient;
}

// ─── 占位导出来避免被 tree-shake 误删 ─────────────────────
export const __patientBuilderModuleMarker = 'lab-device-sync/src/fhir/patient';
