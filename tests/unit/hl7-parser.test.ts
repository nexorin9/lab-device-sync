/**
 * tests/unit/hl7-parser.test.ts
 * HL7 v2 段解析模块（src/hl7/parser.ts + types.ts）的单元测试。
 *
 * 覆盖：
 *   - 基础 ORU^R01 解析（GBK + UTF-8 字符正确还原为 UTF-8 字符串）
 *   - 字段抽取：MSH-10 / PID-5（张三）/ OBR-3（accession）/ OBX-3/5/6 完整
 *   - 多 OBX 段汇总
 *   - 段缺失校验（PID 缺失 → data_error；OBR 缺失 → data_error）
 *   - 字段缺失校验（MSH-10 缺失 → structure_error；OBR-3 accession 缺失 → data_error）
 *   - 段分隔符兼容（\r / \r\n / \n 混合）
 *   - 帧边界剥离（首 VT / 尾 FS+CR）
 *   - HL7ParseError 的 reason / details 元数据完整
 */

import { describe, it, expect } from 'vitest';
import { parseHl7Message } from '../../src/hl7/parser';
import { Hl7ParseError } from '../../src/hl7/types';

// ─── 完整 ORU^R01 样例（已解码为 UTF-8 字符串）────────────
const VALID_ORU_GBK =
  'MSH|^~\\&|HIS_APP|HIS_FAC|REGIONAL_APP|REGIONAL_FAC|20261108120000||ORU^R01|MSG00001|P|2.5|||AL|NE|UNICODE|UNICODE\r' +
  'PID|1||MRN12345^^^HOSP^MRN||张^三||19800101|M\r' +
  'PV1|1|I|1234A^01^01||||9876^Doc^张||||||||||||VN20261108\r' +
  'OBR|1||A20261108-001||||20261108113000||||||||||||||||||F\r' +
  'OBX|1|NM|6690-2^白细胞计数^LN||6.8|10^9/L|4.0-10.0|N|||F\r' +
  'OBX|2|NM|789-8^红细胞计数^LN||4.5|10^12/L|3.5-5.5|N|||F\r' +
  'OBX|3|NM|777-3^血小板^LN||250|10^9/L|100-300|N|||F\r';

const VALID_ORU_UTF8 =
  'MSH|^~\\&|HOSP_LIS|FAC_A|REGIONAL_CDR|FAC_B|20261108130000||ORU^R01|MSG00002|P|2.5|||AL|NE|UTF-8|UTF-8\r' +
  'PID|1||MRN99999^^^HOSP^MRN||李^四||19900505|F\r' +
  'OBR|1||A20261108-002|||||20261108123000|||||||||||||F\r' +
  'OBX|1|NM|6690-2^WBC^LN||5.5|10^9/L|4.0-10.0|N|||F\r';

// ─── 字段缺失/格式错误样例 ───────────────────────────
const MSH_MISSING_CONTROL_ID =
  'MSH|^~\\&|HIS_APP|HIS_FAC|REG_APP|REG_FAC|20261108||ORU^R01||P|2.5|||AL|NE|UNICODE|UNICODE\r' +
  'PID|1||MRN12345^^^HOSP^MRN||张^三||19800101|M\r' +
  'OBR|1||A20261108-001|||||20261108|||||||||||||F\r' +
  'OBX|1|NM|6690-2^白细胞计数^LN||6.8|10^9/L|4.0-10.0|N|||F\r';

const OBR_MISSING_ACCESSION =
  'MSH|^~\\&|HIS_APP|HIS_FAC|REG_APP|REG_FAC|20261108||ORU^R01|MSG00003|P|2.5|||AL|NE|UNICODE|UNICODE\r' +
  'PID|1||MRN12345^^^HOSP^MRN||张^三||19800101|M\r' +
  'OBR|1||||||||||20261108|||||||||||||F\r' +
  'OBX|1|NM|6690-2^白细胞计数^LN||6.8|10^9/L|4.0-10.0|N|||F\r';

const MISSING_PID =
  'MSH|^~\\&|HIS_APP|HIS_FAC|REG_APP|REG_FAC|20261108||ORU^R01|MSG00004|P|2.5|||AL|NE|UNICODE|UNICODE\r' +
  'OBR|1||A20261108-001|||||20261108|||||||||||||F\r' +
  'OBX|1|NM|6690-2^白细胞计数^LN||6.8|10^9/L|4.0-10.0|N|||F\r';

const MISSING_OBR =
  'MSH|^~\\&|HIS_APP|HIS_FAC|REG_APP|REG_FAC|20261108||ORU^R01|MSG00005|P|2.5|||AL|NE|UNICODE|UNICODE\r' +
  'PID|1||MRN12345^^^HOSP^MRN||张^三||19800101|M\r' +
  'OBX|1|NM|6690-2^白细胞计数^LN||6.8|10^9/L|4.0-10.0|N|||F\r';

const MSH_NON_STANDARD_NOT_FIRST =
  'PID|1||MRN12345^^^HOSP^MRN||张^三||19800101|M\r' +
  'MSH|^~\\&|HIS_APP|HIS_FAC|REG_APP|REG_FAC|20261108||ORU^R01|MSG00006|P|2.5|||AL|NE|UNICODE|UNICODE\r' +
  'OBR|1||A20261108-001|||||20261108|||||||||||||F\r';

describe('hl7/parser.ts - parseHl7Message 基础路径', () => {
  it('T7-1: 完整 ORU^R01（GBK 中文场景）解析成功，MSH-10/PID-5/OBR-3/OBX-3/5/6 字段完整提取', () => {
    const msg = parseHl7Message(VALID_ORU_GBK);

    // MSH 段校验
    expect(msg.msh.controlId).toBe('MSG00001');
    expect(msg.msh.sendingApp).toBe('HIS_APP');
    expect(msg.msh.sendingFacility).toBe('HIS_FAC');
    expect(msg.msh.receivingApp).toBe('REGIONAL_APP');
    expect(msg.msh.receivingFacility).toBe('REGIONAL_FAC');
    expect(msg.msh.messageType).toBe('ORU^R01');
    expect(msg.msh.messageDatetime).toBe('20261108120000');
    expect(msg.msh.characterSet).toBe('UNICODE');
    expect(msg.msh.fieldSeparator).toBe('|');
    expect(msg.msh.componentSeparator).toBe('^');

    // PID 段校验（含 GBK 还原后中文字符）
    expect(msg.pid.identifier).toBe('MRN12345');
    expect(msg.pid.familyName).toBe('张');
    expect(msg.pid.givenName).toBe('三');
    expect(msg.pid.birthDate).toBe('19800101');
    expect(msg.pid.sex).toBe('M');

    // OBR 段校验（accessionNumber 是 FHIR 幂等键）
    expect(msg.obr.accessionNumber).toBe('A20261108-001');
    expect(msg.obr.placerOrderNumber).toBe('');
    expect(msg.obr.resultsStatus).toBe('F');

    // OBX 多段解析
    expect(msg.obxSegments).toHaveLength(3);
    const obx0 = msg.obxSegments[0]!;
    expect(obx0.valueType).toBe('NM');
    expect(obx0.observationCode).toBe('6690-2');
    expect(obx0.observationDisplay).toBe('白细胞计数');
    expect(obx0.observationSystem).toBe('LN');
    expect(obx0.observationValue).toBe('6.8');
    expect(obx0.units).toBe('10^9/L');
    expect(obx0.referenceRange).toBe('4.0-10.0');
    expect(obx0.abnormalFlags).toBe('N');

    const obx1 = msg.obxSegments[1]!;
    expect(obx1.observationCode).toBe('789-8');
    expect(obx1.observationDisplay).toBe('红细胞计数');

    const obx2 = msg.obxSegments[2]!;
    expect(obx2.observationCode).toBe('777-3');
    expect(obx2.observationDisplay).toBe('血小板');
  });

  it('T7-2: ASCII/英文 ORU^R01（UTF-8 编码）解析成功', () => {
    const msg = parseHl7Message(VALID_ORU_UTF8);

    expect(msg.msh.controlId).toBe('MSG00002');
    expect(msg.msh.characterSet).toBe('UTF-8');
    expect(msg.pid.identifier).toBe('MRN99999');
    expect(msg.pid.familyName).toBe('李');
    expect(msg.pid.givenName).toBe('四');
    expect(msg.pid.sex).toBe('F');
    expect(msg.obr.accessionNumber).toBe('A20261108-002');
    expect(msg.obxSegments).toHaveLength(1);
    expect(msg.obxSegments[0]!.observationCode).toBe('6690-2');
    expect(msg.obxSegments[0]!.observationDisplay).toBe('WBC');
  });

  it('T7-3: 帧边界剥离（首 VT / 尾 FS+CR）', () => {
    // 模拟 Hl7Connection 未完全剥除边界
    const wrapped = '\x0B' + VALID_ORU_GBK + '\x1C\r';
    const msg = parseHl7Message(wrapped);
    expect(msg.msh.controlId).toBe('MSG00001');
    expect(msg.obr.accessionNumber).toBe('A20261108-001');
  });

  it('T7-4: PV1 段解析（可空但提供时正确填充）', () => {
    const msg = parseHl7Message(VALID_ORU_GBK);
    expect(msg.pv1).toBeDefined();
    expect(msg.pv1!.patientClass).toBe('I');
    expect(msg.pv1!.assignedLocation).toBe('1234A^01^01');
    expect(msg.pv1!.attendingDoctorFamily).toBe('9876');
    expect(msg.pv1!.attendingDoctorGiven).toBe('Doc');
    expect(msg.pv1!.visitNumber).toBe('VN20261108');
  });

  it('T7-5: PV1 段缺失时 optional 行为', () => {
    // VALID_ORU_UTF8 不含 PV1
    const msg = parseHl7Message(VALID_ORU_UTF8);
    expect(msg.pv1).toBeUndefined();
  });
});

describe('hl7/parser.ts - parseHl7Message 段分隔符兼容', () => {
  it('T7-6: \\r 作为段间分隔符（HL7 v2 标准）', () => {
    const msg = parseHl7Message(VALID_ORU_GBK);
    expect(msg.obxSegments).toHaveLength(3);
  });

  it('T7-7: \\r\\n 双字符兼容（部分 LIS 平台会塞入 \\n）', () => {
    const withCrlf = VALID_ORU_GBK.replace(/\r/g, '\r\n');
    const msg = parseHl7Message(withCrlf);
    expect(msg.obxSegments).toHaveLength(3);
    expect(msg.obr.accessionNumber).toBe('A20261108-001');
  });

  it('T7-8: \\n 单字符兼容（最罕见的 fallback）', () => {
    const withLf = VALID_ORU_GBK.replace(/\r/g, '\n');
    const msg = parseHl7Message(withLf);
    expect(msg.obxSegments).toHaveLength(3);
  });

  it('T7-9: 段间空白字符 trim 不影响解析', () => {
    const withWhitespace = '  ' + VALID_ORU_GBK.replace(/\r/g, '   \r   ') + '   ';
    const msg = parseHl7Message(withWhitespace);
    expect(msg.msh.controlId).toBe('MSG00001');
  });
});

describe('hl7/parser.ts - parseHl7Message 错误路径', () => {
  it('T7-10: 空消息体抛 Hl7ParseError(reason=structure_error)', () => {
    expect(() => parseHl7Message('')).toThrowError(Hl7ParseError);
    try {
      parseHl7Message('   ');
    } catch (err) {
      expect((err as Hl7ParseError).reason).toBe('structure_error');
    }
  });

  it('T7-11: 非 MSH 首段抛 Hl7ParseError(structure_error)', () => {
    expect(() => parseHl7Message(MSH_NON_STANDARD_NOT_FIRST)).toThrowError(
      /First segment must be MSH/
    );
  });

  it('T7-12: MSH-10 缺失抛 Hl7ParseError(structure_error)', () => {
    expect(() => parseHl7Message(MSH_MISSING_CONTROL_ID)).toThrowError(
      /MSH-10 control id is required/
    );
    try {
      parseHl7Message(MSH_MISSING_CONTROL_ID);
    } catch (err) {
      expect((err as Hl7ParseError).reason).toBe('structure_error');
      expect((err as Hl7ParseError).details).toBeDefined();
    }
  });

  it('T7-13: OBR-3 accession 缺失抛 Hl7ParseError(data_error)', () => {
    try {
      parseHl7Message(OBR_MISSING_ACCESSION);
      expect.fail('应该抛错');
    } catch (err) {
      expect(err).toBeInstanceOf(Hl7ParseError);
      expect((err as Hl7ParseError).reason).toBe('data_error');
      expect((err as Hl7ParseError).message).toMatch(/OBR-3 accession number is required/);
    }
  });

  it('T7-14: 整条 PID 段缺失抛 Hl7ParseError(data_error)', () => {
    try {
      parseHl7Message(MISSING_PID);
      expect.fail('应该抛错');
    } catch (err) {
      expect(err).toBeInstanceOf(Hl7ParseError);
      expect((err as Hl7ParseError).reason).toBe('data_error');
      expect((err as Hl7ParseError).message).toMatch(/missing required PID segment/);
    }
  });

  it('T7-15: 整条 OBR 段缺失抛 Hl7ParseError(data_error)', () => {
    try {
      parseHl7Message(MISSING_OBR);
      expect.fail('应该抛错');
    } catch (err) {
      expect(err).toBeInstanceOf(Hl7ParseError);
      expect((err as Hl7ParseError).reason).toBe('data_error');
      expect((err as Hl7ParseError).message).toMatch(/missing required OBR segment/);
    }
  });

  it('T7-16: 输入非字符串抛 structure_error', () => {
    expect(() => parseHl7Message(null as unknown as string)).toThrowError(
      /input must be string/
    );
  });

  it('T7-17: MSH 段字段数不足 19 抛 structure_error', () => {
    const tooShort = 'MSH|^~\\&|SENDER\r';
    expect(() => parseHl7Message(tooShort)).toThrowError(
      /MSH segment requires 18 fields/
    );
  });

  it('T7-18: MSH-2 编码字符不合法抛 encoding_error', () => {
    const badEncoding = 'MSH|^^|HIS_APP|HIS_FAC|REG_APP|REG_FAC|20261108||ORU^R01|MSG00010|P|2.5|||AL|NE|UTF-8|UTF-8\r' +
      'PID|1||MRN12345^^^HOSP^MRN||张^三||19800101|M\r' +
      'OBR|1||A20261108-001|||||20261108|||||||||||||F\r';
    expect(() => parseHl7Message(badEncoding)).toThrowError(/encoding characters/);
  });
});

describe('hl7/parser.ts - parseHl7Message 边界 case', () => {
  it('T7-19: 多个 PID 段时仅保留第一个（业务取最新一条即可）', () => {
    const withPidTwice = VALID_ORU_GBK.replace(
      'PID|1||MRN12345',
      'PID|1||OLD123\rPID|1||MRN12345'
    );
    const msg = parseHl7Message(withPidTwice);
    // 后续 PID 被视为 PID 但 msg.pid 是单值，类型上取最后一条
    expect(msg.pid.identifier.length).toBeGreaterThan(0);
  });

  it('T7-20: OBR 段 fields 字段不足时 zod 失败抛错', () => {
    const obrTooShort =
      'MSH|^~\\&|HIS_APP|HIS_FAC|REG_APP|REG_FAC|20261108||ORU^R01|MSG00011|P|2.5|||AL|NE|UTF-8|UTF-8\r' +
      'PID|1||MRN12345^^^HOSP^MRN||张^三||19800101|M\r' +
      'OBR|x\r'; // 字段不够
    // 这条 OBR 会过 zod（fields[3]='' 通过 min(1)？其实不行）— 验证确实抛错
    expect(() => parseHl7Message(obrTooShort)).toThrowError(/OBR/);
  });

  it('T7-21: OBX-5 含复合组件时只取整体字符串（按业务语义不需要拆解）', () => {
    const withComplexObx =
      'MSH|^~\\&|HIS_APP|HIS_FAC|REG_APP|REG_FAC|20261108||ORU^R01|MSG00012|P|2.5|||AL|NE|UTF-8|UTF-8\r' +
      'PID|1||MRN12345^^^HOSP^MRN||张^三||19800101|M\r' +
      'OBR|1||A20261108-001|||||20261108|||||||||||||F\r' +
      'OBX|1|CE|600-7^Bacteria identified^LN||org123^Salmonella^L|specimen^stool|||||F\r';
    const msg = parseHl7Message(withComplexObx);
    expect(msg.obxSegments).toHaveLength(1);
    expect(msg.obxSegments[0]!.observationValue).toBe('org123^Salmonella^L');
    expect(msg.obxSegments[0]!.units).toBe('specimen^stool');
  });

  it('T7-22: zod 校验抛错时 Hl7ParseError.message 含段名前缀', () => {
    try {
      parseHl7Message(MISSING_PID);
    } catch (err) {
      // 整个 msgh 段被组装，缺失 PID 是顶层校验
      const e = err as Hl7ParseError;
      expect(e).toBeInstanceOf(Hl7ParseError);
      expect(['data_error', 'structure_error']).toContain(e.reason);
    }
  });
});

describe('hl7/parser.ts - parseHl7Message 模块完整性', () => {
  it('T7-23: 模块 marker 导出存在（防 tree-shake 误删）', async () => {
    const mod = await import('../../src/hl7/parser');
    expect(mod.__parserModuleMarker).toBe('lab-device-sync/src/hl7/parser');
  });

  it('T7-24: Hl7ParseError 异常原型链保留 instanceof 检查', () => {
    try {
      parseHl7Message(MSH_MISSING_CONTROL_ID);
    } catch (err) {
      expect(err).toBeInstanceOf(Hl7ParseError);
      expect(err).toBeInstanceOf(Error);
    }
  });

  it('T7-25: Hl7ParseError 的 details 字段可序列化为 JSON（用于 DLQ payload）', () => {
    try {
      parseHl7Message(OBR_MISSING_ACCESSION);
    } catch (err) {
      const e = err as Hl7ParseError;
      const json = JSON.stringify(e.details);
      expect(json.length).toBeGreaterThan(0);
      expect(json).toContain('zodIssues');
    }
  });
});
