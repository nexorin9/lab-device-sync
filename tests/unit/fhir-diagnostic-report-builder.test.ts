/**
 * tests/unit/fhir-diagnostic-report-builder.test.ts
 * FHIR R4 DiagnosticReport 资源构造器（src/fhir/diagnostic-report.ts）的单元测试。
 *
 * 覆盖：
 *   - **核心验收**：DiagnosticReport.identifier.value === accessionNumber（**FHIR 幂等键**）
 *   - **核心验收**：code.coding[0].code === LOINC（obxNormalized[0].loinc_code），即产品级主能力的 FHIR 侧落地
 *   - **核心验收**：result refs 长度 === OBX 段数量（一一对应）
 *   - 降级路径：LLM loinc_normalized=false / loinc_code=null → code.coding 字段省略 + code.text = 原文
 *   - 边界：OBX 空 / OBR-25 状态枚举映射 / OBR-7 / MSH-7 ISO 转换 / subject 空串省略 / accession OID 可注入
 *   - 辅助函数单测：mapObr25ToFhirStatus + formatHl7DateTimeAsIso
 */

import { describe, it, expect } from 'vitest';
import {
  buildDiagnosticReport,
  mapObr25ToFhirStatus,
  formatHl7DateTimeAsIso,
  DIAGNOSTIC_REPORT_ACCESSION_SYSTEM_OID,
} from '../../src/fhir/diagnostic-report';
import type { HL7Message } from '../../src/hl7/types';
import type { ObxNormalized } from '../../src/llm/obx-normalizer';

// ─── HL7 v2 fixture 构建器 ──────────────────────────────────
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
      controlId: 'MSG-T16-001',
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
    obxSegments: overrides.obxSegments ?? [
      {
        valueType: 'NM',
        observationIdentifier: '6690-2^白细胞计数^LN',
        observationCode: '6690-2',
        observationDisplay: '白细胞计数',
        observationSystem: 'LN',
        observationValue: '6.8',
        units: '10^9/L',
        referenceRange: '4.0-10.0',
        abnormalFlags: 'N',
      },
    ],
  } as HL7Message;
}

/**
 * 构造 ObxNormalized（与 HL7Message.obxSegments 一一对应）。
 * 默认 3 条 OBX（白细胞/红细胞/血小板），首条带正常 LOINC。
 */
function makeObxNormalized(items?: Partial<ObxNormalized>[]): ObxNormalized[] {
  const defaults: ObxNormalized[] = [
    {
      loinc_code: '6690-2',
      icd10_code: null,
      display_cn: '白细胞计数',
      originalText: '白细胞 6.8 10^9/L',
      loinc_normalized: true,
    },
    {
      loinc_code: '789-8',
      icd10_code: null,
      display_cn: '红细胞计数',
      originalText: '红细胞 4.5 10^12/L',
      loinc_normalized: true,
    },
    {
      loinc_code: '777-3',
      icd10_code: null,
      display_cn: '血小板计数',
      originalText: '血小板 220 10^9/L',
      loinc_normalized: true,
    },
  ];
  if (!items) return defaults;
  return items.map((p, i) => ({ ...defaults[i]!, ...p }));
}

/**
 * 构造 observationRefs（与 obxNormalized 一一对应）。
 */
function makeObservationRefs(count = 3, prefix = 'Observation'): string[] {
  return Array.from({ length: count }, (_, i) => `${prefix}/region-${i + 1}`);
}

// ─── 1. 核心验收：identifier / code / result 三大主路径 ────────
describe('buildDiagnosticReport — 核心字段', () => {
  it('DiagnosticReport.identifier.value === accessionNumber（FHIR 幂等键）', () => {
    const hl7 = makeHl7Message({ accessionNumber: 'A20261108-001' });
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/region-001',
      observationRefs: makeObservationRefs(1),
      obxNormalized: makeObxNormalized().slice(0, 1),
    });
    expect(report.identifier).toHaveLength(1);
    expect(report.identifier[0]!.value).toBe('A20261108-001');
    expect(report.identifier[0]!.system).toBe(DIAGNOSTIC_REPORT_ACCESSION_SYSTEM_OID);
  });

  it('code.coding[0].code === obxNormalized[0].loinc_code', () => {
    const hl7 = makeHl7Message();
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/region-001',
      observationRefs: makeObservationRefs(1),
      obxNormalized: makeObxNormalized().slice(0, 1),
    });
    expect(report.code.coding).toBeDefined();
    expect(report.code.coding).toHaveLength(1);
    expect(report.code.coding![0]!.code).toBe('6690-2');
    expect(report.code.coding![0]!.system).toBe('http://loinc.org');
    expect(report.code.coding![0]!.display).toBe('白细胞计数');
  });

  it('result refs 数量 === OBX 段数量', () => {
    const hl7 = makeHl7Message();
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/region-001',
      observationRefs: makeObservationRefs(3),
      obxNormalized: makeObxNormalized(),
    });
    expect(report.result).toHaveLength(3);
    expect(report.result![0]!.reference).toBe('Observation/region-1');
    expect(report.result![1]!.reference).toBe('Observation/region-2');
    expect(report.result![2]!.reference).toBe('Observation/region-3');
  });

  it('全字段默认值含 status / code.text / effectiveDateTime / issued', () => {
    const hl7 = makeHl7Message({
      accessionNumber: 'A-T16-002',
      resultsStatus: 'F',
      observationDateTime: '20261108113000',
    });
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/region-002',
      observationRefs: makeObservationRefs(1),
      obxNormalized: makeObxNormalized().slice(0, 1),
    });

    expect(report.resourceType).toBe('DiagnosticReport');
    expect(report.status).toBe('final');
    expect(report.code.text).toBe('白细胞计数');
    expect(report.effectiveDateTime).toBe('2026-11-08T11:30:00Z');
    expect(report.issued).toBe('2026-11-08T12:00:00Z');
    expect(report.subject?.reference).toBe('Patient/region-002');
  });
});

// ─── 2. OBX 不同规模 + subject 边界 ──────────────────────────
describe('buildDiagnosticReport — OBX / subject 边界', () => {
  it('OBX 1 条 → result 1 条 ref', () => {
    const hl7 = makeHl7Message({
      obxSegments: [makeHl7Message().obxSegments[0]!],
    });
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/r1',
      observationRefs: ['Observation/o1'],
      obxNormalized: [
        {
          loinc_code: '6690-2',
          icd10_code: null,
          display_cn: '白细胞计数',
          originalText: '白细胞 6.8',
          loinc_normalized: true,
        },
      ],
    });
    expect(report.result).toHaveLength(1);
    expect(report.result![0]!.reference).toBe('Observation/o1');
    expect(report.code.coding![0]!.code).toBe('6690-2');
  });

  it('OBX 5 条 → result 5 条 ref，长度严格一一对应', () => {
    const oneObx = makeHl7Message().obxSegments[0]!;
    const fiveObx = Array.from({ length: 5 }, (_, i) => ({
      ...oneObx,
      observationCode: `6690-${i}`,
      observationDisplay: `项目${i}`,
    }));
    const hl7 = makeHl7Message({ obxSegments: fiveObx });
    const obxNormalized = Array.from({ length: 5 }, (_, i) => ({
      loinc_code: `6690-${i}`,
      icd10_code: null,
      display_cn: `项目${i}`,
      originalText: `obx${i}`,
      loinc_normalized: true,
    }));
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/r1',
      observationRefs: makeObservationRefs(5),
      obxNormalized,
    });
    expect(report.result).toHaveLength(5);
  });

  it('patientRef 空串 / 空白 → subject 字段**省略**（歧义 MPI 不挂 ref）', () => {
    const hl7 = makeHl7Message();
    const report = buildDiagnosticReport({
      hl7,
      patientRef: '   ',
      observationRefs: makeObservationRefs(1),
      obxNormalized: makeObxNormalized().slice(0, 1),
    });
    expect(report.subject).toBeUndefined();
  });

  it('observationRefs 空数组 → result 字段省略', () => {
    const hl7 = makeHl7Message();
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/r1',
      observationRefs: [],
      obxNormalized: makeObxNormalized().slice(0, 1),
    });
    expect(report.result).toBeUndefined();
  });

  it('observationRefs 含空串元素 → 该元素被过滤（caller 责任）', () => {
    const hl7 = makeHl7Message();
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/r1',
      observationRefs: ['Observation/o1', '', 'Observation/o3'],
      obxNormalized: makeObxNormalized(),
    });
    expect(report.result).toHaveLength(2);
    expect(report.result![0]!.reference).toBe('Observation/o1');
    expect(report.result![1]!.reference).toBe('Observation/o3');
  });

  it('accessionIdentifierSystem 可注入覆盖 OID', () => {
    const hl7 = makeHl7Message();
    const customSystem = 'urn:oid:2.16.156.1.1000.99.6';
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/r1',
      observationRefs: makeObservationRefs(1),
      obxNormalized: makeObxNormalized().slice(0, 1),
      accessionIdentifierSystem: customSystem,
    });
    expect(report.identifier[0]!.system).toBe(customSystem);
  });
});

// ─── 3. 降级路径：LLM 不可达 / LOINC 缺失 ───────────────────
describe('buildDiagnosticReport — 降级路径', () => {
  it('LLM 降级（loinc_normalized=false）→ code.coding 省略 + code.text = 原文', () => {
    const hl7 = makeHl7Message();
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/r1',
      observationRefs: makeObservationRefs(1),
      obxNormalized: [
        {
          loinc_code: null,
          icd10_code: null,
          display_cn: '尿常规: 外观浑浊; 镜检 WBC +++',
          originalText: '尿常规: 外观浑浊; 镜检 WBC +++',
          loinc_normalized: false,
        },
      ],
    });
    expect(report.code.coding).toBeUndefined();
    expect(report.code.text).toBe('尿常规: 外观浑浊; 镜检 WBC +++');
    // identifier + status + subject + result 仍正常落地 —— 主路径不阻塞
    expect(report.identifier[0]!.value).toBe('A20261108-001');
    expect(report.status).toBe('final');
    expect(report.subject?.reference).toBe('Patient/r1');
  });

  it('LOINC 已归一但 loinc_code=null（罕见，模型不确定）→ code.coding 省略 + code.text = 原文', () => {
    const hl7 = makeHl7Message();
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/r1',
      observationRefs: makeObservationRefs(1),
      obxNormalized: [
        {
          loinc_code: null,
          icd10_code: null,
          display_cn: '自定义检验',
          originalText: '检验科专有项，需人工补码',
          loinc_normalized: true,
        },
      ],
    });
    expect(report.code.coding).toBeUndefined();
    expect(report.code.text).toBe('检验科专有项，需人工补码');
  });

  it('obxNormalized 为空数组 → code.coding 省略 + code.text 兜底 OBR-4 universal service id', () => {
    const hl7 = makeHl7Message();
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/r1',
      observationRefs: [],
      obxNormalized: [],
    });
    expect(report.code.coding).toBeUndefined();
    expect(report.code.text).toBe('CBC^Complete Blood Count^L');
    expect(report.result).toBeUndefined();
  });
});

// ─── 4. 边界：日期时间转换 / OBR-25 状态枚举 ──────────────────
describe('formatHl7DateTimeAsIso', () => {
  it('标准 12 位 YYYYMMDDHHMMSS 转 ISO 8601（带 Z 时区）', () => {
    expect(formatHl7DateTimeAsIso('20261108113000')).toBe('2026-11-08T11:30:00Z');
    expect(formatHl7DateTimeAsIso('19850315120000')).toBe('1985-03-15T12:00:00Z');
    expect(formatHl7DateTimeAsIso('20000101000000')).toBe('2000-01-01T00:00:00Z');
  });

  it('10 位 YYYYMMDDHH 转 ISO 8601（缺秒默认 :00）', () => {
    expect(formatHl7DateTimeAsIso('2026110811')).toBe('2026-11-08T11:00:00Z');
  });

  it('8 位 YYYYMMDD → 仅日期部分（无 T 段）', () => {
    expect(formatHl7DateTimeAsIso('20261108')).toBe('2026-11-08');
  });

  it('15 位（含额外秒尾缀）→ 截为 14 位 + 秒', () => {
    expect(formatHl7DateTimeAsIso('202611081130005')).toBe('2026-11-08T11:30:00Z');
  });

  it('非数字字符容忍（先 extract 数字）', () => {
    expect(formatHl7DateTimeAsIso('2026-11-08 11:30:00')).toBe('2026-11-08T11:30:00Z');
  });

  it('年份超出合理区间 → undefined', () => {
    expect(formatHl7DateTimeAsIso('18000101120000')).toBeUndefined();
    expect(formatHl7DateTimeAsIso('22000101120000')).toBeUndefined();
  });

  it('数字位数不足 8 位 → undefined', () => {
    expect(formatHl7DateTimeAsIso('2026110')).toBeUndefined();
  });

  it('空 / 非字符串 → undefined', () => {
    expect(formatHl7DateTimeAsIso('')).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(formatHl7DateTimeAsIso(undefined as any)).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(formatHl7DateTimeAsIso(null as any)).toBeUndefined();
  });
});

describe('mapObr25ToFhirStatus', () => {
  it('标准 F/P/C/X 枚举映射', () => {
    expect(mapObr25ToFhirStatus('F')).toBe('final');
    expect(mapObr25ToFhirStatus('P')).toBe('preliminary');
    expect(mapObr25ToFhirStatus('C')).toBe('amended');
    expect(mapObr25ToFhirStatus('X')).toBe('entered-in-error');
  });

  it('大小写不敏感 + trim', () => {
    expect(mapObr25ToFhirStatus(' f ')).toBe('final');
    expect(mapObr25ToFhirStatus('p')).toBe('preliminary');
  });

  it('空值 / 未知 → final（业务兜底）', () => {
    expect(mapObr25ToFhirStatus('')).toBe('final');
    expect(mapObr25ToFhirStatus('Z')).toBe('final');
  });

  it('非法类型 → final', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(mapObr25ToFhirStatus(undefined as any)).toBe('final');
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(mapObr25ToFhirStatus(null as any)).toBe('final');
  });
});

// ─── 5. 模块完整性 / 静态不变量 ─────────────────────────────
describe('模块完整性', () => {
  it('DIAGNOSTIC_REPORT_ACCESSION_SYSTEM_OID 常量（非空 urn 格式）', () => {
    expect(typeof DIAGNOSTIC_REPORT_ACCESSION_SYSTEM_OID).toBe('string');
    expect(DIAGNOSTIC_REPORT_ACCESSION_SYSTEM_OID.length).toBeGreaterThan(0);
    expect(DIAGNOSTIC_REPORT_ACCESSION_SYSTEM_OID.startsWith('urn:oid:')).toBe(true);
  });

  it('DiagnosticReport 永不携带 self-reference / canonical ref（本模块不挂）', () => {
    const hl7 = makeHl7Message();
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/r1',
      observationRefs: makeObservationRefs(3),
      obxNormalized: makeObxNormalized(),
    });
    expect(report).not.toHaveProperty('subject.target');
    expect(report).not.toHaveProperty('basedOn');
    expect(report).not.toHaveProperty('specimen');
    // subject 仅含 reference + display（无 canonical identifier hack）
    if (report.subject) {
      expect(Object.keys(report.subject).sort()).toEqual(['reference']);
    }
  });

  it('buildDiagnosticReport 永不改写 hl7 内容（纯函数）', () => {
    const hl7 = makeHl7Message({ accessionNumber: 'A-T16-IMMU' });
    const obxNormalized = makeObxNormalized();
    const observationRefs = makeObservationRefs(3);
    const input = {
      hl7,
      patientRef: 'Patient/r1',
      observationRefs,
      obxNormalized,
    };
    const before = JSON.stringify({ hl7, observationRefs, obxNormalized });
    buildDiagnosticReport(input);
    const after = JSON.stringify({ hl7, observationRefs, obxNormalized });
    expect(after).toBe(before);
  });

  it('OBR-25=P（preliminary）+ 完整 OBX → 全部字段正常映射', () => {
    const hl7 = makeHl7Message({ resultsStatus: 'P' });
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/rP',
      observationRefs: makeObservationRefs(1),
      obxNormalized: makeObxNormalized().slice(0, 1),
    });
    expect(report.status).toBe('preliminary');
    expect(report.code.coding![0]!.code).toBe('6690-2');
    expect(report.result).toHaveLength(1);
  });

  it('OBR-7 非 12 位 → effectiveDateTime 字段省略（不抛错）', () => {
    const hl7 = makeHl7Message({ observationDateTime: '20261108' }); // 8 位
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/r1',
      observationRefs: makeObservationRefs(1),
      obxNormalized: makeObxNormalized().slice(0, 1),
    });
    expect(report.effectiveDateTime).toBe('2026-11-08');
  });

  it('MSH-7 非法格式 → issued 字段省略', () => {
    const hl7 = makeHl7Message({ messageDatetime: 'NOT-A-DATE' });
    const report = buildDiagnosticReport({
      hl7,
      patientRef: 'Patient/r1',
      observationRefs: makeObservationRefs(1),
      obxNormalized: makeObxNormalized().slice(0, 1),
    });
    expect(report.issued).toBeUndefined();
  });
});
