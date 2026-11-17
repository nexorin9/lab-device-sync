/**
 * tests/unit/hl7-encoding.test.ts
 * T4 验收单元测试：GBK / GB18030 / UTF-8 / 缺失 / 混合 五种场景下，
 * `detectEncoding` + `decodeHl7Content` 协同工作产出 UTF-8 字符串。
 *
 * 关键点：
 *   - iconv-lite 真实转换 —— 不 mock
 *   - 注入真实 GBK 字节（中文姓名「张三」 + 「心电图」等）
 *   - 断言解码结果 === '张三' 等（不依赖字段切片，只验证字符集归一）
 */

import { describe, it, expect } from 'vitest';
import iconv from 'iconv-lite';
import {
  detectEncoding,
  resolveHl7Encoding,
  decodeHl7Content,
  encodeHl7Content,
  type EncodingName,
} from '../../src/hl7/encoding';

// ─── 工具 —— 构造真实编码字节 ──────────────────────────
/** 一条 MSH^ORU^R01 完整 HL7 v2 字符串（ASCII 部分） */
function asciiMsh(prefix: string, msh18Value: string): string {
  // MSH|^~\&|<sender>|<receiver>|<app>|<facility>|<ts>||ORU^R01|<id>|<type>|2.5
  return (
    `MSH|^~\\&|LIS|FA|REG|REG|20261108||ORU^R01|MSG001|P|2.5${msh18Value ? '|||' + msh18Value : '|||'}||||\r` +
    `PID|1||P0001^^^MR||张三^张||19800101|M\r` +
    prefix
  );
}

/**
 * 把一段含 UTF-8 中文（张三）的字符串编码为目标字节集。
 * 默认 UTF-8 —— GBK/GB18030 走 iconv-lite。
 */
function encodeTo(text: string, encoding: EncodingName): Buffer {
  return encodeHl7Content(text, encoding);
}

// ─── 单元：resolveHl7Encoding ───────────────────────────
describe('resolveHl7Encoding — MSH-18 字段映射', () => {
  it('空 / 未声明 → undefined（上层按 fallback 走）', () => {
    expect(resolveHl7Encoding(undefined)).toBeUndefined();
    expect(resolveHl7Encoding('')).toBeUndefined();
    expect(resolveHl7Encoding('   ')).toBeUndefined();
  });

  it('ASCII / ISO-8859 系列 → UTF-8', () => {
    expect(resolveHl7Encoding('ASCII')).toBe('UTF-8');
    expect(resolveHl7Encoding('8859/1')).toBe('UTF-8');
    expect(resolveHl7Encoding('ISO-8859-1')).toBe('UTF-8');
  });

  it('GBK / GB2312 → GBK', () => {
    expect(resolveHl7Encoding('GBK')).toBe('GBK');
    expect(resolveHl7Encoding('GBK ')).toBe('GBK');
    expect(resolveHl7Encoding('GB2312')).toBe('GBK');
  });

  it('GB18030 → GB18030', () => {
    expect(resolveHl7Encoding('GB18030')).toBe('GB18030');
  });

  it('UNICODE / UTF-8 系列 → UTF-8', () => {
    expect(resolveHl7Encoding('UNICODE')).toBe('UTF-8');
    expect(resolveHl7Encoding('UTF-8')).toBe('UTF-8');
    expect(resolveHl7Encoding('utf8')).toBe('UTF-8');
  });

  it('未知声明 → undefined（让上层决定）', () => {
    expect(resolveHl7Encoding('EUC-KR')).toBeUndefined();
  });
});

// ─── 单元：detectEncoding 三级回退 ──────────────────────
describe('detectEncoding — MSH-18 + 兜底 env + UTF-8', () => {
  it('MSH-18=GBK 时忽略 env，直接采用 GBK', () => {
    expect(detectEncoding('GBK', 'UTF-8')).toBe('GBK');
    expect(detectEncoding('GBK', 'GB18030')).toBe('GBK');
  });

  it('MSH-18=GB18030 时正确解码', () => {
    expect(detectEncoding('GB18030', 'UTF-8')).toBe('GB18030');
  });

  it('MSH-18 缺失时回退 env=GBK', () => {
    expect(detectEncoding(undefined, 'GBK')).toBe('GBK');
    expect(detectEncoding('', 'GBK')).toBe('GBK');
  });

  it('MSH-18 缺失 + env=auto-detect → UTF-8', () => {
    expect(detectEncoding(undefined, 'auto-detect')).toBe('UTF-8');
    expect(detectEncoding('', 'auto-detect')).toBe('UTF-8');
  });
});

// ─── 单元：GBK 编码 + 真实中文 PID-5 ──────────────────
describe('decodeHl7Content — GBK 编码下中文姓名解码', () => {
  it('GBK 字节 → UTF-8 字符串 「张三」', () => {
    // 「张三」UTF-8: e5 b c 4 e4 b8 89（共 6 字节）
    // GBK:  d5 c5 c8 fd（共 4 字节）
    const utf8Name = '张三';
    const gbkBytes = iconv.encode(utf8Name, 'GBK');
    expect(gbkBytes).toEqual(Buffer.from([0xd5, 0xc5, 0xc8, 0xfd]));
    const decoded = decodeHl7Content(gbkBytes, 'GBK');
    expect(decoded).toBe('张三');
  });

  it('GB18030 字节 → UTF-8 字符串（iconv-lite 支持）', () => {
    const text = '心电图异常';
    const gb18030Bytes = iconv.encode(text, 'GB18030');
    const decoded = decodeHl7Content(gb18030Bytes, 'GB18030');
    expect(decoded).toBe('心电图异常');
  });

  it('UTF-8 字节 → UTF-8 字符串（直通）', () => {
    const text = '白细胞计数';
    const utf8Bytes = Buffer.from(text, 'utf-8');
    const decoded = decodeHl7Content(utf8Bytes, 'UTF-8');
    expect(decoded).toBe('白细胞计数');
  });

  it('完整 ORU^R01 GBK 帧 → UTF-8 字符串含「张三」', () => {
    const utf8Payload = asciiMsh('OBR|1|...|...|\r', '');
    const gbkPayload = encodeTo(utf8Payload, 'GBK');
    const decoded = decodeHl7Content(gbkPayload, 'GBK');
    expect(decoded).toContain('张三');
    // 验证分割正确：PID-5 字段含中文
    expect(decoded.split('|').some((seg) => seg.startsWith('张三'))).toBe(true);
  });
});

// ─── 单元：混合编码降级 ─────────────────────────────
describe('decodeHl7Content — 异常与混合场景', () => {
  it('GBK 编码遇非法字节 → 替换符 (�)，不抛错', () => {
    // 构造：合法 GBK「张」+ 单字节 0x80（GBK 首字节需双字节，不完整 → 解码失败）
    const buf = Buffer.concat([
      iconv.encode('张', 'GBK'),
      Buffer.from([0x80]),
    ]);
    // 不抛错
    let text = '';
    expect(() => {
      text = decodeHl7Content(buf, 'GBK');
    }).not.toThrow();
    // 解码结果应包含有效中文「张」（含 替换符 也算降级成功）
    expect(text).toContain('张');
  });

  it('半 GBK 半 UTF-8 混合 → 编码标识符为 UTF-8 时正常解析 UTF-8 部分', () => {
    // 模拟：在 UTF-8 缓冲中插入 iconv-lite 字节
    const utf8Text = '白细胞 +';
    const utf8Buf = Buffer.from(utf8Text, 'utf-8');
    const gbkName = iconv.encode('血红蛋白', 'GBK');
    // 拼接混合：[GBK 血红蛋白][UTF-8 白细胞 +]
    const mixed = Buffer.concat([gbkName, utf8Buf]);
    // 当解码策略为 UTF-8 时，UTF-8 部分能解析，GBK 部分可能乱码
    const decodedAsUtf8 = decodeHl7Content(mixed, 'UTF-8');
    expect(decodedAsUtf8).toContain('白细胞');
    // 当解码策略为 GBK 时，UTF-8 部分会乱码（中文作为首字节可能 U+FFFD）
    const decodedAsGbk = decodeHl7Content(mixed, 'GBK');
    expect(decodedAsGbk).toContain('血红蛋白');
  });

  it('空 buffer → 空字符串，不抛错', () => {
    expect(decodeHl7Content(Buffer.alloc(0), 'GBK')).toBe('');
    expect(decodeHl7Content(Buffer.alloc(0), 'UTF-8')).toBe('');
  });

  it('编码不存在 → 兜底 UTF-8', () => {
    const buf = Buffer.from('张三', 'utf-8');
    expect(decodeHl7Content(buf, 'UNICODE' as EncodingName)).toBe('张三');
  });
});

// ─── 单元：encodeHl7Content 双向 ────────────────────────
describe('encodeHl7Content — UTF-8 → 字节', () => {
  it('UTF-8 roundtrip 保持原内容', () => {
    const original = 'ORU^R01|张三|白细胞';
    const buf = encodeHl7Content(original, 'UTF-8');
    expect(buf.toString('utf-8')).toBe(original);
  });

  it('UTF-8 → GBK 后再解码回 UTF-8 仍为原中文', () => {
    const original = '心电图';
    const gbkBuf = encodeHl7Content(original, 'GBK');
    const decoded = decodeHl7Content(gbkBuf, 'GBK');
    expect(decoded).toBe(original);
  });
});

// ─── 占位防 tree-shake ──────────────────────────────────
describe('模块 marker', () => {
  it('encoding 模块存在', () => {
    expect(typeof encodeHl7Content).toBe('function');
    expect(typeof decodeHl7Content).toBe('function');
    expect(typeof detectEncoding).toBe('function');
    expect(typeof resolveHl7Encoding).toBe('function');
  });
});
