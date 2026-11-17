/**
 * src/hl7/connection.ts
 * HL7 v2 MLLP socket 连接抽象 —— 累积 socket data chunk，按 VT/FS/CR 帧边界切分，
 * 切出完整 frame 后调用业务 handler。
 *
 * 设计参考 github_ref/medplum/packages/hl7/src/connection.ts:232-283（parseMessages + parseMessages
 * 模式：VT 开始、FS+CR 结束、剩余字节留存）+ connection.ts:55,447-468（pendingMessages 状态机：
 * 以 MSH-10 为 key，回调通知 ACK 已写；本任务 T5 引入 pendingMessages + FIFO size 上限 +
 * TTL 清理）。
 *
 * 关键不变量：
 *   - VT (0x0B) 为帧起始；FS (0x1C) + CR (0x0D) 为帧结束
 *   - 不完整帧不下发；剩余 bytes 留到下一轮 data 事件继续累积
 *   - handler 抛错/拒绝时返回 AE ACK（默认行为）；handler 不返回 ackBytes 时沉默对端
 *     让 TCP keepalive 自然超时（T6 引入 AE/AE）
 *   - pendingMessages Map 容量 ≤ 1000（FIFO 驱逐最旧），单条 TTL 60s 自动清理
 *   - MSH-10 唯一对应一条 pending 记录，重复注册以最新一次为准（覆盖）
 */

import type { Duplex } from 'node:stream';
import {
  detectEncoding,
  decodeHl7Content,
  encodeHl7Content,
  type EncodingName,
} from './encoding';
import { buildAck, encodeAckFrame, type AckCode, type AckContext } from './ack';

// ─── MLLP 控制字节常量 ─────────────────────────────────
export const VT = 0x0b; // \v — 帧起始
export const FS = 0x1c; // 文件分隔符 — 帧结束前一段
export const CR = 0x0d; // \r — 帧结束

// ─── 公共类型 ──────────────────────────────────────────
/** 业务 handler 返回结构 —— T3 仅供测试 ACK 切片使用 */
export interface Hl7FrameResult {
  /** 不含 VT/FS/CR 的回写字节，由 connection 包帧后写入 socket */
  ackBytes?: Buffer;
  /** true → handler 处理成功；false → AE 路径（T6 之后完整化） */
  success: boolean;
}

/** 业务 handler 函数签名 */
export type Hl7FrameHandler = (
  frame: Buffer
) => Promise<Hl7FrameResult | void> | Hl7FrameResult | void;

export interface Hl7ConnectionDeps {
  /** 当前连接 id（MPI 端用于关联日志，T3 仅做 in-memory id） */
  connectionId: number;
  /** 抛错回调 —— 错误流可在 pino 日志中观测 */
  onError?: (err: Error) => void;
  /** 业务 handler —— T3 测试用，最小切片 */
  handler: Hl7FrameHandler;
  /** HL7 字符集回退策略（dev 环境由 env 注入，prod 环境由 server 启动时显式传入） */
  defaultEncoding?: 'auto-detect' | 'GBK' | 'GB18030' | 'UTF-8';
}

// ─── pendingMessages 状态机（T5）───────────────────────
/** 默认 TTL —— 单条 pendingMessage 超过 60s 未消费视为对端失联，自动驱逐 */
export const PENDING_MESSAGE_TTL_MS = 60_000;
/** 默认容量 —— 超过 1000 条 FIFO 驱逐最旧条目，防止 OOM */
export const MAX_PENDING_MESSAGES = 1000;

/** pendingMessages 单条记录 —— 由 handler 注册、ACK 构造器消费 */
export interface PendingMessageEntry {
  /** MSH-18 声明的字符集 —— ACK 回写时按该编码反向编码字节 */
  encoding: EncodingName;
  /** ACK 写入回调（业务层可在回调内构造 MSA-2 = msh10 的 ACK 帧） */
  callback: (info: { msh10: string; encoding: EncodingName }) => void;
  /** 注册时间（ms since epoch） —— TTL 清理依据 */
  createdAt: number;
}

let _connCounter = 0;
function nextConnectionId(): number {
  _connCounter += 1;
  return _connCounter;
}

// ─── 帧边界检测与切分 ─────────────────────────────────
/**
 * 从累积的 chunk buffer 中解析出若干完整 MLLP 帧。
 * 返回 Buffer[] （每个 frame 已剥除 VT/FS/CR，仅为 HL7 消息本体）。
 * 未完成数据保留在 outstanding chunk 中下次继续累积。
 */
export function parseFrames(concatenated: Buffer): { frames: Buffer[]; leftover: Buffer } {
  const frames: Buffer[] = [];
  const buf = concatenated;
  let idx = 0;

  while (idx < buf.length) {
    // 跳过 frame 之间的 padding 字节（直到下一个 VT）
    while (idx < buf.length && buf[idx] !== VT) idx++;
    if (idx >= buf.length) break;

    // 在 VT 之后寻找 FS+CR
    let endIdx = -1;
    for (let i = idx + 1; i < buf.length - 1; i++) {
      if (buf[i] === FS && buf[i + 1] === CR) {
        endIdx = i + 1; // 含 CR 的索引
        break;
      }
    }

    // 帧不完整 → 处理 tail
    if (endIdx === -1) {
      const tail = buf.subarray(idx);
      if (frames.length === 0) {
        // 本次 parse 尚无任何完整帧 → 保留 tail（可能含未完成帧起始 VT）
        return { frames, leftover: tail };
      }
      // 已切出至少一帧：剩余 tail 若仅为 VT padding 则视为噪声丢弃
      let onlyVTPadding = true;
      for (let i = 0; i < tail.length; i++) {
        if (tail[i] !== VT) {
          onlyVTPadding = false;
          break;
        }
      }
      if (onlyVTPadding) {
        return { frames, leftover: Buffer.alloc(0) };
      }
      return { frames, leftover: tail };
    }

    // 提取 frame 本体（不含 VT/FS/CR）
    frames.push(buf.subarray(idx + 1, endIdx - 1));
    idx = endIdx + 1;
  }

  // 主循环结束后 — 如果 tail 仅是 VT 噪声则丢弃，否则保留（罕见，正常无 FS+CR）
  // 主循环逻辑已在上方分支处理，理论上不会再有残留；保险起见再次清空
  return { frames, leftover: Buffer.alloc(0) };
}

/** 用 VT/FS/CR 包装一段 HL7 消息字节 */
export function wrapFrame(payload: Buffer): Buffer {
  const out = Buffer.alloc(payload.length + 3);
  out.writeInt8(VT, 0);
  payload.copy(out, 1);
  out.writeInt8(FS, payload.length + 1);
  out.writeInt8(CR, payload.length + 2);
  return out;
}

// ─── Hl7Connection 主类 ───────────────────────────────
export class Hl7Connection {
  /** 每条 socket 一个连接，connectionId 用于日志关联 */
  readonly connectionId: number;
  private readonly socket: Duplex;
  private readonly handler: Hl7FrameHandler;
  private readonly onError?: (err: Error) => void;
  private readonly defaultEncoding: 'auto-detect' | 'GBK' | 'GB18030' | 'UTF-8';
  /** frame 累积 buffer — 不完整帧留此处 */
  private chunks: Buffer[] = [];
  private closed = false;
  /** MSH-10 → pending ACK 回调（Map 保持插入顺序，FIFO 驱逐） */
  private readonly pendingMessages: Map<string, PendingMessageEntry> = new Map();

  constructor(
    socket: Duplex,
    deps: Pick<Hl7ConnectionDeps, 'handler' | 'onError' | 'defaultEncoding'>
  ) {
    this.socket = socket;
    this.handler = deps.handler;
    this.onError = deps.onError;
    this.defaultEncoding = deps.defaultEncoding ?? 'auto-detect';
    this.connectionId = nextConnectionId();

    socket.on('data', (data: Buffer) => this.onData(data));
    socket.on('error', (err: Error) => this.handleError(err));
    socket.on('close', () => this.handleClose());
  }

  /**
   * 从一段 MLLP 帧里提取 MSH-18 编码声明。
   * 步骤：先按 UTF-8 解码（Hl7 MSH 头本身是 ASCII），从 MSH 段第一字段切出主分隔符，
   * 再按主分隔符切出全部字段，从 MSH-18 拿编码字符串。
   *
   * 若 MSH 头尚未收到整段（缓冲区仍是更早的尾巴），返回 undefined 让上层走 fallback。
   */
  private detectEncodingFromFrame(frame: Buffer): EncodingName {
    const text = decodeHl7Content(frame, 'UTF-8');
    // MSH header 前缀必须是 'MSH'；第二字段（含分隔符集）以 MSH-2 即「|」开头
    if (!text.startsWith('MSH')) return detectEncoding(undefined, this.defaultEncoding);
    // 切分隔符集：MSH 段内第 2 字段由 MSH-1 即 '|' 后的 4 个字符组成
    // 业务上 HL7 v2 标准分隔符为 |^~\&
    const sepMatch = text.slice(3, 8); // 例 '|^~\&'
    if (sepMatch.length < 4) return detectEncoding(undefined, this.defaultEncoding);
    const sep: string = sepMatch[0]!; // 主分隔符 '|'
    const fields = text.split(sep);
    // MSH-1 = 'MSH'，MSH-2 = '^~\&'，MSH-18 在 fields[18]
    const msh18 = fields[18];
    return detectEncoding(msh18, this.defaultEncoding);
  }

  /**
   * 把一段 MLLP frame（不含 VT/FS/CR）按检测到的编码解码为 UTF-8 字符串。
   * 主入口：handler 拿到 frame 后先调此方法拿到可解析的 UTF-8 字符串，
   * 后续 zod 校验 / MPI 匹配 / FHIR 构造都基于 UTF-8。
   */
  decodeFrame(frame: Buffer): { text: string; encoding: EncodingName } {
    const encoding = this.detectEncodingFromFrame(frame);
    const text = decodeHl7Content(frame, encoding);
    return { text, encoding };
  }

  /**
   * 把 UTF-8 字符串按当前连接声明的编码反向编码为 Buffer（供 ACK / outbound 用）。
   * 默认 UTF-8（dev 测试）；生产路径可显式传入。
   */
  encodeFrame(
    text: string,
    encoding: EncodingName = 'UTF-8'
  ): Buffer {
    return encodeHl7Content(text, encoding);
  }

  private onData(data: Buffer): void {
    if (this.closed) return;
    try {
      this.chunks.push(data);
      const concat = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
      const { frames, leftover } = parseFrames(concat);
      // 剩余字节留作下一轮增量
      this.chunks = leftover.length > 0 ? [leftover] : [];
      // 逐帧下发给业务 handler（不阻塞 — handler 内抛错已在 processFrame 内捕获）
      for (const frame of frames) {
        void this.processFrame(frame);
      }
    } catch (err) {
      this.handleError(err as Error);
    }
  }

  private async processFrame(frame: Buffer): Promise<void> {
    try {
      const result = await this.handler(frame);
      if (result && result.ackBytes) {
        this.socket.write(wrapFrame(result.ackBytes));
      }
    } catch (err) {
      this.handleError(err as Error);
    }
  }

  private handleError(err: Error): void {
    if (this.onError) {
      this.onError(err);
      return;
    }
    // 默认错误兜底：pino logger 由 server.ts 注入 onError；测试也可自定义。
    // 没有兜底时（最早期 bootstrap 阶段），使用 console.error 不淹没进程。
    // eslint-disable-next-line no-console
    console.error('[hl7.connection]', err);
  }

  private handleClose(): void {
    this.closed = true;
  }

  /** 当前连接是否仍在运行（T3 stub：尚未实现消息计数读取） */
  isClosed(): boolean {
    return this.closed;
  }

  /** 主动发送一段 HL7 消息（封装 MLLP 帧） —— 用于 outbound 推送（T8+ 场景） */
  writeFrame(payload: Buffer): boolean {
    if (this.closed) return false;
    return this.socket.write(wrapFrame(payload));
  }

  /**
   * sendAck(options): 业务层解析成功后调用，向对端回写 HL7 v2 ACK 帧。
   *
   * options:
   *   - success: 业务处理结果；true → AA，false → AE
   *   - msh10: 原消息 MSH-10（消息控制 ID）
   *   - encoding: HL7 字符集（默认 UTF-8，connection 默认 encoding）
   *   - errorCode?: 仅 success=false 时填入 MSA-3
   *   - errorMessage?: 仅 success=false 时填入 MSA-4
   *   - ackMode?: 显式覆盖 ('AA' | 'AE' | 'CA')
   *   - context?: MSH 段上下文（sending/receiving app/facility），增强模式开关等
   *
   * 行为：
   *   - 调 buildAck 构造 HL7 ACK 字节
   *   - 调 wrapFrame 加 VT/FS/CR 帧边界
   *   - 通过 socket.write 写回对端
   *   - 返回 { ackCode, frame, text } 便于上层日志断言
   *
   * 若 socket 已关闭（this.closed=true），跳过写并返回 { ackCode, frame:null, text:'' }
   */
  sendAck(options: {
    success: boolean;
    msh10: string;
    encoding?: EncodingName;
    errorCode?: string;
    errorMessage?: string;
    ackMode?: AckCode;
    context?: AckContext;
  }): { ackCode: AckCode; frame: Buffer | null; text: string } {
    const encoding = options.encoding ?? 'UTF-8';
    const { frame, ackCode, text } = encodeAckFrame({
      success: options.success,
      msh10: options.msh10,
      encoding,
      errorCode: options.errorCode,
      errorMessage: options.errorMessage,
      ackMode: options.ackMode,
      context: options.context,
    });
    if (this.closed) {
      return { ackCode, frame: null, text };
    }
    this.socket.write(frame);
    return { ackCode, frame, text };
  }

  // ─── pendingMessages 状态机（T5 公开 API）────────────

  /** 当前 pendingMessages 表项数（运维可观测 + 测试断言用） */
  getPendingMessageCount(): number {
    return this.pendingMessages.size;
  }

  /**
   * 注册一条 pending message —— 由业务 handler 在解析成功后调用：
   *   setPendingMessage(msh10, encoding, (info) => buildAck(info.msh10, ...))
   * 后续 ACK 写入时调 consumePendingMessage(msh10) 取回 callback 与 encoding。
   *
   * 行为：
   *   - msh10 重复注册：用新条目覆盖旧条目（同一 MSH.10 的最新一次为准）
   *   - 容量达 MAX_PENDING_MESSAGES：FIFO 驱逐最旧条目（Map 保持插入顺序）
   *   - 注册前先清理 TTL 已过期的条目
   */
  setPendingMessage(
    msh10: string,
    encoding: EncodingName,
    callback: (info: { msh10: string; encoding: EncodingName }) => void
  ): void {
    // 1) 先清理过期条目 —— 避免被过期项挤占名额
    this.pruneExpiredPendingMessages();
    // 2) Map 已满 → 驱逐最旧条目（FIFO）
    if (this.pendingMessages.size >= MAX_PENDING_MESSAGES) {
      const oldestKey = this.pendingMessages.keys().next().value;
      if (oldestKey !== undefined) {
        this.pendingMessages.delete(oldestKey);
      }
    }
    // 3) 注册新条目（覆盖同 msh10）
    this.pendingMessages.set(msh10, {
      encoding,
      callback,
      createdAt: Date.now(),
    });
  }

  /**
   * 取回并移除一条 pending message —— ACK 写入路径调用：
   *   const entry = conn.consumePendingMessage(msh10);
   *   if (entry) entry.callback({ msh10, encoding: entry.encoding });
   *
   * 返回 undefined 表示 msh10 不在表内（可能已被 TTL 清理或从未注册）。
   */
  consumePendingMessage(msh10: string): PendingMessageEntry | undefined {
    const entry = this.pendingMessages.get(msh10);
    if (entry !== undefined) {
      this.pendingMessages.delete(msh10);
    }
    return entry;
  }

  /** 仅查看，不移除 —— 用于 ACK 构造前确认存在性 + 取 encoding 但不消费 */
  peekPendingMessage(msh10: string): PendingMessageEntry | undefined {
    return this.pendingMessages.get(msh10);
  }

  /** 直接删除（不返回 entry） —— 用于 socket close 时清空表 */
  deletePendingMessage(msh10: string): boolean {
    return this.pendingMessages.delete(msh10);
  }

  /**
   * 清空所有 pending messages —— 用于 socket close 后的兜底清理
   * （避免长连接泄漏 stale entry）。返回被清理的条目数。
   */
  clearPendingMessages(): number {
    const size = this.pendingMessages.size;
    this.pendingMessages.clear();
    return size;
  }

  /**
   * 清理 TTL 已过期的条目 —— 默认以 PENDING_MESSAGE_TTL_MS（60s）为阈值。
   * 内部在 setPendingMessage 时自动调用一次；server 启动一个 setInterval
   * 周期清理时也可显式调用。
   *
   * 参数 `now` 默认 Date.now()；测试可注入固定时间。
   *
   * 返回被清理的条目数。
   */
  pruneExpiredPendingMessages(now: number = Date.now()): number {
    let pruned = 0;
    const ttlMs = PENDING_MESSAGE_TTL_MS;
    for (const [key, entry] of this.pendingMessages) {
      if (now - entry.createdAt > ttlMs) {
        this.pendingMessages.delete(key);
        pruned += 1;
      }
    }
    return pruned;
  }
}
