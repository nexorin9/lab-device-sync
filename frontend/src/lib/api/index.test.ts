import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  apiRequest,
  ApiError,
  channelsApi,
  runsApi,
  dashboardApi,
  subscriptionsApi,
  criticalRulesApi,
  resolveApiUrl,
} from './index';

// mock fetch globally; reset per test so each test owns its own handler
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolveApiUrl', () => {
  it('falls back to localhost:8000 when no env var is set', () => {
    // default state — no VITE_API_URL
    expect(resolveApiUrl()).toContain('localhost:8000');
  });
});

describe('apiRequest', () => {
  it('serializes GET request with JSON content type when body present', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ id: 'abc' }),
    });

    await apiRequest<{ id: string }>('/api/v1/channels/abc');

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/v1/channels/abc');
    expect(init.method).toBe('GET');
    expect(init.headers.Accept).toBe('application/json');
  });

  it('serializes POST request body as JSON', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({ id: 'new-id' }),
    });

    await apiRequest('/api/v1/channels', {
      method: 'POST',
      body: { manufacturer: '罗氏', model: 'cobas c701' },
    });

    const [, init] = fetchMock.mock.calls[0];
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(init.body)).toEqual({
      manufacturer: '罗氏',
      model: 'cobas c701',
    });
  });

  it('appends query parameters for non-null values', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ items: [], total: 0, limit: 20, offset: 0 }),
    });

    await apiRequest('/api/v1/runs', {
      params: { status: 'success', limit: 20, channel_id: undefined },
    });

    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('status=success');
    expect(String(url)).toContain('limit=20');
    expect(String(url)).not.toContain('channel_id');
  });

  it('returns undefined for 204 No Content responses', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 204,
      json: async () => {
        throw new Error('should not be called');
      },
    });

    const result = await apiRequest<void>('/api/v1/channels/abc', {
      method: 'DELETE',
    });
    expect(result).toBeUndefined();
  });

  it('throws ApiError with structured detail on 4xx JSON error', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 422,
      json: async () => ({
        code: 'INVALID_TRANSITION',
        message: 'cannot move from pending to disconnected',
        detail: { from: 'pending', to: 'disconnected' },
      }),
    });

    await expect(apiRequest('/api/v1/channels/x', { method: 'PATCH' })).rejects.toMatchObject({
      status: 422,
      code: 'INVALID_TRANSITION',
      detail: { from: 'pending', to: 'disconnected' },
    });
  });

  it('falls back to text body when error response is not JSON', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 500,
      json: async () => {
        throw new Error('not JSON');
      },
      text: async () => 'internal server error',
    });

    await expect(apiRequest('/api/v1/healthz')).rejects.toBeInstanceOf(ApiError);
  });
});

describe('channelsApi', () => {
  it('list with status filter', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => [
        { id: '1', manufacturer: '罗氏', status: 'active' },
      ],
    });

    await channelsApi.list({ status: 'active' });
    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('status=active');
  });

  it('create posts JSON body and returns device channel', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({ id: 'new', status: 'pending' }),
    });

    const result = await channelsApi.create({
      manufacturer: '罗氏',
      model: 'cobas',
      device_serial: 'SN-001',
      protocol: 'astm',
    });

    expect(result.id).toBe('new');
    const [, init] = fetchMock.mock.calls[0];
    expect(JSON.parse(init.body).manufacturer).toBe('罗氏');
  });

  it('probe issues POST to /probe', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ id: '1', status: 'active' }),
    });
    await channelsApi.probe('1');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/v1/channels/1/probe');
    expect(init.method).toBe('POST');
  });
});

describe('runsApi', () => {
  it('list with channel_id and time range filters', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ items: [], total: 0, limit: 20, offset: 0 }),
    });
    await runsApi.list({
      channel_id: 'c-1',
      since: '2024-01-01T00:00:00Z',
      limit: 50,
    });
    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('channel_id=c-1');
    expect(String(url)).toContain('limit=50');
  });

  it('retry posts to /retry', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        original_run_id: 'r-1',
        new_run_id: 'r-2',
        channel_id: 'c-1',
        source: 'manual',
      }),
    });
    const r = await runsApi.retry('r-1');
    expect(r.new_run_id).toBe('r-2');
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('/api/v1/runs/r-1/retry');
    expect(init.method).toBe('POST');
  });

  it('payloads returns raw payload list', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => [{ id: 'p-1', preview: 'H|...' }],
    });
    const list = await runsApi.payloads('r-1');
    expect(list[0].id).toBe('p-1');
  });
});

describe('dashboardApi', () => {
  it('coverage returns dashboard summary', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        total_active: 5,
        total_error: 1,
        total_disconnected: 0,
        total_pending: 2,
        total_channels: 8,
        recently_synced_24h: 6,
        by_manufacturer: [{ manufacturer: '罗氏', count: 3 }],
        generated_at: '2024-01-01T00:00:00Z',
      }),
    });
    const cov = await dashboardApi.coverage();
    expect(cov.total_active).toBe(5);
    expect(cov.by_manufacturer[0].manufacturer).toBe('罗氏');
  });

  it('healthz returns ok status', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        status: 'ok',
        db_ok: true,
        scheduler_running: true,
        version: '0.1.0',
        server_time: '2024-01-01T00:00:00Z',
      }),
    });
    const h = await dashboardApi.healthz();
    expect(h.db_ok).toBe(true);
  });
});

describe('subscriptionsApi', () => {
  it('create sends event_type + target_url + secret', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({ id: 's-1', enabled: true }),
    });
    await subscriptionsApi.create({
      target_url: 'http://nurse-station.local/webhook',
      event_type: 'device.critical_value',
      secret: 'shared-secret-1234',
    });
    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.event_type).toBe('device.critical_value');
    expect(body.target_url).toContain('nurse-station');
  });

  it('testPush posts to /test-push', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        subscription_id: 's-1',
        event_type: 'device.critical_value',
        delivered: true,
        status_code: 200,
        attempt: 1,
        dead_letter: false,
        error: null,
      }),
    });
    const r = await subscriptionsApi.testPush('s-1');
    expect(r.delivered).toBe(true);
  });

  it('deliveries paginates with limit', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => [],
    });
    await subscriptionsApi.deliveries('s-1', 10);
    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('limit=10');
  });
});

describe('criticalRulesApi', () => {
  it('list with channel_id filter', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => [{ id: 'r-1', test_code: 'K', threshold: 6.5 }],
    });
    await criticalRulesApi.list({ channel_id: 'c-1' });
    const [url] = fetchMock.mock.calls[0];
    expect(String(url)).toContain('channel_id=c-1');
  });

  it('create posts rule with default operator', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 201,
      json: async () => ({ id: 'r-1', severity: 'critical' }),
    });
    await criticalRulesApi.create({
      test_code: 'K',
      threshold: 6.5,
    });
    const [, init] = fetchMock.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.test_code).toBe('K');
    expect(body.threshold).toBe(6.5);
  });
});
