/**
 * tests/unit/fhir-observation-builder.test.ts
 * FHIR R4 Observation 资源构造器（src/fhir/observation.ts）的单元测试。
 *
 * 覆盖（task.json #17）：
 *   - **场景 1 正常值**：valueQuantity.value=6.8 / unit=10^9/L / abnormalFlag N →
 *     valueQuantity 落数值 + code.coding 含 LOINC + interpretation.code=N
 *   - **场景 2 异常 H**：abnormalFlags=H → interpretation.code=H
 *   - **场景 3 异常 L**：abnormalFlags=L → interpretation.code=L
 *   - **场景 4 降级态**：loinc_normalized=false → code.coding 省略 + code.text = 原文
 *
 * 辅助函数单测：
 *   - mapObxAbnormalFlagsToInterpretationCode — 全枚举命中 + 大小写 / 多标志 / 空串 / null
 *   - parseObxValueAsNumber — 合法数值 + 比较前缀 + NaN + 空串
 *   - isQuantityValueType — NM/SN → true；ST/TX/FT/CE/CWE → false
 *   - buildValueStringFromObx — trim + 空串 → undefined
 *   - buildValueQuantityFromObx — 数值 + units + 无单位降级
 *
 * 边界与可注入性：
 *   - patientRef 空串 → subject 字段省略
 *   - loincSystem 可注入
 *   - valueType=ST 时 valueString 路径；valueType=NM 但 OBX-5 非数字 → valueString 兜底
 *   - OBR-7 缺 / 非法 → effectiveDateTime 字段省略
 *   - batchBuildObservations 序列化为数组 + 长度不一致防御
 *   - 模块 marker 静态性
 */

import { describe, it, expect } from 'vitest';
import {
  buildObservation,
  batchBuildObservations,
  mapObxAbnormalFlagsToInterpretationCode,
  parseObxValueAsNumber,
  isQuantityValueType,
  buildValueStringFromObx,
  buildValueQuantityFromObx,
  UCUM_UNIT_SYSTEM,
  HL7_V3_INTERPRETATION_SYSTEM,
  __observationBuilderModuleMarker,
} from '../../src/fhir/observation';
import type { HL7Message, OBXSegment } from '../../src/hl7/types';
import type { ObxNormalized } from '../../src/llm/obx-normalizer';

// ─── HL7 fixture 构建器 ─────────────────────────────────────
/**
 * 构造一个最小合法 HL7Message（只填 msh/pid/obr/obxSegments 必填段）。
 * 测试可按需覆盖任意字段。
 */
function makeHl7Message(
  overrides: Partial<{
    accessionNumber: string;
    resultsStatus: string;
    observationDateTime: string;
    universalServiceId: string;
    messageDatetime: string;
    obxSegments: HL7Message['obxSegments'];
  }> = {}
): HL7Message {
  return {
    msh: {
      sendingApp: 'HIS_APP',
      sendingFacility: 'HOSP_FAC',
      receivingApp: 'REGIONAL_CDR',
      receivingFacility: 'REGIONAL_FAC',
      messageDatetime: overrides.messageDatetime ?? '20261108120000',
      messageType: 'ORU^R01',
      controlId: 'MSG-T17-001',
      characterSet: 'UTF-8',
      fieldSeparator: '|',
      componentSeparator: '^',
    },
    pid: {
      identifier: 'MRN20261108001',
      familyName: '张',
      givenName: '三',
      birthDate: '19850315',
      sex: 'M',
    },
    obr: {
      placerOrderNumber: '1',
      accessionNumber: overrides.accessionNumber ?? 'A20261108-001',
      universalServiceId: overrides.universalServiceId ?? 'CBC^Complete Blood Count^L',
      observationDateTime: overrides.observationDateTime ?? '20261108113000',
      resultsStatus: overrides.resultsStatus ?? 'F',
    },
    obxSegments: overrides.obxSegments ?? [],
  } as HL7Message;
}

/**
 * 构造单个 OBX 段。
 */
function makeObx(overrides: Partial<OBXSegment> = {}): OBXSegment {
  return {
    valueType: overrides.valueType ?? 'NM',
    observationIdentifier: overrides.observationIdentifier ?? '6690-2^白细胞计数^LN',
    observationCode: overrides.observationCode ?? '6690-2',
    observationDisplay: overrides.observationDisplay ?? '白细胞计数',
    observationSystem: overrides.observationSystem ?? 'LN',
    observationValue: overrides.observationValue ?? '6.8',
    units: overrides.units ?? '10^9/L',
    referenceRange: overrides.referenceRange ?? '4.0-10.0',
    abnormalFlags: overrides.abnormalFlags ?? 'N',
  };
}

/**
 * 构造 ObxNormalized（与 OBX 一一对应）。
 * 用 spread 而非 `??` 合并，使 `loinc_code: null` 等显式空值也能正确覆盖默认值。
 */
function makeObxNormalized(overrides: Partial<ObxNormalized> = {}): ObxNormalized {
  return {
    loinc_code: '6690-2',
    icd10_code: null,
    display_cn: '白细胞计数',
    originalText: '白细胞 6.8 10^9/L',
    loinc_normalized: true,
    ...overrides,
  };
}

// ─── 1. 场景 1：正常值（NM 类型 + LOINC + N 标志）─────────────
describe('buildObservation — 场景 1 正常值', () => {
  it('code.coding[0].code === loinc_code + display_cn + system = http://loinc.org', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx();
    const obxNorm = makeObxNormalized();
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/region-001',
      obx,
      obxNormalized: obxNorm,
    });

    expect(obs.resourceType).toBe('Observation');
    expect(obs.status).toBe('final');
    expect(obs.code.coding).toBeDefined();
    expect(obs.code.coding).toHaveLength(1);
    expect(obs.code.coding![0]!.code).toBe('6690-2');
    expect(obs.code.coding![0]!.system).toBe('http://loinc.org');
    expect(obs.code.coding![0]!.display).toBe('白细胞计数');
    expect(obs.code.text).toBe('白细胞计数');
  });

  it('valueQuantity.value=6.8 + unit=10^9/L + system=UCUM（NM 数值类型）', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx();
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.valueQuantity).toBeDefined();
    expect(obs.valueQuantity!.value).toBe(6.8);
    expect(obs.valueQuantity!.unit).toBe('10^9/L');
    expect(obs.valueQuantity!.system).toBe(UCUM_UNIT_SYSTEM);
    expect(obs.valueString).toBeUndefined();
  });

  it('subject.reference = patientRef + effectiveDateTime ← OBR-7', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx();
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/region-001',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.subject?.reference).toBe('Patient/region-001');
    expect(obs.effectiveDateTime).toBe('2026-11-08T11:30:00Z');
  });

  it('abnormalFlags=N → interpretation[0].coding[0].code=N + system=v3-ObservationInterpretation', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({ abnormalFlags: 'N' });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.interpretation).toBeDefined();
    expect(obs.interpretation).toHaveLength(1);
    expect(obs.interpretation![0]!.coding).toBeDefined();
    expect(obs.interpretation![0]!.coding![0]!.code).toBe('N');
    expect(obs.interpretation![0]!.coding![0]!.system).toBe(HL7_V3_INTERPRETATION_SYSTEM);
  });
});

// ─── 2. 场景 2：异常 H（critical-high）────────────────────
describe('buildObservation — 场景 2 异常 H', () => {
  it('abnormalFlags=H → interpretation.code=H', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({ abnormalFlags: 'H' });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.interpretation).toBeDefined();
    expect(obs.interpretation).toHaveLength(1);
    expect(obs.interpretation![0]!.coding![0]!.code).toBe('H');
    expect(obs.interpretation![0]!.coding![0]!.system).toBe(HL7_V3_INTERPRETATION_SYSTEM);
  });

  it('abnormalFlags=HH → interpretation.code=HH（critical high）', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({ abnormalFlags: 'HH' });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.interpretation![0]!.coding![0]!.code).toBe('HH');
  });

  it('abnormalFlags 大小写 / 空白容忍：  H  仍 → H', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({ abnormalFlags: '  h  ' });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.interpretation![0]!.coding![0]!.code).toBe('H');
  });
});

// ─── 3. 场景 3：异常 L（low）+ LL（critical low）────────────
describe('buildObservation — 场景 3 异常 L', () => {
  it('abnormalFlags=L → interpretation.code=L', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({ abnormalFlags: 'L' });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.interpretation).toHaveLength(1);
    expect(obs.interpretation![0]!.coding![0]!.code).toBe('L');
  });

  it('abnormalFlags=LL → interpretation.code=LL', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({ abnormalFlags: 'LL' });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.interpretation![0]!.coding![0]!.code).toBe('LL');
  });

  it('abnormalFlags=A（通用异常）→ interpretation.code=A', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({ abnormalFlags: 'A' });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.interpretation![0]!.coding![0]!.code).toBe('A');
  });
});

// ─── 4. 场景 4：LLM 降级态（loinc_normalized=false）───────────
describe('buildObservation — 场景 4 降级态', () => {
  it('loinc_normalized=false → code.coding 整段省略 + code.text = 原文', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx();
    const obxNorm = makeObxNormalized({
      loinc_code: null,
      loinc_normalized: false,
      display_cn: '尿常规: 外观浑浊; 镜检 WBC +++',
      originalText: '尿常规: 外观浑浊; 镜检 WBC +++',
    });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/region-degraded',
      obx,
      obxNormalized: obxNorm,
    });

    expect(obs.code.coding).toBeUndefined();
    expect(obs.code.text).toBe('尿常规: 外观浑浊; 镜检 WBC +++');
  });

  it('loinc_normalized=true 但 loinc_code=null → code.coding 省略 + code.text = 原文', () => {
    // 极少见：模型表示"已归一"但无法确定 LOINC（llm 边界场景）
    const hl7 = makeHl7Message();
    const obx = makeObx();
    const obxNorm = makeObxNormalized({
      loinc_code: null,
      loinc_normalized: true,
      display_cn: '未知检验项',
      originalText: '未知检验项: <待人工补码>',
    });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: obxNorm,
    });

    expect(obs.code.coding).toBeUndefined();
    expect(obs.code.text).toBe('未知检验项');
  });

  it('降级态 + valueQuantity 仍正常落入 FHIR（主路径不阻塞，T29 验收故事 C）', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({ observationValue: '6.8', units: '10^9/L' });
    const obxNorm = makeObxNormalized({
      loinc_normalized: false,
      loinc_code: null,
      display_cn: '外观轻度浑浊,镜下白细胞+++',
      originalText: '外观轻度浑浊,镜下白细胞+++',
    });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r-degraded',
      obx,
      obxNormalized: obxNorm,
    });

    expect(obs.code.coding).toBeUndefined();
    expect(obs.code.text).toBe('外观轻度浑浊,镜下白细胞+++');
    expect(obs.valueQuantity?.value).toBe(6.8);
    expect(obs.valueQuantity?.unit).toBe('10^9/L');
  });

  it('originalText 为空 + OBX observationDisplay 兜底', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({
      observationIdentifier: '57021-8^临床印象文本^LN',
      observationDisplay: '尿常规: 外观浑浊; 镜检 WBC +++',
    });
    const obxNorm = makeObxNormalized({
      loinc_normalized: false,
      loinc_code: null,
      display_cn: '',
      originalText: '',
    });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: obxNorm,
    });

    expect(obs.code.coding).toBeUndefined();
    expect(obs.code.text).toBe('尿常规: 外观浑浊; 镜检 WBC +++');
  });
});

// ─── 5. 边界：subject 空串 / valueType / OBR-7 / loincSystem ──
describe('buildObservation — 边界用例', () => {
  it('patientRef 空串 → subject 字段**省略**（ambiguous MPI 不挂 ref）', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx();
    const obs = buildObservation({
      hl7,
      patientRef: '',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.subject).toBeUndefined();
  });

  it('patientRef 空白 → subject 字段**省略**', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx();
    const obs = buildObservation({
      hl7,
      patientRef: '   ',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.subject).toBeUndefined();
  });

  it('loincSystem 可注入覆盖 OID', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx();
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
      loincSystem: 'http://loinc.org.custom/某机构',
    });

    expect(obs.code.coding![0]!.system).toBe('http://loinc.org.custom/某机构');
  });

  it('valueType=ST → valueString 路径（不解析数值）', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({
      valueType: 'ST',
      observationValue: '外观轻度浑浊,镜下白细胞+++',
      units: '',
    });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.valueString).toBe('外观轻度浑浊,镜下白细胞+++');
    expect(obs.valueQuantity).toBeUndefined();
  });

  it('valueType=NM 但 OBX-5 非数字 → valueString 兜底', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({
      valueType: 'NM',
      observationValue: '<not-a-number>',
      units: '10^9/L',
    });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.valueQuantity).toBeUndefined();
    expect(obs.valueString).toBe('<not-a-number>');
  });

  it('OBR-7 缺 / 非法 → effectiveDateTime 字段省略', () => {
    const hl7 = makeHl7Message({ observationDateTime: '' });
    const obx = makeObx();
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.effectiveDateTime).toBeUndefined();
  });

  it('OBR-7 含年份越界（1900/2100 之外）→ effectiveDateTime 字段省略', () => {
    const hl7 = makeHl7Message({ observationDateTime: '18500101000000' });
    const obx = makeObx();
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.effectiveDateTime).toBeUndefined();
  });

  it('abnormalFlags 空串 → interpretation 字段省略', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({ abnormalFlags: '' });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.interpretation).toBeUndefined();
  });

  it('units 空串 → valueQuantity.value 仅含 value，system / unit 字段省略', () => {
    const hl7 = makeHl7Message();
    const obx = makeObx({ valueType: 'NM', observationValue: '180', units: '' });
    const obs = buildObservation({
      hl7,
      patientRef: 'Patient/r1',
      obx,
      obxNormalized: makeObxNormalized(),
    });

    expect(obs.valueQuantity?.value).toBe(180);
    expect(obs.valueQuantity?.unit).toBeUndefined();
    expect(obs.valueQuantity?.system).toBeUndefined();
  });
});

// ─── 6. 辅助函数单测 ────────────────────────────────────
describe('mapObxAbnormalFlagsToInterpretationCode — 异常标志映射', () => {
  it('全枚举命中：H / L / HH / LL / N / A / AA', () => {
    expect(mapObxAbnormalFlagsToInterpretationCode('H')).toBe('H');
    expect(mapObxAbnormalFlagsToInterpretationCode('L')).toBe('L');
    expect(mapObxAbnormalFlagsToInterpretationCode('HH')).toBe('HH');
    expect(mapObxAbnormalFlagsToInterpretationCode('LL')).toBe('LL');
    expect(mapObxAbnormalFlagsToInterpretationCode('N')).toBe('N');
    expect(mapObxAbnormalFlagsToInterpretationCode('A')).toBe('A');
    expect(mapObxAbnormalFlagsToInterpretationCode('AA')).toBe('AA');
  });

  it('大小写 / 空白容忍：  h  / L / hH', () => {
    expect(mapObxAbnormalFlagsToInterpretationCode('h')).toBe('H');
    expect(mapObxAbnormalFlagsToInterpretationCode('L')).toBe('L');
    expect(mapObxAbnormalFlagsToInterpretationCode('  H  ')).toBe('H');
  });

  it('多标志组合 HH|H → 取首个为 HH', () => {
    expect(mapObxAbnormalFlagsToInterpretationCode('HH|H')).toBe('HH');
  });

  it('空串 / null / undefined / 非字符串 → undefined', () => {
    expect(mapObxAbnormalFlagsToInterpretationCode('')).toBeUndefined();
    expect(mapObxAbnormalFlagsToInterpretationCode('   ')).toBeUndefined();
    expect(mapObxAbnormalFlagsToInterpretationCode(null as unknown as string)).toBeUndefined();
    expect(mapObxAbnormalFlagsToInterpretationCode(undefined as unknown as string)).toBeUndefined();
    expect(mapObxAbnormalFlagsToInterpretationCode(123 as unknown as string)).toBeUndefined();
  });

  it('非法标志 Z / X / 其他 → undefined（不输出 interpretation）', () => {
    expect(mapObxAbnormalFlagsToInterpretationCode('Z')).toBeUndefined();
    expect(mapObxAbnormalFlagsToInterpretationCode('X')).toBeUndefined();
    expect(mapObxAbnormalFlagsToInterpretationCode('XYZ')).toBeUndefined();
    expect(mapObxAbnormalFlagsToInterpretationCode('+')).toBeUndefined();
  });
});

describe('parseObxValueAsNumber — 数值解析', () => {
  it('常规浮点：6.8 / 180 / 4.0', () => {
    expect(parseObxValueAsNumber('6.8')).toBe(6.8);
    expect(parseObxValueAsNumber('180')).toBe(180);
    expect(parseObxValueAsNumber('4.0')).toBe(4);
  });

  it('比较前缀容忍：<200 → 200', () => {
    expect(parseObxValueAsNumber('<200')).toBe(200);
    expect(parseObxValueAsNumber('>=5.5')).toBe(5.5);
    expect(parseObxValueAsNumber('=10')).toBe(10);
  });

  it('空串 / 空白 / null → undefined', () => {
    expect(parseObxValueAsNumber('')).toBeUndefined();
    expect(parseObxValueAsNumber('   ')).toBeUndefined();
    expect(parseObxValueAsNumber(null as unknown as string)).toBeUndefined();
    expect(parseObxValueAsNumber(undefined as unknown as string)).toBeUndefined();
  });

  it('非数值（"abc"）→ undefined', () => {
    expect(parseObxValueAsNumber('abc')).toBeUndefined();
    expect(parseObxValueAsNumber('1.2.3')).toBeUndefined();
  });

  it('仅前缀无数值（"<"）→ undefined', () => {
    expect(parseObxValueAsNumber('<')).toBeUndefined();
    expect(parseObxValueAsNumber('>=')).toBeUndefined();
  });
});

describe('isQuantityValueType — valueType 类型判断', () => {
  it('NM / SN → true', () => {
    expect(isQuantityValueType('NM')).toBe(true);
    expect(isQuantityValueType('SN')).toBe(true);
    expect(isQuantityValueType('nm')).toBe(true);
  });

  it('ST / TX / FT / CE / CWE → false', () => {
    expect(isQuantityValueType('ST')).toBe(false);
    expect(isQuantityValueType('TX')).toBe(false);
    expect(isQuantityValueType('FT')).toBe(false);
    expect(isQuantityValueType('CE')).toBe(false);
    expect(isQuantityValueType('CWE')).toBe(false);
  });

  it('空串 / 未知类型 → false', () => {
    expect(isQuantityValueType('')).toBe(false);
    expect(isQuantityValueType('XX')).toBe(false);
  });
});

describe('buildValueStringFromObx — 字符串值构造', () => {
  it('trim 后非空 → 返回 trim 字符串', () => {
    expect(buildValueStringFromObx('  hello  ')).toBe('hello');
    expect(buildValueStringFromObx('外观浑浊; 镜检 WBC +++')).toBe('外观浑浊; 镜检 WBC +++');
  });

  it('空串 / 空白 / null / undefined → undefined', () => {
    expect(buildValueStringFromObx('')).toBeUndefined();
    expect(buildValueStringFromObx('   ')).toBeUndefined();
    expect(buildValueStringFromObx(null as unknown as string)).toBeUndefined();
    expect(buildValueStringFromObx(undefined as unknown as string)).toBeUndefined();
  });
});

describe('buildValueQuantityFromObx — 数值 + units 构造', () => {
  it('数值 + 单位 → quantity.value + unit + system=UCUM', () => {
    const obx = makeObx({ observationValue: '6.8', units: '10^9/L' });
    const q = buildValueQuantityFromObx(obx);
    expect(q?.value).toBe(6.8);
    expect(q?.unit).toBe('10^9/L');
    expect(q?.system).toBe(UCUM_UNIT_SYSTEM);
  });

  it('数值但无单位 → quantity.value 仅含 value，unit/system 省略', () => {
    const obx = makeObx({ observationValue: '180', units: '' });
    const q = buildValueQuantityFromObx(obx);
    expect(q?.value).toBe(180);
    expect(q?.unit).toBeUndefined();
    expect(q?.system).toBeUndefined();
  });

  it('数值非法 → undefined（不构造 quantity）', () => {
    const obx = makeObx({ observationValue: 'abc', units: '10^9/L' });
    expect(buildValueQuantityFromObx(obx)).toBeUndefined();
  });
});

// ─── 7. batchBuildObservations 批量构造 ─────────────────────
describe('batchBuildObservations — 批量序列化', () => {
  it('等长列表 → N 个 Observation 元素', () => {
    const hl7 = makeHl7Message();
    const obxList = [
      makeObx({ observationCode: '6690-2', observationDisplay: '白细胞计数' }),
      makeObx({ observationCode: '789-8', observationDisplay: '红细胞计数' }),
      makeObx({ observationCode: '777-3', observationDisplay: '血小板计数' }),
    ];
    const obxNormList = [
      makeObxNormalized({ loinc_code: '6690-2', display_cn: '白细胞计数' }),
      makeObxNormalized({ loinc_code: '789-8', display_cn: '红细胞计数' }),
      makeObxNormalized({ loinc_code: '777-3', display_cn: '血小板计数' }),
    ];
    const list = batchBuildObservations(
      hl7,
      'Patient/r-batch',
      obxList,
      obxNormList
    );
    expect(list).toHaveLength(3);
    expect(list[0]!.code.coding![0]!.code).toBe('6690-2');
    expect(list[1]!.code.coding![0]!.code).toBe('789-8');
    expect(list[2]!.code.coding![0]!.code).toBe('777-3');
    expect(list.every((o) => o.subject?.reference === 'Patient/r-batch')).toBe(true);
  });

  it('长度不一致 → 取 min(obxList, obxNormalizedList)；多余项静默丢弃', () => {
    const hl7 = makeHl7Message();
    const obxList = [
      makeObx({ observationCode: '6690-2' }),
      makeObx({ observationCode: '789-8' }),
      makeObx({ observationCode: '777-3' }),
    ];
    const obxNormList = [
      makeObxNormalized({ loinc_code: '6690-2' }),
      // 缺 1 项
      makeObxNormalized({ loinc_code: '777-3' }),
    ];
    const list = batchBuildObservations(hl7, 'Patient/r1', obxList, obxNormList);
    expect(list).toHaveLength(2); // min(3, 2)
  });

  it('空数组 → 空数组（不抛错）', () => {
    const hl7 = makeHl7Message();
    const list = batchBuildObservations(hl7, 'Patient/r1', [], []);
    expect(list).toEqual([]);
  });
});

// ─── 8. 模块 marker 自检 ──────────────────────────────────
describe('模块 marker', () => {
  it('__observationBuilderModuleMarker 字符串恒等', () => {
    expect(__observationBuilderModuleMarker).toBe('lab-device-sync/src/fhir/observation');
  });
});
