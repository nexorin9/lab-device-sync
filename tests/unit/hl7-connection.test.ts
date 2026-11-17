/**
 * tests/unit/hl7-connection.test.ts
 * T3 验收单元测试：HL7 MLLP 帧切分 + handler dispatch + ACK 帧写入。
 *
 * 用 Duplex mock socket（不用真实 net），覆盖：
 *   1. 完整 VT+payload+FS+CR 帧 → handler 触发一次
 *   2. handler 返回 ackBytes → socket.write 收到 VT+ackBytes+FS+CR
 *   3. 同一 chunk 含多帧 → handler 多次触发
 *   4. 不完整帧（无 FS+CR） → handler 不触发；剩余字节留待下次 data 事件
 *   5. 帧间 padding（多 VT） → 多个 frame 切出
 *   6. socket error 事件 → onError 触发或不抛出
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { Duplex } from 'node:stream';
import {
  Hl7Connection,
  parseFrames,
  wrapFrame,
  VT,
  FS,
  CR,
  type Hl7FrameResult,
} from '../../src/hl7/connection';

// ─── 工具 ─────────────────────────────────────────────
/** 构造一段 MLLP 帧（VT + payload + FS + CR） */
function frame(payload: Buffer): Buffer {
  return wrapFrame(payload);
}

/**
 * 最小 Duplex mock —— 不依赖 PassThrough（避免其内部缓冲区在多测试间 OOM）。
 * - 测试调用 emitData(buf) 模拟对端发来一段数据（推到 readable 侧 + emit 'data'）
 * - Hl7Connection 写入时落入 mock.written 数组，零堆积
 * - mock.destroy() / mock.end() 同步设置 closed=true 并 emit 'close'
 */
class MockSocket extends Duplex {
  readonly written: Buffer[] = [];
  closed = false;

  override _read(): void {
    /* readable 侧永不主动 push，由 emitData 推进 */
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

  /** 测试主动模拟对端发来数据 */
  emitData(buf: Buffer): void {
    this.emit('data', buf);
  }

  /** 测试主动模拟对端错误 */
  emitError(err: Error): void {
    this.emit('error', err);
  }
}

// 等待微任务队列清空（让 async handler 内 await 触发）
async function flush(): Promise<void> {
  await new Promise<void>((r) => setImmediate(r));
}

// ─── 单元：frame 边界检测 ─────────────────────────────
describe('parseFrames — MLLP 帧边界检测', () => {
  it('完整 VT+payload+FS+CR 切出单帧', () => {
    const frame1 = frame(Buffer.from('MSH|^~\\&|LIS|FA|REG|REG|20261108||ORU^R01|MSG001|P|2.5\rMSA|...'));
    const { frames, leftover } = parseFrames(frame1);
    expect(leftover.length).toBe(0);
    expect(frames.length).toBe(1);
    expect(frames[0]!.toString('utf8').startsWith('MSH|')).toBe(true);
  });

  it('多帧拼接：handler 多次触发', () => {
    const a = frame(Buffer.from('FRAME_A'));
    const b = frame(Buffer.from('FRAME_B'));
    const { frames, leftover } = parseFrames(Buffer.concat([a, b]));
    expect(leftover.length).toBe(0);
    expect(frames.length).toBe(2);
    expect(frames[0]!.toString('utf8')).toBe('FRAME_A');
    expect(frames[1]!.toString('utf8')).toBe('FRAME_B');
  });

  it('尾部 VT padding 噪声：在已切出帧后被丢弃', () => {
    const payload = Buffer.from('A');
    const padded = Buffer.concat([frame(payload), Buffer.from([VT, VT, VT])]);
    const { frames, leftover } = parseFrames(padded);
    expect(leftover.length).toBe(0);
    expect(frames.length).toBe(1);
    expect(frames[0]!.toString()).toBe('A');
  });

  it('不完整帧 + 此次 parse 未切出任何帧 → leftover 留存', () => {
    const incomplete = Buffer.concat([Buffer.from([VT]), Buffer.from('PARTIAL_DATA')]);
    const { frames, leftover } = parseFrames(incomplete);
    expect(frames.length).toBe(0);
    expect(leftover.toString()).toBe(Buffer.concat([Buffer.from([VT]), Buffer.from('PARTIAL_DATA')]).toString());
  });

  it('不完整帧含孤立 VT（仅起始标记） → leftover 留存', () => {
    const { frames, leftover } = parseFrames(Buffer.from([VT]));
    expect(frames.length).toBe(0);
    expect(leftover.length).toBe(1);
    expect(leftover[0]).toBe(VT);
  });

  it('空 buffer 安全返回', () => {
    const { frames, leftover } = parseFrames(Buffer.alloc(0));
    expect(frames.length).toBe(0);
    expect(leftover.length).toBe(0);
  });

  it('wrapFrame 正确写入三个字节控制符', () => {
    const out = wrapFrame(Buffer.from('X'));
    expect(out.length).toBe(4);
    expect(out[0]).toBe(VT);
    expect(out[1]).toBe(0x58); // 'X'
    expect(out[2]).toBe(FS);
    expect(out[3]).toBe(CR);
  });
});

// ─── 单元：Hl7Connection 与 handler dispatch ──────────
describe('Hl7Connection — handler dispatch', () => {
  let socket: MockSocket;
  let handlerCalls: { frame: Buffer; ack?: Buffer }[];

  beforeEach(() => {
    socket = new MockSocket();
    handlerCalls = [];
  });

  function makeConn(handlerResult?: (frame: Buffer) => Hl7FrameResult | void) {
    return new Hl7Connection(socket, {
      handler: (frame) => {
        const r = handlerResult ? handlerResult(frame) : undefined;
        handlerCalls.push({ frame, ack: r && r.ackBytes });
        return Promise.resolve(r);
      },
    });
  }

  it('socket data 触发一次 handler，且 ackBytes 被 framing 写回 socket', async () => {
    const conn = makeConn((_frame) => ({ success: true, ackBytes: Buffer.from('ACK_PAYLOAD') }));
    socket.emitData(frame(Buffer.from('INBOUND')));
    await flush();
    await flush();
    expect(handlerCalls.length).toBe(1);
    expect(handlerCalls[0]!.frame.toString()).toBe('INBOUND');
    expect(socket.written.length).toBe(1);
    const written = socket.written[0]!;
    expect(written[0]).toBe(VT);
    expect(written[1]).toBe(0x41); // 'A' from 'ACK_PAYLOAD'
    expect(written[written.length - 2]).toBe(FS);
    expect(written[written.length - 1]).toBe(CR);
    expect(written.toString('utf8', 1, written.length - 2)).toBe('ACK_PAYLOAD');
    expect(conn.isClosed()).toBe(false);
  });

  it('handler 不返回 ackBytes → socket 无 write', async () => {
    makeConn(() => ({ success: true }));
    socket.emitData(frame(Buffer.from('INBOUND')));
    await flush();
    expect(handlerCalls.length).toBe(1);
    expect(socket.written.length).toBe(0);
  });

  it('handler 抛错被 onError 捕获，不影响下一帧', async () => {
    let observed: Error | null = null;
    const conn = new Hl7Connection(socket, {
      onError: (err) => {
        observed = err;
      },
      handler: () => {
        throw new Error('handler-bomb');
      },
    });
    socket.emitData(frame(Buffer.from('INBOUND')));
    await flush();
    await flush();
    expect(observed).not.toBeNull();
    expect((observed as unknown as Error).message).toBe('handler-bomb');
    expect(conn.isClosed()).toBe(false);
  });

  it('不完整帧：不触发 handler，chunks 留存', async () => {
    makeConn();
    socket.emitData(Buffer.from([VT]));
    socket.emitData(Buffer.from('PARTIAL'));
    await flush();
    expect(handlerCalls.length).toBe(0);
  });

  it('不完整帧 + 后续 data 事件补全 → 触发 handler 一次', async () => {
    makeConn();
    socket.emitData(Buffer.from([VT]));
    socket.emitData(Buffer.from('INBOUND'));
    socket.emitData(Buffer.from([FS, CR]));
    await flush();
    expect(handlerCalls.length).toBe(1);
    expect(handlerCalls[0]!.frame.toString()).toBe('INBOUND');
  });

  it('socket error 事件触发 onError', () => {
    let observed: Error | null = null;
    new Hl7Connection(socket, {
      onError: (err) => {
        observed = err;
      },
      handler: () => ({ success: true }),
    });
    socket.emitError(new Error('socket-bomb'));
    expect((observed as unknown as Error).message).toBe('socket-bomb');
  });

  it('socket close 后再有 data 不再触发 handler', async () => {
    makeConn();
    socket.destroy();
    await flush();
    await flush();
    handlerCalls.length = 0;
    socket.emitData(frame(Buffer.from('AFTER_CLOSE')));
    await flush();
    expect(handlerCalls.length).toBe(0);
  });

  it('isClosed 在 socket close 后为 true', async () => {
    const conn = makeConn();
    socket.destroy();
    await flush();
    await flush();
    expect(conn.isClosed()).toBe(true);
  });
});
