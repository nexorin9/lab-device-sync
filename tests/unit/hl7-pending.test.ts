/**
 * tests/unit/hl7-pending.test.ts
 * T5 验收单元测试：MSH.10 消息控制 ID 匹配 + pendingMessages 状态机。
 *
 * 覆盖：
 *   1. 正常 ACK 匹配 —— setPendingMessage → consumePendingMessage 取回 entry
 *      （含 callback + encoding + createdAt 三字段正确）
 *   2. TTL 超时清理 —— 注入 now=oldTime, 断言 pruneExpiredPendingMessages 移除
 *      (含 partial expired 场景：部分条目过期，部分未过期)
 *   3. Map size 上限 —— 超过 MAX_PENDING_MESSAGES (1000) 时 FIFO 驱逐最旧
 *   4. 边界用例 —— peek 不消费 / delete 不返回 / clear 全清空 /
 *      重复 msh10 覆盖 / 不存在 msh10 返回 undefined / 空 msh10 仍可注册
 */

import { describe, it, expect, beforeEach } from 'vitest';
import { Duplex } from 'node:stream';
import {
  Hl7Connection,
  PENDING_MESSAGE_TTL_MS,
  MAX_PENDING_MESSAGES,
  type PendingMessageEntry,
} from '../../src/hl7/connection';

// ─── MockSocket（与 hl7-connection.test.ts 同款）────────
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
}

function makeConn(): Hl7Connection {
  return new Hl7Connection(new MockSocket(), {
    handler: () => ({ success: true }),
  });
}

const NOOP_CB = (_info: { msh10: string; encoding: 'UTF-8' | 'GBK' | 'GB18030' | 'UNICODE' }) => {
  /* 默认 noop callback */
};

// ─── 场景 1:正常 ACK 匹配 ─────────────────────────────
describe('Hl7Connection — pendingMessages 正常 ACK 匹配', () => {
  let conn: Hl7Connection;

  beforeEach(() => {
    conn = makeConn();
  });

  it('setPendingMessage → consumePendingMessage 取回 entry 且 size 减 1', () => {
    let callbackInvoked = false;
    conn.setPendingMessage('MSG00001', 'UTF-8', () => {
      callbackInvoked = true;
    });
    expect(conn.getPendingMessageCount()).toBe(1);

    const entry = conn.consumePendingMessage('MSG00001');
    expect(entry).toBeDefined();
    expect(entry!.encoding).toBe('UTF-8');
    expect(typeof entry!.callback).toBe('function');
    expect(typeof entry!.createdAt).toBe('number');
    expect(conn.getPendingMessageCount()).toBe(0);

    // 回调可被业务层手动触发，验证 entry 是有效 callback 引用
    entry!.callback({ msh10: 'MSG00001', encoding: entry!.encoding });
    expect(callbackInvoked).toBe(true);
  });

  it('重复注册同 msh10 —— 最新一次覆盖旧条目, callback 被新引用替换', () => {
    let oldCbCount = 0;
    let newCbCount = 0;
    conn.setPendingMessage('MSG_DUP', 'UTF-8', () => {
      oldCbCount += 1;
    });
    conn.setPendingMessage('MSG_DUP', 'GBK', () => {
      newCbCount += 1;
    });
    expect(conn.getPendingMessageCount()).toBe(1);

    const entry = conn.consumePendingMessage('MSG_DUP');
    expect(entry!.encoding).toBe('GBK'); // 旧 UTF-8 被覆盖
    entry!.callback({ msh10: 'MSG_DUP', encoding: 'GBK' });
    expect(oldCbCount).toBe(0);
    expect(newCbCount).toBe(1);
  });

  it('consumePendingMessage 不存在 msh10 → 返回 undefined', () => {
    expect(conn.consumePendingMessage('NEVER_REGISTERED')).toBeUndefined();
  });

  it('peekPendingMessage 不消费 —— 多次 peek 返回同一条 entry', () => {
    conn.setPendingMessage('MSG_PEEK', 'GBK', NOOP_CB);
    const a = conn.peekPendingMessage('MSG_PEEK');
    const b = conn.peekPendingMessage('MSG_PEEK');
    expect(a).toBe(b);
    expect(a!.encoding).toBe('GBK');
    expect(conn.getPendingMessageCount()).toBe(1);
  });

  it('deletePendingMessage 删除并返回 boolean', () => {
    conn.setPendingMessage('MSG_DEL', 'UTF-8', NOOP_CB);
    expect(conn.deletePendingMessage('MSG_DEL')).toBe(true);
    expect(conn.getPendingMessageCount()).toBe(0);
    // 重复删除返回 false
    expect(conn.deletePendingMessage('MSG_DEL')).toBe(false);
  });

  it('clearPendingMessages 清空并返回清理数', () => {
    conn.setPendingMessage('A', 'UTF-8', NOOP_CB);
    conn.setPendingMessage('B', 'GBK', NOOP_CB);
    conn.setPendingMessage('C', 'GB18030', NOOP_CB);
    expect(conn.getPendingMessageCount()).toBe(3);

    const cleared = conn.clearPendingMessages();
    expect(cleared).toBe(3);
    expect(conn.getPendingMessageCount()).toBe(0);
  });

  it('空 msh10 仍可注册 —— 业务层若漏 MSH-10 不阻塞(交由上层校验)', () => {
    conn.setPendingMessage('', 'UTF-8', NOOP_CB);
    expect(conn.getPendingMessageCount()).toBe(1);
    expect(conn.peekPendingMessage('')?.encoding).toBe('UTF-8');
  });
});

// ─── 场景 2:TTL 超时清理 ───────────────────────────────
describe('Hl7Connection — pendingMessages TTL 超时清理', () => {
  let conn: Hl7Connection;

  beforeEach(() => {
    conn = makeConn();
  });

  it('60s 内条目不被清理(now = createdAt + 30s)', () => {
    conn.setPendingMessage('FRESH', 'UTF-8', NOOP_CB);
    const entry = conn.peekPendingMessage('FRESH');
    const future = entry!.createdAt + 30_000; // 30s 后
    const pruned = conn.pruneExpiredPendingMessages(future);
    expect(pruned).toBe(0);
    expect(conn.getPendingMessageCount()).toBe(1);
  });

  it('60s+1ms 条目被清理(now = createdAt + 60_001ms)', () => {
    conn.setPendingMessage('STALE', 'UTF-8', NOOP_CB);
    const entry = conn.peekPendingMessage('STALE');
    const future = entry!.createdAt + PENDING_MESSAGE_TTL_MS + 1;
    const pruned = conn.pruneExpiredPendingMessages(future);
    expect(pruned).toBe(1);
    expect(conn.getPendingMessageCount()).toBe(0);
  });

  it('部分过期场景 —— 仅过期条目被清理,未过期保留', () => {
    // 手动注入两条不同 createdAt 的 entry
    const now = Date.now();
    conn.setPendingMessage('OLD', 'UTF-8', NOOP_CB);
    conn.setPendingMessage('NEW', 'GBK', NOOP_CB);

    // 强制覆盖 OLD 的 createdAt 为 90s 前
    const oldEntry = conn.peekPendingMessage('OLD');
    if (oldEntry) oldEntry.createdAt = now - 90_000;

    const pruned = conn.pruneExpiredPendingMessages(now);
    expect(pruned).toBe(1);
    expect(conn.getPendingMessageCount()).toBe(1);
    expect(conn.peekPendingMessage('OLD')).toBeUndefined();
    expect(conn.peekPendingMessage('NEW')?.encoding).toBe('GBK');
  });

  it('setPendingMessage 内部自动 prune —— 后续插入前已过期条目被清掉', () => {
    // 先注册一条注定过期的
    conn.setPendingMessage('AUTO_PRUNE_OLD', 'UTF-8', NOOP_CB);
    const oldEntry = conn.peekPendingMessage('AUTO_PRUNE_OLD');
    if (oldEntry) oldEntry.createdAt = Date.now() - 90_000;

    // 再次注册新条目 —— 内部应自动 prune 掉旧的
    conn.setPendingMessage('AUTO_PRUNE_NEW', 'GBK', NOOP_CB);
    expect(conn.getPendingMessageCount()).toBe(1);
    expect(conn.peekPendingMessage('AUTO_PRUNE_OLD')).toBeUndefined();
    expect(conn.peekPendingMessage('AUTO_PRUNE_NEW')?.encoding).toBe('GBK');
  });

  it('空 Map 调用 prune 不抛错 + 返回 0', () => {
    expect(conn.pruneExpiredPendingMessages()).toBe(0);
  });

  it('全部过期 —— 一次 prune 清光, 返回 size', () => {
    const now = Date.now();
    conn.setPendingMessage('X1', 'UTF-8', NOOP_CB);
    conn.setPendingMessage('X2', 'GBK', NOOP_CB);
    conn.setPendingMessage('X3', 'GB18030', NOOP_CB);
    const entries = [conn.peekPendingMessage('X1'), conn.peekPendingMessage('X2'), conn.peekPendingMessage('X3')];
    for (const e of entries) {
      if (e) e.createdAt = now - 120_000;
    }
    const pruned = conn.pruneExpiredPendingMessages(now);
    expect(pruned).toBe(3);
    expect(conn.getPendingMessageCount()).toBe(0);
  });
});

// ─── 场景 3:Map size 上限(FIFO 驱逐)──────────────────
describe('Hl7Connection — pendingMessages FIFO 容量上限', () => {
  let conn: Hl7Connection;

  beforeEach(() => {
    conn = makeConn();
  });

  it('注册恰好 MAX 条不触发驱逐', () => {
    for (let i = 0; i < MAX_PENDING_MESSAGES; i++) {
      conn.setPendingMessage(`MSG_${i}`, 'UTF-8', NOOP_CB);
    }
    expect(conn.getPendingMessageCount()).toBe(MAX_PENDING_MESSAGES);
    // 第一条仍在
    expect(conn.peekPendingMessage('MSG_0')).toBeDefined();
    // 最后一条也在
    expect(conn.peekPendingMessage(`MSG_${MAX_PENDING_MESSAGES - 1}`)).toBeDefined();
  });

  it('超过 MAX + 1 条 —— 最旧一条 FIFO 驱逐, 其余保留', () => {
    for (let i = 0; i < MAX_PENDING_MESSAGES; i++) {
      conn.setPendingMessage(`MSG_${i}`, 'UTF-8', NOOP_CB);
    }
    expect(conn.getPendingMessageCount()).toBe(MAX_PENDING_MESSAGES);

    // 注册第 MAX+1 条 —— MSG_0 应被驱逐
    conn.setPendingMessage(`MSG_${MAX_PENDING_MESSAGES}`, 'UTF-8', NOOP_CB);
    expect(conn.getPendingMessageCount()).toBe(MAX_PENDING_MESSAGES); // 容量上限
    expect(conn.peekPendingMessage('MSG_0')).toBeUndefined();
    expect(conn.peekPendingMessage(`MSG_${MAX_PENDING_MESSAGES}`)).toBeDefined();
  });

  it('连续多条超出 —— 持续 FIFO 驱逐, 保留最新 MAX 条', () => {
    const totalToInsert = MAX_PENDING_MESSAGES + 50;
    for (let i = 0; i < totalToInsert; i++) {
      conn.setPendingMessage(`M${i}`, 'UTF-8', NOOP_CB);
    }
    expect(conn.getPendingMessageCount()).toBe(MAX_PENDING_MESSAGES);
    // 最旧的 50 条 (M0..M49) 全部被驱逐
    for (let i = 0; i < 50; i++) {
      expect(conn.peekPendingMessage(`M${i}`)).toBeUndefined();
    }
    // 最新 MAX 条保留
    for (let i = 50; i < totalToInsert; i++) {
      expect(conn.peekPendingMessage(`M${i}`)).toBeDefined();
    }
  });

  it('FIFO 顺序 —— peek 按插入顺序返回最早/最晚', () => {
    conn.setPendingMessage('FIRST', 'UTF-8', NOOP_CB);
    conn.setPendingMessage('MID', 'UTF-8', NOOP_CB);
    conn.setPendingMessage('LAST', 'UTF-8', NOOP_CB);
    // consume FIRST → size 应为 2
    expect(conn.consumePendingMessage('FIRST')?.encoding).toBe('UTF-8');
    expect(conn.getPendingMessageCount()).toBe(2);
    // 再注册新条目触发驱逐 —— MID 应被驱逐(因 FIRST 已 consume,MID 成为最旧)
    for (let i = 0; i < MAX_PENDING_MESSAGES - 2; i++) {
      conn.setPendingMessage(`FILL_${i}`, 'UTF-8', NOOP_CB);
    }
    conn.setPendingMessage('NEW_ONE', 'UTF-8', NOOP_CB);
    expect(conn.peekPendingMessage('MID')).toBeUndefined();
    expect(conn.peekPendingMessage('LAST')).toBeDefined();
    expect(conn.peekPendingMessage('NEW_ONE')).toBeDefined();
  });
});

// ─── 场景 4:行为可观测细节 ─────────────────────────────
describe('Hl7Connection — pendingMessages 行为细节', () => {
  it('createdAt 单调递增 —— 后注册条目 createdAt > 先注册条目', () => {
    const conn = makeConn();
    conn.setPendingMessage('A', 'UTF-8', NOOP_CB);
    // 强制 setNow 不同值(用 sinon-like 直接覆盖 Date.now 会污染全局,改用间隔)
    const aCreated = conn.peekPendingMessage('A')!.createdAt;
    // 等几毫秒再注册 B
    const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
    return sleep(5).then(() => {
      conn.setPendingMessage('B', 'GBK', NOOP_CB);
      const bCreated = conn.peekPendingMessage('B')!.createdAt;
      expect(bCreated).toBeGreaterThan(aCreated);
    });
  });

  it('不同 msh10 encoding 各自独立保留', () => {
    const conn = makeConn();
    conn.setPendingMessage('E1', 'UTF-8', NOOP_CB);
    conn.setPendingMessage('E2', 'GBK', NOOP_CB);
    conn.setPendingMessage('E3', 'GB18030', NOOP_CB);
    expect(conn.peekPendingMessage('E1')!.encoding).toBe('UTF-8');
    expect(conn.peekPendingMessage('E2')!.encoding).toBe('GBK');
    expect(conn.peekPendingMessage('E3')!.encoding).toBe('GB18030');
  });

  it('PendingMessageEntry 类型字段完整 —— encoding + callback + createdAt', () => {
    const conn = makeConn();
    let cbCalled = false;
    const cb = () => {
      cbCalled = true;
    };
    conn.setPendingMessage('TYPECHECK', 'GB18030', cb);
    const entry: PendingMessageEntry | undefined = conn.peekPendingMessage('TYPECHECK');
    expect(entry).toBeDefined();
    expect(entry!.encoding).toBe('GB18030');
    expect(entry!.callback).toBe(cb);
    expect(entry!.createdAt).toBeGreaterThan(0);
    // 触发 callback 验证引用一致
    entry!.callback({ msh10: 'TYPECHECK', encoding: 'GB18030' });
    expect(cbCalled).toBe(true);
  });
});