import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, act } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  createRouter,
  createRootRoute,
  createRoute,
  createMemoryHistory,
  RouterProvider,
  Outlet,
} from '@tanstack/react-router';

import { DashboardPage } from './index';
import type { DashboardCoverage } from '@/lib/api';

// mock fetch globally — same pattern as src/lib/api/index.test.ts
const fetchMock = vi.fn();

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function mockCoverageResponse(coverage: DashboardCoverage | null) {
  if (coverage === null) {
    fetchMock.mockRejectedValue(new Error('upstream timeout'));
    return;
  }
  fetchMock.mockResolvedValue({
    ok: true,
    status: 200,
    json: async () => coverage,
  });
}

function makeTestRouter() {
  const rootRoute = createRootRoute({
    component: () => <Outlet />,
  });
  const dashboardRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/dashboard',
    component: DashboardPage,
  });
  const channelsRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: '/channels',
    component: () => <div data-testid="channels-stub">channels-stub</div>,
  });

  const router = createRouter({
    routeTree: rootRoute.addChildren([dashboardRoute, channelsRoute]),
    history: createMemoryHistory({ initialEntries: ['/dashboard'] }),
  });

  return router;
}

async function renderDashboard() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const router = makeTestRouter();
  await act(async () => {
    render(
      <QueryClientProvider client={queryClient}>
        <RouterProvider router={router} />
      </QueryClientProvider>,
    );
  });
}

const sampleCoverage: DashboardCoverage = {
  total_active: 7,
  total_error: 2,
  total_disconnected: 1,
  total_pending: 3,
  total_channels: 13,
  recently_synced_24h: 8,
  by_manufacturer: [
    { manufacturer: '西门子', count: 5 },
    { manufacturer: '罗氏', count: 4 },
    { manufacturer: '雅培', count: 3 },
    { manufacturer: '贝克曼', count: 1 },
  ],
  generated_at: '2024-06-01T08:30:00Z',
};

describe('DashboardPage', () => {
  it('shows loading skeleton before coverage resolves', async () => {
    // hang the promise so isLoading stays true
    fetchMock.mockImplementation(() => new Promise<unknown>(() => {}));

    await renderDashboard();

    expect(screen.getByTestId('dashboard-loading')).toBeInTheDocument();
  });

  it('renders three-grid cards with counts and tone attrs', async () => {
    mockCoverageResponse(sampleCoverage);

    await renderDashboard();

    await waitFor(() => {
      expect(screen.queryByTestId('dashboard-loading')).not.toBeInTheDocument();
    });

    const activeCard = screen.getByTestId('metric-active');
    const errorCard = screen.getByTestId('metric-error');
    const discCard = screen.getByTestId('metric-disconnected');

    expect(activeCard.getAttribute('data-tone')).toBe('active');
    expect(errorCard.getAttribute('data-tone')).toBe('error');
    expect(discCard.getAttribute('data-tone')).toBe('disconnected');

    expect(screen.getByTestId('metric-active-value').textContent).toBe('7');
    expect(screen.getByTestId('metric-error-value').textContent).toBe('2');
    expect(screen.getByTestId('metric-disconnected-value').textContent).toBe('1');
  });

  it('sorts by_manufacturer by count desc with stable asc tiebreak', async () => {
    // use ASCII labels to make the tiebreak deterministic in jsdom's
    // localeCompare (no full ICU pinyin data); real product UI labels are
    // 中文厂商名，排序语义与 backend service.coverage 一致。
    const tiesCoverage: DashboardCoverage = {
      ...sampleCoverage,
      by_manufacturer: [
        { manufacturer: 'Z-mfg', count: 3 },
        { manufacturer: 'A-mfg', count: 5 },
        { manufacturer: 'M-mfg', count: 1 },
        { manufacturer: 'B-mfg', count: 3 }, // tie with Z-mfg → A-mfg < B-mfg < Z-mfg asc
      ],
    };
    mockCoverageResponse(tiesCoverage);

    await renderDashboard();

    await waitFor(() => {
      expect(screen.queryByTestId('dashboard-loading')).not.toBeInTheDocument();
    });

    const cells = screen.getAllByRole('cell');
    const labelCells = cells.filter((c) =>
      ['A-mfg', 'B-mfg', 'Z-mfg', 'M-mfg'].includes(c.textContent ?? ''),
    );
    expect(labelCells.length).toBeGreaterThanOrEqual(4);

    const order = labelCells.map((el) => el.textContent ?? '');
    // count desc: 5 first, then 3 ties (A < B < Z), then 1
    expect(order.indexOf('A-mfg')).toBeLessThan(order.indexOf('B-mfg'));
    expect(order.indexOf('B-mfg')).toBeLessThan(order.indexOf('Z-mfg'));
    expect(order.indexOf('Z-mfg')).toBeLessThan(order.indexOf('M-mfg'));
  });

  it('shows 24h-synced badge with correct total', async () => {
    mockCoverageResponse(sampleCoverage);

    await renderDashboard();

    await waitFor(() => {
      expect(screen.queryByTestId('dashboard-loading')).not.toBeInTheDocument();
    });

    expect(screen.getByText(/24\s*h\s*内同步/)).toBeInTheDocument();
    expect(screen.getByText('8')).toBeInTheDocument();
    expect(screen.getByText('13')).toBeInTheDocument();
  });

  it('shows error state when coverage rejects', async () => {
    mockCoverageResponse(null);

    await renderDashboard();

    await waitFor(() => {
      expect(screen.getByTestId('dashboard-error')).toBeInTheDocument();
    });
    expect(screen.getByTestId('dashboard-error').textContent).toContain(
      'upstream timeout',
    );
  });

  it('renders "去查看异常通道" CTA when total_error > 0', async () => {
    mockCoverageResponse(sampleCoverage);

    await renderDashboard();

    await waitFor(() => {
      expect(screen.queryByTestId('dashboard-loading')).not.toBeInTheDocument();
    });

    const cta = screen.getByTestId('dashboard-view-errors');
    expect(cta).toBeInTheDocument();
    expect(cta.textContent).toContain('去查看异常通道');
  });

  it('renders "查看全部通道" CTA when total_error == 0', async () => {
    mockCoverageResponse({ ...sampleCoverage, total_error: 0 });

    await renderDashboard();

    await waitFor(() => {
      expect(screen.queryByTestId('dashboard-loading')).not.toBeInTheDocument();
    });

    expect(
      screen.getByTestId('dashboard-view-all-channels'),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('dashboard-view-errors')).not.toBeInTheDocument();
  });

  it('renders manufacturer share column with percentage bars', async () => {
    mockCoverageResponse(sampleCoverage);

    await renderDashboard();

    await waitFor(() => {
      expect(screen.queryByTestId('dashboard-loading')).not.toBeInTheDocument();
    });

    // 5/13 ≈ 38%, 4/13 ≈ 31%, 3/13 ≈ 23%, 1/13 ≈ 8%
    expect(screen.getByText('38%')).toBeInTheDocument();
    expect(screen.getByText('31%')).toBeInTheDocument();
    expect(screen.getByText('23%')).toBeInTheDocument();
    expect(screen.getByText('8%')).toBeInTheDocument();
  });
});
