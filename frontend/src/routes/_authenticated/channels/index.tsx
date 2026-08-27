import { useMemo, useState } from 'react';
import { Link, useSearch } from '@tanstack/react-router';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

import { Card } from '@/components/ui/Card';
import { Button } from '@/components/ui/Button';
import { Table } from '@/components/ui/Table';
import { StatusBadge } from '@/components/StatusBadge';
import { ChannelForm, PROTOCOL_OPTIONS } from '@/components/ChannelForm';
import {
  channelsApi,
  ApiError,
  type ChannelStatus,
  type DeviceChannel,
} from '@/lib/api';

/**
 * ChannelsPage — 通道管理页。
 *
 * 工程师在这里登记一台仪器通道（厂商 / 型号 / 序列号 / 协议 / 端点），
 * 并对单条通道执行「探活」「重置」「删除」。
 *
 * 所有状态变更都走后端 state_machine：
 *   - 探活  POST /api/v1/channels/{id}/probe  → active / error
 *   - 重置  POST /api/v1/channels/{id}/reset  → pending（任意态可重置）
 *   - 删除  DELETE /api/v1/channels/{id}
 * 非法迁移由后端返回 422，本页原样展示错误码与说明，不在前端二次判定。
 */

const PAGE_SIZE = 10;

const STATUS_FILTERS: { value: ChannelStatus | 'all'; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'active', label: '在用' },
  { value: 'error', label: '异常' },
  { value: 'disconnected', label: '已断开' },
  { value: 'pending', label: '待激活' },
];

function protocolLabel(protocol: string): string {
  return PROTOCOL_OPTIONS.find((o) => o.value === protocol)?.label ?? protocol;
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

export function ChannelsPage() {
  const search = useSearch({ strict: false }) as { status?: string } | undefined;
  const initialStatus = STATUS_FILTERS.some((f) => f.value === search?.status)
    ? (search?.status as ChannelStatus)
    : 'all';

  const [statusFilter, setStatusFilter] = useState<ChannelStatus | 'all'>(
    initialStatus,
  );
  const [manufacturerFilter, setManufacturerFilter] = useState('');
  const [page, setPage] = useState(1);
  const [createOpen, setCreateOpen] = useState(false);
  const [editing, setEditing] = useState<DeviceChannel | null>(null);
  const [deleting, setDeleting] = useState<DeviceChannel | null>(null);
  const [actionNote, setActionNote] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const queryClient = useQueryClient();

  const listQuery = useQuery<DeviceChannel[], Error>({
    queryKey: ['channels', statusFilter],
    queryFn: () =>
      channelsApi.list(
        statusFilter === 'all' ? undefined : { status: statusFilter },
      ) as Promise<DeviceChannel[]>,
  });

  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['channels'] });
    void queryClient.invalidateQueries({ queryKey: ['dashboard', 'coverage'] });
  };

  const probeMutation = useMutation<DeviceChannel, Error, DeviceChannel>({
    mutationFn: (ch) => channelsApi.probe(ch.id),
    onSuccess: (ch) => {
      setActionError(null);
      setActionNote(
        ch.status === 'active'
          ? `通道 ${ch.device_serial} 探活成功，已置为在用。`
          : `通道 ${ch.device_serial} 探活未通过，当前状态：${ch.status}。`,
      );
      refresh();
    },
    onError: (err) => {
      setActionNote(null);
      setActionError(describeError(err));
    },
  });

  const resetMutation = useMutation<DeviceChannel, Error, DeviceChannel>({
    mutationFn: (ch) => channelsApi.reset(ch.id),
    onSuccess: (ch) => {
      setActionError(null);
      setActionNote(`通道 ${ch.device_serial} 已重置为待激活，可重新探活。`);
      refresh();
    },
    onError: (err) => {
      setActionNote(null);
      setActionError(describeError(err));
    },
  });

  const deleteMutation = useMutation<void, Error, DeviceChannel>({
    mutationFn: (ch) => channelsApi.delete(ch.id),
    onSuccess: (_void, ch) => {
      setActionError(null);
      setActionNote(`通道 ${ch.device_serial} 已删除。`);
      setDeleting(null);
      refresh();
    },
    onError: (err) => {
      setActionNote(null);
      setActionError(describeError(err));
    },
  });

  const channels = listQuery.data ?? [];

  const filtered = useMemo(() => {
    const kw = manufacturerFilter.trim();
    if (!kw) return channels;
    return channels.filter((c) => c.manufacturer.includes(kw));
  }, [channels, manufacturerFilter]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const pageRows = filtered.slice(
    (currentPage - 1) * PAGE_SIZE,
    currentPage * PAGE_SIZE,
  );

  const busyId =
    probeMutation.isPending
      ? probeMutation.variables?.id
      : resetMutation.isPending
        ? resetMutation.variables?.id
        : undefined;

  return (
    <main className="min-h-screen px-6 py-10">
      <div className="mx-auto max-w-6xl">
        <header className="mb-6 flex flex-wrap items-end justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold text-slate-900">通道管理</h1>
            <p className="mt-1 text-slate-500">
              登记一台仪器通道，随时探活、重置或下线。共{' '}
              <span className="tabular-nums font-medium text-slate-700">
                {filtered.length}
              </span>{' '}
              条。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <Link to="/dashboard">
              <Button variant="secondary" size="sm">
                回看板
              </Button>
            </Link>
            <Button
              data-testid="channels-create-open"
              onClick={() => setCreateOpen(true)}
            >
              新增通道
            </Button>
          </div>
        </header>

        <Card className="mb-4">
          <div className="flex flex-wrap items-end gap-4">
            <div>
              <span className="mb-1 block text-xs font-medium text-slate-500">
                状态
              </span>
              <div className="flex flex-wrap gap-1">
                {STATUS_FILTERS.map((f) => (
                  <Button
                    key={f.value}
                    size="sm"
                    variant={statusFilter === f.value ? 'primary' : 'secondary'}
                    data-testid={`filter-status-${f.value}`}
                    onClick={() => {
                      setStatusFilter(f.value);
                      setPage(1);
                    }}
                  >
                    {f.label}
                  </Button>
                ))}
              </div>
            </div>
            <div className="min-w-[12rem]">
              <label
                htmlFor="filter-manufacturer"
                className="mb-1 block text-xs font-medium text-slate-500"
              >
                厂商关键字
              </label>
              <input
                id="filter-manufacturer"
                data-testid="filter-manufacturer"
                className="w-full rounded-md border border-slate-300 px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-500"
                placeholder="按厂商筛选"
                value={manufacturerFilter}
                onChange={(e) => {
                  setManufacturerFilter(e.target.value);
                  setPage(1);
                }}
              />
            </div>
          </div>
        </Card>

        {actionNote && (
          <p
            data-testid="channels-action-note"
            className="mb-3 rounded-md border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800"
          >
            {actionNote}
          </p>
        )}
        {actionError && (
          <p
            role="alert"
            data-testid="channels-action-error"
            className="mb-3 rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700"
          >
            {actionError}
          </p>
        )}

        {listQuery.isLoading ? (
          <div
            data-testid="channels-loading"
            className="rounded-2xl border border-slate-200 bg-white px-6 py-12 text-center text-sm text-slate-500"
          >
            正在加载通道列表……
          </div>
        ) : listQuery.isError ? (
          <div
            role="alert"
            data-testid="channels-error"
            className="rounded-2xl border border-red-200 bg-red-50 px-5 py-6 text-red-800"
          >
            <p className="mb-1 font-medium">通道列表加载失败</p>
            <p className="text-sm text-red-700">
              {describeError(listQuery.error)}
            </p>
          </div>
        ) : (
          <Table<DeviceChannel>
            columns={[
              {
                key: 'device',
                header: '仪器',
                render: (c) => (
                  <div>
                    <p className="font-medium text-slate-800">
                      {c.manufacturer} {c.model}
                    </p>
                    <p className="text-xs text-slate-500">
                      序列号 {c.device_serial}
                    </p>
                  </div>
                ),
              },
              {
                key: 'protocol',
                header: '协议 / 端点',
                render: (c) => (
                  <div className="text-xs text-slate-600">
                    <p>{protocolLabel(c.protocol)}</p>
                    <p className="font-mono text-slate-400">{c.endpoint}</p>
                  </div>
                ),
              },
              {
                key: 'status',
                header: '状态',
                width: '7rem',
                render: (c) => <StatusBadge status={c.status} />,
              },
              {
                key: 'last_synced_at',
                header: '最近同步',
                width: '12rem',
                render: (c) => (
                  <span className="tabular-nums text-xs text-slate-600">
                    {formatTime(c.last_synced_at)}
                  </span>
                ),
              },
              {
                key: 'actions',
                header: '操作',
                width: '16rem',
                render: (c) => (
                  <div className="flex flex-wrap gap-1">
                    <Button
                      size="sm"
                      data-testid={`probe-${c.device_serial}`}
                      disabled={busyId === c.id}
                      onClick={() => probeMutation.mutate(c)}
                    >
                      探活
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      data-testid={`reset-${c.device_serial}`}
                      disabled={busyId === c.id}
                      onClick={() => resetMutation.mutate(c)}
                    >
                      重置
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      data-testid={`edit-${c.device_serial}`}
                      onClick={() => setEditing(c)}
                    >
                      编辑
                    </Button>
                    <Button
                      size="sm"
                      variant="danger"
                      data-testid={`delete-${c.device_serial}`}
                      onClick={() => setDeleting(c)}
                    >
                      删除
                    </Button>
                  </div>
                ),
              },
            ]}
            rows={pageRows}
            rowKey={(c) => c.id}
            emptyText="暂无通道，点击右上角「新增通道」登记一台仪器。"
          />
        )}

        {pageCount > 1 && (
          <div className="mt-4 flex items-center justify-between text-sm text-slate-600">
            <span data-testid="channels-page-indicator">
              第 {currentPage} / {pageCount} 页
            </span>
            <div className="flex gap-2">
              <Button
                size="sm"
                variant="secondary"
                data-testid="channels-prev-page"
                disabled={currentPage <= 1}
                onClick={() => setPage(currentPage - 1)}
              >
                上一页
              </Button>
              <Button
                size="sm"
                variant="secondary"
                data-testid="channels-next-page"
                disabled={currentPage >= pageCount}
                onClick={() => setPage(currentPage + 1)}
              >
                下一页
              </Button>
            </div>
          </div>
        )}

        {createOpen && (
          <Modal
            title="登记仪器通道"
            description="填写厂商、型号、序列号与协议；登记后先探活再由后台按计划拉取。"
            onClose={() => setCreateOpen(false)}
          >
            <ChannelForm
              onCancel={() => setCreateOpen(false)}
              onSuccess={(ch) => {
                setCreateOpen(false);
                setActionError(null);
                setActionNote(
                  `通道 ${ch.manufacturer} ${ch.model}（${ch.device_serial}）已登记，当前状态：待激活。`,
                );
              }}
            />
          </Modal>
        )}

        {editing && (
          <Modal
            title={`编辑通道 ${editing.device_serial}`}
            description="序列号与协议登记后不可修改；如需换协议请删除后重新登记。"
            onClose={() => setEditing(null)}
          >
            <ChannelForm
              channel={editing}
              onCancel={() => setEditing(null)}
              onSuccess={(ch) => {
                setEditing(null);
                setActionError(null);
                setActionNote(`通道 ${ch.device_serial} 已保存修改。`);
              }}
            />
          </Modal>
        )}

        {deleting && (
          <Modal
            title="删除通道"
            onClose={() => setDeleting(null)}
          >
            <p className="mb-4 text-sm text-slate-700">
              确认删除 {deleting.manufacturer} {deleting.model}（序列号{' '}
              {deleting.device_serial}）？已同步的检验结果不会被删除。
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

export default ChannelsPage;
