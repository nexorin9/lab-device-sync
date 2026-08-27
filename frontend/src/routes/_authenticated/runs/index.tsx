import { useMemo, useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Table } from '@/components/ui/Table';
import { StatusBadge } from '@/components/StatusBadge';
import {
  runsApi,
  ApiError,
  type RunStatus,
  type RunSource,
  type SyncRun,
  type PaginatedResponse,
} from '@/lib/api';

/**
 * RunsPage — 同步 run 流水列表。
 *
 * 信息科 / LIS 工程师在这里排查：
 *   - 哪些 run 失败 / 哪些还在跑
 *   - 单条 run 的 items_in / items_out / duration_ms / last_error
 *   - 失败后立即重试（POST /api/v1/runs/{id}/retry → 同步执行一次 sync_channel(source=manual)）
 *
 * 数据来源：GET /api/v1/runs（filter: channel_id / status / source / since / until + limit + offset）。
 * 状态徽章复用 StatusBadge 组件，状态机与 backend.state_machine.RUN_STATUS_CLASSES 对齐。
 */

const PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 500;

const STATUS_FILTERS: { value: RunStatus | 'all'; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'queued', label: '已排队' },
  { value: 'running', label: '进行中' },
  { value: 'success', label: '成功' },
  { value: 'failed', label: '失败' },
];

const SOURCE_FILTERS: { value: RunSource | 'all'; label: string }[] = [
  { value: 'all', label: '全部来源' },
  { value: 'pull', label: '定时拉取' },
  { value: 'webhook', label: 'WebHook 推入' },
  { value: 'manual', label: '人工重试' },
  { value: 'backfill', label: '回填' },
];

function sourceLabel(source: RunSource | string): string {
  return SOURCE_FILTERS.find((s) => s.value === source)?.label ?? source;
}

function formatTime(value: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString('zh-CN');
}

function formatDuration(ms: number | null): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.floor((ms % 60_000) / 1000);
  return `${minutes}m ${seconds}s`;
}

function truncate(text: string | null, max = 80): string {
  if (!text) return '—';
  if (text.length <= max) return text;
  return text.slice(0, max) + '…';
}

function describeError(err: unknown): string {
  if (err instanceof ApiError) return `${err.code}：${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

function isoToLocalInput(iso: string): string {
  // datetime-local 期望格式 "YYYY-MM-DDTHH:mm"
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(
    d.getHours(),
  )}:${pad(d.getMinutes())}`;
}

function localInputToIso(value: string): string | undefined {
  if (!value) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return undefined;
  return d.toISOString();
}

interface ListParams {
  channelId: string;
  status: RunStatus | 'all';
  source: RunSource | 'all';
  since: string;
  until: string;
  page: number;
}

function buildApiFilters(params: ListParams): Record<string, string | number | undefined> {
  const offset = (params.page - 1) * PAGE_SIZE;
  const filters: Record<string, string | number | undefined> = {
    limit: PAGE_SIZE,
    offset,
  };
  if (params.channelId.trim()) filters.channel_id = params.channelId.trim();
  if (params.status !== 'all') filters.status = params.status;
  if (params.source !== 'all') filters.source = params.source;
  const sinceIso = localInputToIso(params.since);
  if (sinceIso) filters.since = sinceIso;
  const untilIso = localInputToIso(params.until);
  if (untilIso) filters.until = untilIso;
  return filters;
}

export function RunsPage() {
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [channelId, setChannelId] = useState('');
  const [status, setStatus] = useState<RunStatus | 'all'>('all');
  const [source, setSource] = useState<RunSource | 'all'>('all');
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [page, setPage] = useState(1);
  const [actionNote, setActionNote] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const apiFilters = useMemo(
    () => buildApiFilters({ channelId, status, source, since, until, page }),
    [channelId, status, source, since, until, page],
  );
  const queryKey = ['runs', apiFilters];

  const listQuery = useQuery<PaginatedResponse<SyncRun>, Error>({
    queryKey,
    queryFn: () => runsApi.list(apiFilters),
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['runs'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard', 'coverage'] });
  };

  const retryMutation = useMutation<{ new_run_id: string }, Error, SyncRun>({
    mutationFn: (run) => runsApi.retry(run.id),
    onSuccess: (data, run) => {
      setActionError(null);
      setActionNote(
        `run ${run.id.slice(0, 8)}… 已重试，新 run ${data.new_run_id.slice(0, 8)}… 已创建。`,
      );
      refresh();
    },
    onError: (err) => {
      setActionNote(null);
      setActionError(describeError(err));
    },
  });

  const data = listQuery.data;
  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const currentPage = Math.min(page, totalPages);

  const isFiltered =
    channelId.trim() !== '' ||
    status !== 'all' ||
    source !== 'all' ||
    since !== '' ||
    until !== '';

  return (
    <main className="min-h-screen px-6 py-10">
      <div className="mx-auto max-w-7xl">
        <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-slate-900">
              同步 run 流水
            </h1>
            <p className="mt-1 text-slate-500">
              每次同步 run 的状态、原始报文预览、失败重试。共{' '}
              <span
                className="tabular-nums font-medium text-slate-700"
                data-testid="runs-total"
              >
                {total}
              </span>{' '}
              条 · 当前页{' '}
              <span className="tabular-nums font-medium text-slate-700">
                {currentPage} / {totalPages}
              </span>
              。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Link to="/dashboard">
              <Button variant="secondary" size="sm">
                回看板
              </Button>
            </Link>
          </div>
        </header>

        <Card className="mb-4" title="过滤" description="按通道 / 状态 / 来源 / 时间筛选">
          <div className="flex flex-wrap items-end gap-4">
            <div className="min-w-[14rem]">
              <label
                htmlFor="filter-channel-id"
                className="mb-1 block text-xs font-medium text-slate-500"
              >
                通道 ID
              </label>
              <input
                id="filter-channel-id"
                data-testid="filter-channel-id"
                className="w-full rounded-md border border-slate-300 px-3 py-1.5 font-mono text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                placeholder="如 ch-1"
                value={channelId}
                onChange={(e) => {
                  setChannelId(e.target.value);
                  setPage(1);
                }}
              />
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-slate-500">
                状态
              </span>
              <div className="flex flex-wrap gap-1">
                {STATUS_FILTERS.map((f) => (
                  <Button
                    key={f.value}
                    size="sm"
                    variant={status === f.value ? 'primary' : 'secondary'}
                    data-testid={`runs-filter-status-${f.value}`}
                    onClick={() => {
                      setStatus(f.value);
                      setPage(1);
                    }}
                  >
                    {f.label}
                  </Button>
                ))}
              </div>
            </div>
            <div>
              <span className="mb-1 block text-xs font-medium text-slate-500">
                来源
              </span>
              <div className="flex flex-wrap gap-1">
                {SOURCE_FILTERS.map((f) => (
                  <Button
                    key={f.value}
                    size="sm"
                    variant={source === f.value ? 'primary' : 'secondary'}
                    data-testid={`runs-filter-source-${f.value}`}
                    onClick={() => {
                      setSource(f.value);
                      setPage(1);
                    }}
                  >
                    {f.label}
                  </Button>
                ))}
              </div>
            </div>
            <div className="min-w-[10rem]">
              <label
                htmlFor="filter-since"
                className="mb-1 block text-xs font-medium text-slate-500"
              >
                开始时间
              </label>
              <input
                id="filter-since"
                data-testid="filter-since"
                type="datetime-local"
                className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                value={since}
                onChange={(e) => {
                  setSince(e.target.value);
                  setPage(1);
                }}
              />
            </div>
            <div className="min-w-[10rem]">
              <label
                htmlFor="filter-until"
                className="mb-1 block text-xs font-medium text-slate-500"
              >
                截止时间
              </label>
              <input
                id="filter-until"
                data-testid="filter-until"
                type="datetime-local"
                className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                value={until}
                onChange={(e) => {
                  setUntil(e.target.value);
                  setPage(1);
                }}
              />
            </div>
            <div>
              <Button
                size="sm"
                variant="ghost"
                data-testid="runs-filter-reset"
                onClick={() => {
                  setChannelId('');
                  setStatus('all');
                  setSource('all');
                  setSince('');
                  setUntil('');
                  setPage(1);
                }}
                disabled={!isFiltered}
              >
                清空筛选
              </Button>
            </div>
          </div>
        </Card>

        {actionNote && (
          <p
            data-testid="runs-action-note"
            className="mb-3 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800"
          >
            {actionNote}
          </p>
        )}
        {actionError && (
          <p
            role="alert"
            data-testid="runs-action-error"
            className="mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
          >
            {actionError}
          </p>
        )}

        {listQuery.isLoading ? (
          <div
            data-testid="runs-loading"
            className="rounded-2xl border border-slate-200 bg-white px-6 py-12 text-center text-sm text-slate-500"
          >
            正在加载 run 流水……
          </div>
        ) : listQuery.isError ? (
          <div
            role="alert"
            data-testid="runs-error"
            className="rounded-2xl border border-red-200 bg-red-50 px-5 py-6 text-red-800"
          >
            <p className="mb-1 font-medium">run 流水加载失败</p>
            <p className="text-sm text-red-700">{describeError(listQuery.error)}</p>
          </div>
        ) : (
          <Table<SyncRun>
            columns={[
              {
                key: 'id',
                header: 'run_id',
                width: '10rem',
                render: (run) => (
                  <code
                    className="font-mono text-xs text-slate-700"
                    data-testid={`run-id-${run.id}`}
                  >
                    {run.id.slice(0, 8)}…
                  </code>
                ),
              },
              {
                key: 'channel_id',
                header: '通道',
                width: '8rem',
                render: (run) => (
                  <code className="font-mono text-xs text-slate-600">
                    {run.channel_id}
                  </code>
                ),
              },
              {
                key: 'status',
                header: '状态',
                width: '6rem',
                render: (run) => <StatusBadge status={run.status} />,
              },
              {
                key: 'source',
                header: '来源',
                width: '6rem',
                render: (run) => (
                  <span className="text-xs text-slate-600">
                    {sourceLabel(run.source)}
                  </span>
                ),
              },
              {
                key: 'started_at',
                header: '开始时间',
                width: '12rem',
                render: (run) => (
                  <span className="tabular-nums text-xs text-slate-600">
                    {formatTime(run.started_at)}
                  </span>
                ),
              },
              {
                key: 'counts',
                header: '入 / 出',
                width: '6rem',
                render: (run) => (
                  <span className="tabular-nums text-xs text-slate-700">
                    {run.items_in} / {run.items_out}
                  </span>
                ),
              },
              {
                key: 'duration',
                header: '耗时',
                width: '6rem',
                render: (run) => (
                  <span className="tabular-nums text-xs text-slate-700">
                    {formatDuration(run.duration_ms)}
                  </span>
                ),
              },
              {
                key: 'last_error',
                header: '错误',
                render: (run) => (
                  <span
                    className="font-mono text-xs text-red-600"
                    title={run.last_error ?? ''}
                  >
                    {truncate(run.last_error, 60)}
                  </span>
                ),
              },
              {
                key: 'actions',
                header: '操作',
                width: '8rem',
                render: (run) => (
                  <Button
                    size="sm"
                    variant="secondary"
                    data-testid={`retry-${run.id}`}
                    disabled={retryMutation.isPending}
                    onClick={(e) => {
                      e.stopPropagation();
                      retryMutation.mutate(run);
                    }}
                  >
                    重试
                  </Button>
                ),
              },
            ]}
            rows={items}
            rowKey={(run) => run.id}
            onRowClick={(run) => {
              void navigate({ to: '/runs/$runId', params: { runId: run.id } });
            }}
            emptyText="暂无 run 流水。点击通道页「探活」或等待后台 worker 触发首次同步。"
          />
        )}

        {totalPages > 1 && (
          <div className="mt-4 flex items-center justify-between text-sm text-slate-600">
            <span data-testid="runs-page-indicator">
              第 {currentPage} / {totalPages} 页 · 每页 {PAGE_SIZE} 条 · 共 {total} 条
            </span>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="secondary"
                data-testid="runs-prev-page"
                disabled={currentPage <= 1}
                onClick={() => setPage(currentPage - 1)}
              >
                上一页
              </Button>
              <Button
                size="sm"
                variant="secondary"
                data-testid="runs-next-page"
                disabled={currentPage >= totalPages}
                onClick={() => setPage(currentPage + 1)}
              >
                下一页
              </Button>
            </div>
          </div>
        )}

        <p className="mt-6 text-xs text-slate-500">
          数据来源
          <code className="mx-1 px-1 py-0.5 bg-slate-100 rounded text-slate-700">
            GET /api/v1/runs
          </code>
          ，分页 limit + offset（最大 {MAX_PAGE_SIZE}），时间字段 ISO8601 UTC。
          点行进入详情页「raw_payload preview + 重试」。
        </p>
      </div>
    </main>
  );
}

export default RunsPage;

// Note: isoToLocalInput is exported below for completeness if a future T20 detail page
// wants to surface a local-time picker — keeping the helper in the same module for now
// to avoid a tiny extra file.
export { isoToLocalInput };