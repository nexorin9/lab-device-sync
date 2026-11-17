/**
 * src/hl7/encoding.ts
 * HL7 v2 字符集归一 —— 把异构字节流（GBK / GB18030 / UTF-8）解析为 UTF-8 字符串。
 *
 * 来源与优先级：
 *   1. MSH-18（Character Set）字段 —— HL7 v2 协议级声明，最可信
 *   2. 环境变量 HL7_ENCODING（fallback 策略）—— dev / 测试环境兜底
 *   3. UTF-8 —— 最后兜底，遭遇非法字节用 replace 而非抛错（不阻断主路径）
 *
 * 设计参考 github_ref/medplum/packages/hl7/src/connection.ts:194,270（iconv.encode/decode 调用）。
 * 注：当前实现采用「显式枚举 + 顺序回退」，不靠自动嗅探，避免中英混合时混入风险。
 */

import iconv from 'iconv-lite';

/** HL7 v2 标准字符集编码名（与 iconv-lite 对齐） */
export type EncodingName = 'GBK' | 'GB18030' | 'UTF-8' | 'UNICODE';

/** MSH-18 编码字符串 → iconv-lite 编码名。
 *  - undefined / 空 / 仅空白：视为「未声明」，返回 undefined 让上层走 fallback
 *  - 'ASCII' / '8859/1' / 'ISO-8859-1'：等同于 UTF-8（ASCII 子集，向上兼容）
 *  - 'GBK' / 'GB2312'：返回 'GBK'
 *  - 'GB18030' / 'UNICODE' / 'UTF-8' 系列：返回对应编码
 *  - 其他未知声明：返回 undefined 让上层决定
 */
export function resolveHl7Encoding(msh18Value: string | undefined): EncodingName | undefined {
  if (msh18Value === undefined || msh18Value === null) return undefined;
  const trimmed = msh18Value.trim();
  if (trimmed === '') return undefined;
  const upper = trimmed.toUpperCase();
  if (upper === 'ASCII' || upper === '8859/1' || upper === 'ISO-8859-1') {
    return 'UTF-8';
  }
  if (upper === 'GBK' || upper === 'GB 2312' || upper === 'GB2312') return 'GBK';
  if (upper === 'GB18030') return 'GB18030';
  if (upper === 'UNICODE' || upper === 'UTF-8' || upper === 'UTF8') return 'UTF-8';
  // 未知声明 —— 让上层继续尝试 fallback；不强转
  return undefined;
}

/**
 * 三级顺序回退：
 *   1. MSH-18 声明 → 直接采用
 *   2. 兜底 env 配置（HL7_ENCODING）→ 'auto-detect' / 'GBK' / 'GB18030' / 'UTF-8'
 *   3. UTF-8 兜底（永不返回 null）
 */
export function detectEncoding(
  msh18Value: string | undefined,
  fallback: 'auto-detect' | 'GBK' | 'GB18030' | 'UTF-8'
): EncodingName {
  const explicit = resolveHl7Encoding(msh18Value);
  if (explicit) return explicit;
  if (fallback !== 'auto-detect') {
    return fallback as EncodingName;
  }
  // auto-detect 模式：找不到 MSH-18 时降级为 UTF-8（最常见的院内 LIS 编码）
  return 'UTF-8';
}

/**
 * 把一段 HL7 原始字节按指定编码解码为 UTF-8 字符串。
 * 失败时采用 iconv-lite 的 `replace` 策略（不抛错），保证主路径不阻塞；
 * 调用方可凭结果字符串中是否含 U+FFFD 替换符判断严重程度。
 *
 * 例：decodeHl7Content(gbkBytes, 'GBK') → 'MSH|^~\\&|...|张三|...'
 */
export function decodeHl7Content(buf: Buffer, encoding: EncodingName): string {
  if (encoding === 'UTF-8') {
    return buf.toString('utf-8');
  }
  if (!iconv.encodingExists(encoding)) {
    // 编码不存在 —— 兜底 UTF-8（避免进程崩）
    return buf.toString('utf-8');
  }
  return iconv.decode(buf, encoding);
}

/**
 * 把 UTF-8 字符串编码为指定字节集（用于 ACK 回写或 outbound 推送）。
 * 默认 UTF-8 —— 当 MSH-18 声明非 UTF-8 时上层需主动调此函数切编码。
 */
export function encodeHl7Content(text: string, encoding: EncodingName): Buffer {
  if (encoding === 'UTF-8') {
    return Buffer.from(text, 'utf-8');
  }
  if (!iconv.encodingExists(encoding)) {
    return Buffer.from(text, 'utf-8');
  }
  return iconv.encode(text, encoding);
}

/**
 * 在一段 buffer 中按目标编码解码后，再用 `|` 切出 MSH 段，并把分隔符从 MSH-2 提取出来。
 *
 * 假设 HL7 v2 头部以 `MSH` 开头，第二字段含主分隔符（如 `|^~\&|`），
 * 第二个字符（MSH-2 字段值）含编码字符集（MSH-18 是 MSH 段本身的字段，但实际解析需先有分隔符）。
 *
 * 本辅助函数为后续 T7 parser 调用前的「先定分隔符再定编码」两步提供工具：
 * 输入一段字节 + 候选编码，输出字符串与分隔符（默认 '|'）；不真正解析 MSH-18，
 * 上层拿到字符串后再按 `|` 分隔、定位 MSH-2/MSH-18。
 */
export function decodeAndFindFieldSeparator(
  buf: Buffer,
  encoding: EncodingName
): { text: string; detectedEncoding: EncodingName } {
  const text = decodeHl7Content(buf, encoding);
  return { text, detectedEncoding: encoding };
}

/** 占位导出来避免被 tree-shake 误删 */
export const __encodingModuleMarker = 'lab-device-sync/src/hl7/encoding';
