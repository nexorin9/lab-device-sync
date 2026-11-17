/**
 * tests/unit/hl7-ack.test.ts
 * T6 验收单元测试：HL7 ACK 回写（AA / AE / CA 编码构造器）。
 *
 * 覆盖：
 *   1. 正常 ORU^R01 → AA 编码：MSA-1 = AA，MSA-2 = 原 MSH-10
 *   2. 业务处理失败 → AE 编码：MSA-1 = AE，MSA-3 = errorCode，MSA-4 = errorMessage
 *   3. CA commit-accept 模式：MSA-1 = CA，MSH-9 = ACK^R01（enhanced）
 *   4. 非法 MSH 字段（缺 MSH-10）→ sendAck 仍能调用，ACK MSA-2 留空（对端定位失败原因）
 *   5. sendAck 走 socket 真实写入路径 —— Hl7Connection.sendAck 把 ACK 帧写入 MockSocket
 *   6. socket 已关闭时 sendAck 不抛错，返回 frame=null（运维可观测）
 *   7. GBK 编码 ACK 字节能 round-trip 解码（与 T4 编码模块协同）
 *   8. MLLP 帧边界：VT / FS+CR 包裹 payload 完整
 *   9. ACK 新 control id 含 ACK-{msh10}-{hms} 时间戳尾缀（服务端生成）
 *
 * 不依赖 T7 解析器 —— 直接构造 MSH/ORU 字节 fixture 并断言 ACK 字节内容。
 */

import { describe, it, expect } from 'vitest';
import { Duplex } from 'node:stream';
import iconv from 'iconv-lite';
import {
  buildAck,
  encodeAckFrame,
  type AckContext,
  type BuildAckOptions,
} from '../../src/hl7/ack';
import { Hl7Connection, VT, FS, CR } from '../../src/hl7/connection';
import { decodeHl7Content, type EncodingName } from '../../src/hl7/encoding';

// ─── MockSocket（与 hl7-pending.test.ts 同款）────────
class MockSocket extends Duplex {
  readonly written: Buffer[] = [];
  closed = false;

  override _read(): void {
    /* 由 emitData 推进 */
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    cb: (err?: Error | null) => void
  ): void {
    this.written.push(chunk);
    cb();
  }

  override _destroy(err: Error | null, cb: (err: Error | null) => void): void {
    this.closed = true;
    queueMicrotask(() => this.emit('close'));
    cb(err);
  }

  /** 强制标记 closed（不依赖 destroy 回调）—— 同步触发 close 事件，让 Hl7Connection.handleClose 同步置位 */
  forceClose(): void {
    if (this.closed) return;
    this.closed = true;
    // Hl7Connection 通过 socket.on('close', ...) 设置 this.closed 标志
    // 这里直接同步触发 close 事件
    this.emit('close');
  }
}

function makeConn(closed = false): { conn: Hl7Connection; socket: MockSocket } {
  const socket = new MockSocket();
  const conn = new Hl7Connection(socket, { handler: async () => ({ success: true }) });
  if (closed) socket.forceClose();
  return { conn, socket };
}

/** 完整 ACK fixture —— 模拟对端 LIS_ORU_R01 期望的 ACK 格式 */
const DEFAULT_CONTEXT: AckContext = {
  sendingApp: 'LIS_APP',
  sendingFacility: 'FA',
  receivingApp: 'REG_PLAT',
  receivingFacility: 'REG_FAC',
  messageDatetime: '202611081030000',
  version: '2.5',
  charset: 'UTF-8',
};

// ─── 单元：buildAck 基础语义 ───────────────────────────
describe('buildAck — 基础 ACK 字符串构造', () => {
  it('成功路径 → MSA-1 = AA，MSA-2 = 原 msh10', () => {
    const { text, ackCode, payload } = buildAck({
      success: true,
      msh10: 'MSG00001',
      encoding: 'UTF-8',
      context: DEFAULT_CONTEXT,
    });

    expect(ackCode).toBe('AA');
    expect(text).toContain('MSA|AA|MSG00001');
    expect(payload.length).toBeGreaterThan(0);
  });

  it('成功路径 → MSH 段镜像原消息字段（sender/receiver 互换 + 原值）', () => {
    const { text } = buildAck({
      success: true,
      msh10: 'MSG00002',
      encoding: 'UTF-8',
      context: DEFAULT_CONTEXT,
    });
    const mshLine = text.split('\r')[0]!;

    expect(mshLine).toMatch(/^MSH\|/);
    expect(mshLine).toContain('|LIS_APP|FA|REG_PLAT|REG_FAC|'); // sender + receiver 字段保留
    expect(mshLine).toContain('|ACK|'); // MSH-9 = ACK
    expect(mshLine).toContain('|P|'); // MSH-11 = P
    expect(mshLine).toContain('|2.5'); // MSH-12 version
  });

  it('成功路径 → MSH-10 新控制 ID 含 ACK-{msh10}-{hms} 尾缀', () => {
    const { text } = buildAck({
      success: true,
      msh10: 'MSG-T6-A',
      encoding: 'UTF-8',
      context: DEFAULT_CONTEXT,
    });
    // MSH-10 是字段下标 9（split 后）
    const mshLine = text.split('\r')[0]!;
    const fields = mshLine.split('|');
    const newControlId = fields[9]!;
    expect(newControlId).toMatch(/^ACK-MSG-T6-A-\d{6}$/);
  });
});

// ─── 单元：buildAck 失败 / AE 路径 ──────────────────────
describe('buildAck — 失败路径 → AE 编码', () => {
  it('success=false → MSA-1 = AE，MSA-2 = 原 msh10', () => {
    const { text, ackCode } = buildAck({
      success: false,
      msh10: 'MSG00099',
      encoding: 'UTF-8',
      context: DEFAULT_CONTEXT,
    });
    expect(ackCode).toBe('AE');
    expect(text).toContain('MSA|AE|MSG00099');
  });

  it('success=false + errorCode → MSA-3 = 错误码（HL7 表 0008）', () => {
    const { text } = buildAck({
      success: false,
      msh10: 'MSG00099',
      encoding: 'UTF-8',
      errorCode: '100', // 100 = Segment sequence error
      context: DEFAULT_CONTEXT,
    });
    expect(text).toContain('MSA|AE|MSG00099|100');
  });

  it('success=false + errorCode + errorMessage → MSA-4 = 错误描述', () => {
    const { text } = buildAck({
      success: false,
      msh10: 'MSG00099',
      encoding: 'UTF-8',
      errorCode: '101', // 101 = Required field missing
      errorMessage: 'MSH-10 missing in incoming ORU^R01',
      context: DEFAULT_CONTEXT,
    });
    expect(text).toContain('MSA|AE|MSG00099|101|MSH-10 missing in incoming ORU^R01');
  });

  it('success=false 不传 errorCode → 默认 MSA-3 = 207（应用内部错误）', () => {
    const { text } = buildAck({
      success: false,
      msh10: 'MSG00099',
      encoding: 'UTF-8',
      context: DEFAULT_CONTEXT,
    });
    expect(text).toContain('MSA|AE|MSG00099|207');
  });

  it('非法 MSH 字段（msh10 为空）→ MSA-2 留空，对端可凭空 ACK 反查原消息失败', () => {
    const { text, ackCode } = buildAck({
      success: false,
      msh10: '',
      encoding: 'UTF-8',
      errorCode: '100',
      context: DEFAULT_CONTEXT,
    });
    expect(ackCode).toBe('AE');
    // MSA| AE | <空> | <errorCode>
    expect(text).toContain('MSA|AE||100');
  });
});

// ─── 单元：buildAck CA 增强模式 ─────────────────────────
describe('buildAck — CA commit accept 增强模式', () => {
  it('显式 ackMode=CA → MSA-1 = CA，MSH-9 = ACK^R01（enhanced）', () => {
    const { text, ackCode } = buildAck({
      success: true,
      msh10: 'MSG-CA-001',
      encoding: 'UTF-8',
      ackMode: 'CA',
      context: DEFAULT_CONTEXT,
    });
    expect(ackCode).toBe('CA');
    expect(text).toContain('MSA|CA|MSG-CA-001');
    expect(text).toContain('|ACK^R01|'); // MSH-9 = ACK^R01
  });

  it('ackMode=CA 即使 success=false 也走 CA（增强模式 commit accept 优先于业务结果）', () => {
    const { text, ackCode } = buildAck({
      success: false,
      msh10: 'MSG-CA-002',
      encoding: 'UTF-8',
      ackMode: 'CA',
      context: DEFAULT_CONTEXT,
    });
    expect(ackCode).toBe('CA');
    expect(text).toContain('MSA|CA|MSG-CA-002');
  });

  it('ackMode=AA 显式覆盖（即使 success=false 也强制 AA）—— 边界用例', () => {
    const { text, ackCode } = buildAck({
      success: false,
      msh10: 'MSG-OVERRIDE',
      encoding: 'UTF-8',
      ackMode: 'AA',
      context: DEFAULT_CONTEXT,
    });
    expect(ackCode).toBe('AA');
    expect(text).toContain('MSA|AA|MSG-OVERRIDE');
  });
});

// ─── 单元：buildAck 字符集 ──────────────────────────────
describe('buildAck — 字符集（GBK / GB18030）', () => {
  it('GBK 编码 → payload 字节可 round-trip 解码回 UTF-8', () => {
    const { payload, text } = buildAck({
      success: false,
      msh10: 'MSG-GBK-001',
      encoding: 'GBK',
      errorCode: '101',
      errorMessage: '检验号缺失', // 含中文
      context: { ...DEFAULT_CONTEXT, charset: 'GBK' },
    });
    expect(payload.length).toBeGreaterThan(0);

    // round-trip 解码
    const decoded = decodeHl7Content(payload, 'GBK');
    expect(decoded).toBe(text);
    expect(decoded).toContain('检验号缺失');
    expect(decoded).toContain('MSA|AE|MSG-GBK-001|101|检验号缺失');
  });

  it('GB18030 编码 → payload 字节可 round-trip 解码回 UTF-8', () => {
    const { payload, text } = buildAck({
      success: true,
      msh10: 'MSG-GB18030-001',
      encoding: 'GB18030',
      context: { ...DEFAULT_CONTEXT, charset: 'GB18030' },
    });
    expect(payload.length).toBeGreaterThan(0);

    const decoded = decodeHl7Content(payload, 'GB18030');
    expect(decoded).toBe(text);
  });

  it('iconv-lite 能解码 buildAck 输出的 GBK 字节（与原 LIS 编码一致）', () => {
    const { payload } = buildAck({
      success: false,
      msh10: 'MSG-001',
      encoding: 'GBK',
      errorCode: '100',
      errorMessage: '样本溶血',
      context: { ...DEFAULT_CONTEXT, charset: 'GBK' },
    });
    // 用 iconv-lite 直接解 —— 验证真实字节可被下游 LIS 端解析
    const decoded = iconv.decode(payload, 'GBK');
    expect(decoded).toContain('样本溶血');
  });
});

// ─── 单元：encodeAckFrame MLLP 帧边界 ──────────────────
describe('encodeAckFrame — MLLP 帧封装', () => {
  it('完整 MLLP 帧：VT 起 / FS+CR 收尾，payload 字节 = buildAck.payload', () => {
    const opts: BuildAckOptions = {
      success: true,
      msh10: 'MSG-FRAME-001',
      encoding: 'UTF-8',
      context: DEFAULT_CONTEXT,
    };
    const { frame, payload } = encodeAckFrame(opts);
    expect(frame[0]).toBe(VT);
    expect(frame[frame.length - 2]).toBe(FS);
    expect(frame[frame.length - 1]).toBe(CR);
    expect(frame.length).toBe(payload.length + 3);
    // payload 在帧内 = frame[1..frame.length-3]
    expect(frame.subarray(1, frame.length - 2).equals(payload)).toBe(true);
  });

  it('成功 ACK 帧文本解 UTF-8 后含 MSA|AA|<msh10>', () => {
    const opts: BuildAckOptions = {
      success: true,
      msh10: 'MSG-FRAME-002',
      encoding: 'UTF-8',
      context: DEFAULT_CONTEXT,
    };
    const { frame } = encodeAckFrame(opts);
    const innerPayload = frame.subarray(1, frame.length - 2);
    const decoded = decodeHl7Content(innerPayload, 'UTF-8');
    expect(decoded).toContain('MSA|AA|MSG-FRAME-002');
  });
});

// ─── 集成：Hl7Connection.sendAck 真实 socket 写入 ────────
describe('Hl7Connection.sendAck — 写入 MockSocket', () => {
  it('sendAck(true) → socket 收到 VT...FS+CR 帧，含 MSA|AA|<msh10>', () => {
    const { conn, socket } = makeConn();
    const result = conn.sendAck({
      success: true,
      msh10: 'MSG-CONN-001',
      encoding: 'UTF-8',
      context: DEFAULT_CONTEXT,
    });
    expect(result.ackCode).toBe('AA');
    expect(result.frame).not.toBeNull();
    expect(socket.written.length).toBe(1);

    const written = socket.written[0]!;
    expect(written[0]).toBe(VT);
    expect(written[written.length - 2]).toBe(FS);
    expect(written[written.length - 1]).toBe(CR);

    const decoded = decodeHl7Content(written.subarray(1, written.length - 2), 'UTF-8');
    expect(decoded).toContain('MSA|AA|MSG-CONN-001');
  });

  it('sendAck(false, errorCode) → socket 收到 MSA|AE|<msh10>|<errorCode>', () => {
    const { conn, socket } = makeConn();
    const result = conn.sendAck({
      success: false,
      msh10: 'MSG-CONN-002',
      encoding: 'UTF-8',
      errorCode: '100',
      errorMessage: 'OBX-3 缺失 LOINC 编码',
      context: DEFAULT_CONTEXT,
    });
    expect(result.ackCode).toBe('AE');
    expect(socket.written.length).toBe(1);
    const decoded = decodeHl7Content(socket.written[0]!.subarray(1, socket.written[0]!.length - 2), 'UTF-8');
    expect(decoded).toContain('MSA|AE|MSG-CONN-002|100|OBX-3 缺失 LOINC 编码');
  });

  it('sendAck(ackMode=CA) → socket 收到 MSA|CA|<msh10>，MSH-9 = ACK^R01', () => {
    const { conn, socket } = makeConn();
    const result = conn.sendAck({
      success: true,
      msh10: 'MSG-CONN-CA',
      encoding: 'UTF-8',
      ackMode: 'CA',
      context: DEFAULT_CONTEXT,
    });
    expect(result.ackCode).toBe('CA');
    expect(socket.written.length).toBe(1);
    const decoded = decodeHl7Content(socket.written[0]!.subarray(1, socket.written[0]!.length - 2), 'UTF-8');
    expect(decoded).toContain('MSA|CA|MSG-CONN-CA');
    expect(decoded).toContain('|ACK^R01|');
  });

  it('socket 已关闭时 sendAck 不抛错，返回 frame=null（运维可观测）', () => {
    const { conn, socket } = makeConn(true /* closed */);
    const result = conn.sendAck({
      success: true,
      msh10: 'MSG-CLOSED-001',
      encoding: 'UTF-8',
      context: DEFAULT_CONTEXT,
    });
    expect(result.ackCode).toBe('AA');
    expect(result.frame).toBeNull();
    expect(socket.written.length).toBe(0); // 没写入
  });

  it('默认 encoding = UTF-8（不传 encoding 时也按 UTF-8 输出）', () => {
    const { conn, socket } = makeConn();
    conn.sendAck({
      success: true,
      msh10: 'MSG-DEFAULT-001',
      context: DEFAULT_CONTEXT,
    });
    expect(socket.written.length).toBe(1);
    const decoded = decodeHl7Content(socket.written[0]!.subarray(1, socket.written[0]!.length - 2), 'UTF-8');
    expect(decoded).toContain('MSA|AA|MSG-DEFAULT-001');
  });

  it('GBK encoding → socket 写入字节可被 iconv-lite 解码为含 MSA|AA|... 的中文混合字符串', () => {
    const { conn, socket } = makeConn();
    conn.sendAck({
      success: false,
      msh10: 'MSG-CONN-GBK',
      encoding: 'GBK',
      errorCode: '101',
      errorMessage: '检验号为空', // 中文
      context: { ...DEFAULT_CONTEXT, charset: 'GBK' },
    });
    expect(socket.written.length).toBe(1);
    const inner = socket.written[0]!.subarray(1, socket.written[0]!.length - 2);
    const decoded = iconv.decode(inner, 'GBK');
    expect(decoded).toContain('MSA|AE|MSG-CONN-GBK|101|检验号为空');
  });

  it('多次 sendAck → socket 累积多帧且顺序正确（不丢帧）', () => {
    const { conn, socket } = makeConn();
    conn.sendAck({ success: true, msh10: 'M-1', encoding: 'UTF-8', context: DEFAULT_CONTEXT });
    conn.sendAck({ success: false, msh10: 'M-2', encoding: 'UTF-8', errorCode: '100', context: DEFAULT_CONTEXT });
    conn.sendAck({ success: true, msh10: 'M-3', encoding: 'UTF-8', context: DEFAULT_CONTEXT });
    expect(socket.written.length).toBe(3);

    const all = Buffer.concat(socket.written).toString('utf8');
    expect(all).toContain('MSA|AA|M-1');
    expect(all).toContain('MSA|AE|M-2|100');
    expect(all).toContain('MSA|AA|M-3');
  });
});

// ─── 集成：context 缺失时仍能产生合法 ACK ──────────────
describe('buildAck — context 部分缺失', () => {
  it('context=undefined → MSH-3/MSH-4/MSH-5/MSH-6 用默认值（空 / LDS），ACK 仍合法', () => {
    const { text, ackCode } = buildAck({
      success: true,
      msh10: 'MSG-NO-CTX',
      encoding: 'UTF-8',
    });
    expect(ackCode).toBe('AA');
    expect(text).toContain('MSA|AA|MSG-NO-CTX');
    // MSH 段至少有 'MSH|^~\&|<empty>|<empty>|LDS|LDS_FAC|<ts>|...'
    const mshLine = text.split('\r')[0]!;
    expect(mshLine).toMatch(/^MSH\|\^~\\&\|[^|]*\|[^|]*\|LDS\|LDS_FAC\|/);
  });

  it('仅传部分 context（仅 sendingApp），其他用默认 —— 不抛错', () => {
    const { text } = buildAck({
      success: true,
      msh10: 'MSG-PART-CTX',
      encoding: 'UTF-8',
      context: { sendingApp: 'PARTIAL_APP' },
    });
    expect(text).toContain('PARTIAL_APP');
    expect(text).toContain('MSA|AA|MSG-PART-CTX');
  });
});

// ─── 单元：errors encoding type 测试（参数化）────────────
describe('buildAck — EncodingName 参数化', () => {
  const encodings: EncodingName[] = ['UTF-8', 'GBK', 'GB18030', 'UNICODE'];

  for (const encoding of encodings) {
    it(`encoding=${encoding} → payload 可 round-trip 解码`, () => {
      const { payload, text } = buildAck({
        success: true,
        msh10: `MSG-${encoding}`,
        encoding,
        context: { ...DEFAULT_CONTEXT, charset: encoding },
      });
      expect(payload.length).toBeGreaterThan(0);
      const decoded = decodeHl7Content(payload, encoding);
      expect(decoded).toBe(text);
      expect(decoded).toContain(`MSA|AA|MSG-${encoding}`);
    });
  }
});