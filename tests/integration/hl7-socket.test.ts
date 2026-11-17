/**
 * tests/integration/hl7-socket.test.ts
 * T3 端到端验收：net.connect → 发 VT+ORU^R01+FS+CR → 服务返回 AA ACK 帧。
 *
 * 模拟最低 HL7 客户端：构造一个 MLLP 帧 + 解析回应 ACK 帧。
 * 这是 T3 的"主干最窄端到端"，T7（解析）与 T6（完整 ACK encoder）在此基础上扩展。
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import net from 'node:net';
import { startHl7Server, type StartedHl7Server } from '../../src/hl7/server';
import { VT, FS, CR } from '../../src/hl7/connection';

// ─── 工具 — 提取 MSH-10 控制 ID ───────────────────────
/**
 * 极简 ORU^R01 fixture —— 跟 T7 真实解析器解耦，T3 只关心 MSH-10。
 * MSH 段第 10 字段（message control id）位于：MSH|^~\&|1|2|3|4|5|6|7|8|9|10|...
 * 默认分隔符 | ，MSH 段第 1 字段是字段分隔符自己，所以字段索引 10 在 split 后下标 10。
 */
const ORU_R01_RAW =
  'MSH|^~\\&|LIS_APP|FA^CODE|REG_PLAT|REG_FAC|20261108103000||ORU^R01|MSG-T3-001|P|2.5\r' +
  'PID|1||T3-PT-001^^^MRN||张三^张^A||19800101|M\r' +
  'OBR|1|A20261108-001^LIS||CBC^全血细胞计数^L|||20261108093000\r' +
  'OBX|1|NM|6690-2^白细胞计数^LN||6.5|10*9/L|4.0-10.0|N|||F';

function buildAaAck(messageControlId: string): Buffer {
  const now = '20261108103100';
  const msh =
    'MSH|^~\\&|REG_PLAT|REG_FAC|LIS_APP|FA^CODE|' +
    now +
    '||ACK|ACK-T3-' +
    messageControlId +
    '|P|2.5\r';
  const msa = 'MSA|AA|' + messageControlId;
  return Buffer.from(msh + msa);
}

function buildFrame(payload: Buffer): Buffer {
  const out = Buffer.alloc(payload.length + 3);
  out.writeInt8(VT, 0);
  payload.copy(out, 1);
  out.writeInt8(FS, payload.length + 1);
  out.writeInt8(CR, payload.length + 2);
  return out;
}

/** 从 frame 中提取 MSH-10 message control id */
function extractMsh10(frame: Buffer): string {
  const text = frame.toString('utf8');
  // 解析 MSH 段；MSH-2 是字段分隔符（通常 |^~\&），split 后 MSH-10 为字段下标 9
  const firstLine = text.split('\r')[0]!;
  const fields = firstLine.split('|');
  return fields[9] ?? '';
}

// ─── 客户端：发一条 ORU^R01 + 收 ACK ────────────────
function sendOruR01(
  port: number,
  payloadText: string
): Promise<{ ackPayload: Buffer; rawFrame: Buffer }> {
  return new Promise((resolve, reject) => {
    const client = net.createConnection({ host: '127.0.0.1', port }, () => {
      client.write(buildFrame(Buffer.from(payloadText, 'utf8')));
    });
    const acc: Buffer[] = [];
    client.on('data', (d: Buffer) => {
      acc.push(d);
      // 期待响应至少含 1 个完整帧（VT…FS+CR）
      const buf = Buffer.concat(acc);
      if (buf.length >= 4 && buf.includes(VT) && buf.lastIndexOf(FS) >= 0 && buf.lastIndexOf(CR) > buf.lastIndexOf(FS)) {
        const startIdx = buf.indexOf(VT);
        const fsIdx = buf.lastIndexOf(FS);
        const ackPayload = buf.subarray(startIdx + 1, fsIdx);
        resolve({ ackPayload, rawFrame: buf.subarray(startIdx, fsIdx + 2) });
        client.end();
      }
    });
    client.on('error', reject);
    setTimeout(() => {
      try {
        client.destroy();
      } catch {
        /* noop */
      }
      reject(new Error('client read timeout'));
    }, 5000);
  });
}

// ─── 测试 ─────────────────────────────────────────────
describe('HL7 socket server — T3 端到端 ACK 切片', () => {
  let server: StartedHl7Server;
  let handlerCalls: { msh10: string }[];

  beforeAll(async () => {
    handlerCalls = [];
    // 使用 0 port — listen() 内部会替换为 ephemeral port（仅 dev 用；T9 INBOUND_HL7_PORT 来自 env）
    server = await startHl7Server(0, {
      handler: (frame) => {
        const msh10 = extractMsh10(frame);
        handlerCalls.push({ msh10 });
        return Promise.resolve({
          success: true,
          ackBytes: buildAaAck(msh10 || 'UNKNOWN'),
        });
      },
    });
  });

  afterAll(async () => {
    await server.stop();
  });

  it('net.connect → 发 ORU^R01 → 服务返回 AA ACK（带 MSH-10 = MSG-T3-001）', async () => {
    const { ackPayload } = await sendOruR01(server.port, ORU_R01_RAW);
    const ackText = ackPayload.toString('utf8');
    expect(ackText.split('\r')[0]).toMatch(/^MSH\|/);
    expect(ackText).toContain('MSA|AA|MSG-T3-001');
    expect(handlerCalls.length).toBe(1);
    expect(handlerCalls[0]!.msh10).toBe('MSG-T3-001');
  });

  it('ACK 帧以 VT 起 / FS+CR 收尾', async () => {
    const { rawFrame } = await sendOruR01(server.port, ORU_R01_RAW);
    expect(rawFrame[0]).toBe(VT);
    expect(rawFrame[rawFrame.length - 2]).toBe(FS);
    expect(rawFrame[rawFrame.length - 1]).toBe(CR);
  });

  it('同一连接多帧（多次发送） — 每次都回 ACK，handler 被调多次', async () => {
    const localCalls: { msh10: string }[] = [];
    const newServer = await startHl7Server(0, {
      handler: (frame) => {
        const msh10 = extractMsh10(frame);
        localCalls.push({ msh10 });
        return Promise.resolve({
          success: true,
          ackBytes: buildAaAck(msh10 || 'UNKNOWN'),
        });
      },
    });
    try {
      for (const msh10 of ['MSG-T3-A', 'MSG-T3-B']) {
        const variant =
          'MSH|^~\\&|LIS_APP|FA|REG|REG|20261108103000||ORU^R01|' + msh10 + '|P|2.5\rPID|1||X||X';
        const { ackPayload } = await sendOruR01(newServer.port, variant);
        expect(ackPayload.toString('utf8')).toContain('MSA|AA|' + msh10);
      }
      expect(localCalls.length).toBe(2);
      expect(localCalls.map((c) => c.msh10)).toEqual(['MSG-T3-A', 'MSG-T3-B']);
    } finally {
      await newServer.stop();
    }
  });

  it('服务实际监听端口 > 0（dynamic bind 成功）', () => {
    expect(server.port).toBeGreaterThan(0);
    expect(server.getConnectionCount()).toBeGreaterThanOrEqual(0);
  });
});

// ─── 端口冲突自动 retry ─────────────────────────────
describe('startHl7Server — EADDRINUSE retry', () => {
  it('EADDRINUSE 时端口号 +1 自动重试', async () => {
    // 先占一个端口
    const blocker = await startHl7Server(0, { handler: () => ({ success: true }) });
    expect(blocker.port).toBeGreaterThan(0);

    // 在堵住的端口上再启一个 server，应该自动 +1 跳过
    const replacer = await startHl7Server(blocker.port, { handler: () => ({ success: true }) });
    expect(replacer.port).toBe(blocker.port + 1);

    await replacer.stop();
    await blocker.stop();
  });

  it('maxPortRetries=0 且端口冲突 → 抛错', async () => {
    const blocker = await startHl7Server(0, { handler: () => ({ success: true }) });
    expect(blocker.port).toBeGreaterThan(0);
    await expect(
      startHl7Server(blocker.port, { handler: () => ({ success: true }), maxPortRetries: 0 })
    ).rejects.toThrow(/HL7 server 监听失败/);
    await blocker.stop();
  });
});
