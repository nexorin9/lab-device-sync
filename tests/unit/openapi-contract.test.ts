/**
 * tests/unit/openapi-contract.test.ts
 * T2 验收：HTTP API 路由契约 + OpenAPI JSON 完整性 + bearer auth 占位 + 错误响应。
 *
 * 覆盖维度（来自 task.json #2 proof）：
 *   - supertest 启动 app，5 个路由全部能响应
 *   - /openapi.json 返回 200 且 paths 完整覆盖 5 个端点
 *   - JSON 错误响应格式正确（ErrorResponse schema）
 *   - 不存在的路径返回 404 ErrorResponse
 *   - bearer auth 占位逻辑（dev 态放行）
 */

import { describe, it, expect } from 'vitest';
import request from 'supertest';
import path from 'node:path';
import { buildApp } from '../../src/http/server';
import { parseConfig, _resetConfigCache, type AppConfig } from '../../src/config';

// ─── 测试用 config（注入 process.env 子集，避免依赖 .env.test 的解析）──
function makeTestConfig(token?: string): AppConfig {
  const env: NodeJS.ProcessEnv = {
    INBOUND_HL7_PORT: '2599',
    HTTP_API_PORT: '8099',
    REGIONAL_FHIR_BASE_URL: 'https://cdr.test.local/fhir',
    REGIONAL_FHIR_TOKEN: 'test-region-token',
    FHIR_ALLOWED_ORIGINS: 'https://cdr.test.local',
    MPI_FHIR_BASE_URL: 'https://mpi.test.local/fhir',
    MPI_FHIR_TOKEN: 'test-mpi-token',
    DLQ_DB_PATH: ':memory:',
    DLQ_RAW_HL7_DIR: './tests/fixtures/raw',
    SERVICE_VERSION: '0.1.0-test',
    LOG_LEVEL: 'silent',
  };
  if (token) env.HTTP_API_TOKEN = token;
  return parseConfig(env);
}

const openApiPath = path.resolve(__dirname, '../../openapi.yaml');

describe('HTTP API 契约 — T2', () => {
  // ─── /healthz ─────────────────────────────────────────
  describe('GET /healthz', () => {
    it('200 — 返回 status:ok + version + counters 快照', async () => {
      _resetConfigCache();
      const cfg = makeTestConfig();
      const { app } = buildApp({ cfg, openApiPath });
      const res = await request(app).get('/healthz');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        status: 'ok',
        version: '0.1.0-test',
        counters: { received: 0, written: 0, dlq: 0 },
      });
      expect(typeof res.body.uptime_sec).toBe('number');
      expect(typeof res.body.started_at).toBe('string');
    });
  });

  // ─── /stats ───────────────────────────────────────────
  describe('GET /stats', () => {
    it('200 — 返回 window_sec + counters + latency_ms 分位', async () => {
      _resetConfigCache();
      const cfg = makeTestConfig();
      const { app } = buildApp({ cfg, openApiPath });
      const res = await request(app).get('/stats');
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        window_sec: expect.any(Number),
        counters: expect.any(Object),
        latency_ms: { p50: expect.any(Number), p95: expect.any(Number), max: expect.any(Number) },
        generated_at: expect.any(String),
      });
    });
  });

  // ─── /dlq ─────────────────────────────────────────────
  describe('GET /dlq', () => {
    it('200 — 返回空数组（DLQ store T2 stub）', async () => {
      _resetConfigCache();
      const cfg = makeTestConfig();
      const { app } = buildApp({ cfg, openApiPath });
      const res = await request(app).get('/dlq');
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length).toBe(0);
    });

    it('400 — from 非 ISO8601 返回 BAD_REQUEST', async () => {
      _resetConfigCache();
      const cfg = makeTestConfig();
      const { app } = buildApp({ cfg, openApiPath });
      const res = await request(app).get('/dlq').query({ from: 'not-a-date' });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ error: 'BAD_REQUEST' });
    });

    it('200 — 合法 from/to 不报错', async () => {
      _resetConfigCache();
      const cfg = makeTestConfig();
      const { app } = buildApp({ cfg, openApiPath });
      const res = await request(app)
        .get('/dlq')
        .query({ from: '2026-01-01T00:00:00Z', to: '2026-12-31T23:59:59Z', limit: '50' });
      expect(res.status).toBe(200);
    });
  });

  // ─── /dlq/{accession}/replay ──────────────────────────
  describe('POST /dlq/:accession/replay', () => {
    it('404 — stub 返回 NOT_FOUND ErrorResponse', async () => {
      _resetConfigCache();
      const cfg = makeTestConfig();
      const { app } = buildApp({ cfg, openApiPath });
      const res = await request(app).post('/dlq/A00000099/replay');
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: 'NOT_FOUND' });
    });
  });

  // ─── /openapi.json ────────────────────────────────────
  describe('GET /openapi.json', () => {
    it('200 — 解析 yaml 返回 OpenAPI 3.0.3 JSON', async () => {
      _resetConfigCache();
      const cfg = makeTestConfig();
      const { app } = buildApp({ cfg, openApiPath });
      const res = await request(app).get('/openapi.json');
      expect(res.status).toBe(200);
      expect(res.body.openapi).toBe('3.0.3');
      expect(res.body.info).toMatchObject({
        title: 'lab-device-sync HTTP API',
        version: '0.1.0',
      });
    });

    it('paths 完整覆盖 5 个端点', async () => {
      _resetConfigCache();
      const cfg = makeTestConfig();
      const { app } = buildApp({ cfg, openApiPath });
      const res = await request(app).get('/openapi.json');
      expect(res.status).toBe(200);
      const paths = Object.keys(res.body.paths || {}).sort();
      expect(paths).toEqual(
        [
          '/dlq',
          '/dlq/{accession}/replay',
          '/healthz',
          '/openapi.json',
          '/stats',
        ].sort()
      );
    });

    it('components.schemas 包含 Health/Stats/DlqEntry/ReplayResponse/ErrorResponse', async () => {
      _resetConfigCache();
      const cfg = makeTestConfig();
      const { app } = buildApp({ cfg, openApiPath });
      const res = await request(app).get('/openapi.json');
      const schemas = Object.keys(res.body.components?.schemas || {});
      for (const name of ['HealthResponse', 'StatsResponse', 'DlqEntry', 'ReplayResponse', 'ErrorResponse']) {
        expect(schemas).toContain(name);
      }
    });
  });

  // ─── 404 ──────────────────────────────────────────────
  describe('未知路径', () => {
    it('404 — 返回 ErrorResponse', async () => {
      _resetConfigCache();
      const cfg = makeTestConfig();
      const { app } = buildApp({ cfg, openApiPath });
      const res = await request(app).get('/does-not-exist');
      expect(res.status).toBe(404);
      expect(res.body).toMatchObject({ error: 'NOT_FOUND' });
      expect(typeof res.body.message).toBe('string');
    });
  });

  // ─── bearer auth（当 HTTP_API_TOKEN 配置时） ────────
  describe('bearer auth 占位', () => {
    it('未配置 HTTP_API_TOKEN 时 /healthz 放行（dev 态）', async () => {
      _resetConfigCache();
      const cfgNoAuth = makeTestConfig(); // 不传 token
      const { app: appNoAuth } = buildApp({ cfg: cfgNoAuth, openApiPath });
      const res = await request(appNoAuth).get('/healthz');
      expect(res.status).toBe(200);
    });

    it('配置 HTTP_API_TOKEN 后无 Bearer → 401', async () => {
      _resetConfigCache();
      const cfgWithAuth = makeTestConfig('test-strong-token');
      const { app: appWithAuth } = buildApp({ cfg: cfgWithAuth, openApiPath });
      const res = await request(appWithAuth).get('/healthz');
      expect(res.status).toBe(401);
      expect(res.body).toMatchObject({ error: 'UNAUTHORIZED' });
    });

    it('配置 HTTP_API_TOKEN 后 Bearer 错误 → 401', async () => {
      _resetConfigCache();
      const cfgWithAuth = makeTestConfig('test-strong-token');
      const { app: appWithAuth } = buildApp({ cfg: cfgWithAuth, openApiPath });
      const res = await request(appWithAuth)
        .get('/healthz')
        .set('Authorization', 'Bearer wrong-token');
      expect(res.status).toBe(401);
    });

    it('配置 HTTP_API_TOKEN 后 Bearer 正确 → 200', async () => {
      _resetConfigCache();
      const cfgWithAuth = makeTestConfig('test-strong-token');
      const { app: appWithAuth } = buildApp({ cfg: cfgWithAuth, openApiPath });
      const res = await request(appWithAuth)
        .get('/healthz')
        .set('Authorization', 'Bearer test-strong-token');
      expect(res.status).toBe(200);
    });
  });
});
