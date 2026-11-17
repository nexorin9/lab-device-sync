/**
 * src/hl7/types.ts
 * HL7 v2 结构化消息类型 + zod schema —— T7 输出，供下游 MPI / LLM / FHIR 模块消费。
 *
 * 设计要点：
 *   - 上游 Hl7Connection.decodeFrame 已经把字节流解码为 UTF-8 字符串；本模块只对 UTF-8 字符串工作。
 *   - 字段语义按 HL7 v2.5 ORU^R01 主流实践；不做 1996 完整规范覆盖（够用即止）。
 *   - zod 在 parse 时执行"必填字段"校验，不通过抛 Hl7ParseError 让 pipeline 写 DLQ + AE ACK。
 *   - 不保留原始串行"组件层级爆炸"语义，只保留一组业务会用到的浅层组件（如 PID-5 family/given、
 *     OBX-3 code/display/system），不暴露 HL7 内部所有 ^ & ~ 层级。
 */

import { z } from 'zod';

// ─── HL7 v2 字段/组件拆分常量 ───────────────────────────
/**
 * HL7 v2 默认编码字符（MSH-2）：
 *   ^  → component separator
 *   ~  → repetition separator
 *   \  → escape character
 *   &  → subcomponent separator
 * 真实 HL7 v2 中 MSH-2 字段本身可被覆盖（罕见），但 ORU^R01 几乎只用默认值。
 */
export const HL7_DEFAULT_DELIMITERS = {
  field: '|',
  component: '^',
  repetition: '~',
  escape: '\\',
  subcomponent: '&',
} as const;

// ─── 通用组件拆分助手 ─────────────────────────────────
/**
 * 把一个 HL7 v2 字段按组件分隔符（默认 '^'）拆为组件数组。
 * 例："张^三^Dr" → ["张", "三", "Dr"]；"single" → ["single"]；"" → [""]。
 */
export function splitComponents(field: string | undefined, sep: string = HL7_DEFAULT_DELIMITERS.component): string[] {
  if (field === undefined) return [];
  if (field === '') return [''];
  return field.split(sep);
}

// ─── MSH 段 schema（HL7 v2 MSH 段是固定的 18 字段）──────
/**
 * MSH 段的字段集合（HL7 v2 标准下固定 18 字段）：
 *   MSH-1 = | (field separator, 编码字符)
 *   MSH-2 = ^~\& (encoding characters)
 *   MSH-3 = sending application
 *   MSH-4 = sending facility
 *   MSH-5 = receiving application
 *   MSH-6 = receiving facility
 *   MSH-7 = message datetime
 *   MSH-8 = security
 *   MSH-9 = message type (e.g., ORU^R01)
 *   MSH-10 = message control ID
 *   MSH-11 = processing ID
 *   MSH-12 = version ID
 *   MSH-13..MSH-17 = various (sequence, continuation pointer, etc.)
 *   MSH-18 = character set
 */
export const mshSegmentSchema = z.object({
  /** MSH-3 sending application 字段（可空字符串表示缺失） */
  sendingApp: z.string(),
  /** MSH-4 sending facility */
  sendingFacility: z.string(),
  /** MSH-5 receiving application */
  receivingApp: z.string(),
  /** MSH-6 receiving facility */
  receivingFacility: z.string(),
  /** MSH-7 message datetime（YYYYMMDDHHMMSS） */
  messageDatetime: z.string(),
  /** MSH-9 message type（ORU^R01 / ADT^A01 等） */
  messageType: z.string(),
  /** MSH-10 message control id（业务必填；用于 ACK 关联） */
  controlId: z.string().min(1, 'MSH-10 control id is required'),
  /** MSH-18 character set（GBK / UTF-8 / GB18030 / UNICODE 等） */
  characterSet: z.string(),
  /** MSH-2 解出的编码字符集主分隔符（用于回写与字段拆分） */
  fieldSeparator: z.string().length(1),
  /** MSH-2 解出的 component separator（默认 ^） */
  componentSeparator: z.string().length(1),
});
export type MSHSegment = z.infer<typeof mshSegmentSchema>;

// ─── PID 段 schema（Patient Identification）────────────
/**
 * PID 段只挑取业务涉及字段：
 *   PID-3 patient identifier list（含重复 ^~& 子组件，ID^check^scheme^assigningAuthority^facility^type）
 *   PID-5 patient name（family^given^middle^suffix^prefix；中文姓名常是 PID-5[0]=姓 PID-5[1]=名）
 *   PID-7 date/time of birth（YYYYMMDDHHMMSS 简化 YYYYMMDD）
 *   PID-8 sex（性别，O/F/M/U）
 */
export const pidSegmentSchema = z.object({
  /** PID-3 解出的本地 ID（仅取第一个 identifier） */
  identifier: z.string(),
  /** PID-5 解出的 family name（姓） */
  familyName: z.string(),
  /** PID-5 解出的 given name（名） */
  givenName: z.string(),
  /** PID-7 DOB YYYYMMDD 8 位；非必填（门诊可能缺） */
  birthDate: z.string(),
  /** PID-8 性别（M/F/O/U 等） */
  sex: z.string(),
});
export type PIDSegment = z.infer<typeof pidSegmentSchema>;

// ─── PV1 段 schema（Patient Visit）─────────────────────
/**
 * PV1 段：
 *   PV1-2 patient class（I=住院 / O=门诊 / E=急诊）
 *   PV1-3 assigned patient location
 *   PV1-7 attending doctor（family^given）
 *   PV1-19 visit number
 */
export const pv1SegmentSchema = z.object({
  patientClass: z.string(),
  assignedLocation: z.string(),
  attendingDoctorFamily: z.string(),
  attendingDoctorGiven: z.string(),
  visitNumber: z.string(),
});
export type PV1Segment = z.infer<typeof pv1SegmentSchema>;

// ─── OBR 段 schema（Observation Request）──────────────
/**
 * OBR 段：
 *   OBR-2 placer order number（医院系统下单号）
 *   OBR-3 filler order number（**LIS 检验申请号 = accesssion**，用作 FHIR identifier 幂等键）
 *   OBR-4 universal service identifier (code^display)
 *   OBR-7 observation date/time
 *   OBR-22 results status change date/time
 *   OBR-25 result status (F=final / P=preliminary / C=corrected / X=cancelled)
 */
export const obrSegmentSchema = z.object({
  placerOrderNumber: z.string(),
  /** accession number（检验申请号），FHIR identifier 幂等键 —— 业务必填 */
  accessionNumber: z.string().min(1, 'OBR-3 accession number is required'),
  universalServiceId: z.string(),
  observationDateTime: z.string(),
  resultsStatus: z.string(),
});
export type OBRSegment = z.infer<typeof obrSegmentSchema>;

// ─── OBX 段 schema（Observation Result）────────────────
/**
 * OBX 段：
 *   OBX-2 value type（NM/ST/CE 等）
 *   OBX-3 observation identifier (code^display^system) ← 这里 system 通常是 LOINC
 *   OBX-5 observation value（含子组件的复合类型）
 *   OBX-6 units
 *   OBX-7 reference range
 *   OBX-8 abnormal flags（H/L/N/HH/LL/A/AA etc.）
 *
 * 注意：OBX 段在一条 ORU 中可重复多次；HL7Message.obxSegments 为数组。
 */
export const obxSegmentSchema = z.object({
  valueType: z.string(),
  /** OBX-3 拆解：(code, display, system)（例如 ['6690-2', '白细胞计数', 'LN']） */
  observationIdentifier: z.string(),
  observationCode: z.string(),
  observationDisplay: z.string(),
  observationSystem: z.string(),
  /** OBX-5 原始值字符串（NM 时是数字，CE/CWE 时是 code^display） */
  observationValue: z.string(),
  units: z.string(),
  referenceRange: z.string(),
  abnormalFlags: z.string(),
});
export type OBXSegment = z.infer<typeof obxSegmentSchema>;

// ─── HL7Message 顶层类型 ───────────────────────────────
/**
 * 一条 ORU^R01 解析后的完整结构化对象。
 * - 字段命名保留 HL7 语义，便于追踪；zod 二次校验保证必填字段存在。
 * - 不保留原始 text —— 需要重放时由 HL7Message + raw_accessionNumber 回查。
 */
export const hl7MessageSchema = z.object({
  msh: mshSegmentSchema,
  pid: pidSegmentSchema,
  pv1: pv1SegmentSchema.optional(),
  obr: obrSegmentSchema,
  obxSegments: z.array(obxSegmentSchema),
});
export type HL7Message = z.infer<typeof hl7MessageSchema>;

// ─── Parse Error 类型 ─────────────────────────────────
/**
 * 解析失败时抛 Hl7ParseError。Pipeline 据此写 DLQ + AE ACK。
 * 区分类型便于业务层做不同处置：
 *   - 编码错误：HL7_ENCODING 配置问题或对端 MSH-18 缺失 → 重试没用，回 DLQ 配人工
 *   - 结构错误：MSH 段缺字段、PID-3 为空 → 检查 LIS 上游模板
 *   - 数据错误：OBR-3 缺失 → 申请号缺失，FhirWriteClient 没法造幂等键，写 DLQ
 */
export class Hl7ParseError extends Error {
  constructor(
    message: string,
    public readonly reason: 'encoding_error' | 'structure_error' | 'data_error',
    public readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'Hl7ParseError';
    Object.setPrototypeOf(this, Hl7ParseError.prototype);
  }
}

/** 占位导出避免被 tree-shake 误删 */
export const __typesModuleMarker = 'lab-device-sync/src/hl7/types';
