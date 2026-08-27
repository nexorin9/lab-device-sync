import { useMemo } from 'react';
import { Link } from '@tanstack/react-router';
import { useQuery } from '@tanstack/react-query';

import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Table } from '@/components/ui/Table';
import { StatusBadge } from '@/components/StatusBadge';
import {
  dashboardApi,
  type DashboardCoverage,
  type CoverageByManufacturer,
} from '@/lib/api';
import { cn } from '@/lib/utils';

/**
 * DashboardPage — 仪器同步看板。
 *
 * 三宫格 + 厂商分布 + 24h 同步徽章。
 * 数据来源：/api/v1/dashboard/coverage。
 *
 * 排序约定：by_manufacturer 按 count desc，count 相同按 manufacturer asc。
 */

function LoadingSkeleton() {
  return (
    <div
      data-testid="dashboard-loading"
      className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6"
    >
      {['在用', '异常', '已断开'].map((label) => (
        <div
          key={label}
          className="rounded-2xl border border-slate-200 bg-white shadow-sm px-5 py-6 animate-pulse"
        >
          <div className="h-3 w-16 bg-slate-200 rounded mb-3" />
          <div className="h-8 w-24 bg-slate-100 rounded" />
          <div className="text-xs text-slate-400 mt-2">{label}</div>
        </div>
      ))}
    </div>
  );
}

function ErrorState({ message }: { message: string }) {
  return (
    <div
      data-testid="dashboard-error"
      role="alert"
      className="rounded-2xl border border-red-200 bg-red-50 px-5 py-6 text-red-800"
    >
      <p className="font-medium mb-1">仪表板加载失败</p>
      <p className="text-sm text-red-700">{message}</p>
    </div>
  );
}

interface MetricCardProps {
  label: string;
  value: number;
  tone: 'active' | 'error' | 'disconnected' | 'pending';
  hint?: string;
  testId: string;
}

function MetricCard({ label, value, tone, hint, testId }: MetricCardProps) {
  const toneClass = {
    active: 'border-emerald-200 bg-emerald-50 text-emerald-900',
    error: 'border-red-200 bg-red-50 text-red-900',
    disconnected: 'border-slate-200 bg-slate-50 text-slate-900',
    pending: 'border-amber-200 bg-amber-50 text-amber-900',
  }[tone];

  return (
    <Card
      data-testid={testId}
      data-tone={tone}
      className={cn('border', toneClass)}
    >
      <p className="text-sm font-medium opacity-80">{label}</p>
      <p
        data-testid={`${testId}-value`}
        className="text-4xl font-semibold mt-1 tabular-nums"
      >
        {value}
      </p>
      {hint && <p className="text-xs opacity-70 mt-2">{hint}</p>}
    </Card>
  );
}

function ManufacturerTable({ rows }: { rows: CoverageByManufacturer[] }) {
  return (
    <Table<CoverageByManufacturer>
      columns={[
        {
          key: 'manufacturer',
          header: '厂商',
          render: (r) => (
            <span className="font-medium text-slate-800">{r.manufacturer}</span>
          ),
        },
        {
          key: 'count',
          header: '通道数',
          width: '8rem',
          render: (r) => (
            <span className="tabular-nums text-slate-700">{r.count}</span>
          ),
        },
        {
          key: 'share',
          header: '占比',
          width: '12rem',
          render: (r) => {
            const total = rows.reduce((sum, x) => sum + x.count, 0) || 1;
            const pct = Math.round((r.count / total) * 100);
            return (
              <div className="flex items-center gap-2">
                <div className="flex-1 h-1.5 rounded-full bg-slate-100 overflow-hidden">
                  <div
                    className="h-full bg-emerald-500"
                    style={{ width: `${pct}%` }}
                  />
                </div>
                <span className="tabular-nums text-xs text-slate-500 w-10 text-right">
                  {pct}%
                </span>
              </div>
            );
          },
        },
      ]}
      rows={rows}
      rowKey={(r) => r.manufacturer}
      emptyText="暂无在用通道"
    />
  );
}

export function DashboardPage() {
  const query = useQuery<DashboardCoverage, Error>({
    queryKey: ['dashboard', 'coverage'],
    queryFn: () => dashboardApi.coverage(),
  });

  const sortedManufacturers = useMemo(() => {
    if (!query.data) return [];
    return [...query.data.by_manufacturer].sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      return a.manufacturer.localeCompare(b.manufacturer, 'zh-Hans-CN');
    });
  }, [query.data]);

  if (query.isLoading) {
    return (
      <main className="min-h-screen px-6 py-10">
        <div className="max-w-6xl mx-auto">
          <header className="mb-6">
            <h1 className="text-2xl font-semibold text-slate-900">
              仪器同步看板
            </h1>
            <p className="text-slate-500 mt-1">正在拉取覆盖度数据……</p>
          </header>
          <LoadingSkeleton />
        </div>
      </main>
    );
  }

  if (query.isError) {
    return (
      <main className="min-h-screen px-6 py-10">
        <div className="max-w-6xl mx-auto">
          <header className="mb-6">
            <h1 className="text-2xl font-semibold text-slate-900">
              仪器同步看板
            </h1>
          </header>
          <ErrorState message={query.error?.message ?? '未知错误'} />
        </div>
      </main>
    );
  }

  const data = query.data;
  if (!data) {
    return <ErrorState message="coverage 响应为空" />;
  }

  const recentlySynced24h = data.recently_synced_24h;
  const totalChannels = data.total_channels;

  return (
    <main className="min-h-screen px-6 py-10">
      <div className="max-w-6xl mx-auto">
        <header className="flex flex-wrap items-end justify-between gap-3 mb-6">
          <div>
            <h1 className="text-2xl font-semibold text-slate-900">
              仪器同步看板
            </h1>
            <p className="text-slate-500 mt-1">
              在用 / 异常 / 按厂商三宫格 · 数据生成于{' '}
              <span className="tabular-nums">
                {new Date(data.generated_at).toLocaleString('zh-CN')}
              </span>
            </p>
          </div>
          <div className="flex items-center gap-3">
            <StatusBadge status="active" />
            <span className="text-xs text-slate-500">
              24h 内同步{' '}
              <span className="font-semibold text-slate-700 tabular-nums">
                {recentlySynced24h}
              </span>{' '}
              / 共{' '}
              <span className="font-semibold text-slate-700 tabular-nums">
                {totalChannels}
              </span>{' '}
              条通道
            </span>
          </div>
        </header>

        <section
          aria-label="覆盖度三宫格"
          className="grid grid-cols-1 md:grid-cols-3 gap-4 mb-6"
        >
          <MetricCard
            testId="metric-active"
            label="在用通道"
            value={data.total_active}
            tone="active"
            hint="最近一次探活成功"
          />
          <MetricCard
            testId="metric-error"
            label="异常通道"
            value={data.total_error}
            tone="error"
            hint={data.total_error > 0 ? '请优先排查' : '全部正常'}
          />
          <MetricCard
            testId="metric-disconnected"
            label="已断开"
            value={data.total_disconnected}
            tone="disconnected"
            hint={data.total_pending > 0 ? `另有 ${data.total_pending} 条待激活` : '无待激活'}
          />
        </section>

        <section className="mb-6">
          <Card
            title="按厂商分布"
            description={`${sortedManufacturers.length} 家厂商 · 通道总数 ${totalChannels}`}
            action={
              data.total_error > 0 ? (
                <Link
                  to="/channels"
                  search={{ status: 'error' }}
                  data-testid="dashboard-view-errors"
                >
                  <Button variant="danger" size="sm">
                    去查看异常通道
                  </Button>
                </Link>
              ) : (
                <Link
                  to="/channels"
                  data-testid="dashboard-view-all-channels"
                >
                  <Button variant="secondary" size="sm">
                    查看全部通道
                  </Button>
                </Link>
              )
            }
          >
            <ManufacturerTable rows={sortedManufacturers} />
          </Card>
        </section>

        <section className="grid grid-cols-1 md:grid-cols-3 gap-4">
          <Card title="近期动作">
            <ul className="text-sm text-slate-700 space-y-1">
              <li>· 通道列表支持按状态过滤</li>
              <li>· run 流水可按 run_id 重试</li>
              <li>· 订阅配置支持推测试</li>
            </ul>
          </Card>
          <Card title="数据来源">
            <p className="text-xs text-slate-500 leading-relaxed">
              三宫格数据来自
              <code className="mx-1 px-1 py-0.5 bg-slate-100 rounded text-slate-700">
                GET /api/v1/dashboard/coverage
              </code>
              ，与后端
              <code className="mx-1 px-1 py-0.5 bg-slate-100 rounded text-slate-700">
                backend.app.services.coverage.get_coverage
              </code>
              共享聚合逻辑。
            </p>
          </Card>
          <Card title="下一步">
            <p className="text-xs text-slate-500 leading-relaxed">
              进入「通道管理」新增 / 探活 / 重置通道；进入「同步 run 流水」查看每次同步的 items_in / items_out / last_error。
            </p>
          </Card>
        </section>
      </div>
    </main>
  );
}

export default DashboardPage;
