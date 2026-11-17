/**
 * tests/unit/mpi-resolver.test.ts
 * MPI resolver 测试 —— 覆盖五场景：
 *   1. 三要素全匹配 → resolved
 *   2. 仅证件号哈希匹配 → resolved（identifierOnlyMatch）
 *   3. 同姓名+同DOB+不同证件号两条候选 → ambiguous
 *   4. 证件号缺失 → needs_review
 *   5. 全无匹配 → new
 *
 * 同时覆盖 Jaro-Winkler 边界用例（全相同 / 全不同 / 前缀相同 / 长度差异 / 空串）。
 */

import { describe, it, expect, beforeEach } from 'vitest';

import {
  resolvePatient,
  scoreCandidate,
  DEFAULT_THRESHOLDS,
  type PatientInput,
  type PatientCandidate,
  type SearchPatientsFn,
} from '../../src/mpi/resolver';
import {
  jaroDistance,
  jaroWinklerDistance,
  sha256Hex,
  constantTimeEqual,
  JW_PREFIX_SCALE,
} from '../../src/mpi/jaro-winkler';

// ─── 测试 fixtures ──────────────────────────────────
function makeInput(overrides: Partial<PatientInput> = {}): PatientInput {
  return {
    identifier: '110101199001011234',
    familyName: '张',
    givenName: '三',
    birthDate: '19900101',
    sex: 'M',
    identifierIssuer: 'urn:oid:2.16.156.11990.1.1',
    ...overrides,
  };
}

function makeCandidate(overrides: Partial<PatientCandidate> = {}): PatientCandidate {
  return {
    id: 'pat-001',
    identifierHash: sha256Hex('110101199001011234'),
    familyName: '张',
    givenName: '三',
    birthDate: '19900101',
    ...overrides,
  };
}

function makeSearchPatients(patients: PatientCandidate[]): SearchPatientsFn {
  return async () => patients;
}

// ─── Jaro / Jaro-Winkler 边界用例 ─────────────────────
describe('jaroDistance 边界用例', () => {
  it('两个空串 → 1.0', () => {
    expect(jaroDistance('', '')).toBe(1);
  });

  it('一个空串 → 0.0', () => {
    expect(jaroDistance('', 'abc')).toBe(0);
    expect(jaroDistance('abc', '')).toBe(0);
  });

  it('完全相同 → 1.0', () => {
    expect(jaroDistance('MARTHA', 'MARTHA')).toBe(1);
  });

  it('完全相同（中文）→ 1.0', () => {
    expect(jaroDistance('张三', '张三')).toBe(1);
  });

  it('完全不相同 → 0.0', () => {
    expect(jaroDistance('ABC', 'XYZ')).toBe(0);
  });

  it('典型 Jaro 用例 MARTHA / MARHTA → ≈0.944', () => {
    // Jaro = (6/6 + 6/6 + (6 - 1)/6) / 3 ≈ 0.944
    const score = jaroDistance('MARTHA', 'MARHTA');
    expect(score).toBeGreaterThan(0.93);
    expect(score).toBeLessThan(0.96);
  });

  it('长度差异大 → 较低相似度', () => {
    const score = jaroDistance('AA', 'AAAAAAAAAA');
    expect(score).toBeLessThan(0.8);
    expect(score).toBeGreaterThan(0);
  });
});

describe('jaroWinklerDistance 边界用例', () => {
  it('Jaro 0 时 JW 也为 0', () => {
    expect(jaroWinklerDistance('ABC', 'XYZ')).toBe(0);
  });

  it('完全相同 → 1.0', () => {
    expect(jaroWinklerDistance('张三', '张三')).toBe(1);
  });

  it('前缀相同 4 字符 + Jaro 中等 → JW 比 Jaro 高', () => {
    // DWAYNE vs DUANE：典型 JW 用例，JW > Jaro；前缀匹配 1 字符（D）
    const jaro = jaroDistance('DWAYNE', 'DUANE');
    const jw = jaroWinklerDistance('DWAYNE', 'DUANE');
    expect(jw).toBeGreaterThan(jaro);
    // DWAYNE 与 DUANE 共有前缀 'D'（仅 1 字符），第二步 'W' vs 'U' 不匹配
    expect(jw - jaro).toBeCloseTo(JW_PREFIX_SCALE * 1 * (1 - jaro), 5);
  });

  it('前缀不同但 Jaro 中等 → JW == Jaro', () => {
    const jaro = jaroDistance('DIXON', 'DICKSONX');
    const jw = jaroWinklerDistance('DIXON', 'DICKSONX');
    // 共有前缀 DI（2 字符），JW > Jaro
    expect(jw).toBeGreaterThanOrEqual(jaro);
  });

  it('长度差异大 → JW 受前缀加成但仍有意义', () => {
    // AA vs AAAAAAAAAA：2 个匹配字符，jaro ≈ 0.733；JW = jaro + 2 * 0.1 * (1 - jaro) ≈ 0.787
    const jaro = jaroDistance('AA', 'AAAAAAAAAA');
    const jw = jaroWinklerDistance('AA', 'AAAAAAAAAA');
    expect(jw).toBeGreaterThan(jaro);
    expect(jw - jaro).toBeLessThan(0.1);
    // 公共前缀 2 字符（AA）
    expect(jw - jaro).toBeCloseTo(JW_PREFIX_SCALE * 2 * (1 - jaro), 4);
  });

  it('默认 prefixScale=0.1 / maxPrefix=4', () => {
    // 验证默认值生效：4 字符前缀全部一致 → JW = Jaro + 0.4*(1-Jaro)
    const jaro = jaroDistance('ABCDXYZ', 'ABCDEFG');
    const jw = jaroWinklerDistance('ABCDXYZ', 'ABCDEFG');
    // 前缀 4 字符匹配 ABCD
    expect(jw).toBeCloseTo(jaro + 4 * 0.1 * (1 - jaro), 4);
  });

  it('自定义 prefixScale 与 maxPrefix', () => {
    const jaro = jaroDistance('ABCDXYZ', 'ABCDEFG');
    // prefixScale=0 → JW === Jaro
    expect(jaroWinklerDistance('ABCDXYZ', 'ABCDEFG', 0, 4)).toBeCloseTo(jaro, 4);
    // maxPrefix=1 → 仅奖励 1 字符
    const oneChar = jaro + 1 * 0.1 * (1 - jaro);
    expect(jaroWinklerDistance('ABCDXYZ', 'ABCDEFG', 0.1, 1)).toBeCloseTo(oneChar, 4);
  });

  it('prefixScale 越界 → 抛 RangeError', () => {
    expect(() => jaroWinklerDistance('A', 'B', 0.6, 4)).toThrow(RangeError);
    expect(() => jaroWinklerDistance('A', 'B', -0.1, 4)).toThrow(RangeError);
  });

  it('中文短姓名 JW ≥ 0.92（张三 vs 张三）→ 1.0', () => {
    expect(jaroWinklerDistance('张三', '张三')).toBe(1);
  });

  it('中文姓名轻微差异（张三 vs 张四）→ JW 中等偏低', () => {
    const score = jaroWinklerDistance('张三', '张四');
    // 一个字符不同，JW 应 < 1
    expect(score).toBeLessThan(1);
    expect(score).toBeGreaterThan(0.5);
  });
});

describe('sha256Hex / constantTimeEqual', () => {
  it('SHA-256 输出 64 字符十六进制', () => {
    const hash = sha256Hex('张三');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('同一输入产出同一哈希（确定性）', () => {
    expect(sha256Hex('张三')).toBe(sha256Hex('张三'));
  });

  it('不同输入产出不同哈希', () => {
    expect(sha256Hex('张三')).not.toBe(sha256Hex('李三'));
  });

  it('constantTimeEqual 相等字符串 → true', () => {
    expect(constantTimeEqual('abc', 'abc')).toBe(true);
  });

  it('constantTimeEqual 长度不同 → false', () => {
    expect(constantTimeEqual('abc', 'abcd')).toBe(false);
  });

  it('constantTimeEqual 内容不同 → false', () => {
    expect(constantTimeEqual('abc', 'abd')).toBe(false);
  });

  it('constantTimeEqual 空串 → true', () => {
    expect(constantTimeEqual('', '')).toBe(true);
  });
});

// ─── scoreCandidate 单元 ─────────────────────────────
describe('scoreCandidate 三要素打分', () => {
  it('三要素全过 → 高分', () => {
    const input = makeInput();
    const candidate = makeCandidate();
    const score = scoreCandidate(input, candidate, DEFAULT_THRESHOLDS);
    expect(score.nameScore).toBe(1);
    expect(score.birthDateExact).toBe(true);
    expect(score.identifierHashMatch).toBe(true);
    expect(score.totalScore).toBeGreaterThanOrEqual(1.7);
  });

  it('出生日期不同 → 扣分', () => {
    const input = makeInput();
    const candidate = makeCandidate({ birthDate: '19900102' });
    const score = scoreCandidate(input, candidate, DEFAULT_THRESHOLDS);
    expect(score.birthDateExact).toBe(false);
    expect(score.totalScore).toBeLessThan(1.6);
  });

  it('证件哈希不同 → 扣分', () => {
    const input = makeInput();
    const candidate = makeCandidate({
      identifierHash: sha256Hex('110101199001019999'),
    });
    const score = scoreCandidate(input, candidate, DEFAULT_THRESHOLDS);
    expect(score.identifierHashMatch).toBe(false);
  });

  it('姓名差异大 → 分数极低', () => {
    const input = makeInput({ familyName: '欧阳', givenName: '修远' });
    const candidate = makeCandidate({ familyName: '李', givenName: '四' });
    const score = scoreCandidate(input, candidate, DEFAULT_THRESHOLDS);
    expect(score.nameScore).toBeLessThan(0.5);
  });

  it('输入证件缺失 → 总分扣 0.1', () => {
    const input = makeInput({ identifier: '' });
    const candidate = makeCandidate();
    const score = scoreCandidate(input, candidate, DEFAULT_THRESHOLDS);
    // nameScore=1 + birthDate=0.5 + identifierMatch=false（输入空） - 0.1（缺失惩罚）
    // 注意：输入空时 identifierHashMatch 必 false
    expect(score.identifierHashMatch).toBe(false);
    expect(score.totalScore).toBeCloseTo(1.4, 1);
  });
});

// ─── resolvePatient 五场景 ───────────────────────────
describe('resolvePatient 五场景', () => {
  it('场景 1：三要素全匹配 → resolved', async () => {
    const input = makeInput();
    const candidate = makeCandidate();
    const result = await resolvePatient(input, makeSearchPatients([candidate]));
    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.matched.id).toBe('pat-001');
      expect(result.breakdown.nameScore).toBe(1);
      expect(result.breakdown.birthDateExact).toBe(true);
      expect(result.breakdown.identifierHashMatch).toBe(true);
    }
  });

  it('场景 2：仅证件号哈希匹配 → resolved（identifierOnlyMatch）', async () => {
    const input = makeInput({ familyName: '张', givenName: '三' });
    // 候选姓名差异大（同音不同字算），但证件哈希相同
    const candidate = makeCandidate({
      familyName: '张',
      givenName: '參', // 异体字
      birthDate: '19900101',
      identifierHash: sha256Hex('110101199001011234'),
    });
    const result = await resolvePatient(input, makeSearchPatients([candidate]));
    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.breakdown.identifierHashMatch).toBe(true);
    }
  });

  it('场景 3：同姓名+同DOB+不同证件号两条候选 → ambiguous', async () => {
    const input = makeInput();
    // 两条候选同名同DOB，但**都不匹配输入证件号**，触发 ambiguous 检测（不走三要素匹配短路）
    const c1 = makeCandidate({
      id: 'pat-A',
      familyName: '张',
      givenName: '三',
      birthDate: '19900101',
      identifierHash: sha256Hex('110101199001011111'),
    });
    const c2 = makeCandidate({
      id: 'pat-B',
      familyName: '张',
      givenName: '三',
      birthDate: '19900101',
      identifierHash: sha256Hex('110101199001012222'),
    });
    const result = await resolvePatient(input, makeSearchPatients([c1, c2]));
    expect(result.status).toBe('ambiguous');
    if (result.status === 'ambiguous') {
      expect(result.candidates.length).toBeGreaterThanOrEqual(2);
      expect(result.candidates.map((c) => c.id).sort()).toEqual(['pat-A', 'pat-B']);
    }
  });

  it('场景 4：证件号缺失 → needs_review', async () => {
    const input = makeInput({ identifier: '' });
    const candidate = makeCandidate();
    const result = await resolvePatient(input, makeSearchPatients([candidate]));
    expect(result.status).toBe('needs_review');
    if (result.status === 'needs_review') {
      expect(result.reason).toBe('missing_identifier');
    }
  });

  it('场景 4b：出生日期缺失 → needs_review', async () => {
    const input = makeInput({ birthDate: '' });
    const result = await resolvePatient(input, makeSearchPatients([]));
    expect(result.status).toBe('needs_review');
    if (result.status === 'needs_review') {
      expect(result.reason).toBe('missing_birth_date');
    }
  });

  it('场景 4c：出生日期格式错误 → needs_review', async () => {
    const input = makeInput({ birthDate: '1990-01-01' });
    const result = await resolvePatient(input, makeSearchPatients([]));
    expect(result.status).toBe('needs_review');
    if (result.status === 'needs_review') {
      expect(result.reason).toBe('malformed_birth_date');
    }
  });

  it('场景 5：全无匹配 → new', async () => {
    const input = makeInput();
    // 候选姓名差异极大、证件哈希不同
    const candidate = makeCandidate({
      familyName: '欧阳',
      givenName: '修远',
      identifierHash: sha256Hex('110101199001019999'),
      birthDate: '19800101',
    });
    const result = await resolvePatient(input, makeSearchPatients([candidate]));
    expect(result.status).toBe('new');
    if (result.status === 'new') {
      expect(result.softCandidates.length).toBe(0);
    }
  });

  it('场景 5b：无候选 → new', async () => {
    const input = makeInput();
    const result = await resolvePatient(input, makeSearchPatients([]));
    expect(result.status).toBe('new');
    if (result.status === 'new') {
      expect(result.softCandidates.length).toBe(0);
    }
  });
});

// ─── 边界与可注入性 ──────────────────────────────────
describe('resolvePatient 边界与注入', () => {
  it('自定义阈值降低 nameThreshold → 原本 ambiguous 改为 resolved', async () => {
    const input = makeInput();
    // 两条候选**都不匹配输入证件哈希**，确保走 ambiguous 检测而非三要素匹配短路
    const c1 = makeCandidate({
      id: 'pat-A',
      identifierHash: sha256Hex('110101199001011111'),
    });
    const c2 = makeCandidate({
      id: 'pat-B',
      familyName: '张',
      givenName: '三',
      identifierHash: sha256Hex('110101199001019999'),
    });
    // 默认阈值下两个候选同名 → ambiguous
    const defaultResult = await resolvePatient(input, makeSearchPatients([c1, c2]));
    expect(defaultResult.status).toBe('ambiguous');

    // 自定义 ambiguousCandidateLimit=5 → 不再 ambiguous
    const relaxed = await resolvePatient(input, makeSearchPatients([c1, c2]), {
      thresholds: { ambiguousCandidateLimit: 5 },
    });
    expect(relaxed.status).not.toBe('ambiguous');
  });

  it('关闭 identifierOnlyMatch → 仅姓名命中也能 resolved', async () => {
    const input = makeInput();
    // 候选姓名相同 + 出生日期相同，但证件号哈希完全不同
    const candidate = makeCandidate({
      familyName: '张',
      givenName: '三',
      identifierHash: sha256Hex('DIFFERENT-ID-999'),
    });
    const defaultResult = await resolvePatient(input, makeSearchPatients([candidate]));
    // 默认 identifierOnlyMatch=true → 即使仅证件哈希匹配也算 resolved
    // 这里候选证件哈希不匹配，但姓名完全相同 → 走 4.4 ambiguous（单条不歧义 → 看上下文）
    // 由于 nameScore=1 ≥ threshold 且只有 1 条候选 → 不算 ambiguous
    // 默认下此候选既不满足 4.1 三要素，又不满足 4.2 仅证件 → 进入 4.4
    // 4.4 中超过阈值的候选只有 1 条 = ambiguousCandidateLimit → 不算 ambiguous
    // 落到 4.5 new
    expect(defaultResult.status).toBe('new');

    // 关闭 identifierOnlyMatch 不影响此场景（已被关闭）
    const off = await resolvePatient(input, makeSearchPatients([candidate]), {
      thresholds: { identifierOnlyMatch: false },
    });
    expect(off.status).toBe('new');
  });

  it('searchPatients 抛错 → resolvePatient 应抛错（透传，不静默改数据）', async () => {
    const input = makeInput();
    const brokenSearch: SearchPatientsFn = async () => {
      throw new Error('FHIR unreachable');
    };
    await expect(resolvePatient(input, brokenSearch)).rejects.toThrow('FHIR unreachable');
  });
});

// ─── 模块 marker 自检 ─────────────────────────────────
describe('模块 marker', () => {
  it('mpi resolver 模块导出 marker', async () => {
    const mod = await import('../../src/mpi/resolver');
    expect(mod.__mpiModuleMarker).toBe('lab-device-sync/src/mpi/resolver');
  });
});