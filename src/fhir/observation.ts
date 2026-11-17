/**
 * src/fhir/observation.ts
 * 区域检验互联互通 —— 从 OBX 段 + ObxNormalized 构造 FHIR R4 Observation 资源。
 *
 * 业务定位（T17）：
 *   - 一条 ORU^R01 含 N 条 OBX → 构造 N 个 FHIR R4 Observation 资源（OBX-to-Observation 1:1）
 *   - 每个 Observation 落 LOINC（由 obxNormalized 提供）+ 检验值（OBX-5，按 valueType 决定
 *     valueString / valueQuantity）+ 异常标志（OBX-8 → interpretation code H/L/N 等）
 *   - LLM 降级路径：loinc_normalized=false / loinc_code=null → code.coding 省略 + code.text = 原文
 *   - subject ref 由 pipeline 决策（resolved → Patient/<id>；ambiguous/new/needs_review → 空串省略）
 *   - effectiveDateTime ← OBR-7（采样时间，整条 OBX 共享）；issued 不在 Observation 表达
 *     （issued 是 DiagnosticReport 字段，Observation 不带）
 *
 * 字段映射（field-mapping.example.yaml 已锁定）：
 *   obxNormalized.loinc_code            → code.coding[0].code（LOINC 系统 http://loinc.org）
 *   obxNormalized.display_cn            → code.coding[0].display + code.text fallback
 *   obx.originalText / obx.observationDisplay → code.text (降级态兜底)
 *   obx.observationValue + valueType   → valueString (ST) / valueQuantity (NM)
 *   obx.units + obx.observationValue   → valueQuantity.{value,unit,system=ucum}
 *   obx.abnormalFlags (H/L/N/HH/LL/A)  → interpretation[0].coding[0].code
 *   patientRef                          → subject.reference
 *   obr.observationDateTime (OBR-7)     → effectiveDateTime
 *
 * 兜底约束（lab-ops-console 教训 — 接口不能停在文档层）：
 *   - status 默认 'final'（OBR-25 决定的是 DiagnosticReport，本 Observation 不再依赖）
 *   - interpretation 仅在 abnormalFlags 命中合法 FHIR code 时输出（未知标志省略）
 *   - valueString / valueQuantity 二选一（FHIR 规范）：valueType=ST/CE/FT → valueString；valueType=NM/SN → valueQuantity
 *   - 数值非法 / NaN 时 valueQuantity.value 省略（不写非法 FHIR 数值），降级 valueString 兜底
 *   - 降级态 code.coding 整段省略（不留空数组 / 空字符串 code），code.text 仅当原文非空输出
 *   - subject 仅在 patientRef 非空串时挂 ref；空串/空白 → subject 字段省略
 *
 * 不变量：
 *   - 与 diagnostic-report.ts 共用同口径的 FhirReference / FhirCoding / FhirCodeableConcept 类型契约
 *   - 与 HL7 OBX 段字段命名保持一致：保留 HL7 语义，便于审计追踪
 *   - buildObservation 永不抛错（构造层对所有非法字段统一降级或省略）
 */

import type { HL7Message, OBXSegment } from '../hl7/types';
import type { ObxNormalized } from '../llm/obx-normalizer';

// ─── FHIR R4 Observation 资源结构（仅用到的字段）────────────
/**
 * FHIR R4 Reference 类型（与 DiagnosticReport 共用契约）。
 */
export interface FhirReference {
  reference: string;
  display?: string;
}

/**
 * FHIR R4 Coding 类型（与 DiagnosticReport 共用契约）。
 */
export interface FhirCoding {
  system: string;
  code: string;
  display?: string;
}

/**
 * FHIR R4 CodeableConcept 类型（与 DiagnosticReport 共用契约）。
 */
export interface FhirCodeableConcept {
  coding?: FhirCoding[];
  text?: string;
}

/**
 * FHIR R4 SampledData / Quantity 等复杂类型这里只用到 Quantity 与 string。
 */
export interface FhirQuantity {
  value?: number;
  unit?: string;
  system?: string;
  code?: string;
}

/**
 * FHIR R4 Observation.status 合法枚举（与 OBR-25 结果状态语义对齐，
 * 但本 Observation 单独表达，简化默认 final）。
 */
export type FhirObservationStatus =
  | 'registered'
  | 'preliminary'
  | 'final'
  | 'amended'
  | 'entered-in-error';

/**
 * FHIR R4 v3-Observation-interpretation 合法枚举（HL7 v3 ObservationInterpretation
 * 值集，FHIR R4 Observation.interpretation 仅取这些）：
 *   H  = High
 *   L  = Low
 *   HH = Critical high
 *   LL = Critical low
 *   N  = Normal
 *   A  = Abnormal (generic)
 *   AA = Critical abnormal
 */
export type FhirInterpretationCode =
  | 'H'
  | 'L'
  | 'HH'
  | 'LL'
  | 'N'
  | 'A'
  | 'AA';

/**
 * FHIR R4 Observation 资源（仅本项目用到的字段）。
 *
 * value[x] 是 FHIR polymorphic 字段，必填时 valueString/valueQuantity 二选一；
 * 本项目用 `valueString` 或 `valueQuantity` 表达（二选一表达）。
 */
export interface FhirObservation {
  resourceType: 'Observation';
  identifier?: { system?: string; value: string }[];
  status: FhirObservationStatus;
  code: FhirCodeableConcept;
  subject?: FhirReference;
  effectiveDateTime?: string;
  valueString?: string;
  valueQuantity?: FhirQuantity;
  interpretation?: FhirCodeableConcept[];
}

// ─── HL7 数值 / 单位系统常量 ────────────────────────────
/**
 * FHIR UCUM（Unified Code for Units of Measure）统一单位系统 OID；
 * 区域 FHIR 平台接收 Observation.valueQuantity 时按 UCUM 校验。
 */
export const UCUM_UNIT_SYSTEM = 'http://unitsofmeasure.org';

/** HL7 v3 ObservationInterpretation 系统 URI。 */
export const HL7_V3_INTERPRETATION_SYSTEM = 'http://terminology.hl7.org/CodeSystem/v3-ObservationInterpretation';

// ─── 辅助函数 ──────────────────────────────────────────
/**
 * HL7 v2 OBX-8 异常标志字符串 → FHIR v3-ObservationInterpretation 单个 code。
 * 容忍大小写 / 空白 / 多标志组合（取首字符作为主标志）。
 * 合法值：H / L / HH / LL / N / A / AA（FHIR R4 允许子集；其他返回 undefined）。
 * 空串 / null / undefined → undefined（不输出 interpretation 字段）。
 */
export function mapObxAbnormalFlagsToInterpretationCode(
  hl7AbnormalFlags: string
): FhirInterpretationCode | undefined {
  if (typeof hl7AbnormalFlags !== 'string') return undefined;
  const trimmed = hl7AbnormalFlags.trim().toUpperCase();
  if (!trimmed) return undefined;
  // 多标志（如 "HH|H"）只取第一个连续字母序列
  const firstToken = trimmed.split(/[^A-Z]/)[0] ?? '';
  if (!firstToken) return undefined;
  switch (firstToken) {
    case 'H':
    case 'L':
    case 'N':
    case 'A':
      return firstToken;
    case 'HH':
    case 'LL':
    case 'AA':
      return firstToken;
    default:
      return undefined;
  }
}

/**
 * 解析 OBX-5 原始值 → Number（valueQuantity.value 用）。
 * - 数值串如 "6.8" / "180" / "4.0" 直接 parseFloat
 * - 含比较前缀（如 "<200" / ">=5.5" / "=10" / "<=100"）剥除全部前缀比较符后 parseFloat
 * - 空串 / null / undefined / NaN → undefined（触发 valueString 兜底）
 */
export function parseObxValueAsNumber(hl7Value: string): number | undefined {
  if (typeof hl7Value !== 'string') return undefined;
  const trimmed = hl7Value.trim();
  if (!trimmed) return undefined;
  // 剥除连续的比较前缀字符（< / > / =），保留所有数字与小数点
  const stripped = trimmed.replace(/^[<>=]+/, '').trim();
  if (!stripped) return undefined;
  const n = Number(stripped);
  if (!Number.isFinite(n)) return undefined;
  return n;
}

/**
 * 判断 OBX-2 valueType 是否应该走 valueQuantity 路径。
 * HL7 v2 OBX-2 常见类型：
 *   NM = Numeric                  → valueQuantity
 *   SN = Structured Numeric       → valueQuantity（含比较/区间）
 *   ST = String                   → valueString
 *   TX = Text                     → valueString
 *   FT = Formatted Text           → valueString
 *   CE / CWE = Coded Element       → valueString（code^display）
 * 其他类型默认 valueString（保守策略）。
 */
export function isQuantityValueType(valueType: string): boolean {
  if (typeof valueType !== 'string') return false;
  const upper = valueType.trim().toUpperCase();
  return upper === 'NM' || upper === 'SN';
}

/**
 * HL7 v2 OBX-5 → FHIR R4 Observation.valueString（用于 ST/TX/FT 等非数值类型）。
 * 返回 trim 后的字符串；空串返回 undefined（caller 据此省略字段）。
 */
export function buildValueStringFromObx(obxValue: string): string | undefined {
  if (typeof obxValue !== 'string') return undefined;
  const trimmed = obxValue.trim();
  if (!trimmed) return undefined;
  return trimmed;
}

/**
 * HL7 v2 OBX-5 + OBX-6 → FHIR R4 Observation.valueQuantity。
 * - value 是数字（parseObxValueAsNumber 返回 undefined 时整个 quantity 不输出）
 * - unit 来自 OBX-6（trim 后；空串省略 unit 字段，但 value 仍可输出）
 * - system 固定为 UCUM
 * - code 暂未翻译（OBR 系统常直接传 UCUM code 如 "10*9/L"；本项目保留 unit 字符串即可）
 */
export function buildValueQuantityFromObx(
  obx: OBXSegment
): FhirQuantity | undefined {
  const value = parseObxValueAsNumber(obx.observationValue);
  if (value === undefined) return undefined;
  const unit = (obx.units ?? '').trim();
  const quantity: FhirQuantity = {
    value,
  };
  if (unit) {
    quantity.unit = unit;
    quantity.system = UCUM_UNIT_SYSTEM;
  }
  return quantity;
}

// ─── 构造器签名 ──────────────────────────────────────────
/**
 * buildObservation 入参。
 *
 * 字段来源（生产实链路）：
 *   - hl7              ← parseHl7Message（含 OBR-7 effectiveDateTime 共享）
 *   - patientRef       ← FhirWriteClient 写入 Patient 区域 FHIR 后返回的 "Patient/<id>"
 *                        （MPI ambiguous / new / needs_review 状态由 caller 传空字符串省略 ref）
 *   - obx              ← HL7Message.obxSegments[i]（与 obxNormalized 一一对应）
 *   - obxNormalized    ← normalizeObxWithFallback 并行数组中第 i 项
 *
 * 设计：单 OBX → 单 Observation 串行构造（pipeline 阶段循环 N 次）。
 * 批量构造辅助 batchBuildObservations 提供便利（不强制使用）。
 */
export interface BuildObservationInput {
  hl7: HL7Message;
  patientRef: string;
  obx: OBXSegment;
  obxNormalized: ObxNormalized;
  /**
   * 可选：覆盖默认 OID（用于 code.coding[0].system；默认 http://loinc.org）。
   * 测试 / 多机构现场配置可注入。
   */
  loincSystem?: string;
}

// ─── 主入口：buildObservation ──────────────────────────────────
/**
 * 从 OBX 段 + ObxNormalized 构造 FHIR R4 Observation。
 *
 * 行为契约：
 *   - resourceType = 'Observation'
 *   - status = 'final'（默认；OBR-25 是 DiagnosticReport 字段，不下沉到 Observation；
 *     区域平台一般按 OBX.5 已发布 = final 接收，与 LIS 出报告时点对齐）
 *   - code.coding[0] 来自 obxNormalized.loinc_code + display_cn；
 *     降级态（loinc_normalized=false / loinc_code 为 null）→ code.coding 整段省略 + code.text = 原文
 *   - subject.reference = patientRef（caller 传空串则字段省略）
 *   - effectiveDateTime ← OBR-7（12 位数字 YYYYMMDDHHMMSS → ISO 8601 UTC）
 *   - valueString / valueQuantity 二选一：
 *       valueType ∈ {NM, SN} → valueQuantity（解析 OBX-5 数值；空 → valueString 兜底）
 *       valueType 其他       → valueString（OBX-5 trim）
 *   - interpretation：OBX-8 → v3-ObservationInterpretation code；
 *     仅在合法枚举内输出（未知标志省略字段）
 *
 * 不变量：
 *   - 不构造空字符串 valueString / valueQuantity.value
 *   - 不构造空数组 code.coding / interpretation
 *   - 永不抛错（caller 失败 / 字段缺失 → 字段省略或 valueString 兜底）
 *
 * @throws 永不抛错
 */
export function buildObservation(input: BuildObservationInput): FhirObservation {
  const { hl7, patientRef, obx, obxNormalized, loincSystem } = input;

  const observation: FhirObservation = {
    resourceType: 'Observation',
    status: 'final',
    code: {},
  };

  // 1. code.coding — LOINC（由 obxNormalized 提供）
  // 降级 / 缺 LOINC → code.coding 字段省略 + code.text 兜底
  const loincCode = (obxNormalized?.loinc_code ?? '').trim();
  const displayCn = (obxNormalized?.display_cn ?? '').trim();
  if (obxNormalized?.loinc_normalized && loincCode) {
    const coding: FhirCoding = {
      system: loincSystem ?? 'http://loinc.org',
      code: loincCode,
    };
    if (displayCn) coding.display = displayCn;
    observation.code.coding = [coding];
    // code.text 优先用 display_cn（FHIR 资源中一致），其次 OBX 原文
    observation.code.text = displayCn || (obxNormalized.originalText ?? '').trim();
  } else {
    // 降级态：code.text 优先 display_cn（模型已给出的人类可读名），其次 OBX 原文 fallback
    const fallbackText =
      displayCn ||
      (obxNormalized?.originalText ?? '').trim() ||
      (obx.observationDisplay ?? '').trim() ||
      (obx.observationIdentifier ?? '').trim();
    if (fallbackText) {
      observation.code.text = fallbackText;
    }
    // code.coding 整段省略（保持 FHIR 合法形态，避免空数组）
  }

  // 2. subject — patientRef 非空才挂（caller 决策）
  if (typeof patientRef === 'string' && patientRef.trim().length > 0) {
    observation.subject = { reference: patientRef.trim() };
  }

  // 3. effectiveDateTime ← OBR-7（共享整条 ORU 采样时间）
  const effective = formatHl7DateTimeAsIsoObservation(hl7?.obr?.observationDateTime ?? '');
  if (effective !== undefined) {
    observation.effectiveDateTime = effective;
  }

  // 4. value[x] — valueString / valueQuantity 二选一
  // 优先 valueQuantity（NM/SN 类型）；非数值或值非法 → 降级 valueString 兜底
  const valueType = (obx.valueType ?? '').trim().toUpperCase();
  if (isQuantityValueType(valueType)) {
    const quantity = buildValueQuantityFromObx(obx);
    if (quantity !== undefined && quantity.value !== undefined) {
      observation.valueQuantity = quantity;
    } else {
      // 数值解析失败（如 NM 类型但 OBX-5 是文本） → fallback valueString
      const stringValue = buildValueStringFromObx(obx.observationValue);
      if (stringValue !== undefined) {
        observation.valueString = stringValue;
      }
    }
  } else {
    // ST / TX / FT / CE / CWE 等 → valueString
    const stringValue = buildValueStringFromObx(obx.observationValue);
    if (stringValue !== undefined) {
      observation.valueString = stringValue;
    }
  }

  // 5. interpretation — OBX-8 异常标志（H/L/N/HH/LL/A/AA → v3-ObservationInterpretation）
  const interpCode = mapObxAbnormalFlagsToInterpretationCode(obx.abnormalFlags ?? '');
  if (interpCode !== undefined) {
    observation.interpretation = [
      {
        coding: [
          {
            system: HL7_V3_INTERPRETATION_SYSTEM,
            code: interpCode,
          },
        ],
      },
    ];
  }

  return observation;
}

// ─── 辅助：本模块自带的 ISO 时间转换（避免跨模块耦合 diagnostic-report）──
/**
 * HL7 v2 OBR-7 / MSH-7 YYYYMMDDHHMMSS → ISO 8601（YYYY-MM-DDTHH:mm:ssZ）。
 * 与 diagnostic-report.ts 的 formatHl7DateTimeAsIso 行为一致（独立副本避免相互耦合）。
 */
function formatHl7DateTimeAsIsoObservation(hl7DateTime: string): string | undefined {
  if (typeof hl7DateTime !== 'string') return undefined;
  const digits = hl7DateTime.replace(/\D/g, '').slice(0, 14);
  if (digits.length < 8) return undefined;
  const year = parseInt(digits.slice(0, 4), 10);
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

// ─── 批量构造辅助（可选，便于 pipeline 一次循环）─────────────────
/**
 * 把一组 OBX + obxNormalized 序列化为 FHIR Observation 数组。
 * caller 传入相同的 hl7 + patientRef；obxList / obxNormalizedList 必须**等长**且一一对应。
 *
 * 等长约束：长度不等时仅处理 min(obxList.length, obxNormalizedList.length) 条；
 * 多余的 obxList[i] / obxNormalizedList[i] 静默丢弃（不抛错）——pipeline 已经在上层
 * 建立一一对应，此处做防御。
 */
export function batchBuildObservations(
  hl7: HL7Message,
  patientRef: string,
  obxList: OBXSegment[],
  obxNormalizedList: ObxNormalized[]
): FhirObservation[] {
  if (!Array.isArray(obxList) || !Array.isArray(obxNormalizedList)) return [];
  const len = Math.min(obxList.length, obxNormalizedList.length);
  const result: FhirObservation[] = [];
  for (let i = 0; i < len; i++) {
    result.push(
      buildObservation({
        hl7,
        patientRef,
        obx: obxList[i]!,
        obxNormalized: obxNormalizedList[i]!,
      })
    );
  }
  return result;
}

// ─── 占位导出来避免被 tree-shake 误删 ─────────────────────
export const __observationBuilderModuleMarker =
  'lab-device-sync/src/fhir/observation';
