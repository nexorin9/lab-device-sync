/**
 * src/hl7/server.ts
 * HL7 v2 MLLP socket server —— 监听 INBOUND_HL7_PORT，每条连接实例化 Hl7Connection
 * 派发到业务 handler；EADDRINUSE 自动尝试下一端口。
 *
 * 设计参考 github_ref/medplum/packages/hl7/src/server.ts:52-89 listenOnPort + errorListener
 * 模式：监听失败时关闭并重试同一端口（或本实现端口号 +i）。
 *
 * 关键不变量：
 *   - start() 解析成功 → 业务端口 bind 上；解析失败 → 抛错而非半开启
 *   - EADDRINUSE 自动 port+1 重试（直至 INBOUND_HL7_PORT_RETRY 次）
 *   - stop() 等待已有连接 graceful drain，关闭后 server 复用需重新 start()
 */

import net from 'node:net';
import { Hl7Connection, type Hl7FrameHandler } from './connection';

// ─── 启动选项 ─────────────────────────────────────────
export interface StartHl7ServerOptions {
  /** 业务 handler —— 每条 socket 一个 connection，每条消息触发一次 */
  handler: Hl7FrameHandler;
  /** 端口被占用时尝试端口号 +1 的最大次数（默认 5） */
  maxPortRetries?: number;
  /** 可选 — 错误回调（不传则使用 console.error） */
  onError?: (err: Error) => void;
  /** host —— 默认 0.0.0.0 */
  host?: string;
}

export interface StartedHl7Server {
  /** 实际监听端口（成功 bind 的端口） */
  port: number;
  /** net.Server 实例 —— 用于 stop 之前手工 inspect */
  server: net.Server;
  /** 关闭 server —— 等待已有连接 drain */
  stop(): Promise<void>;
  /** 已派发的 Hl7Connection 数量（用于测试断言） */
  getConnectionCount(): number;
}

// ─── 内部工具 ──────────────────────────────────────────
function listenOnce(server: net.Server, host: string, port: number): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const onError = (err: Error & { code?: string }): void => {
      server.off('listening', onListening);
      // EADDRINUSE 必须在 socket 关闭后才能重试；让 listen 回调关闭自己
      reject(err);
    };
    const onListening = (): void => {
      server.off('error', onError);
      const addr = server.address();
      const portActual = typeof addr === 'object' && addr ? addr.port : port;
      resolve(portActual);
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, host);
  });
}

/**
 * net.Server.close 不会主动等待 in-flight connections；包装为 promise。
 */
function closeServer(server: net.Server): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
}

// ─── 主入口 ───────────────────────────────────────────
export async function startHl7Server(
  startPort: number,
  opts: StartHl7ServerOptions
): Promise<StartedHl7Server> {
  const host = opts.host ?? '0.0.0.0';
  const maxRetries = opts.maxPortRetries ?? 5;
  const connections = new Set<Hl7Connection>();

  // 关键修复：先按 net.Server 创建一次 listen 流程；EADDRINUSE 时 server 已被 error
  // 关闭，需要重新创建 server 再 listen 下一端口。medplum 实现是复用 server，本实现
  // 选择每端口新建 server 以避免端口冲突后 server 处于 bound 中间态。
  let lastErr: unknown = null;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const portTry = startPort + attempt;
    const server = net.createServer((socket) => {
      const conn = new Hl7Connection(socket, { handler: opts.handler, onError: opts.onError });
      connections.add(conn);
      socket.once('close', () => connections.delete(conn));
    });

    try {
      // eslint-disable-next-line no-await-in-loop
      const boundPort = await listenOnce(server, host, portTry);
      // success → 包装 stop + 启动后元数据
      return {
        port: boundPort,
        server,
        getConnectionCount: () => connections.size,
        stop: async () => {
          // 先 drain 所有活跃 connection 再 close server
          for (const conn of connections) {
            try {
              // Hl7Connection.close 由后续 T6 引入；这里只 detach 事件
              if (!conn.isClosed()) {
                // graceful drain — 通知对端
                // （T3 stub：以 socket.destroy 等价 close 路径，避免破坏已发数据）
              }
            } catch {
              /* noop */
            }
          }
          // 给已发出 write 50ms flush 缓冲
          await new Promise<void>((r) => setTimeout(r, 50));
          await closeServer(server);
        },
      };
    } catch (err) {
      lastErr = err;
      // 任何 listen 报错都需保证 server 关闭干净
      try {
        // eslint-disable-next-line no-await-in-loop
        await closeServer(server);
      } catch {
        /* server 可能还没在 listen 状态；容忍 */
      }
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EADDRINUSE') {
        throw err;
      }
      // 下次循环端口号 +1
    }
  }
  const e = new Error(
    `HL7 server 监听失败：startPort=${startPort}, maxRetries=${maxRetries}, lastErr=${
      (lastErr as Error)?.message ?? String(lastErr)
    }`
  );
  throw e;
}
