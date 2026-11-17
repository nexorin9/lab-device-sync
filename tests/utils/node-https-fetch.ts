/**
 * tests/utils/node-https-fetch.ts
 * 测试辅助 —— 把 fetch-style 请求转成 Node 内置 https.get / http.request 调用，
 * 让 nock v13（默认仅拦截 http/https 模块，不拦截 Node 26 undici fetch）能拦截。
 *
 * 使用：
 *   import { createNodeHttpsFetch } from '../utils/node-https-fetch';
 *   const fetchImpl = createNodeHttpsFetch();
 *   const client = new FhirSearchClient({ ..., fetchImpl });
 *
 * 关键：禁用 keep-alive —— Node 默认会保持长连接，跨测试复用 socket，
 * 导致 nock 拦截器之间的状态污染、不可预期的 4xx/超时行为。
 */

import * as http from 'node:http';
import * as https from 'node:https';
import { URL } from 'node:url';

interface FetchLikeResponse {
  status: number;
  text(): Promise<string>;
}

export type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }) => Promise<FetchLikeResponse>;

export function createNodeHttpsFetch(): FetchLike {
  return async (url: string, init?: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }) => {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;

    return new Promise<FetchLikeResponse>((resolve, reject) => {
      const headers: Record<string, string> = {};
      if (init?.headers) {
        for (const [k, v] of Object.entries(init.headers)) {
          headers[k] = String(v);
        }
      }
      // Connection: close —— 强制每请求新建 socket，避免 nock 多测试间状态污染
      headers['connection'] = 'close';

      const req = lib.request(
        {
          method: init?.method ?? 'GET',
          hostname: parsed.hostname,
          port: parsed.port || (isHttps ? 443 : 80),
          path: `${parsed.pathname}${parsed.search}`,
          headers,
          // 关键：不传 agent，让 nock 拦截默认 agent 的连接
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const body = Buffer.concat(chunks);
            resolve({
              status: res.statusCode ?? 0,
              text: async () => body.toString('utf-8'),
            });
          });
          res.on('error', reject);
        }
      );

      req.on('error', (err) => reject(err));

      if (init?.signal) {
        const onAbort = () => {
          req.destroy();
          // 用 DOMException + name='AbortError' 让上层 `instanceof DOMException / err.name === 'AbortError'` 能正确分支
          const err = new Error('The operation was aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (init.signal.aborted) onAbort();
        else init.signal.addEventListener('abort', onAbort);
      }

      req.end();
    });
  };
}
