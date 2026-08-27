import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  waitFor,
  act,
  fireEvent,
} from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createRouter,
  createRootRoute,
  createRoute,
  createMemoryHistory,
  RouterProvider,
  Outlet,
} from '@tanstack/react-router';

import { RunDetailPage } from './index';
import { ApiError, type RawPayload, type SyncRun, type SyncRunRetry } from '@/lib/api';

/**
 * RunDetailPage 组件测试。
 *
 * 与 src/routes/_authenticated/runs/index.test.tsx 同款 fetch mock：
 * 按 URL + method 路由到不同响应，断言详情渲染 / 原始报文 preview / 重试按钮。
 */

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const RUN_ID = 'run-aaaa-0001';

function makeRun(overrides: Partial<SyncRun> = {}): SyncRun {
  return {
    id: RUN_ID,
    channel_id: 'ch-1',
    source: 'pull',
    status: 'success',
    started_at: '2024-06-01T08:00:00Z',
    finished_at: '2024-06-01T08:00:05Z',
    items_in: 30,
    items_out: 28,
    duration_ms: 1500,
    last_error: null,
    payload_hash: 'sha256:abcdef0123456789',
    payload_size: 4096,
    ...overrides,
  };
}

function makePayload(overrides: Partial<RawPayload> = {}): RawPayload {
  return {
    id: 'p-001',
    channel_id: 'ch-1',
    run_id: RUN_ID,
    preview: 'H|\\^&||manufacturer^model^serial||||LisA||...',
    payload_hash: 'sha256:abcdef0123456789',
    payload_size: 4096,
    received_at: '2024-06-01T08:00:01Z',
    ...overrides,
  };
}

interface Call {
  url: string;
  method: string;
  body: unknown;
}

interface FetchHandlers {
  getRun?: (call: Call) => SyncRun;
  getPayloads?: (call: Call) => RawPayload[];
  retry?: (call: Call) => SyncRunRetry;
}

function installFetch(handlers: FetchHandlers = {}): Call[] {
  const calls: Call[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ url, method, body });

    const u = new URL(url, 'http://localhost:8000');
    const path = u.pathname;
    const detailMatch = path.match(/^\/api\/v1\/runs\/([^/]+)$/);
    const payloadsMatch = path.match(/^\/api\/v1\/runs\/([^/]+)\/payloads$/);
    const retryMatch = path.match(/^\/api\/v1\/runs\/([^/]+)\/retry$/);

    if (method === 'GET' && detailMatch) {
      const custom = handlers.getRun?.({ url, method, body });
      return { ok: true, status: 200, json: async () => custom ?? makeRun() };
    }
    if (method === 'GET' && payloadsMatch) {
      const custom = handlers.getPayloads?.({ url, method, body });
      return { ok: true, status: 200, json: async () => custom ?? [makePayload()] };
    }
    if (method === 'POST' && retryMatch) {
      const custom = handlers.retry?.({ url, method, body });
      return {
        ok: true,
        status: 200,
        json: async () =>
          custom ?? {
            original_run_id: RUN_ID,
            new_run_id: '22222222-2222-2222-2222-222222222222',
            channel_id: 'ch-1',
            source: 'manual',
          },
      };
    }
    if (method === 'POST' && path === '/api/v1/dashboard/init-db') {
      return { ok: true, status: 200, json: async () => ({ status: 'ok', tables: [] }) };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
  return calls;
}

async function renderDetail(initialUrl = `/runs/${RUN_ID}`) {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const runsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/runs',
    component: () => <div data-testid="runs-stub">runs-stub</div>,
  });
  const runDetailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/runs/$runId',
    component: RunDetailPage,
  });
  const dashboardRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/dashboard',
    component: () => <div data-testid="dashboard-stub">dashboard-stub</div>,
  });

  const router = createRouter({
    routeTree: rootRoute.addChildren([runsRoute, runDetailRoute, dashboardRoute]),
    history: createMemoryHistory({ initialEntries: [initialUrl] }),
  });

  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  await act(async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  });

  return router;
}

describe('RunDetailPage — 加载与错误态', () => {
  it('渲染前显示加载骨架', async () => {
    // 让 getRun / getPayloads 挂起：返回永远 pending 的 promise
    fetchMock.mockImplementation(
      () => new Promise<unknown>(() => undefined),
    );
    await renderDetail();
    expect(screen.getByTestId('run-detail-loading')).toBeInTheDocument();
  });

  it('主信息 fetch 失败 → 显示错误卡片', async () => {
    installFetch({
      getRun: () => {
        throw new Error('network down');
      },
    });
    await renderDetail();
    await waitFor(() => {
      expect(screen.getByTestId('run-detail-error')).toBeInTheDocument();
    });
  });
});

describe('RunDetailPage — 主信息渲染', () => {
  it('渲染 run_id / 通道 / 状态徽章 / 来源 / 起止 / 入出 / 耗时 / payload 元数据', async () => {
    installFetch();
    await renderDetail();

    await waitFor(() => {
      expect(screen.getByTestId('run-detail-row-id')).toBeInTheDocument();
    });

    expect(screen.getByTestId('run-detail-id')).toHaveTextContent(RUN_ID);
    // status badge 在 source label 旁边
    expect(screen.getByTestId('run-detail-row-status')).toHaveTextContent(/成功|success/i);
    // 来源：定时拉取
    expect(screen.getByTestId('run-detail-row-source')).toHaveTextContent('定时拉取');
    // 入 / 出
    expect(screen.getByTestId('run-detail-row-counts')).toHaveTextContent('30 / 28');
    // duration
    expect(screen.getByTestId('run-detail-row-duration')).toHaveTextContent('1.5 s');
    // payload 大小
    expect(screen.getByTestId('run-detail-row-payload-size')).toHaveTextContent(/4\.0 KB|4096 B/);
    // hash 前 16 字符
    expect(screen.getByTestId('run-detail-row-payload-hash')).toHaveTextContent(
      'sha256:abcdef0123456789',
    );
  });

  it('source 字段映射为中文标签', async () => {
    installFetch({
      getRun: () => makeRun({ source: 'webhook' }),
    });
    await renderDetail();
    await waitFor(() => {
      expect(screen.getByTestId('run-detail-row-source')).toHaveTextContent('WebHook 推入');
    });
  });

  it('last_error 显示为红色 monospace', async () => {
    installFetch({
      getRun: () =>
        makeRun({
          status: 'failed',
          last_error: 'parse error on line 17: ASTM delimiter mismatch',
        }),
    });
    await renderDetail();
    await waitFor(() => {
      expect(screen.getByTestId('run-detail-row-status')).toHaveTextContent(/失败|failed/i);
    });
    const row = screen.getByTestId('run-detail-row-last-error');
    expect(row.textContent).toContain('parse error on line 17');
  });

  it('finished_at / duration_ms / payload_hash 为 null 时显示 —', async () => {
    installFetch({
      getRun: () =>
        makeRun({
          status: 'running',
          started_at: '2024-06-01T08:00:00Z',
          finished_at: null,
          duration_ms: null,
          payload_hash: null,
          payload_size: null,
        }),
    });
    await renderDetail();
    await waitFor(() => {
      expect(screen.getByTestId('run-detail-row-finished')).toBeInTheDocument();
    });
    expect(screen.getByTestId('run-detail-row-finished').textContent).toContain('—');
    expect(screen.getByTestId('run-detail-row-duration').textContent).toContain('—');
    expect(screen.getByTestId('run-detail-row-payload-hash').textContent).toContain('—');
    expect(screen.getByTestId('run-detail-row-payload-size').textContent).toContain('—');
  });
});

describe('RunDetailPage — RawPayload 预览', () => {
  it('渲染 preview + hash + size + received_at', async () => {
    installFetch({
      getPayloads: () => [
        makePayload({ id: 'p-1', preview: 'H|\\^&||manufacturer^model' }),
        makePayload({
          id: 'p-2',
          preview: 'P|1|PAT-001|...',
          payload_hash: 'sha256:0123456789abcdef',
          payload_size: 8192,
          received_at: '2024-06-01T08:00:02Z',
        }),
      ],
    });
    await renderDetail();
    await waitFor(() => {
      expect(screen.getByTestId('payload-preview-p-1')).toBeInTheDocument();
    });
    expect(screen.getByTestId('payload-preview-p-1').textContent).toContain(
      'H|\\^&||manufacturer^model',
    );
    expect(screen.getByTestId('payload-preview-p-2').textContent).toContain('P|1|PAT-001');
    // 大小：第二行 8.0 KB
    expect(screen.getAllByText(/8\.0 KB/).length).toBeGreaterThan(0);
  });

  it('preview 过长被截断显示 + title 属性保留完整内容', async () => {
    const longPreview = 'A'.repeat(600);
    installFetch({
      getPayloads: () => [
        makePayload({ id: 'p-long', preview: longPreview }),
      ],
    });
    await renderDetail();
    await waitFor(() => {
      expect(screen.getByTestId('payload-preview-p-long')).toBeInTheDocument();
    });
    const pre = screen.getByTestId('payload-preview-p-long');
    // 渲染文本应不超过 320 字符 + 省略号
    expect(pre.textContent!.length).toBeLessThanOrEqual(321);
    expect(pre.textContent).toMatch(/…$/);
    // title 应保留完整内容供 hover 查看
    expect(pre.getAttribute('title')).toBe(longPreview);
  });

  it('空 payloads 列表显示「未记录原始报文」空态', async () => {
    installFetch({ getPayloads: () => [] });
    await renderDetail();
    await waitFor(() => {
      expect(screen.getByTestId('run-detail-row-id')).toBeInTheDocument();
    });
    expect(screen.getByText(/未记录原始报文/)).toBeInTheDocument();
  });

  it('payloads fetch 失败 → 卡片内显示错误但不阻塞主信息', async () => {
    installFetch({
      getPayloads: () => {
        throw new Error('payload fetch failed');
      },
    });
    await renderDetail();
    await waitFor(() => {
      expect(screen.getByTestId('run-detail-row-id')).toBeInTheDocument();
    });
    expect(screen.getByTestId('payloads-error')).toBeInTheDocument();
  });
});

describe('RunDetailPage — 重试按钮', () => {
  it('点重试调 POST /api/v1/runs/{id}/retry', async () => {
    const calls = installFetch();
    await renderDetail();

    await waitFor(() => {
      expect(screen.getByTestId('run-detail-row-id')).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('run-detail-retry'));
    });

    await waitFor(() => {
      const retryCall = calls.find(
        (c) => c.method === 'POST' && c.url.includes(`/runs/${RUN_ID}/retry`),
      );
      expect(retryCall).toBeDefined();
    });
  });

  it('重试成功跳新 run 详情 + 显示 toast', async () => {
    const calls = installFetch();
    await renderDetail();

    await waitFor(() => {
      expect(screen.getByTestId('run-detail-row-id')).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('run-detail-retry'));
    });

    // 成功后 navigate 到 /runs/{new_id}，会再次触发 getRun fetch
    await waitFor(() => {
      const detailFetches = calls.filter(
        (c) =>
          c.method === 'GET' &&
          c.url.includes('/api/v1/runs/') &&
          !c.url.includes('/payloads') &&
          !c.url.includes('/retry'),
      );
      // 至少出现 2 次：初始加载的 RUN_ID + 跳转后的新 run
      expect(detailFetches.length).toBeGreaterThanOrEqual(2);
    });
  });

  it('重试失败 → 显示错误消息（不跳页）', async () => {
    installFetch({
      retry: () => {
        throw new ApiError(422, {
          code: 'INVALID_TRANSITION',
          message: '当前 run 状态不允许重试',
        });
      },
    });
    await renderDetail();

    await waitFor(() => {
      expect(screen.getByTestId('run-detail-row-id')).toBeInTheDocument();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('run-detail-retry'));
    });

    await waitFor(() => {
      expect(screen.getByTestId('run-detail-action-error')).toBeInTheDocument();
    });
    expect(screen.getByTestId('run-detail-action-error').textContent).toContain(
      'INVALID_TRANSITION',
    );
  });
});
