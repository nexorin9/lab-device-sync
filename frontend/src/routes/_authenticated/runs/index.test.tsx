import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  waitFor,
  act,
  fireEvent,
  within,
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

import { RunsPage } from './index';
import type { SyncRun, PaginatedResponse, SyncRunRetry } from '@/lib/api';

/**
 * RunsPage 组件测试。
 *
 * 与 channels / dashboard 测试同款 fetch mock，按 URL + method 路由到不同响应，
 * 断言列表渲染、状态 / 来源 / 通道 / 时间过滤、「重试」按钮确实打到
 * POST /api/v1/runs/{id}/retry，并在成功后回显中文提示。
 */

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeRun(overrides: Partial<SyncRun> = {}): SyncRun {
  return {
    id: overrides.id ?? '11111111-1111-1111-1111-111111111111',
    channel_id: 'ch-1',
    source: 'pull',
    status: 'success',
    started_at: '2024-06-01T08:00:00Z',
    finished_at: '2024-06-01T08:00:05Z',
    items_in: 30,
    items_out: 30,
    duration_ms: 1500,
    last_error: null,
    payload_hash: 'sha256:abc',
    payload_size: 4096,
    ...overrides,
  };
}

interface Call {
  url: string;
  method: string;
  body: unknown;
}

function paginate(runs: SyncRun[], total?: number): PaginatedResponse<SyncRun> {
  return {
    items: runs,
    total: total ?? runs.length,
    limit: 20,
    offset: 0,
  };
}

interface FetchHandlers {
  list?: (call: Call) => PaginatedResponse<SyncRun>;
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

    if (method === 'GET' && path === '/api/v1/runs') {
      const custom = handlers.list?.({ url, method, body });
      return { ok: true, status: 200, json: async () => custom ?? paginate([]) };
    }
    if (method === 'POST' && /\/api\/v1\/runs\/[^/]+\/retry$/.test(path)) {
      const custom = handlers.retry?.({ url, method, body });
      const newId = '22222222-2222-2222-2222-222222222222';
      return {
        ok: true,
        status: 200,
        json: async () =>
          custom ?? {
            original_run_id: path.split('/')[4],
            new_run_id: newId,
            channel_id: 'ch-1',
            source: 'manual',
          },
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  });
  return calls;
}

async function renderRuns(initialUrl = '/runs') {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const runsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/runs',
    component: RunsPage,
  });
  const runDetailRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/runs/$runId',
    component: () => <div data-testid="run-detail-stub">run-detail-stub</div>,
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
}

const sampleRuns: SyncRun[] = [
  makeRun({
    id: 'run-aaaa-0001',
    channel_id: 'ch-1',
    status: 'success',
    source: 'pull',
    items_in: 30,
    items_out: 30,
    duration_ms: 1500,
  }),
  makeRun({
    id: 'run-bbbb-0002',
    channel_id: 'ch-2',
    status: 'failed',
    source: 'webhook',
    items_in: 12,
    items_out: 8,
    duration_ms: 4200,
    last_error: 'parse error on line 17: ASTM delimiter mismatch',
  }),
  makeRun({
    id: 'run-cccc-0003',
    channel_id: 'ch-3',
    status: 'running',
    source: 'pull',
    items_in: 0,
    items_out: 0,
    duration_ms: null,
    finished_at: null,
  }),
  makeRun({
    id: 'run-dddd-0004',
    channel_id: 'ch-1',
    status: 'queued',
    source: 'manual',
    items_in: 0,
    items_out: 0,
    duration_ms: null,
    started_at: '2024-06-01T08:00:00Z',
    finished_at: null,
  }),
];

describe('RunsPage — 列表渲染', () => {
  it('渲染 run 行：id / channel / 状态徽章 / 来源 / 时间 / 入出 / 耗时 / 错误', async () => {
    installFetch({ list: () => paginate(sampleRuns, sampleRuns.length) });
    await renderRuns();

    await waitFor(() => {
      expect(screen.getByTestId('run-id-run-aaaa-0001')).toBeInTheDocument();
    });

    // 4 个 run 行都有
    expect(screen.getByTestId('run-id-run-bbbb-0002')).toBeInTheDocument();
    expect(screen.getByTestId('run-id-run-cccc-0003')).toBeInTheDocument();
    expect(screen.getByTestId('run-id-run-dddd-0004')).toBeInTheDocument();

    // 状态徽章
    const badges = screen.getAllByTestId('status-badge');
    const statuses = badges.map((b) => b.getAttribute('data-status'));
    expect(statuses).toEqual(
      expect.arrayContaining(['success', 'failed', 'running', 'queued']),
    );

    // 错误列：failed 那条展示出来
    expect(
      screen.getByText(/parse error on line 17/),
    ).toBeInTheDocument();

    // 计数行：共 4 条
    expect(screen.getByTestId('runs-total').textContent).toBe('4');
  });

  it('空数据集展示占位文案', async () => {
    installFetch({ list: () => paginate([], 0) });
    await renderRuns();

    await waitFor(() => {
      expect(screen.getByText(/暂无 run 流水/)).toBeInTheDocument();
    });
    expect(screen.getByTestId('runs-total').textContent).toBe('0');
  });

  it('显示加载态', async () => {
    fetchMock.mockImplementation(() => new Promise<unknown>(() => {}));
    await renderRuns();
    expect(screen.getByTestId('runs-loading')).toBeInTheDocument();
  });

  it('列表请求失败时展示错误块', async () => {
    fetchMock.mockRejectedValue(new Error('connection refused'));
    await renderRuns();

    await waitFor(() => {
      expect(screen.getByTestId('runs-error')).toBeInTheDocument();
    });
    expect(screen.getByText(/connection refused/)).toBeInTheDocument();
  });
});

describe('RunsPage — 过滤', () => {
  it('按状态过滤时把 status 作为 query 参数打给后端', async () => {
    const calls = installFetch({
      list: () => paginate(sampleRuns, sampleRuns.length),
    });
    await renderRuns();
    await waitFor(() => screen.getByTestId('run-id-run-aaaa-0001'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('runs-filter-status-failed'));
    });

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'GET' &&
            c.url.includes('/api/v1/runs') &&
            c.url.includes('status=failed'),
        ),
      ).toBe(true);
    });
  });

  it('按来源过滤时把 source 作为 query 参数打给后端', async () => {
    const calls = installFetch({
      list: () => paginate(sampleRuns, sampleRuns.length),
    });
    await renderRuns();
    await waitFor(() => screen.getByTestId('run-id-run-aaaa-0001'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('runs-filter-source-manual'));
    });

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'GET' &&
            c.url.includes('/api/v1/runs') &&
            c.url.includes('source=manual'),
        ),
      ).toBe(true);
    });
  });

  it('按通道 ID 过滤时把 channel_id 作为 query 参数打给后端', async () => {
    const calls = installFetch({
      list: () => paginate(sampleRuns, sampleRuns.length),
    });
    await renderRuns();
    await waitFor(() => screen.getByTestId('run-id-run-aaaa-0001'));

    await act(async () => {
      fireEvent.change(screen.getByTestId('filter-channel-id'), {
        target: { value: 'ch-2' },
      });
    });

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'GET' &&
            c.url.includes('/api/v1/runs') &&
            c.url.includes('channel_id=ch-2'),
        ),
      ).toBe(true);
    });
  });

  it('选择时间范围时把 since/until 转为 ISO8601 打给后端', async () => {
    const calls = installFetch({
      list: () => paginate(sampleRuns, sampleRuns.length),
    });
    await renderRuns();
    await waitFor(() => screen.getByTestId('run-id-run-aaaa-0001'));

    await act(async () => {
      fireEvent.change(screen.getByTestId('filter-since'), {
        target: { value: '2024-06-01T00:00' },
      });
      fireEvent.change(screen.getByTestId('filter-until'), {
        target: { value: '2024-06-01T23:59' },
      });
    });

    await waitFor(() => {
      const sinceCalls = calls.filter(
        (c) => c.method === 'GET' && c.url.includes('since='),
      );
      expect(sinceCalls.length).toBeGreaterThan(0);
    });
    const lastSinceCall = calls.filter(
      (c) => c.method === 'GET' && c.url.includes('since='),
    ).pop()!;
    // URL 会被 fetch 序列化时把 : 编码为 %3A，所以解码后再断言
    // toISOString() 输出 UTC，datetime-local 输入按本地时区解释，所以日期可能跨日（CI 在 UTC+8 时 00:00 → 16:00 UTC 上一天）
    const decoded = decodeURIComponent(lastSinceCall.url);
    expect(decoded).toMatch(/since=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
    expect(decoded).toMatch(/until=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  });

  it('清空筛选按钮把所有过滤器还原为 all', async () => {
    const calls = installFetch({
      list: () => paginate(sampleRuns, sampleRuns.length),
    });
    await renderRuns();
    await waitFor(() => screen.getByTestId('run-id-run-aaaa-0001'));

    // 先应用一组过滤
    await act(async () => {
      fireEvent.click(screen.getByTestId('runs-filter-status-failed'));
      fireEvent.change(screen.getByTestId('filter-channel-id'), {
        target: { value: 'ch-9' },
      });
    });
    await waitFor(() => {
      expect(screen.getByTestId('runs-filter-reset')).not.toBeDisabled();
    });

    await act(async () => {
      fireEvent.click(screen.getByTestId('runs-filter-reset'));
    });

    // 重置后通道 ID 输入框为空
    expect(
      (screen.getByTestId('filter-channel-id') as HTMLInputElement).value,
    ).toBe('');
    // 重置按钮回到 disabled
    expect(screen.getByTestId('runs-filter-reset')).toBeDisabled();

    // 之后请求 URL 不应再带 status=failed / channel_id=
    await waitFor(() => {
      const recent = calls.filter((c) => c.method === 'GET').slice(-1)[0];
      expect(recent.url).not.toContain('status=failed');
      expect(recent.url).not.toContain('channel_id=');
    });
  });
});

describe('RunsPage — 分页', () => {
  it('每页 20 条且只有一页时不显示分页控件', async () => {
    const few = Array.from({ length: 4 }, (_, i) =>
      makeRun({ id: `run-page-${i}` }),
    );
    installFetch({ list: () => paginate(few, few.length) });
    await renderRuns();

    await waitFor(() => screen.getByTestId('run-id-run-page-0'));
    expect(screen.queryByTestId('runs-page-indicator')).not.toBeInTheDocument();
  });

  it('超过一页时显示分页控件并能切页', async () => {
    const total = 25;
    // 第一次返回前 20 条，第二次（offset=20）返回剩余 5 条
    let calls = 0;
    const callsList: Call[] = [];
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      callsList.push({ url, method, body: undefined });
      if (method !== 'GET') return { ok: true, status: 200, json: async () => ({}) };
      const u = new URL(url, 'http://localhost:8000');
      const offset = Number(u.searchParams.get('offset') ?? '0');
      const items =
        offset === 0
          ? Array.from({ length: 20 }, (_, i) =>
              makeRun({ id: `run-page-${i.toString().padStart(2, '0')}` }),
            )
          : Array.from({ length: 5 }, (_, i) =>
              makeRun({ id: `run-page-next-${i}` }),
            );
      calls += 1;
      return {
        ok: true,
        status: 200,
        json: async () => ({ items, total, limit: 20, offset }),
      };
    });
    await renderRuns();
    await waitFor(() => screen.getByTestId('run-id-run-page-00'));

    expect(screen.getByTestId('runs-page-indicator').textContent).toContain(
      '第 1 / 2 页',
    );

    await act(async () => {
      fireEvent.click(screen.getByTestId('runs-next-page'));
    });

    await waitFor(() => {
      expect(callsList.some((c) => c.url.includes('offset=20'))).toBe(true);
    });
    await waitFor(() => screen.getByTestId('run-id-run-page-next-0'));
    expect(screen.getByTestId('runs-page-indicator').textContent).toContain(
      '第 2 / 2 页',
    );
  });
});

describe('RunsPage — 行交互 + 重试', () => {
  it('点行导航到 /runs/{runId}', async () => {
    installFetch({ list: () => paginate(sampleRuns, sampleRuns.length) });
    await renderRuns();
    await waitFor(() => screen.getByTestId('run-id-run-aaaa-0001'));

    const row = screen.getByTestId('run-id-run-aaaa-0001').closest('tr');
    expect(row).not.toBeNull();
    await act(async () => {
      fireEvent.click(row!);
    });

    await waitFor(() => {
      expect(screen.getByTestId('run-detail-stub')).toBeInTheDocument();
    });
  });

  it('「重试」按钮 POST /api/v1/runs/{id}/retry 并刷新列表', async () => {
    const calls = installFetch({
      list: () => paginate(sampleRuns, sampleRuns.length),
      retry: ({ url }) => ({
        original_run_id: url.split('/')[4],
        new_run_id: 'new-run-zzzz-9999',
        channel_id: 'ch-2',
        source: 'manual',
      }),
    });
    await renderRuns();
    await waitFor(() => screen.getByTestId('run-id-run-bbbb-0002'));

    const retryBtn = within(
      screen.getByTestId('run-id-run-bbbb-0002').closest('tr')!,
    ).getByTestId('retry-run-bbbb-0002');

    await act(async () => {
      fireEvent.click(retryBtn);
    });

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'POST' &&
            c.url.endsWith('/api/v1/runs/run-bbbb-0002/retry'),
        ),
      ).toBe(true);
    });

    // 成功回显：原文 + 新 run id 前 8 字符
    await waitFor(() => {
      expect(screen.getByTestId('runs-action-note').textContent).toContain(
        'new-run',
      );
    });

    // 列表应当被 invalidate（重新发了一次 GET /runs）
    await waitFor(() => {
      expect(
        calls.filter((c) => c.method === 'GET' && c.url.includes('/api/v1/runs'))
          .length,
      ).toBeGreaterThanOrEqual(2);
    });
  });

  it('重试按钮事件不冒泡到行点击', async () => {
    installFetch({ list: () => paginate(sampleRuns, sampleRuns.length) });
    await renderRuns();
    await waitFor(() => screen.getByTestId('run-id-run-bbbb-0002'));

    const retryBtn = screen.getByTestId('retry-run-bbbb-0002');
    await act(async () => {
      fireEvent.click(retryBtn);
    });

    // 导航不会发生（仍停留在 runs 列表页，没有 run-detail-stub）
    expect(screen.queryByTestId('run-detail-stub')).not.toBeInTheDocument();
  });

  it('后端 422 原样展示错误码', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const u = new URL(url, 'http://localhost:8000');
      const path = u.pathname;
      if (method === 'GET' && path === '/api/v1/runs') {
        return {
          ok: true,
          status: 200,
          json: async () => paginate(sampleRuns, sampleRuns.length),
        };
      }
      if (method === 'POST' && path.endsWith('/retry')) {
        return {
          ok: false,
          status: 422,
          json: async () => ({
            code: 'NOT_FOUND',
            message: 'run id 不存在或已被清理',
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({}) };
    });

    await renderRuns();
    await waitFor(() => screen.getByTestId('run-id-run-bbbb-0002'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('retry-run-bbbb-0002'));
    });

    await waitFor(() => {
      expect(screen.getByTestId('runs-action-error').textContent).toContain(
        'NOT_FOUND',
      );
    });
  });
});