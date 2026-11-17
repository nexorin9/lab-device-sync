/**
 * src/hl7/ack.ts
 * HL7 v2 ACK 回写编码器 —— 把业务结果（成功 / 失败 / 增强 commit）转成 HL7 v2 ACK 帧字节。
 *
 * 行为：
 *   - buildAck(options) → 返回 { payload, ackCode }；payload 为不含 VT/FS/CR 的 HL7 字符串（按 encoding 编码）
 *   - encodeAckFrame(options) → 返回完整 MLLP 帧（VT+payload+FS+CR）
 *   - 成功（success=true / mode='AA'）：MSA-1 = AA
 *   - 失败（success=false / mode='AE'）：MSA-1 = AE；MSA-3 = errorCode；MSA-4 = errorMessage
 *   - 增强 commit（mode='CA'）：MSA-1 = CA；发送方需先收 CA 再等应用层 ACK（HL7 v2.5 enhanced mode）
 *
 * 设计参考 github_ref/medplum/packages/hl7/src/connection.ts:127-135, 192-201, 285-287
 *   （buildAck({ackCode:'CA'|'AA'}) / sendImpl(reply) / iconv.encode(replyString, this.encoding)）
 *
 * 关键不变量：
 *   - MSA-2 = 原消息 MSH-10（消息控制 ID），错误时仍要回写便于对端定位失败原因
 *   - MSH 段镜像原消息 MSH-3/MSH-4/MSH-5/MSH-6（发送/接收 app/facility 互换）
 *   - MSH-9 = 'ACK' 或 'ACK^R01'（enhanced mode）
 *   - MSH-10 = 服务端生成的新 control id（按 'ACK-' + 原 msh10 + 时间戳尾缀）
 *   - MSH-12 = '2.5'，MSH-18 字符集 = 原消息字符集（按 encoding）
 *   - 字符集不一致时通过 iconv-lite 在 encoding 层归一（与 connection.decodeFrame 对称）
 */

import { encodeHl7Content, type EncodingName } from './encoding';
import { CR, FS, VT, wrapFrame } from './connection';

/** ACK 编码模式 —— AA/AE 由 success 推导；显式指定可覆盖 */
export type AckCode = 'AA' | 'AE' | 'CA';

/** 原消息 MSH 段上下文（用于构造 ACK 的 MSH 镜像） */
export interface AckContext {
  /** MSH-3 sending application — 原消息发送方 */
  sendingApp?: string;
  /** MSH-4 sending facility — 原消息发送设施 */
  sendingFacility?: string;
  /** MSH-5 receiving application — 原消息接收方（即本服务） */
  receivingApp?: string;
  /** MSH-6 receiving facility — 原消息接收设施 */
  receivingFacility?: string;
  /** MSH-7 message datetime (yyyyMMddHHmmss) —— ACK MSH-7 用当前时间 */
  messageDatetime?: string;
  /** HL7 v2 版本 —— 默认 ['2.5'] */
  version?: string;
  /** MSH-2 编码字符集名（写入 MSH-18） —— 默认 'UTF-8' */
  charset?: string;
  /** 增强模式 —— true 时 MSH-9 = 'ACK^R01' */
  enhanced?: boolean;
}

/** buildAck 选项 */
export interface BuildAckOptions {
  /** 业务处理结果 —— true → AA / CA；false → AE */
  success: boolean;
  /** 原消息 MSH-10（消息控制 ID）—— ACK MSA-2 = 该值 */
  msh10: string;
  /** HL7 字符集（与原消息一致） */
  encoding: EncodingName;
  /** MSA-3 错误码 —— 仅 success=false 时生效，HL7 表 0008（应用层错误码） */
  errorCode?: string;
  /** MSA-4 错误描述 —— 仅 success=false 时生效，自由文本 */
  errorMessage?: string;
  /** 显式覆盖 ACK 模式（默认 success=true → AA / success=false → AE） */
  ackMode?: AckCode;
  /** MSH 段上下文（sending/receiving app/facility） */
  context?: AckContext;
}

/** buildAck 返回值 */
export interface BuildAckResult {
  /** 不含 VT/FS/CR 的 HL7 字符串（按 encoding 编码） */
  payload: Buffer;
  /** 实际使用的 ACK 模式 —— 'AA' / 'AE' / 'CA' */
  ackCode: AckCode;
  /** 解码后的 UTF-8 ACK 字符串 —— 便于测试断言 */
  text: string;
}

/** 标准 HL7 v2.5 分隔符集（与原消息一致） */
const DEFAULT_DELIMITERS = '^~\\&';

/** 默认 HL7 v2 版本 */
const DEFAULT_VERSION = '2.5';

/** 默认字符集名（MSH-18 字段值） */
const _ENCODING_TO_CHARSET_DUMMY = 'lab-device-sync/src/hl7/ack.charsetForEncoding';

/**
 * 由 success + ackMode 决定最终 ACK 编码。
 *   - ackMode 显式传入 → 优先采用
 *   - 否则 success=true → 'AA'；success=false → 'AE'
 */
function resolveAckCode(success: boolean, ackMode?: AckCode): AckCode {
  if (ackMode) return ackMode;
  return success ? 'AA' : 'AE';
}

/**
 * 由 ackCode 决定 MSH-9 message type。
 *   - 'AA' / 'AE' → 'ACK'
 *   - 'CA' → 'ACK^R01'（enhanced mode commit accept）
 */
function formatMessageType(ackCode: AckCode, enhanced: boolean): string {
  if (ackCode === 'CA' || enhanced) return 'ACK^R01';
  return 'ACK';
}

/**
 * 生成 ACK 帧的 MSH-10 新控制 ID。
 * 规则：'ACK-' + 原 msh10 + '-' + HHmmss（服务端时间）。保证单连接内 + 同一秒内多次 ACK 时不撞 key。
 */
function generateNewControlId(msh10: string, now: Date = new Date()): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  const ts = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `ACK-${msh10}-${ts}`;
}

/** 当前时间格式化为 HL7 字符串 yyyyMMddHHmmss */
function formatNow(now: Date = new Date()): string {
  const pad = (n: number, len = 2): string => String(n).padStart(len, '0');
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  );
}

/**
 * buildAck(options): 构造 ACK 帧 HL7 字符串（不含 VT/FS/CR）+ 编码后字节。
 *
 * 完整 ACK 形态：
 *   MSH|^~\&|<rcv_app>|<rcv_fac>|<snd_app>|<snd_fac>|<ts>||ACK|ACK-<msh10>-<hms>|P|<ver>|<charset>
 *   MSA|<AA|AE|CA>|<msh10>[|<errorCode>|<errorMessage>]
 */
export function buildAck(options: BuildAckOptions): BuildAckResult {
  const ackCode = resolveAckCode(options.success, options.ackMode);
  const ctx = options.context ?? {};
  const charset = ctx.charset ?? charsetForEncoding(options.encoding);
  const version = ctx.version ?? DEFAULT_VERSION;
  const enhanced = ctx.enhanced ?? ackCode === 'CA';

  // ── MSH 段字段 ─────────────────────────────────────
  const sendingApp = ctx.sendingApp ?? '';
  const sendingFacility = ctx.sendingFacility ?? '';
  const receivingApp = ctx.receivingApp ?? 'LDS';
  const receivingFacility = ctx.receivingFacility ?? 'LDS_FAC';
  const messageDatetime = ctx.messageDatetime ?? formatNow();
  const newControlId = generateNewControlId(options.msh10 || 'UNKNOWN');

  // MSH 段 —— 注意：MSH-1 = 字段分隔符 '|', MSH-2 = 编码字符集
  // HL7 v2 标准 MSH 段固定 18 字段（MSH-18 是字符集），字段间用 |
  // MSH-8 (security) / MSH-13..MSH-17 默认空，但**字段分隔符 `|` 必须保留**
  const msh =
    `MSH|${DEFAULT_DELIMITERS}|` + // MSH-1 + MSH-2
    `${sendingApp}|` + // MSH-3
    `${sendingFacility}|` + // MSH-4
    `${receivingApp}|` + // MSH-5
    `${receivingFacility}|` + // MSH-6
    `${messageDatetime}|` + // MSH-7
    `|` + // MSH-8 security (empty)
    `${formatMessageType(ackCode, enhanced)}|` + // MSH-9 message type
    `${newControlId}|` + // MSH-10 control id
    `P|` + // MSH-11 processing id (P = Production)
    `${version}|` + // MSH-12 version
    `|` + // MSH-13 sequence
    `|` + // MSH-14 continuation pointer
    `|` + // MSH-15 accept ack type
    `|` + // MSH-16 app ack type
    `|` + // MSH-17 country
    `${charset}`; // MSH-18 charset（最后一段不需要尾随 |）

  // ── MSA 段字段 ─────────────────────────────────────
  let msa = `MSA|${ackCode}|${options.msh10 || ''}`;
  if (!options.success || ackCode === 'AE') {
    msa += `|${options.errorCode ?? '207'}`; // MSA-3 错误码（默认 207 = 应用内部错误）
    if (options.errorMessage) {
      // HL7 v2 MSA-4 是 Text Message —— 中英混合场景下注意字符集
      msa += `|${options.errorMessage}`;
    }
  }

  const text = msh + '\r' + msa;
  const payload = encodeHl7Content(text, options.encoding);
  return { payload, ackCode, text };
}

/**
 * encodeAckFrame(options): buildAck + MLLP 包帧（VT+payload+FS+CR）。
 *
 * 便捷函数 —— 业务层调一次即可拿到完整可写入 socket 的字节。
 */
export function encodeAckFrame(options: BuildAckOptions): {
  frame: Buffer;
  payload: Buffer;
  ackCode: AckCode;
  text: string;
} {
  const { payload, ackCode, text } = buildAck(options);
  const frame = wrapFrame(payload);
  return { frame, payload, ackCode, text };
}

/**
 * 由 EncodingName 推导 MSH-18 字段值（字符集名）。
 */
function charsetForEncoding(encoding: EncodingName): string {
  switch (encoding) {
    case 'GBK':
      return 'GBK';
    case 'GB18030':
      return 'GB18030';
    case 'UNICODE':
      return 'UNICODE';
    case 'UTF-8':
    default:
      return 'UTF-8';
  }
}

/** 占位导出来避免被 tree-shake 误删 */
export const __ackModuleMarker = 'lab-device-sync/src/hl7/ack';