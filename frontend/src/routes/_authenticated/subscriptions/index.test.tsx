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

import { SubscriptionsPage } from './index';
import type {
  EventSubscription,
  DeliveryRecord,
  TestPushOutcome,
} from '@/lib/api';

/**
 * SubscriptionsPage 组件测试。
 *
 * 与 channels / dashboard / runs 测试同款 fetch mock：按 URL + method 路由到不同响应，
 * 断言列表渲染、事件类型过滤、新增表单提交、推测试按钮确实打到
 * POST /api/v1/subscriptions/{id}/test-push、投递记录展开调 deliveries API。
 */

const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function makeSubscription(
  overrides: Partial<EventSubscription> = {},
): EventSubscription {
  return {
    id: overrides.id ?? 'sub-1',
    target_url: 'https://nurse-station.local/webhook/lds',
    event_type: 'device.critical_value',
    enabled: true,
    created_at: '2024-05-01T08:00:00Z',
    last_delivery_at: '2024-06-01T09:30:00Z',
    last_delivery_status: 200,
    last_dead_letter: null,
    ...overrides,
  };
}

const sampleSubscriptions: EventSubscription[] = [
  makeSubscription({
    id: 'sub-cv-1',
    target_url: 'https://nurse-station.local/webhook/critical',
    event_type: 'device.critical_value',
  }),
  makeSubscription({
    id: 'sub-cn-1',
    target_url: 'https://his.local/api/device/connected',
    event_type: 'device.connected',
    last_delivery_at: null,
    last_delivery_status: null,
  }),
  makeSubscription({
    id: 'sub-dc-1',
    target_url: 'https://his.local/api/device/disconnected',
    event_type: 'device.disconnected',
    last_delivery_status: 503,
    last_dead_letter: 'HTTP 503',
  }),
  makeSubscription({
    id: 'sub-sf-1',
    target_url: 'https://monitor.local/api/sync-failed',
    event_type: 'device.sync_failed',
    enabled: false,
  }),
];

function makeDelivery(
  overrides: Partial<DeliveryRecord> = {},
): DeliveryRecord {
  return {
    channel_id: 'ch-1',
    run_id: 'run-1',
    subscription_id: 'sub-cv-1',
    event_type: 'device.critical_value',
    attempt: 1,
    status_code: 200,
    dead_letter: false,
    payload: {
      data: { specimen_id: '<EXAMPLE_SPECIMEN>', test_code: 'K', value: 7.2 },
    },
    created_at: '2024-06-01T09:00:00Z',
    ...overrides,
  };
}

const sampleDeliveries: DeliveryRecord[] = [
  makeDelivery({ attempt: 1, status_code: 200, dead_letter: false }),
  makeDelivery({
    attempt: 2,
    status_code: 503,
    dead_letter: false,
    created_at: '2024-06-01T08:00:00Z',
  }),
  makeDelivery({
    attempt: 3,
    status_code: 502,
    dead_letter: true,
    created_at: '2024-05-30T12:00:00Z',
  }),
];

interface Call {
  url: string;
  method: string;
  body: unknown;
}

interface FetchHandlers {
  list?: (call: Call) => EventSubscription[];
  create?: (call: Call) => EventSubscription;
  testPush?: (call: Call) => TestPushOutcome;
  deliveries?: (call: Call) => DeliveryRecord[];
  delete?: (call: Call) => undefined;
  onUnhandled?: (call: Call) => unknown;
}

function installFetch(handlers: FetchHandlers = {}): Call[] {
  const calls: Call[] = [];
  fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    const body = init?.body ? JSON.parse(init.body as string) : undefined;
    calls.push({ url, method, body });

    const u = new URL(url, 'http://localhost:8000');
    const path = u.pathname;

    if (method === 'GET' && path === '/api/v1/subscriptions') {
      const custom = handlers.list?.({ url, method, body });
      return {
        ok: true,
        status: 200,
        json: async () => custom ?? sampleSubscriptions,
      };
    }
    if (method === 'POST' && path === '/api/v1/subscriptions') {
      const custom = handlers.create?.({ url, method, body });
      return {
        ok: true,
        status: 201,
        json: async () => custom ?? makeSubscription(),
      };
    }
    if (method === 'POST' && /\/api\/v1\/subscriptions\/[^/]+\/test-push$/.test(path)) {
      const custom = handlers.testPush?.({ url, method, body });
      const outcome: TestPushOutcome = custom ?? {
        subscription_id: path.split('/')[3] ?? 'sub-1',
        event_type: 'device.critical_value',
        delivered: true,
        status_code: 200,
        attempt: 1,
        dead_letter: false,
        error: null,
      };
      return { ok: true, status: 200, json: async () => outcome };
    }
    if (method === 'GET' && /\/api\/v1\/subscriptions\/[^/]+\/deliveries$/.test(path)) {
      const custom = handlers.deliveries?.({ url, method, body });
      return {
        ok: true,
        status: 200,
        json: async () => custom ?? sampleDeliveries,
      };
    }
    if (method === 'DELETE') {
      handlers.delete?.({ url, method, body });
      return { ok: true, status: 204, json: async () => undefined };
    }
    const fallback = handlers.onUnhandled?.({ url, method, body });
    return {
      ok: true,
      status: 200,
      json: async () => fallback ?? null,
    };
  });
  return calls;
}

async function renderSubscriptions(initialUrl = '/subscriptions') {
  const rootRoute = createRootRoute({ component: () => <Outlet /> });
  const subscriptionsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/subscriptions',
    component: SubscriptionsPage,
  });
  const dashboardRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/dashboard',
    component: () => <div data-testid="dashboard-stub">dashboard-stub</div>,
  });

  const router = createRouter({
    routeTree: rootRoute.addChildren([subscriptionsRoute, dashboardRoute]),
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

describe('SubscriptionsPage — 列表', () => {
  it('渲染订阅行：事件 / URL / 启用徽章 / 最近投递', async () => {
    installFetch();
    await renderSubscriptions();

    // 等订阅列表渲染（filter 按钮和表单 select 也会出现「危急值上报」，按 testid 锁列表）
    await waitFor(() => {
      expect(screen.getByTestId('test-push-sub-cv-1')).toBeInTheDocument();
    });
    expect(screen.getByTestId('test-push-sub-cn-1')).toBeInTheDocument();
    expect(screen.getByTestId('test-push-sub-dc-1')).toBeInTheDocument();
    expect(screen.getByTestId('test-push-sub-sf-1')).toBeInTheDocument();

    // last_dead_letter 列展示
    expect(screen.getByText(/死信：HTTP 503/)).toBeInTheDocument();
    // 启用/停用徽章（仅列表内的，filter 按钮不含）
    expect(screen.getByText('停用')).toBeInTheDocument();
    // 未投递的订阅显示「未投递」
    expect(screen.getAllByText('未投递').length).toBeGreaterThanOrEqual(1);
  });

  it('显示加载态与错误态', async () => {
    fetchMock.mockImplementation(() => new Promise<unknown>(() => {}));
    await renderSubscriptions();
    expect(screen.getByTestId('subscriptions-loading')).toBeInTheDocument();
  });

  it('列表请求失败时展示错误块', async () => {
    fetchMock.mockRejectedValue(new Error('connection refused'));
    await renderSubscriptions();
    await waitFor(() => {
      expect(screen.getByTestId('subscriptions-error')).toBeInTheDocument();
    });
    expect(screen.getByText(/connection refused/)).toBeInTheDocument();
  });

  it('按事件类型过滤时把 event_type 作为 query 参数打给后端', async () => {
    const calls = installFetch();
    await renderSubscriptions();
    await waitFor(() => screen.getByText('危急值上报'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('filter-event-device.critical_value'));
    });

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'GET' &&
            c.url.includes('event_type=device.critical_value'),
        ),
      ).toBe(true);
    });
  });
});

describe('SubscriptionsPage — 新增表单', () => {
  it('必填校验不通过时不发 POST', async () => {
    const calls = installFetch();
    await renderSubscriptions();
    await waitFor(() => screen.getByTestId('test-push-sub-cv-1'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('subscriptions-create-open'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('subscription-form-submit'));
    });

    expect(screen.getByTestId('field-error-target_url')).toBeInTheDocument();
    expect(screen.getByTestId('field-error-secret')).toBeInTheDocument();
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/v1/subscriptions'))).toBe(
      false,
    );
  });

  it('URL 非 http(s) 开头时提示且不发 POST', async () => {
    const calls = installFetch();
    await renderSubscriptions();
    await waitFor(() => screen.getByTestId('test-push-sub-cv-1'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('subscriptions-create-open'));
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('接收端点 URL'), {
        target: { value: 'ftp://example.com/webhook' },
      });
      fireEvent.change(screen.getByLabelText('签名密钥（HMAC-SHA256）'), {
        target: { value: 'wh_short' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('subscription-form-submit'));
    });

    expect(screen.getByTestId('field-error-target_url').textContent).toContain(
      'http',
    );
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/v1/subscriptions'))).toBe(
      false,
    );
  });

  it('签名密钥短于 8 字符时提示且不发 POST', async () => {
    const calls = installFetch();
    await renderSubscriptions();
    await waitFor(() => screen.getByTestId('test-push-sub-cv-1'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('subscriptions-create-open'));
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('接收端点 URL'), {
        target: { value: 'https://nurse.local/cb' },
      });
      fireEvent.change(screen.getByLabelText('签名密钥（HMAC-SHA256）'), {
        target: { value: 'short' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('subscription-form-submit'));
    });

    expect(screen.getByTestId('field-error-secret').textContent).toContain('8');
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/api/v1/subscriptions'))).toBe(
      false,
    );
  });

  it('填写完整后 POST /subscriptions 并关闭弹窗', async () => {
    const created = makeSubscription({
      id: 'sub-new-1',
      target_url: 'https://nurse.local/webhook/critical',
      event_type: 'device.critical_value',
    });
    const calls = installFetch({ create: () => created });
    await renderSubscriptions();
    await waitFor(() => screen.getByTestId('test-push-sub-cv-1'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('subscriptions-create-open'));
    });
    await act(async () => {
      fireEvent.change(screen.getByLabelText('接收端点 URL'), {
        target: { value: 'https://nurse.local/webhook/critical' },
      });
      fireEvent.change(screen.getByLabelText('签名密钥（HMAC-SHA256）'), {
        target: { value: 'wh_secure_secret_123' },
      });
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('subscription-form-submit'));
    });

    await waitFor(() => {
      expect(screen.queryByTestId('subscription-form')).not.toBeInTheDocument();
    });

    const post = calls.find(
      (c) => c.method === 'POST' && c.url.endsWith('/api/v1/subscriptions'),
    );
    expect(post).toBeDefined();
    expect(post?.body).toMatchObject({
      target_url: 'https://nurse.local/webhook/critical',
      event_type: 'device.critical_value',
      secret: 'wh_secure_secret_123',
      enabled: true,
    });
    expect(
      screen.getByTestId('subscriptions-action-note').textContent,
    ).toContain('nurse.local/webhook/critical');
  });
});

describe('SubscriptionsPage — 行动作', () => {
  it('推测试按钮 POST /subscriptions/{id}/test-push 并回显结果', async () => {
    const calls = installFetch({
      testPush: () => ({
        subscription_id: 'sub-cv-1',
        event_type: 'device.critical_value',
        delivered: true,
        status_code: 200,
        attempt: 1,
        dead_letter: false,
        error: null,
      }),
    });
    await renderSubscriptions();
    await waitFor(() => screen.getByTestId('test-push-sub-cv-1'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('test-push-sub-cv-1'));
    });

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'POST' &&
            c.url.endsWith('/api/v1/subscriptions/sub-cv-1/test-push'),
        ),
      ).toBe(true);
    });
    expect(
      screen.getByTestId('test-push-result-sub-cv-1').textContent,
    ).toContain('200');
  });

  it('推测试死信结果展示为红色失败', async () => {
    installFetch({
      testPush: () => ({
        subscription_id: 'sub-cv-1',
        event_type: 'device.critical_value',
        delivered: false,
        status_code: 502,
        attempt: 3,
        dead_letter: true,
        error: null,
      }),
    });
    await renderSubscriptions();
    await waitFor(() => screen.getByTestId('test-push-sub-cv-1'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('test-push-sub-cv-1'));
    });

    await waitFor(() => {
      expect(
        screen.getByTestId('test-push-result-sub-cv-1').textContent,
      ).toContain('死信');
    });
  });

  it('展开「投递记录」调 GET /subscriptions/{id}/deliveries 并渲染表格', async () => {
    const calls = installFetch();
    await renderSubscriptions();
    await waitFor(() => screen.getByTestId('test-push-sub-cv-1'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('toggle-deliveries-sub-cv-1'));
    });

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'GET' &&
            c.url.includes(
              '/api/v1/subscriptions/sub-cv-1/deliveries',
            ) &&
            c.url.includes('limit=20'),
        ),
      ).toBe(true);
    });

    await waitFor(() => {
      expect(screen.getAllByText('死信').length).toBeGreaterThanOrEqual(1);
    });
    // 三条 sampleDeliveries：200 / 503 / 502
    expect(screen.getByText('200')).toBeInTheDocument();
    expect(screen.getByText('503')).toBeInTheDocument();
    expect(screen.getByText('502')).toBeInTheDocument();
  });

  it('删除需二次确认后才发 DELETE', async () => {
    const calls = installFetch();
    await renderSubscriptions();
    await waitFor(() => screen.getByTestId('test-push-sub-cv-1'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('delete-sub-cv-1'));
    });
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);

    const dialog = screen.getByRole('dialog', { name: '删除订阅' });
    await act(async () => {
      fireEvent.click(within(dialog).getByTestId('confirm-delete'));
    });

    await waitFor(() => {
      expect(
        calls.some(
          (c) =>
            c.method === 'DELETE' &&
            c.url.endsWith('/api/v1/subscriptions/sub-cv-1'),
        ),
      ).toBe(true);
    });
  });

  it('后端 422 错误原样展示错误码', async () => {
    fetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET') {
        return {
          ok: true,
          status: 200,
          json: async () => sampleSubscriptions,
        };
      }
      return {
        ok: false,
        status: 422,
        json: async () => ({
          code: 'SUBSCRIPTION_DISABLED',
          message: '订阅已停用，无法推送',
        }),
      };
    });

    await renderSubscriptions();
    await waitFor(() => screen.getByTestId('test-push-sub-sf-1'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('test-push-sub-sf-1'));
    });

    await waitFor(() => {
      expect(
        screen.getByTestId('subscriptions-action-error').textContent,
      ).toContain('SUBSCRIPTION_DISABLED');
    });
  });
});

describe('SubscriptionsPage — 投递记录空态', () => {
  it('deliveries 返回空数组时显示「暂无投递记录」', async () => {
    installFetch({ deliveries: () => [] });
    await renderSubscriptions();
    await waitFor(() => screen.getByTestId('test-push-sub-cv-1'));

    await act(async () => {
      fireEvent.click(screen.getByTestId('toggle-deliveries-sub-cv-1'));
    });

    await waitFor(() => {
      expect(
        screen.getByTestId('deliveries-empty-sub-cv-1'),
      ).toBeInTheDocument();
    });
  });
});