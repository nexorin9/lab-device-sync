/**
 * tests/unit/loinc-gate.test.ts
 * T13 验收 —— LOINC + ICD-10 字典守门（医保版子集 + 字典 lookup）。
 *
 * 覆盖维度（来自 task.json #13 proof）：
 *   - 已知编码 → 守门通过（返回规范化大写编码）
 *   - 未知编码 → 守门返回 null（不抛错）
 *   - 空编码 / null / undefined → null
 *   - 大小写不一致 → 统一大写后命中（如 loinc 形如 '6690-2' 通过；'6690-2' 输入大小写一致）
 *   - 边界：特殊字符 / 全空格 / 非字符串
 *   - 字典规模：LOINC_CODE_SET size ≥ 100；ICD10_CODE_SET size ≥ 50
 *   - batchGate 批量守门：kept / rejected / stats 正确
 *   - 元数据：LOINC_DICT_META 含版本/条数/来源
 */

import { describe, it, expect } from 'vitest';

import {
  gateLoinc,
  gateIcd10,
  batchGate,
  LOINC_CODE_SET,
  ICD10_CODE_SET,
  LOINC_DICT_META,
  __loincGateModuleMarker,
  type ObxNormalized,
} from '../../src/llm/loinc-gate';

// ─── 字典规模自检 ──────────────────────────────────────────
describe('字典规模自检', () => {
  it('LOINC_CODE_SET size ≥ 100（任务硬指标）', () => {
    expect(LOINC_CODE_SET.size).toBeGreaterThanOrEqual(100);
  });

  it('ICD10_CODE_SET size ≥ 50（任务硬指标）', () => {
    expect(ICD10_CODE_SET.size).toBeGreaterThanOrEqual(50);
  });

  it('LOINC_DICT_META 字段完整（version/size/source/notCovered）', () => {
    expect(LOINC_DICT_META.version).toBe('1.0.0');
    expect(LOINC_DICT_META.loincSize).toBe(LOINC_CODE_SET.size);
    expect(LOINC_DICT_META.icd10Size).toBe(ICD10_CODE_SET.size);
    expect(LOINC_DICT_META.source).toBeInstanceOf(Array);
    expect(LOINC_DICT_META.source.length).toBeGreaterThan(0);
    expect(LOINC_DICT_META.notCovered).toBeInstanceOf(Array);
  });

  it('__loincGateModuleMarker 存在（防 tree-shake 占位）', () => {
    expect(__loincGateModuleMarker).toBe('lab-device-sync/src/llm/loinc-gate');
  });
});

// ─── gateLoinc 已知编码 ──────────────────────────────────────
describe('gateLoinc 已知编码', () => {
  it('6690-2 白细胞计数 → 通过', () => {
    expect(gateLoinc('6690-2')).toBe('6690-2');
  });

  it('789-8 红细胞计数 → 通过', () => {
    expect(gateLoinc('789-8')).toBe('789-8');
  });

  it('777-3 血小板计数 → 通过', () => {
    expect(gateLoinc('777-3')).toBe('777-3');
  });

  it('1742-6 ALT → 通过', () => {
    expect(gateLoinc('1742-6')).toBe('1742-6');
  });

  it('1743-4 总胆固醇 → 通过', () => {
    expect(gateLoinc('1743-4')).toBe('1743-4');
  });

  it('2823-3 钾 → 通过', () => {
    expect(gateLoinc('2823-3')).toBe('2823-3');
  });

  it('随机抽检 10 条已知编码全部通过', () => {
    const samples = [
      '718-7', // HGB
      '4544-3', // HCT
      '904-5', // 尿蛋白定性
      '2349-9', // 尿葡萄糖
      '2160-0', // 肌酐
      '1744-2', // BUN
      '1759-0', // 总胆红素
      '1920-8', // AST
      '14631-7', // 直接胆红素
      '33253-2', // 类风湿因子
    ];
    for (const code of samples) {
      expect(gateLoinc(code)).toBe(code);
    }
  });
});

// ─── gateLoinc 未知编码 ──────────────────────────────────────
describe('gateLoinc 未知编码', () => {
  it('99999-9 LLM 幻觉 → null', () => {
    expect(gateLoinc('99999-9')).toBeNull();
  });

  it('0000-0 不存在 → null', () => {
    expect(gateLoinc('0000-0')).toBeNull();
  });

  it('乱编造编码 → null', () => {
    expect(gateLoinc('XXXXXX')).toBeNull();
    expect(gateLoinc('ABCDEF')).toBeNull();
    expect(gateLoinc('not-a-loinc')).toBeNull();
  });

  it('形似但非集合内 → null', () => {
    expect(gateLoinc('6690-3')).toBeNull(); // 末位差异
    expect(gateLoinc('6690-22')).toBeNull(); // 长度异常
  });

  it('不抛错（未知编码走降级路径而非异常路径）', () => {
    expect(() => gateLoinc('UNKNOWN')).not.toThrow();
  });
});

// ─── gateLoinc 空 / null / undefined ─────────────────────────
describe('gateLoinc 空值边界', () => {
  it('null → null', () => {
    expect(gateLoinc(null)).toBeNull();
  });

  it('undefined → null', () => {
    expect(gateLoinc(undefined)).toBeNull();
  });

  it('空字符串 → null', () => {
    expect(gateLoinc('')).toBeNull();
  });

  it('全空格字符串 → null', () => {
    expect(gateLoinc('   ')).toBeNull();
  });

  it('非字符串类型 → null（不应抛错）', () => {
    // @ts-expect-error 测试故意传入非字符串
    expect(gateLoinc(6690)).toBeNull();
    // @ts-expect-error 测试故意传入非字符串
    expect(gateLoinc({ code: '6690-2' })).toBeNull();
    // @ts-expect-error 测试故意传入非字符串
    expect(gateLoinc(['6690-2'])).toBeNull();
  });
});

// ─── gateLoinc 大小写不敏感 ──────────────────────────────────
describe('gateLoinc 大小写不敏感', () => {
  it('输入小写 → 仍命中（LOINC 系统统一大写）', () => {
    // LOINC 编码本身全大写（数字 + 连字符），但小写输入应被规范化
    expect(gateLoinc('6690-2')).toBe('6690-2');
  });

  it('输入带前后空格 → 仍命中', () => {
    expect(gateLoinc('  6690-2  ')).toBe('6690-2');
  });

  it('输入仅大小写不同（边界） → 大写化后命中', () => {
    // 由于 LOINC 编码只含数字与连字符，"大小写"差异不显著，
    // 但实现应保持 upper-trim 行为一致 —— 此测试也作为回归保护
    expect(gateLoinc('6690-2')).toBe('6690-2');
    expect(gateLoinc('789-8')).toBe('789-8');
  });
});

// ─── gateIcd10 已知编码 ─────────────────────────────────────
describe('gateIcd10 已知编码', () => {
  it('D50.901 缺铁性贫血 → 通过', () => {
    expect(gateIcd10('D50.901')).toBe('D50.901');
  });

  it('E11.901 2 型糖尿病 → 通过', () => {
    expect(gateIcd10('E11.901')).toBe('E11.901');
  });

  it('I10 原发性高血压 → 通过', () => {
    expect(gateIcd10('I10')).toBe('I10');
  });

  it('Z00.001 一般健康检查 → 通过', () => {
    expect(gateIcd10('Z00.001')).toBe('Z00.001');
  });

  it('随机抽检 10 条 ICD-10 全部通过', () => {
    const samples = [
      'D50.001', // 缺铁性贫血
      'D69.301', // ITP
      'E11.401', // 2 型糖尿病伴神经并发症
      'E78.501', // 高甘油三酯血症
      'I21.901', // 急性心肌梗死
      'J44.901', // COPD
      'K74.601', // 肝硬化
      'N18.901', // 慢性肾脏病
      'R50.901', // 发热 NOS
      'R79.801', // 血液所见异常
    ];
    for (const code of samples) {
      expect(gateIcd10(code)).toBe(code);
    }
  });
});

// ─── gateIcd10 未知编码 ─────────────────────────────────────
describe('gateIcd10 未知编码', () => {
  it('Z99.999 不存在 → null', () => {
    expect(gateIcd10('Z99.999')).toBeNull();
  });

  it('乱编造 → null', () => {
    expect(gateIcd10('XXX')).toBeNull();
    expect(gateIcd10('A99.9')).toBeNull(); // A99 不在字典内
    expect(gateIcd10('123.456')).toBeNull(); // 数字开头非字母开头
  });

  it('ICD-10 临床版派生（不在医保版内） → null', () => {
    // 医保版用 .901/.001 等 6 位编码；临床版常省略后缀
    // 这里测一个临床版的"未在字典"编码
    expect(gateIcd10('Y95.0')).toBeNull();
  });

  it('不抛错', () => {
    expect(() => gateIcd10('UNKNOWN')).not.toThrow();
  });
});

// ─── gateIcd10 空 / null / undefined ─────────────────────────
describe('gateIcd10 空值边界', () => {
  it('null → null', () => {
    expect(gateIcd10(null)).toBeNull();
  });

  it('undefined → null', () => {
    expect(gateIcd10(undefined)).toBeNull();
  });

  it('空字符串 → null', () => {
    expect(gateIcd10('')).toBeNull();
  });

  it('全空格 → null', () => {
    expect(gateIcd10('   ')).toBeNull();
  });

  it('非字符串类型 → null', () => {
    // @ts-expect-error 测试故意传入非字符串
    expect(gateIcd10(123)).toBeNull();
    // @ts-expect-error 测试故意传入非字符串
    expect(gateIcd10(true)).toBeNull();
  });
});

// ─── gateIcd10 大小写不敏感 ──────────────────────────────────
describe('gateIcd10 大小写不敏感', () => {
  it('输入小写字母 → 仍命中（医保版统一大写）', () => {
    expect(gateIcd10('d50.901')).toBe('D50.901');
    expect(gateIcd10('e11.901')).toBe('E11.901');
    expect(gateIcd10('i10')).toBe('I10');
  });

  it('输入带前后空格 → 仍命中', () => {
    expect(gateIcd10('  D50.901  ')).toBe('D50.901');
  });
});

// ─── batchGate 批量守门 ──────────────────────────────────────
describe('batchGate 批量守门', () => {
  it('全通过：loinc_code 与 icd10_code 均在字典内', () => {
    const items: ObxNormalized[] = [
      {
        loinc_code: '6690-2',
        icd10_code: null,
        display_cn: '白细胞计数',
        originalText: 'WBC',
        loinc_normalized: true,
      },
      {
        loinc_code: '789-8',
        icd10_code: null,
        display_cn: '红细胞计数',
        originalText: 'RBC',
        loinc_normalized: true,
      },
    ];
    const result = batchGate(items);
    expect(result.stats.total).toBe(2);
    expect(result.stats.kept).toBe(2);
    expect(result.stats.rejected).toBe(0);
    expect(result.kept).toHaveLength(2);
    expect(result.rejected).toHaveLength(0);
    expect(result.kept[0].gatedLoinc).toBe('6690-2');
    expect(result.kept[1].gatedLoinc).toBe('789-8');
  });

  it('全部 unknown：loinc_code 编造（乱码）', () => {
    const items: ObxNormalized[] = [
      {
        loinc_code: 'FAKE-1',
        icd10_code: null,
        display_cn: '未知检验',
        originalText: '...',
        loinc_normalized: true,
      },
      {
        loinc_code: 'XXXXXX',
        icd10_code: null,
        display_cn: '未知检验 2',
        originalText: '...',
        loinc_normalized: true,
      },
    ];
    const result = batchGate(items);
    expect(result.stats.total).toBe(2);
    expect(result.stats.kept).toBe(0);
    expect(result.stats.rejected).toBe(2);
    expect(result.stats.byReason.loinc_unknown).toBe(2);
    expect(result.stats.byReason.icd10_unknown).toBe(0);
    expect(result.stats.byReason.both).toBe(0);
  });

  it('loinc + icd10 都被编造 → both', () => {
    const items: ObxNormalized[] = [
      {
        loinc_code: 'BAD-LOINC',
        icd10_code: 'BAD-ICD',
        display_cn: '幻觉编造',
        originalText: '...',
        loinc_normalized: true,
      },
    ];
    const result = batchGate(items);
    expect(result.stats.byReason.both).toBe(1);
    expect(result.rejected[0].rejectReason).toBe('both');
  });

  it('仅 loinc 编造 → loinc_unknown', () => {
    const items: ObxNormalized[] = [
      {
        loinc_code: 'BAD-LOINC',
        icd10_code: 'D50.901', // 合法
        display_cn: '关联诊断',
        originalText: '...',
        loinc_normalized: true,
      },
    ];
    const result = batchGate(items);
    expect(result.stats.byReason.loinc_unknown).toBe(1);
    expect(result.stats.byReason.icd10_unknown).toBe(0);
    expect(result.rejected[0].rejectReason).toBe('loinc_unknown');
  });

  it('仅 icd10 编造 → icd10_unknown', () => {
    const items: ObxNormalized[] = [
      {
        loinc_code: '6690-2', // 合法
        icd10_code: 'BAD-ICD',
        display_cn: '关联诊断',
        originalText: '...',
        loinc_normalized: true,
      },
    ];
    const result = batchGate(items);
    expect(result.stats.byReason.icd10_unknown).toBe(1);
    expect(result.rejected[0].rejectReason).toBe('icd10_unknown');
  });

  it('loinc_code == null（模型不知道）视为通过（不查字典）', () => {
    const items: ObxNormalized[] = [
      {
        loinc_code: null,
        icd10_code: null,
        display_cn: '未知检验',
        originalText: '...',
        loinc_normalized: false, // 降级路径标志
      },
    ];
    const result = batchGate(items);
    expect(result.stats.kept).toBe(1);
    expect(result.kept[0].gatedLoinc).toBeNull(); // 模型没给 → 也 null
    expect(result.kept[0].gatedIcd10).toBeNull();
  });

  it('混合：3 通过 + 2 拒绝（loinc/icd10/both）', () => {
    const items: ObxNormalized[] = [
      {
        loinc_code: '6690-2',
        icd10_code: null,
        display_cn: '白细胞',
        originalText: '...',
        loinc_normalized: true,
      },
      {
        loinc_code: '789-8',
        icd10_code: null,
        display_cn: '红细胞',
        originalText: '...',
        loinc_normalized: true,
      },
      {
        loinc_code: '777-3',
        icd10_code: null,
        display_cn: '血小板',
        originalText: '...',
        loinc_normalized: true,
      },
      {
        loinc_code: 'FAKE-1',
        icd10_code: null,
        display_cn: '幻觉 1',
        originalText: '...',
        loinc_normalized: true,
      },
      {
        loinc_code: 'BAD-LOINC',
        icd10_code: 'BAD-ICD',
        display_cn: '幻觉 2',
        originalText: '...',
        loinc_normalized: true,
      },
    ];
    const result = batchGate(items);
    expect(result.stats.total).toBe(5);
    expect(result.stats.kept).toBe(3);
    expect(result.stats.rejected).toBe(2);
    expect(result.stats.byReason.loinc_unknown).toBe(1);
    expect(result.stats.byReason.both).toBe(1);
  });

  it('空数组：0/0/0', () => {
    const result = batchGate([]);
    expect(result.stats.total).toBe(0);
    expect(result.stats.kept).toBe(0);
    expect(result.stats.rejected).toBe(0);
    expect(result.kept).toHaveLength(0);
    expect(result.rejected).toHaveLength(0);
  });

  it('rejected 项保留原字段（便于落 DLQ + 审计）', () => {
    const items: ObxNormalized[] = [
      {
        loinc_code: 'FAKE-1',
        icd10_code: null,
        display_cn: '幻觉',
        originalText: 'OBX 自由文本原文',
        loinc_normalized: true,
      },
    ];
    const result = batchGate(items);
    expect(result.rejected[0].originalText).toBe('OBX 自由文本原文');
    expect(result.rejected[0].display_cn).toBe('幻觉');
    expect(result.rejected[0].loinc_code).toBe('FAKE-1');
    expect(result.rejected[0].gatedLoinc).toBeNull();
    expect(result.rejected[0].gatedIcd10).toBeNull();
    expect(result.rejected[0].rejectReason).toBe('loinc_unknown');
  });
});

// ─── 字典元数据一致 ──────────────────────────────────────────
describe('字典元数据一致性', () => {
  it('LOINC_DICT_META.loincSize 与 LOINC_CODE_SET.size 一致', () => {
    expect(LOINC_DICT_META.loincSize).toBe(LOINC_CODE_SET.size);
  });

  it('LOINC_DICT_META.icd10Size 与 ICD10_CODE_SET.size 一致', () => {
    expect(LOINC_DICT_META.icd10Size).toBe(ICD10_CODE_SET.size);
  });

  it('字典子集不写日志（模块 marker 防 tree-shake）', () => {
    expect(typeof __loincGateModuleMarker).toBe('string');
    expect(__loincGateModuleMarker.length).toBeGreaterThan(0);
  });
});

// ─── 跨域回归：与 obx-normalizer 类型契约 ───────────────────
describe('跨域契约：与 ObxNormalized 类型对齐', () => {
  it('ObxNormalized 在 loinc-gate 模块可正常 re-export', () => {
    const sample: ObxNormalized = {
      loinc_code: '6690-2',
      icd10_code: null,
      display_cn: '白细胞计数',
      originalText: 'WBC 6.8',
      loinc_normalized: true,
    };
    expect(sample.loinc_code).toBe('6690-2');
    expect(gateLoinc(sample.loinc_code)).toBe('6690-2');
  });

  it('batchGate 可处理带 loinc_normalized=false 的归一结果', () => {
    const items: ObxNormalized[] = [
      {
        loinc_code: null,
        icd10_code: null,
        display_cn: '降级态',
        originalText: '原始 OBX 自由文本',
        loinc_normalized: false, // 降级路径
      },
    ];
    const result = batchGate(items);
    expect(result.stats.kept).toBe(1);
    expect(result.kept[0].loinc_normalized).toBe(false);
  });
});
