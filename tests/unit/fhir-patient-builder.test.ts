/**
 * tests/unit/fhir-patient-builder.test.ts
 * FHIR R4 Patient 资源构造器（src/fhir/patient.ts）的单元测试。
 *
 * 覆盖：
 *   - 4 种 MpiResult 状态都产出「合法可发出」的 Patient（identifier 永远存在）
 *   - HL7 v2 PID 字段正确映射到 FHIR R4 Patient 字段：
 *       PID-3 (identifier)  → identifier[0].value
 *       PID-5 (family/given) → name[0].family / name[0].given / name[0].text
 *       PID-7 (birthDate)    → birthDate (ISO YYYY-MM-DD)
 *       PID-8 (sex)          → gender (administrative-gender)
 *   - 歧义/新建/待复核 状态不带任何 self-reference / canonical reference（避免 lab-ops-console 教训）
 *   - 边界：name 空、PID-7 非 8 位、性别非枚举、PID-3 空串、identifierSystem 可注入
 *   - 辅助函数：formatHl7DateAsIso + mapSexToFhirGender
 */

import { describe, it, expect } from 'vitest';
import {
  buildPatient,
  formatHl7DateAsIso,
  mapSexToFhirGender,
  PATIENT_IDENTIFIER_SYSTEM_OID,
} from '../../src/fhir/patient';
import type { HL7Message } from '../../src/hl7/types';
import type { MpiResult, PatientCandidate } from '../../src/mpi/resolver';

// ─── HL7 v2 fixture 构建器（只关心 buildPatient 用到的字段）────────
/**
 * 构造一个最小合法 HL7Message（只填 pid 段，其他段使用 stub）。
 * 实际生产里 HL7Message 是 parseHl7Message 输出；测试中直接伪造最小对象。
 */
function makeHl7Message(
  overrides: Partial<{
    identifier: string;
    familyName: string;
    givenName: string;
    birthDate: string;
    sex: string;
  }> = {}
): HL7Message {
  return {
    msh: {
      sendingApp: 'HIS_APP',
      sendingFacility: 'HOSP_FAC',
      receivingApp: 'REGIONAL_CDR',
      receivingFacility: 'REGIONAL_FAC',
      messageDatetime: '20261108120000',
      messageType: 'ORU^R01',
      controlId: 'MSG-T15-001',
      characterSet: 'UTF-8',
      fieldSeparator: '|',
      componentSeparator: '^',
    },
    pid: {
      identifier: overrides.identifier ?? 'MRN20261108001',
      familyName: overrides.familyName ?? '张',
      givenName: overrides.givenName ?? '三',
      birthDate: overrides.birthDate ?? '19850315',
      sex: overrides.sex ?? 'M',
    },
    obr: {
      placerOrderNumber: '1',
      accessionNumber: 'A20261108-001',
      universalServiceId: 'CBC^Complete Blood Count^L',
      observationDateTime: '20261108113000',
      resultsStatus: 'F',
    },
    obxSegments: [],
  } as HL7Message;
}

// ─── MpiResult 4 态构建器 ──────────────────────────────────
function makeResolvedMpi(): MpiResult {
  const matched: PatientCandidate = {
    id: 'patient-region-12345',
    identifierHash: 'a1b2c3d4e5f6789abcde',
    familyName: '张',
    givenName: '三',
    birthDate: '19850315',
  };
  return {
    status: 'resolved',
    matched,
    score: 1.8,
    breakdown: {
      nameScore: 1.0,
      birthDateExact: true,
      identifierHashMatch: true,
    },
  };
}

function makeNewMpi(): MpiResult {
  return {
    status: 'new',
    input: {
      identifier: 'MRN20261108001',
      familyName: '张',
      givenName: '三',
      birthDate: '19850315',
      sex: 'M',
      identifierIssuer: 'HOSP',
    },
    softCandidates: [],
  };
}

function makeAmbiguousMpi(): MpiResult {
  return {
    status: 'ambiguous',
    candidates: [
      {
        id: 'patient-region-1',
        identifierHash: 'h1',
        familyName: '张',
        givenName: '三',
        birthDate: '19850315',
        score: 1.5,
      },
      {
        id: 'patient-region-2',
        identifierHash: 'h2',
        familyName: '张',
        givenName: '三',
        birthDate: '19850315',
        score: 1.5,
      },
    ],
  };
}

function makeNeedsReviewMpi(): MpiResult {
  return {
    status: 'needs_review',
    reason: 'missing_identifier',
    input: {
      identifier: '',
      familyName: '张',
      givenName: '三',
      birthDate: '',
      sex: 'M',
      identifierIssuer: '',
    },
  };
}

// ─── 1. 4 种 MpiResult 状态产同形态 Patient（mpi 不影响字段本身）────────
describe('buildPatient × 4 MpiResult 状态', () => {
  it('resolved 状态：构造合法 Patient 含 PID 全字段', () => {
    const hl7 = makeHl7Message();
    const mpi = makeResolvedMpi();
    const patient = buildPatient({ mpi, hl7 });

    // resourceType 必须固定
    expect(patient.resourceType).toBe('Patient');

    // identifier 必填且来自 PID-3
    expect(patient.identifier).toHaveLength(1);
    expect(patient.identifier[0]!.system).toBe(PATIENT_IDENTIFIER_SYSTEM_OID);
    expect(patient.identifier[0]!.value).toBe('MRN20261108001');

    // name 自 PID-5
    expect(patient.name).toHaveLength(1);
    expect(patient.name![0]!.family).toBe('张');
    expect(patient.name![0]!.given).toEqual(['三']);
    expect(patient.name![0]!.text).toBe('张三');

    // birthDate ISO 转换
    expect(patient.birthDate).toBe('1985-03-15');

    // gender 转换（M → male）
    expect(patient.gender).toBe('male');

    // 关键不变量：resolved 状态 Patient 也**不**携带任何自引用 / canonical ref
    // （FhirWriteClient / DiagnosticReport 由 caller 决定 subject 是否挂 ref）
    expect(patient).not.toHaveProperty('subject');
    expect(patient).not.toHaveProperty('managingOrganization');
    expect(patient).not.toHaveProperty('link');
  });

  it('new 状态：构造与 resolved 形态一致的 Patient（不挂 canonical ref）', () => {
    const hl7 = makeHl7Message();
    const mpi = makeNewMpi();
    const patient = buildPatient({ mpi, hl7 });

    // 字段来源同 HL7，与 resolved 一致
    expect(patient.resourceType).toBe('Patient');
    expect(patient.identifier[0]!.value).toBe('MRN20261108001');
    expect(patient.name![0]!.family).toBe('张');
    expect(patient.name![0]!.given).toEqual(['三']);
    expect(patient.birthDate).toBe('1985-03-15');
    expect(patient.gender).toBe('male');

    // 同样不带任何 ref —— caller 据 mpi.status='new' 自行决定是否 attach subject ref
    expect(patient).not.toHaveProperty('subject');
    expect(patient).not.toHaveProperty('link');
  });

  it('ambiguous 状态：构造 Patient，不挂 ref（lab-ops-console 教训：歧义禁止自动合并）', () => {
    const hl7 = makeHl7Message();
    const mpi = makeAmbiguousMpi();
    const patient = buildPatient({ mpi, hl7 });

    expect(patient.resourceType).toBe('Patient');
    expect(patient.identifier[0]!.value).toBe('MRN20261108001');
    expect(patient.name![0]!.family).toBe('张');
    expect(patient.name![0]!.given).toEqual(['三']);
    expect(patient.birthDate).toBe('1985-03-15');
    expect(patient.gender).toBe('male');

    // 歧义态硬约束：**绝不**携带任何指向已有 Patient 候选的 canonical ref
    expect(patient).not.toHaveProperty('subject');
    expect(patient).not.toHaveProperty('link');
  });

  it('needs_review 状态：构造最小 Patient（identifier 系统侧取 PID-3）', () => {
    // 注意：needs_review 通常在 resolver 阶段已被截；HL7 入站字段仍可构建 Patient
    // 这里模拟一个关键字段缺失（PID-3 identifier + birthDate 双空），符合 needs_review 业务现实
    const hl7 = makeHl7Message({ identifier: '', birthDate: '' });
    const mpi = makeNeedsReviewMpi();
    const patient = buildPatient({ mpi, hl7 });

    // 即便 mpi 提示 needs_review，HL7 中的有效字段仍然进入 Patient
    expect(patient.resourceType).toBe('Patient');
    // PID-3 identifier 为空串 → Patient.identifier.value 仍为 ''（upsert 主键存在但为空）
    expect(patient.identifier[0]!.value).toBe('');
    expect(patient.name![0]!.family).toBe('张');
    expect(patient.name![0]!.given).toEqual(['三']);
    // birthDate 空 → 字段省略
    expect(patient.birthDate).toBeUndefined();
    // gender 仍输出（M → male）
    expect(patient.gender).toBe('male');

    // needs_review 同样不挂 ref
    expect(patient).not.toHaveProperty('subject');
    expect(patient).not.toHaveProperty('link');
  });
});

// ─── 2. HL7 字段映射准确性 ──────────────────────────────────
describe('HL7 v2 → FHIR R4 Patient 字段映射', () => {
  it('PID-3 identifier → identifier[].system + value', () => {
    const hl7 = makeHl7Message({ identifier: 'MRN_CUSTOM_999' });
    const mpi = makeResolvedMpi();
    const patient = buildPatient({ mpi, hl7 });
    expect(patient.identifier[0]!.value).toBe('MRN_CUSTOM_999');
    expect(patient.identifier[0]!.system).toBe(PATIENT_IDENTIFIER_SYSTEM_OID);
  });

  it('identifierSystem 可注入覆盖（生产配置可换 hospital namespace）', () => {
    const hl7 = makeHl7Message();
    const mpi = makeResolvedMpi();
    const customOid = 'urn:oid:2.16.156.1.1000.99.999';
    const patient = buildPatient({ mpi, hl7, identifierSystem: customOid });
    expect(patient.identifier[0]!.system).toBe(customOid);
  });

  it('PID-5 familyName / givenName → name[].family + name[].given + name[].text', () => {
    const hl7 = makeHl7Message({ familyName: '李', givenName: '四' });
    const mpi = makeResolvedMpi();
    const patient = buildPatient({ mpi, hl7 });
    expect(patient.name).toHaveLength(1);
    expect(patient.name![0]!.family).toBe('李');
    expect(patient.name![0]!.given).toEqual(['四']);
    expect(patient.name![0]!.text).toBe('李四');
  });

  it('仅有 family / 仅 given / 都空 三态 name 字段省略', () => {
    // 仅 family
    let patient = buildPatient({
      mpi: makeResolvedMpi(),
      hl7: makeHl7Message({ familyName: '王', givenName: '' }),
    });
    expect(patient.name![0]!.family).toBe('王');
    expect(patient.name![0]!.given).toBeUndefined();
    expect(patient.name![0]!.text).toBeUndefined();

    // 仅 given（罕见）
    patient = buildPatient({
      mpi: makeResolvedMpi(),
      hl7: makeHl7Message({ familyName: '', givenName: '五' }),
    });
    expect(patient.name![0]!.family).toBeUndefined();
    expect(patient.name![0]!.given).toEqual(['五']);
    expect(patient.name![0]!.text).toBeUndefined();

    // 两者都空 → 整体 name 字段省略
    patient = buildPatient({
      mpi: makeResolvedMpi(),
      hl7: makeHl7Message({ familyName: '', givenName: '' }),
    });
    expect(patient.name).toBeUndefined();
  });

  it('PID-7 birthDate 非 8 位 → birthDate 字段省略（不抛错）', () => {
    const patient = buildPatient({
      mpi: makeResolvedMpi(),
      hl7: makeHl7Message({ birthDate: '1985031' }),
    });
    expect(patient.birthDate).toBeUndefined();

    // 非数字也省略
    const patient2 = buildPatient({
      mpi: makeResolvedMpi(),
      hl7: makeHl7Message({ birthDate: 'ABCDEFGH' }),
    });
    expect(patient2.birthDate).toBeUndefined();

    // 标准 ISO 转换
    const patient3 = buildPatient({
      mpi: makeResolvedMpi(),
      hl7: makeHl7Message({ birthDate: '20201231' }),
    });
    expect(patient3.birthDate).toBe('2020-12-31');
  });

  it('PID-8 sex 枚举映射到 administrative-gender（M/F/O/U）', () => {
    const cases: Array<[string, string]> = [
      ['M', 'male'],
      ['F', 'female'],
      ['O', 'other'],
      ['U', 'unknown'],
      ['m', 'male'],     // 大小写不敏感
      [' F ', 'female'], // trim
      ['X', 'unknown'],  // 未知枚举值 → unknown
    ];
    for (const [sex, expected] of cases) {
      const patient = buildPatient({
        mpi: makeResolvedMpi(),
        hl7: makeHl7Message({ sex }),
      });
      expect(patient.gender).toBe(expected);
    }
  });

  it('PID-8 sex 空 → gender 字段省略（不输出 unknown）', () => {
    const patient = buildPatient({
      mpi: makeResolvedMpi(),
      hl7: makeHl7Message({ sex: '' }),
    });
    expect(patient.gender).toBeUndefined();
  });
});

// ─── 3. 辅助函数 ──────────────────────────────────────────
describe('formatHl7DateAsIso', () => {
  it('标准 8 位 YYYYMMDD 转 ISO YYYY-MM-DD', () => {
    expect(formatHl7DateAsIso('19850315')).toBe('1985-03-15');
    expect(formatHl7DateAsIso('20201231')).toBe('2020-12-31');
    expect(formatHl7DateAsIso('20000101')).toBe('2000-01-01');
  });

  it('非 8 位数字返回 undefined', () => {
    expect(formatHl7DateAsIso('1985031')).toBeUndefined();
    expect(formatHl7DateAsIso('198503155')).toBeUndefined();
    expect(formatHl7DateAsIso('19850a15')).toBeUndefined();
    expect(formatHl7DateAsIso('')).toBeUndefined();
  });

  it('非字符串返回 undefined', () => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(formatHl7DateAsIso(undefined as any)).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(formatHl7DateAsIso(null as any)).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(formatHl7DateAsIso(19850315 as any)).toBeUndefined();
  });
});

describe('mapSexToFhirGender', () => {
  it('标准枚举映射', () => {
    expect(mapSexToFhirGender('M')).toBe('male');
    expect(mapSexToFhirGender('F')).toBe('female');
    expect(mapSexToFhirGender('O')).toBe('other');
    expect(mapSexToFhirGender('U')).toBe('unknown');
  });

  it('大小写不敏感 + trim', () => {
    expect(mapSexToFhirGender('m')).toBe('male');
    expect(mapSexToFhirGender(' f ')).toBe('female');
    expect(mapSexToFhirGender('o')).toBe('other');
  });

  it('空值返回 undefined', () => {
    expect(mapSexToFhirGender('')).toBeUndefined();
    expect(mapSexToFhirGender('   ')).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(mapSexToFhirGender(undefined as any)).toBeUndefined();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    expect(mapSexToFhirGender(null as any)).toBeUndefined();
  });

  it('未知枚举值返回 unknown（不抛）', () => {
    expect(mapSexToFhirGender('Z')).toBe('unknown');
    expect(mapSexToFhirGender('X')).toBe('unknown');
    expect(mapSexToFhirGender('N')).toBe('unknown');
  });
});

// ─── 4. 模块完整性 / 静态类型约束 ───────────────────────────
describe('模块完整性', () => {
  it('PATIENT_IDENTIFIER_SYSTEM_OID 常量（非空 urn 格式）', () => {
    expect(typeof PATIENT_IDENTIFIER_SYSTEM_OID).toBe('string');
    expect(PATIENT_IDENTIFIER_SYSTEM_OID.length).toBeGreaterThan(0);
    expect(PATIENT_IDENTIFIER_SYSTEM_OID.startsWith('urn:oid:')).toBe(true);
  });

  it('buildPatient 输出满足 FHIR R4 Patient 资源形态', () => {
    const patient = buildPatient({
      mpi: makeResolvedMpi(),
      hl7: makeHl7Message(),
    });
    // 关键字段都在
    expect(patient).toEqual(
      expect.objectContaining({
        resourceType: 'Patient',
        identifier: expect.arrayContaining([
          expect.objectContaining({
            system: expect.any(String),
            value: expect.any(String),
          }),
        ]),
        name: expect.arrayContaining([
          expect.objectContaining({
            family: expect.any(String),
            given: expect.any(Array),
            text: expect.any(String),
          }),
        ]),
        birthDate: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
        gender: expect.stringMatching(/^(male|female|other|unknown)$/),
      })
    );
  });

  it('buildPatient 永不改写 PID 字段（输入即输出）', () => {
    const originalPidFields = {
      identifier: 'MRN_ORIG_001',
      familyName: '原',
      givenName: '始',
      birthDate: '19900101',
      sex: 'F',
    };
    const hl7 = makeHl7Message(originalPidFields);
    const originalPatient = buildPatient({
      mpi: makeResolvedMpi(),
      hl7,
    });
    // 重新构造 → 字段一致（无副作用）
    const secondPatient = buildPatient({
      mpi: makeResolvedMpi(),
      hl7,
    });
    expect(JSON.stringify(originalPatient)).toBe(JSON.stringify(secondPatient));
  });
});
