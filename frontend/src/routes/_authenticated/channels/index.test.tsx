import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  render,
  screen,
  waitFor,
  act,
  within,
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

import { ChannelsPage } from './index';
import type { DeviceChannel } from '@/lib/api';

/**
 * ChannelsPage 组件测试。
 *
 * 与 src/lib/api/index.test.ts 同款 fetch mock：按 URL + method 路由到不同响应，
 * 断言列表渲染、厂商过滤、表单提交、探活/重置/删除按钮确实打到对应 REST 路径。
 */

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeChannel(overrides: Partial<DeviceChannel> = {}): DeviceChannel {
  return {
    id: 'ch-1',
    manufacturer: '罗氏',
    model: 'cobas c701',
    device_serial: 'LAB-C701-01',
    protocol: 'astm',
    endpoint: 'file://',
    status: 'active',
    timezone: 'Asia/Shanghai',
    last_synced_at: '2024-06-01T08:00:00Z',
    created_at: '2024-05-01T08:00:00Z',
    updated_at: '2024-06-01T08:00:00Z',
    ...overrides,
  };
}

const sampleChannels: DeviceChannel[] = [
  makeChannel(),
  makeChannel({
    id: 'ch-2',
    manufacturer: '雅培',
    model: 'Architect i2000',
    device_serial: 'LAB-I2000-02',
    protocol: 'hl7_oru',
    status: 'error',
    last_synced_at: null,
  }),
  makeChannel({
    id: 'ch-3',
    manufacturer: '西门子',
    model: 'Atellica IM',
    device_serial: 'LAB-ATELLICA-03',
    protocol: 'hl7_orm',
    status: 'pending',
    last_synced_at: null,
  }),
];

interface Call {
  url: string;
  method: string;
  body: unknown;
}

/** 记录所有请求；GET /channels 返回 list，其余按 handler 返回。 */
function installFetch(
  list: DeviceChannel[],
  handler?: (call: Call) => unknown,
): Call[] {
  const calls: Call[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ url, method, body });

    if (method === 'GET' && url.includes('/api/v1/channels')) {
      return { ok: true, status: 200, json: async () => list };
    }
    if (method === 'DELETE') {
      return { ok: true, status: 204, json: async () => undefined };
    }
    const custom = handler?.({ url, method, body });
    return {
      ok: true,
      status: 200,
      json: async () => custom ?? makeChannel(),
    };
  });
  return calls;
}

async function renderChannels(initialUrl = '/channels') {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const channelsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/channels',
    component: ChannelsPage,
    validateSearch: (search: Record<string, unknown>): { status?: string } => ({
      status: typeof search.status === 'string' ? search.status : undefined,
    }),
  });
  const dashboardRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/dashboard',
    component: () => <div data-testid="dashboard-stub">dashboard-stub</div>,
  });

  const router = createRouter({
    routeTree: rootRoute.addChildren([channelsRoute, dashboardRoute]),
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

describe('ChannelsPage — 列表', () => {
  it('渲染通道行：仪器 / 协议 / 状态徽章 / 最近同步', async () => {
    installFetch(sampleChannels);
    await renderChannels();

    await waitFor(() => {
      expect(screen.getByText('罗氏 cobas c701')).toBeInTheDocument();
    });
    expect(screen.getByText('序列号 LAB-I2000-02')).toBeInTheDocument();
    expect(screen.getByText('西门子 Atellica IM')).toBeInTheDocument();

    const badges = screen.getAllByTestId('status-badge');
    const statuses = badges.map((b) => b.getAttribute('data-status'));
    expect(statuses).toEqual(
      expect.arrayContaining(['active', 'error', 'pending']),
    );

    // 未同步过的通道显示占位而不是 Invalid Date
    expect(screen.getAllByText('—').length).toBeGreaterThanOrEqual(2);
  });

  it('显示加载态与错误态', async () => {
    fetchMock.mockImplementation(() => new Promise<unknown>(() => {}));
    await renderChannels();
    expect(screen.getByTestId('channels-loading')).toBeInTheDocument();
  });

  it('列表请求失败时展示错误块', async () => {
    fetchMock.mockRejectedValue(new Error('connection refused'));
    await renderChannels();

    await waitFor(() => {
      expect(screen.getByTestId('channels-error')).toBeInTheDocument();
    });
    expect(screen.getByText(/connection refused/)).toBeInTheDocument();
  });

  it('按状态过滤时把 status 作为 query 参数打给后端', async () => {
    const calls = installFetch(sampleChannels);
    await renderChannels();
    await waitFor(() => screen.getByText('罗氏 cobas c701'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('filter-status-error'));
    });

    await waitFor(() => {
      expect(
        calls.some((c) => c.method === 'GET' && c.url.includes('status=error')),
      ).toBe(true);
    });
  });

  it('从看板带 ?status=error 进入时预置状态过滤', async () => {
    const calls = installFetch(sampleChannels);
    await renderChannels('/channels?status=error');

    await waitFor(() => {
      expect(
        calls.some((c) => c.method === 'GET' && c.url.includes('status=error')),
      ).toBe(true);
    });
  });

  it('厂商关键字在前端过滤当前结果', async () => {
    installFetch(sampleChannels);
    await renderChannels();
    await waitFor(() => screen.getByText('罗氏 cobas c701'));

    await act(async () => {
      fireEvent.change(screen.getByTestId('filter-manufacturer'), { target: { value: '雅培' } });
    });

    await waitFor(() => {
      expect(screen.queryByText('罗氏 cobas c701')).not.toBeInTheDocument();
    });
    expect(screen.getByText('雅培 Architect i2000')).toBeInTheDocument();
  });

  it('超过一页时展示分页控件', async () => {
    const many = Array.from({ length: 12 }, (_, i) =>
      makeChannel({ id: `ch-${i}`, device_serial: `LAB-${i}` }),
    );
    installFetch(many);
    await renderChannels();

    await waitFor(() => screen.getByTestId('channels-page-indicator'));
    expect(screen.getByTestId('channels-page-indicator').textContent).toContain(
      '第 1 / 2 页',
    );
    expect(screen.getByTestId('probe-LAB-0')).toBeInTheDocument();
    expect(screen.queryByTestId('probe-LAB-11')).not.toBeInTheDocument();

    await act(async () => {
      fireEvent.click(screen.getByTestId('channels-next-page'));
    });
    expect(screen.getByTestId('probe-LAB-11')).toBeInTheDocument();
  });
});

describe('ChannelsPage — 新增表单', () => {
  it('必填校验不通过时不发 POST', async () => {
    const calls = installFetch(sampleChannels);
    await renderChannels();
    await waitFor(() => screen.getByText('罗氏 cobas c701'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('channels-create-open'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('channel-form-submit'));
    });

    expect(screen.getByTestId('field-error-manufacturer')).toBeInTheDocument();
    expect(screen.getByTestId('field-error-device_serial')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('序列号含非法字符时提示且不发 POST', async () => {
    const calls = installFetch(sampleChannels);
    await renderChannels();
    await waitFor(() => screen.getByText('罗氏 cobas c701'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('channels-create-open'));
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('厂商'), { target: { value: '贝克曼' } });
      fireEvent.change(screen.getByLabelText('型号'), { target: { value: 'DxI 800' } });
      fireEvent.change(screen.getByLabelText('设备序列号'), {
        target: { value: 'LAB 800#' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('channel-form-submit'));
    });

    expect(screen.getByTestId('field-error-device_serial').textContent).toContain(
      '字母、数字',
    );
    expect(calls.some((c) => c.method === 'POST')).toBe(false);
  });

  it('填写完整后 POST /channels 并关闭弹窗', async () => {
    const created = makeChannel({
      id: 'ch-9',
      manufacturer: '贝克曼',
      model: 'DxI 800',
      device_serial: 'LAB-DXI-09',
      status: 'pending',
    });
    const calls = installFetch(sampleChannels, () => created);
    await renderChannels();
    await waitFor(() => screen.getByText('罗氏 cobas c701'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('channels-create-open'));
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('厂商'), { target: { value: '贝克曼' } });
      fireEvent.change(screen.getByLabelText('型号'), { target: { value: 'DxI 800' } });
      fireEvent.change(screen.getByLabelText('设备序列号'), {
        target: { value: 'LAB-DXI-09' },
      });
      fireEvent.change(screen.getByLabelText('协议'), {
        target: { value: 'hl7_oru' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('channel-form-submit'));
    });

    await waitFor(() => {
      expect(screen.queryByTestId('channel-form')).not.toBeInTheDocument();
    });

    const post = calls.find(
      (c) => c.method === 'POST' && c.url.endsWith('/api/v1/channels'),
    );
    expect(post).toBeDefined();
    expect(post?.body).toMatchObject({
      manufacturer: '贝克曼',
      model: 'DxI 800',
      device_serial: 'LAB-DXI-09',
      protocol: 'hl7_oru',
      endpoint: 'file://',
      timezone: 'Asia/Shanghai',
    });
    expect(screen.getByTestId('channels-action-note').textContent).toContain(
      'LAB-DXI-09',
    );
  });

  it('编辑态锁定序列号，PATCH 只提交 endpoint / timezone', async () => {
    const calls = installFetch(sampleChannels, () =>
      makeChannel({ endpoint: 'tcp://10.0.0.9:5150' }),
    );
    await renderChannels();
    await waitFor(() => screen.getByText('罗氏 cobas c701'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('edit-LAB-C701-01'));
    });
    expect(screen.getByLabelText('设备序列号')).toBeDisabled();

    const endpoint = screen.getByLabelText('端点');
    await act(async () => {
      fireEvent.change(endpoint, { target: { value: 'tcp://10.0.0.9:5150' } });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('channel-form-submit'));
    });

    const patch = calls.find((c) => c.method === 'PATCH');
    expect(patch?.url).toContain('/api/v1/channels/ch-1');
    expect(patch?.body).toEqual({
      endpoint: 'tcp://10.0.0.9:5150',
      timezone: 'Asia/Shanghai',
    });
  });
});

describe('ChannelsPage — 行动作', () => {
  it('探活按钮 POST /channels/{id}/probe 并回显结果', async () => {
    const calls = installFetch(sampleChannels, () =>
      makeChannel({ status: 'active' }),
    );
    await renderChannels();
    await waitFor(() => screen.getByText('罗氏 cobas c701'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('probe-LAB-C701-01'));
    });

    await waitFor(() => {
      expect(
        calls.some((c) => c.url.endsWith('/api/v1/channels/ch-1/probe')),
      ).toBe(true);
    });
    expect(screen.getByTestId('channels-action-note').textContent).toContain(
      '探活成功',
    );
  });

  it('重置按钮 POST /channels/{id}/reset', async () => {
    const calls = installFetch(sampleChannels, () =>
      makeChannel({ id: 'ch-2', device_serial: 'LAB-I2000-02', status: 'pending' }),
    );
    await renderChannels();
    await waitFor(() => screen.getByText('雅培 Architect i2000'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('reset-LAB-I2000-02'));
    });

    await waitFor(() => {
      expect(
        calls.some((c) => c.url.endsWith('/api/v1/channels/ch-2/reset')),
      ).toBe(true);
    });
    expect(screen.getByTestId('channels-action-note').textContent).toContain(
      '重置为待激活',
    );
  });

  it('删除需二次确认后才发 DELETE', async () => {
    const calls = installFetch(sampleChannels);
    await renderChannels();
    await waitFor(() => screen.getByText('罗氏 cobas c701'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('delete-LAB-C701-01'));
    });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);

    const dialog = screen.getByRole('dialog', { name: '删除通道' });
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('confirm-delete'));
    });

    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.method === 'DELETE' && c.url.endsWith('/api/v1/channels/ch-1'),
        ),
      ).toBe(true);
    });
  });

  it('后端 422 非法迁移原样展示错误码', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        return { ok: true, status: 200, json: async () => sampleChannels };
      }
      return {
        ok: false,
        status: 422,
        json: async () => ({
          code: 'INVALID_TRANSITION',
          message: 'pending → active 需先探活成功',
        }),
      };
    });

    await renderChannels();
    await waitFor(() => screen.getByText('西门子 Atellica IM'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('probe-LAB-ATELLICA-03'));
    });

    await waitFor(() => {
      expect(screen.getByTestId('channels-action-error').textContent).toContain(
        'INVALID_TRANSITION',
      );
    });
  });
});
