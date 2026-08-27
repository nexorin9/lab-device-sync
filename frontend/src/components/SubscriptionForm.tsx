import { useState, type FormEvent } from 'react';
import { useMutation } from '@tanstack/react-query';

import { Button } from '@/components/ui/Button';
import {
  subscriptionsApi,
  ApiError,
  type EventSubscription,
  type EventSubscriptionCreate,
  type EventType,
} from '@/lib/api';
import { cn } from '@/lib/utils';

/**
 * SubscriptionForm — 事件订阅登记表单（仅新增；订阅登记后通常不再编辑，
 * 改 endpoint / secret 直接 delete + create 即可，避免累积错误历史）。
 *
 * 校验规则与 backend/app/schemas/subscription.py 对齐：
 *   - target_url：1–512 字符，必须 http:// 或 https:// 开头
 *   - event_type：四类注册事件之一（device.critical_value / connected / disconnected / sync_failed）
 *   - secret：8–128 字符（HMAC-SHA256 签名密钥，接收方复算用）
 */

export const EVENT_TYPE_OPTIONS: { value: EventType; label: string; hint: string }[] = [
  {
    value: 'device.critical_value',
    label: '危急值上报',
    hint: 'LIS 仪器回传的危急值结果（含检验项目 + 数值 + 危急旗标）',
  },
  {
    value: 'device.connected',
    label: '通道接通',
    hint: '仪器通道探活成功、进入 active 状态时触发',
  },
  {
    value: 'device.disconnected',
    label: '通道断开',
    hint: '仪器通道心跳失败、进入 disconnected 状态时触发',
  },
  {
    value: 'device.sync_failed',
    label: '同步失败',
    hint: '单次同步 run 收尾为 failed 时触发（含 last_error）',
  },
];

const SECRET_RE = /^.{8,128}$/;

export interface SubscriptionFormValues {
  target_url: string;
  event_type: EventType;
  secret: string;
}

export const EMPTY_SUBSCRIPTION_FORM: SubscriptionFormValues = {
  target_url: '',
  event_type: 'device.critical_value',
  secret: '',
};

export function validateSubscriptionForm(
  values: SubscriptionFormValues,
): Record<string, string> {
  const errors: Record<string, string> = {};

  const url = values.target_url.trim();
  if (!url) {
    errors.target_url = '请填写 webhook 接收端点 URL';
  } else if (url.length > 512) {
    errors.target_url = 'URL 不超过 512 个字符';
  } else if (!/^https?:\/\//.test(url)) {
    errors.target_url = 'URL 必须以 http:// 或 https:// 开头';
  }

  const secret = values.secret;
  if (!secret) {
    errors.secret = '请填写签名密钥';
  } else if (!SECRET_RE.test(secret)) {
    errors.secret = '签名密钥长度需在 8–128 个字符之间';
  }

  return errors;
}

interface FieldProps {
  id: string;
  label: string;
  hint?: string;
  error?: string;
  children: React.ReactNode;
}

function Field({ id, label, hint, error, children }: FieldProps) {
  return (
    <div className="space-y-1">
      <label htmlFor={id} className="block text-sm font-medium text-slate-700">
        {label}
      </label>
      {children}
      {error ? (
        <p
          role="alert"
          data-testid={`field-error-${id}`}
          className="text-xs text-red-600"
        >
          {error}
        </p>
      ) : (
        hint && <p className="text-xs text-slate-400">{hint}</p>
      )}
    </div>
  );
}

const inputClass =
  'w-full rounded-md border border-slate-300 px-3 py-2 text-sm text-slate-900 ' +
  'focus:outline-none focus:ring-2 focus:ring-emerald-500 disabled:bg-slate-50 disabled:text-slate-400';

export interface SubscriptionFormProps {
  onSuccess?: (subscription: EventSubscription) => void;
  onCancel?: () => void;
}

export function SubscriptionForm({
  onSuccess,
  onCancel,
}: SubscriptionFormProps) {
  const [values, setValues] = useState<SubscriptionFormValues>({
    ...EMPTY_SUBSCRIPTION_FORM,
  });
  const [errors, setErrors] = useState<Record<string, string>>({});

  const mutation = useMutation<EventSubscription, Error, SubscriptionFormValues>({
    mutationFn: (v) =>
      subscriptionsApi.create({
        target_url: v.target_url.trim(),
        event_type: v.event_type,
        secret: v.secret,
        enabled: true,
      }),
    onSuccess: (created) => {
      onSuccess?.(created);
    },
  });

  const setField = <K extends keyof SubscriptionFormValues>(
    key: K,
    value: SubscriptionFormValues[K],
  ) => {
    setValues((prev) => ({ ...prev, [key]: value }));
    setErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const found = validateSubscriptionForm(values);
    setErrors(found);
    if (Object.keys(found).length > 0) return;
    mutation.mutate(values);
  };

  const submitError = mutation.error
    ? mutation.error instanceof ApiError
      ? `${mutation.error.code}：${mutation.error.message}`
      : mutation.error.message
    : null;

  return (
    <form
      data-testid="subscription-form"
      onSubmit={handleSubmit}
      className="space-y-4"
      noValidate
    >
      <Field id="target_url" label="接收端点 URL" error={errors.target_url}>
        <input
          id="target_url"
          name="target_url"
          className={inputClass}
          value={values.target_url}
          placeholder="https://nurse-station.local/webhook/lds"
          onChange={(e) => setField('target_url', e.target.value)}
        />
      </Field>

      <Field id="event_type" label="事件类型" error={errors.event_type}>
        <select
          id="event_type"
          name="event_type"
          className={inputClass}
          value={values.event_type}
          onChange={(e) => setField('event_type', e.target.value as EventType)}
        >
          {EVENT_TYPE_OPTIONS.map((o) => (
            <option key={o.value} value={o.value}>
              {o.label}
            </option>
          ))}
        </select>
      </Field>

      <Field
        id="secret"
        label="签名密钥（HMAC-SHA256）"
        hint="8–128 字符；接收方用同一密钥复算 X-LDS-Signature 校验"
        error={errors.secret}
      >
        <input
          id="secret"
          name="secret"
          className={inputClass}
          type="password"
          autoComplete="off"
          value={values.secret}
          placeholder="wh_***"
          onChange={(e) => setField('secret', e.target.value)}
        />
      </Field>

      {submitError && (
        <p
          role="alert"
          data-testid="subscription-form-error"
          className={cn(
            'rounded-md border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700',
          )}
        >
          {submitError}
        </p>
      )}

      <div className="flex items-center justify-end gap-2 pt-2">
        {onCancel && (
          <Button
            variant="secondary"
            onClick={onCancel}
            data-testid="subscription-form-cancel"
          >
            取消
          </Button>
        )}
        <Button
          type="submit"
          disabled={mutation.isPending}
          data-testid="subscription-form-submit"
        >
          {mutation.isPending ? '登记中…' : '登记订阅'}
        </Button>
      </div>
    </form>
  );
}

export default SubscriptionForm;