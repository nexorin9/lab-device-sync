import { useState } from 'react';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Table } from '@/components/ui/Table';
import { StatusBadge } from '@/components/StatusBadge';
import {
  runsApi,
  ApiError,
  type RawPayload,
  type SyncRun,
  type RunSource,
} from '@/lib/api';
import { cn } from '@/lib/utils';

/**
 * RunDetailPage — 单条同步 run 详情 + RawPayload preview 列表 + 重试。
 *
 * 信息科 / LIS 工程师排查顺序：
 *   1. 看主信息（status / items_in / items_out / duration / last_error / payload 元数据）
 *   2. 看 RawPayload preview（前 4KB 灰底 monospace 截断显示 + hash + size + received_at）
 *   3. 失败时直接点「重试」→ POST /api/v1/runs/{id}/retry → 跳新 run 详情
 *
 * 数据来源：
 *   - GET /api/v1/runs/{id}              主信息（SyncRunOut）
 *   - GET /api/v1/runs/{id}/payloads     RawPayload 列表
 *   - POST /api/v1/runs/{id}/retry       重试入口
 */

const SOURCE_LABEL: Record<RunSource, string> = {
  pull: '定时拉取',
  webhook: 'WebHook 推入',
  manual: '人工重试',
  backfill: '回填',
};

function sourceLabel(source: RunSource | string): string {
  return SOURCE_LABEL[source as RunSource] ?? source;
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

function formatBytes(bytes: number | null): string {
  if (bytes === null || bytes === undefined) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

function truncatePreview(text: string, max = 320): string {
  if (!text) return '—';
  // 截断显示避免单条 preview 撑爆行；title 属性给完整文本供 hover 查看
  if (text.length <= max) return text;
  return text.slice(0, max) + '…';
}

function describeError(err: unknown): string {
  if (err instanceof ApiError) return `${err.code}：${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

interface DetailRowProps {
  label: string;
  children: React.ReactNode;
  testId?: string;
}

function DetailRow({ label, children, testId }: DetailRowProps) {
  return (
    <div
      className="grid grid-cols-3 gap-3 py-2 border-b border-slate-100 last:border-b-0"
      data-testid={testId}
    >
      <dt className="text-xs font-medium text-slate-500 pt-0.5">{label}</dt>
      <dd className="col-span-2 text-sm text-slate-800 break-all">{children}</dd>
    </div>
  );
}

function LoadingSkeleton() {
  return (
    <div
      data-testid="run-detail-loading"
      className="rounded-2xl border border-slate-200 bg-white shadow-sm px-5 py-10 text-center text-sm text-slate-500"
    >
      正在加载 run 详情……
    </div>
  );
}

function ErrorState({ message }: { message: string }) {
  return (
    <div
      role="alert"
      data-testid="run-detail-error"
      className="rounded-2xl border border-red-200 bg-red-50 px-5 py-6 text-red-800"
    >
      <p className="font-medium mb-1">run 详情加载失败</p>
      <p className="text-sm text-red-700">{message}</p>
    </div>
  );
}

export function RunDetailPage() {
  const { runId } = useParams({ from: '/runs/$runId' });
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [actionNote, setActionNote] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const runQuery = useQuery<SyncRun, Error>({
    queryKey: ['runs', 'detail', runId],
    queryFn: () => runsApi.get(runId),
    enabled: Boolean(runId),
  });

  const payloadsQuery = useQuery<RawPayload[], Error>({
    queryKey: ['runs', 'detail', runId, 'payloads'],
    queryFn: () => runsApi.payloads(runId),
    enabled: Boolean(runId),
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['runs'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard', 'coverage'] });
  };

  const retryMutation = useMutation<
    { original_run_id: string; new_run_id: string; channel_id: string; source: RunSource },
    Error,
    void
  >({
    mutationFn: () => runsApi.retry(runId),
    onSuccess: (data) => {
      setActionError(null);
      setActionNote(
        `run ${data.original_run_id.slice(0, 8)}… 已重试，新 run ${data.new_run_id.slice(
          0,
          8,
        )}… 已创建，正在跳转。`,
      );
      refresh();
      // 跳到新 run 的详情页，便于工程师直接看新一次同步结果
      void navigate({
        to: '/runs/$runId',
        params: { runId: data.new_run_id },
      });
    },
    onError: (err) => {
      setActionNote(null);
      setActionError(describeError(err));
    },
  });

  if (runQuery.isLoading) return <LoadingSkeleton />;
  if (runQuery.isError) return <ErrorState message={describeError(runQuery.error)} />;

  const run = runQuery.data;
  if (!run) return <ErrorState message="run 响应为空" />;

  const payloads = payloadsQuery.data ?? [];

  return (
    <main className="min-h-screen px-6 py-10">
      <div className="mx-auto max-w-5xl">
        <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className="text-xs text-slate-500 mb-1">
              <Link
                to="/runs"
                className="hover:text-emerald-700 hover:underline"
              >
                ← 返回 run 流水
              </Link>
            </p>
            <h1 className="text-2xl font-semibold text-slate-900">
              run 详情
            </h1>
            <p className="mt-1 text-slate-500">
              同步 run 的主信息、原始报文预览、失败重试。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Button
              variant="primary"
              size="sm"
              data-testid="run-detail-retry"
              disabled={retryMutation.isPending}
              onClick={() => retryMutation.mutate()}
            >
              {retryMutation.isPending ? '重试中……' : '重试'}
            </Button>
            <Link to="/dashboard">
              <Button variant="secondary" size="sm">
                回看板
              </Button>
            </Link>
          </div>
        </header>

        {actionNote && (
          <p
            data-testid="run-detail-action-note"
            className="mb-3 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800"
          >
            {actionNote}
          </p>
        )}
        {actionError && (
          <p
            role="alert"
            data-testid="run-detail-action-error"
            className="mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
          >
            {actionError}
          </p>
        )}

        <Card
          className="mb-4"
          title="基本信息"
          description="run_id / 通道 / 状态 / 来源 / 起止时间 / 入出 / 耗时"
        >
          <dl>
            <DetailRow label="run_id" testId="run-detail-row-id">
              <code
                className="font-mono text-xs text-slate-700"
                data-testid="run-detail-id"
              >
                {run.id}
              </code>
            </DetailRow>
            <DetailRow label="通道 ID" testId="run-detail-row-channel">
              <code className="font-mono text-xs text-slate-700">
                {run.channel_id}
              </code>
            </DetailRow>
            <DetailRow label="状态" testId="run-detail-row-status">
              <StatusBadge status={run.status} />
            </DetailRow>
            <DetailRow label="来源" testId="run-detail-row-source">
              {sourceLabel(run.source)}
            </DetailRow>
            <DetailRow label="开始时间" testId="run-detail-row-started">
              <span className="tabular-nums">{formatTime(run.started_at)}</span>
            </DetailRow>
            <DetailRow label="结束时间" testId="run-detail-row-finished">
              <span className="tabular-nums">{formatTime(run.finished_at)}</span>
            </DetailRow>
            <DetailRow label="入 / 出" testId="run-detail-row-counts">
              <span className="tabular-nums">
                {run.items_in} / {run.items_out}
              </span>
            </DetailRow>
            <DetailRow label="耗时" testId="run-detail-row-duration">
              <span className="tabular-nums">{formatDuration(run.duration_ms)}</span>
            </DetailRow>
            <DetailRow label="last_error" testId="run-detail-row-last-error">
              {run.last_error ? (
                <pre
                  className={cn(
                    'whitespace-pre-wrap break-words rounded-md bg-red-50 px-2 py-1.5',
                    'font-mono text-xs text-red-700 border border-red-100',
                  )}
                >
                  {run.last_error}
                </pre>
              ) : (
                <span className="text-slate-400">—</span>
              )}
            </DetailRow>
            <DetailRow label="payload_hash" testId="run-detail-row-payload-hash">
              {run.payload_hash ? (
                <code className="font-mono text-xs text-slate-600 break-all">
                  {run.payload_hash}
                </code>
              ) : (
                <span className="text-slate-400">—</span>
              )}
            </DetailRow>
            <DetailRow label="payload 大小" testId="run-detail-row-payload-size">
              <span className="tabular-nums">{formatBytes(run.payload_size)}</span>
            </DetailRow>
          </dl>
        </Card>

        <Card
          className="mb-4"
          title="原始报文预览"
          description={
            payloadsQuery.isLoading
              ? '正在加载……'
              : `共 ${payloads.length} 条原始报文 · preview 仅保留前 4 KB`
          }
        >
          {payloadsQuery.isError ? (
            <div
              role="alert"
              data-testid="payloads-error"
              className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
            >
              {describeError(payloadsQuery.error)}
            </div>
          ) : (
            <Table<RawPayload>
              columns={[
                {
                  key: 'preview',
                  header: 'preview（前 4KB）',
                  render: (p) => (
                    <pre
                      className="font-mono text-xs text-slate-700 whitespace-pre-wrap break-all bg-slate-50 rounded px-2 py-1.5 border border-slate-100 max-w-xl"
                      title={p.preview}
                      data-testid={`payload-preview-${p.id}`}
                    >
                      {truncatePreview(p.preview, 320)}
                    </pre>
                  ),
                },
                {
                  key: 'hash',
                  header: 'hash',
                  width: '14rem',
                  render: (p) => (
                    <code
                      className="font-mono text-xs text-slate-600 break-all"
                      title={p.payload_hash}
                    >
                      {p.payload_hash.slice(0, 16)}…
                    </code>
                  ),
                },
                {
                  key: 'size',
                  header: '大小',
                  width: '6rem',
                  render: (p) => (
                    <span className="tabular-nums text-xs text-slate-700">
                      {formatBytes(p.payload_size)}
                    </span>
                  ),
                },
                {
                  key: 'received_at',
                  header: '接收时间',
                  width: '10rem',
                  render: (p) => (
                    <span className="tabular-nums text-xs text-slate-600">
                      {formatTime(p.received_at)}
                    </span>
                  ),
                },
              ]}
              rows={payloads}
              rowKey={(p) => p.id}
              emptyText="本次 run 未记录原始报文（probe 或空样例目录）。"
            />
          )}
        </Card>

        <p className="mt-6 text-xs text-slate-500">
          数据来源
          <code className="mx-1 px-1 py-0.5 bg-slate-100 rounded text-slate-700">
            GET /api/v1/runs/{runId}
          </code>
          +
          <code className="mx-1 px-1 py-0.5 bg-slate-100 rounded text-slate-700">
            GET /api/v1/runs/{runId}/payloads
          </code>
          + 重试走
          <code className="mx-1 px-1 py-0.5 bg-slate-100 rounded text-slate-700">
            POST /api/v1/runs/{runId}/retry
          </code>
          ，跳到新一次同步的详情页。
        </p>
      </div>
    </main>
  );
}

export default RunDetailPage;
