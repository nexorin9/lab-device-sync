import { useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Table } from '@/components/ui/Table';
import { SubscriptionForm, EVENT_TYPE_OPTIONS } from '@/components/SubscriptionForm';
import {
  subscriptionsApi,
  ApiError,
  type EventSubscription,
  type EventType,
  type DeliveryRecord,
} from '@/lib/api';

/**
 * SubscriptionsPage — 事件订阅页。
 *
 * 信息科工程师在这里登记 / 调整 webhook 订阅，把仪器同步事件（危急值、接通、断开、同步失败）
 * 推到护士站 / HIS 等接收端。点行可展开「投递记录」按 changelog 排查历史推送结果。
 *
 * 主要交互：
 *   - 列表：按 event_type 过滤；每行「推测试」按钮调 POST /subscriptions/{id}/test-push
 *   - 新增表单：target_url + event_type + secret（HMAC-SHA256 签名密钥）
 *   - 删除：二次确认后 DELETE
 *   - 投递记录：展开行内嵌 fetch deliveries → 表格渲染 attempts / status_code / dead_letter
 */

const PAGE_SIZE = 10;

const EVENT_FILTERS: { value: EventType | 'all'; label: string }[] = [
  { value: 'all', label: '全部事件' },
  { value: 'device.critical_value', label: '危急值上报' },
  { value: 'device.connected', label: '通道接通' },
  { value: 'device.disconnected', label: '通道断开' },
  { value: 'device.sync_failed', label: '同步失败' },
];

function eventTypeLabel(eventType: string): string {
  return (
    EVENT_TYPE_OPTIONS.find((o) => o.value === eventType)?.label ?? eventType
  );
}

function formatTime(value: string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? value : d.toLocaleString('zh-CN');
}

function describeError(err: unknown): string {
  if (err instanceof ApiError) return `${err.code}：${err.message}`;
  if (err instanceof Error) return err.message;
  return String(err);
}

interface ModalProps {
  title: string;
  description?: string;
  onClose: () => void;
  children: React.ReactNode;
}

function Modal({ title, description, onClose, children }: ModalProps) {
  return (
    <div
      data-testid="modal-overlay"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/40 px-4"
    >
      <div
        role="dialog"
        aria-label={title}
        className="w-full max-w-2xl rounded-2xl bg-white shadow-xl"
      >
        <header className="flex items-start justify-between border-b border-slate-100 px-5 py-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">{title}</h2>
            {description && (
              <p className="mt-1 text-sm text-slate-500">{description}</p>
            )}
          </div>
          <Button variant="ghost" size="sm" onClick={onClose} data-testid="modal-close">
            关闭
          </Button>
        </header>
        <div className="px-5 py-4">{children}</div>
      </div>
    </div>
  );
}

interface DeliveryListProps {
  subscriptionId: string;
}

function DeliveryList({ subscriptionId }: DeliveryListProps) {
  const deliveriesQuery = useQuery<DeliveryRecord[], Error>({
    queryKey: ['subscriptions', 'deliveries', subscriptionId],
    queryFn: () => subscriptionsApi.deliveries(subscriptionId, 20),
  });

  if (deliveriesQuery.isLoading) {
    return (
      <div
        data-testid={`deliveries-loading-${subscriptionId}`}
        className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-500"
      >
        加载投递记录…
      </div>
    );
  }
  if (deliveriesQuery.isError) {
    return (
      <div
        role="alert"
        data-testid={`deliveries-error-${subscriptionId}`}
        className="rounded-md border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700"
      >
        {describeError(deliveriesQuery.error)}
      </div>
    );
  }

  const records = deliveriesQuery.data ?? [];
  if (records.length === 0) {
    return (
      <div
        data-testid={`deliveries-empty-${subscriptionId}`}
        className="rounded-md border border-dashed border-slate-200 bg-slate-50 px-3 py-2 text-xs text-slate-500"
      >
        本订阅暂无投递记录；可点「推测试」触发一次模拟推送。
      </div>
    );
  }

  return (
    <Table<DeliveryRecord>
      columns={[
        {
          key: 'when',
          header: '投递时间',
          width: '11rem',
          render: (r) => (
            <span className="tabular-nums text-xs text-slate-600">
              {formatTime(r.created_at)}
            </span>
          ),
        },
        {
          key: 'event',
          header: '事件',
          render: (r) => (
            <span className="text-xs text-slate-600">{r.event_type}</span>
          ),
        },
        {
          key: 'attempt',
          header: '尝试',
          width: '5rem',
          render: (r) => (
            <span className="tabular-nums text-xs">{r.attempt}</span>
          ),
        },
        {
          key: 'status',
          header: '状态码',
          width: '6rem',
          render: (r) => (
            <span
              data-testid={`delivery-status-${subscriptionId}`}
              data-status-code={r.status_code ?? 'none'}
              className={
                r.status_code === null
                  ? 'text-xs text-slate-400'
                  : r.status_code >= 200 && r.status_code < 300
                    ? 'text-xs font-medium text-emerald-700'
                    : 'text-xs font-medium text-red-700'
              }
            >
              {r.status_code ?? '—'}
            </span>
          ),
        },
        {
          key: 'dead_letter',
          header: '死信',
          width: '4rem',
          render: (r) =>
            r.dead_letter ? (
              <span className="rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700">
                是
              </span>
            ) : (
              <span className="text-xs text-slate-400">否</span>
            ),
        },
      ]}
      rows={records}
      rowKey={(r) => `${r.subscription_id ?? 'sub'}-${r.created_at}-${r.attempt}`}
      emptyText="本订阅暂无投递记录。"
    />
  );
}

export function SubscriptionsPage() {
  const [eventTypeFilter, setEventTypeFilter] = useState<EventType | 'all'>(
    'all',
  );
  const [page, setPage] = useState(1);
  const [createOpen, setCreateOpen] = useState(false);
  const [deleting, setDeleting] = useState<EventSubscription | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);
  const [actionNote, setActionNote] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [testPushResult, setTestPushResult] = useState<
    Record<string, { ok: boolean; message: string }>
  >({});

  const queryClient = useQueryClient();

  const listQuery = useQuery<EventSubscription[], Error>({
    queryKey: ['subscriptions', eventTypeFilter],
    queryFn: () =>
      subscriptionsApi.list(
        eventTypeFilter === 'all' ? undefined : { event_type: eventTypeFilter },
      ) as Promise<EventSubscription[]>,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['subscriptions'] });
    if (expandedId) {
      void queryClient.invalidateQueries({
        queryKey: ['subscriptions', 'deliveries', expandedId],
      });
    }
  };

  const testPushMutation = useMutation({
    mutationFn: (sub: EventSubscription) =>
      subscriptionsApi.testPush(sub.id),
    onSuccess: (outcome, sub) => {
      setActionError(null);
      const msg = outcome.delivered
        ? `推测试成功：${outcome.status_code}（尝试 ${outcome.attempt} 次）`
        : outcome.dead_letter
          ? `推测试已死信：尝试 ${outcome.attempt} 次仍未送达`
          : `推测试未送达：${outcome.error ?? '未知错误'}`;
      setTestPushResult((prev) => ({
        ...prev,
        [sub.id]: {
          ok: outcome.delivered,
          message: `${eventTypeLabel(sub.event_type)} · ${msg}`,
        },
      }));
      void queryClient.invalidateQueries({
        queryKey: ['subscriptions', 'deliveries', sub.id],
      });
    },
    onError: (err, sub) => {
      setActionNote(null);
      const msg = describeError(err);
      setActionError(msg);
      setTestPushResult((prev) => ({
        ...prev,
        [sub.id]: { ok: false, message: msg },
      }));
    },
  });

  const deleteMutation = useMutation<void, Error, EventSubscription>({
    mutationFn: (sub) => subscriptionsApi.delete(sub.id),
    onSuccess: (_void, sub) => {
      setActionError(null);
      setActionNote(`订阅 ${sub.id}（${eventTypeLabel(sub.event_type)}）已删除。`);
      if (expandedId === sub.id) {
        setExpandedId(null);
      }
      setDeleting(null);
      refresh();
    },
    onError: (err) => {
      setActionNote(null);
      setActionError(describeError(err));
    },
  });

  const toggleExpand = useMutation({
    mutationFn: async (sub: EventSubscription) => {
      // No-op mutation to leverage async handle for cleaner UX
      await Promise.resolve();
      return sub;
    },
    onSuccess: (sub) => {
      setExpandedId((prev) => (prev === sub.id ? null : sub.id));
    },
  });

  const subscriptions = listQuery.data ?? [];

  const pageCount = Math.max(1, Math.ceil(subscriptions.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const pageRows = subscriptions.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );

  const busyId = testPushMutation.isPending
    ? testPushMutation.variables?.id
    : undefined;

  return (
    <main className="min-h-screen px-6 py-10">
      <div className="mx-auto max-w-6xl">
        <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-slate-900">事件订阅</h1>
            <p className="mt-1 text-slate-500">
              把危急值等四类事件推到护士站 / HIS webhook。共{' '}
              <span className="tabular-nums font-medium text-slate-700">
                {subscriptions.length}
              </span>{' '}
              条订阅。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Link to="/dashboard">
              <Button variant="secondary" size="sm">
                回看板
              </Button>
            </Link>
            <Button
              data-testid="subscriptions-create-open"
              onClick={() => setCreateOpen(true)}
            >
              新增订阅
            </Button>
          </div>
        </header>

        <Card className="mb-4">
          <div className="flex flex-wrap items-end gap-4">
            <div>
              <span className="mb-1 block text-xs font-medium text-slate-500">
                事件类型
              </span>
              <div className="flex flex-wrap gap-1">
                {EVENT_FILTERS.map((f) => (
                  <Button
                    key={f.value}
                    size="sm"
                    variant={
                      eventTypeFilter === f.value ? 'primary' : 'secondary'
                    }
                    data-testid={`filter-event-${f.value}`}
                    onClick={() => {
                      setEventTypeFilter(f.value);
                      setPage(1);
                    }}
                  >
                    {f.label}
                  </Button>
                ))}
              </div>
            </div>
          </div>
        </Card>

        {actionNote && (
          <p
            data-testid="subscriptions-action-note"
            className="mb-3 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800"
          >
            {actionNote}
          </p>
        )}
        {actionError && (
          <p
            role="alert"
            data-testid="subscriptions-action-error"
            className="mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
          >
            {actionError}
          </p>
        )}

        {listQuery.isLoading ? (
          <div
            data-testid="subscriptions-loading"
            className="rounded-2xl border border-slate-200 bg-white px-6 py-12 text-center text-sm text-slate-500"
          >
            正在加载订阅列表……
          </div>
        ) : listQuery.isError ? (
          <div
            role="alert"
            data-testid="subscriptions-error"
            className="rounded-2xl border border-red-200 bg-red-50 px-5 py-6 text-red-800"
          >
            <p className="mb-1 font-medium">订阅列表加载失败</p>
            <p className="text-sm text-red-700">
              {describeError(listQuery.error)}
            </p>
          </div>
        ) : (
          <Table<EventSubscription>
            columns={[
              {
                key: 'event_type',
                header: '事件',
                render: (s) => (
                  <div>
                    <p className="font-medium text-slate-800">
                      {eventTypeLabel(s.event_type)}
                    </p>
                    <p className="font-mono text-xs text-slate-400">
                      {s.event_type}
                    </p>
                  </div>
                ),
              },
              {
                key: 'target_url',
                header: '接收端点',
                render: (s) => (
                  <p
                    className="break-all font-mono text-xs text-slate-600"
                    title={s.target_url}
                  >
                    {s.target_url}
                  </p>
                ),
              },
              {
                key: 'enabled',
                header: '启用',
                width: '5rem',
                render: (s) =>
                  s.enabled ? (
                    <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-xs font-medium text-emerald-700">
                      启用
                    </span>
                  ) : (
                    <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-medium text-slate-500">
                      停用
                    </span>
                  ),
              },
              {
                key: 'last_delivery',
                header: '最近投递',
                width: '11rem',
                render: (s) => (
                  <div className="text-xs text-slate-600">
                    <p className="tabular-nums">
                      {formatTime(s.last_delivery_at)}
                    </p>
                    {s.last_delivery_status !== null ? (
                      <p
                        className={
                          s.last_delivery_status >= 200 &&
                          s.last_delivery_status < 300
                            ? 'font-medium text-emerald-700'
                            : 'font-medium text-red-700'
                        }
                      >
                        HTTP {s.last_delivery_status}
                      </p>
                    ) : (
                      <p className="text-slate-400">未投递</p>
                    )}
                    {s.last_dead_letter && (
                      <p className="text-red-600">死信：{s.last_dead_letter}</p>
                    )}
                  </div>
                ),
              },
              {
                key: 'actions',
                header: '操作',
                width: '14rem',
                render: (s) => (
                  <div className="flex flex-wrap gap-1">
                    <Button
                      size="sm"
                      data-testid={`test-push-${s.id}`}
                      disabled={busyId === s.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        testPushMutation.mutate(s);
                      }}
                    >
                      {busyId === s.id ? '推送中…' : '推测试'}
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      data-testid={`toggle-deliveries-${s.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleExpand.mutate(s);
                      }}
                    >
                      {expandedId === s.id ? '收起记录' : '投递记录'}
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      data-testid={`delete-${s.id}`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setDeleting(s);
                      }}
                    >
                      删除
                    </Button>
                  </div>
                ),
              },
            ]}
            rows={pageRows}
            rowKey={(s) => s.id}
            emptyText="暂无订阅，点击右上角「新增订阅」登记一个 webhook。"
          />
        )}

        {pageCount > 1 && (
          <div className="mt-4 flex items-center justify-between text-sm text-slate-600">
            <span data-testid="subscriptions-page-indicator">
              第 {currentPage} / {pageCount} 页
            </span>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="secondary"
                data-testid="subscriptions-prev-page"
                disabled={currentPage <= 1}
                onClick={() => setPage(currentPage - 1)}
              >
                上一页
              </Button>
              <Button
                size="sm"
                variant="secondary"
                data-testid="subscriptions-next-page"
                disabled={currentPage >= pageCount}
                onClick={() => setPage(currentPage + 1)}
              >
                下一页
              </Button>
            </div>
          </div>
        )}

        {expandedId && (
          <div className="mt-6">
            <Card
              title="投递记录"
              description="该订阅每次 dispatch 写入的 changelog：尝试次数、状态码、死信标记"
            >
              <DeliveryList subscriptionId={expandedId} />
            </Card>
          </div>
        )}

        {Object.entries(testPushResult).length > 0 && (
          <div className="mt-6">
            <Card title="最近推测试结果" description="每条订阅最近一次连通性自检">
              <ul className="space-y-1 text-xs">
                {Object.entries(testPushResult).map(([id, r]) => (
                  <li
                    key={id}
                    data-testid={`test-push-result-${id}`}
                    className={
                      r.ok
                        ? 'rounded-md bg-emerald-50 px-3 py-1.5 text-emerald-800'
                        : 'rounded-md bg-red-50 px-3 py-1.5 text-red-700'
                    }
                  >
                    {id.slice(0, 8)}：{r.message}
                  </li>
                ))}
              </ul>
            </Card>
          </div>
        )}

        {createOpen && (
          <Modal
            title="登记事件订阅"
            description="填写接收端点 URL、事件类型与签名密钥；接收方按 X-LDS-Signature 验签"
            onClose={() => setCreateOpen(false)}
          >
            <SubscriptionForm
              onCancel={() => setCreateOpen(false)}
              onSuccess={(created) => {
                setCreateOpen(false);
                setActionError(null);
                setActionNote(
                  `${eventTypeLabel(created.event_type)} 订阅已登记到 ${created.target_url}。`,
                );
                refresh();
              }}
            />
          </Modal>
        )}

        {deleting && (
          <Modal title="删除订阅" onClose={() => setDeleting(null)}>
            <p className="mb-4 text-sm text-slate-700">
              确认删除「{eventTypeLabel(deleting.event_type)} →{' '}
              <span className="font-mono text-xs">{deleting.target_url}</span>
              」？删除后接收端将不再收到推送。
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="secondary" onClick={() => setDeleting(null)}>
                取消
              </Button>
              <Button
                variant="danger"
                data-testid="confirm-delete"
                disabled={deleteMutation.isPending}
                onClick={() => deleteMutation.mutate(deleting)}
              >
                {deleteMutation.isPending ? '删除中…' : '确认删除'}
              </Button>
            </div>
          </Modal>
        )}
      </div>
    </main>
  );
}

export default SubscriptionsPage;