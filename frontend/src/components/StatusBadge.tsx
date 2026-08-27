import { STATUS_BADGE_CLASS, STATUS_LABELS_ZH } from '@/lib/api';
import { cn } from '@/lib/utils';

export interface StatusBadgeProps {
  status: string;
  className?: string;
}

/**
 * StatusBadge — 状态徽章。
 * 配色 / 标签严格对齐 backend.app.services.state_machine.RUN_STATUS_CLASSES，
 * 与 frontend/lib/api.STATUS_BADGE_CLASS / STATUS_LABELS_ZH 共享字典。
 */
export function StatusBadge({ status, className }: StatusBadgeProps) {
  const cls = STATUS_BADGE_CLASS[status] ?? 'bg-slate-100 text-slate-700 border-slate-200';
  const label = STATUS_LABELS_ZH[status] ?? status;
  return (
    <span
      data-testid="status-badge"
      data-status={status}
      className={cn(
        'inline-flex items-center px-2 py-0.5 rounded-full border text-xs font-medium',
        cls,
        className,
      )}
    >
      {label}
    </span>
  );
}
