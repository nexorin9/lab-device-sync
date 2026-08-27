import { useState, type FormEvent } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';

import { Button } from '@/components/ui/Button';
import {
  channelsApi,
  ApiError,
  type DeviceChannel,
  type DeviceChannelCreate,
  type DeviceChannelUpdate,
  type ChannelProtocol,
} from '@/lib/api';
import { cn } from '@/lib/utils';

/**
 * ChannelForm — 仪器通道登记 / 编辑表单。
 *
 * 校验规则与 backend/app/schemas/channel.py 对齐：
 *   - manufacturer / model：1–64 字符（中英文均可）
 *   - device_serial：1–64 字符，仅 [A-Za-z0-9-_.]
 *   - endpoint：1–256 字符（file:// / tcp://host:port / serial:///dev/ttyUSB0）
 *   - timezone：IANA 名，默认 Asia/Shanghai
 *
 * 编辑态只提交 endpoint / timezone（PATCH 不接受 serial 改动，
 * 与后端 DeviceChannelUpdate 的 extra="forbid" 一致）。
 */

export const PROTOCOL_OPTIONS: { value: ChannelProtocol; label: string }[] = [
  { value: 'astm', label: 'ASTM E1394（串口 / TCP 帧）' },
  { value: 'hl7_oru', label: 'HL7 v2 ORU（结果回传）' },
  { value: 'hl7_orm', label: 'HL7 v2 ORM（医嘱下发）' },
  { value: 'serial', label: '串口原始报文' },
];

const SERIAL_RE = /^[A-Za-z0-9\-_.]+$/;

export interface ChannelFormValues {
  manufacturer: string;
  model: string;
  device_serial: string;
  protocol: ChannelProtocol;
  endpoint: string;
  timezone: string;
}

export const EMPTY_CHANNEL_FORM: ChannelFormValues = {
  manufacturer: '',
  model: '',
  device_serial: '',
  protocol: 'astm',
  endpoint: 'file://',
  timezone: 'Asia/Shanghai',
};

export function validateChannelForm(
  values: ChannelFormValues,
  mode: 'create' | 'edit',
): Record<string, string> {
  const errors: Record<string, string> = {};

  if (mode === 'create') {
    if (!values.manufacturer.trim()) {
      errors.manufacturer = '请填写厂商';
    } else if (values.manufacturer.trim().length > 64) {
      errors.manufacturer = '厂商不超过 64 个字符';
    }

    if (!values.model.trim()) {
      errors.model = '请填写型号';
    } else if (values.model.trim().length > 64) {
      errors.model = '型号不超过 64 个字符';
    }

    const serial = values.device_serial.trim();
    if (!serial) {
      errors.device_serial = '请填写设备序列号';
    } else if (serial.length > 64) {
      errors.device_serial = '序列号不超过 64 个字符';
    } else if (!SERIAL_RE.test(serial)) {
      errors.device_serial = '序列号只能包含字母、数字、- _ .';
    }
  }

  const endpoint = values.endpoint.trim();
  if (!endpoint) {
    errors.endpoint = '请填写端点（如 file:// 或 tcp://10.0.0.9:5150）';
  } else if (endpoint.length > 256) {
    errors.endpoint = '端点不超过 256 个字符';
  }

  const tz = values.timezone.trim();
  if (!tz) {
    errors.timezone = '请填写时区（如 Asia/Shanghai）';
  } else if (tz.length > 64) {
    errors.timezone = '时区不超过 64 个字符';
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

export interface ChannelFormProps {
  /** 传入即为编辑态；不传为新增态。 */
  channel?: DeviceChannel | null;
  onSuccess?: (channel: DeviceChannel) => void;
  onCancel?: () => void;
}

export function ChannelForm({ channel, onSuccess, onCancel }: ChannelFormProps) {
  const mode: 'create' | 'edit' = channel ? 'edit' : 'create';
  const queryClient = useQueryClient();

  const [values, setValues] = useState<ChannelFormValues>(() =>
    channel
      ? {
          manufacturer: channel.manufacturer,
          model: channel.model,
          device_serial: channel.device_serial,
          protocol: channel.protocol,
          endpoint: channel.endpoint,
          timezone: channel.timezone ?? 'Asia/Shanghai',
        }
      : { ...EMPTY_CHANNEL_FORM },
  );
  const [errors, setErrors] = useState<Record<string, string>>({});

  const mutation = useMutation<DeviceChannel, Error, ChannelFormValues>({
    mutationFn: async (v) => {
      if (channel) {
        const payload: DeviceChannelUpdate = {
          endpoint: v.endpoint.trim(),
          timezone: v.timezone.trim(),
        };
        return channelsApi.update(channel.id, payload);
      }
      const payload: DeviceChannelCreate = {
        manufacturer: v.manufacturer.trim(),
        model: v.model.trim(),
        device_serial: v.device_serial.trim(),
        protocol: v.protocol,
        endpoint: v.endpoint.trim(),
        timezone: v.timezone.trim(),
      };
      return channelsApi.create(payload);
    },
    onSuccess: (created) => {
      void queryClient.invalidateQueries({ queryKey: ['channels'] });
      void queryClient.invalidateQueries({ queryKey: ['dashboard', 'coverage'] });
      onSuccess?.(created);
    },
  });

  const setField = (key: keyof ChannelFormValues, value: string) => {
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
    const found = validateChannelForm(values, mode);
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
      data-testid="channel-form"
      data-mode={mode}
      onSubmit={handleSubmit}
      className="space-y-4"
      noValidate
    >
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
        <Field id="manufacturer" label="厂商" error={errors.manufacturer}>
          <input
            id="manufacturer"
            name="manufacturer"
            className={inputClass}
            value={values.manufacturer}
            disabled={mode === 'edit'}
            placeholder="罗氏 / 雅培 / 西门子"
            onChange={(e) => setField('manufacturer', e.target.value)}
          />
        </Field>

        <Field id="model" label="型号" error={errors.model}>
          <input
            id="model"
            name="model"
            className={inputClass}
            value={values.model}
            disabled={mode === 'edit'}
            placeholder="cobas c701"
            onChange={(e) => setField('model', e.target.value)}
          />
        </Field>

        <Field
          id="device_serial"
          label="设备序列号"
          hint="院内资产标签上的序列号，登记后不可修改"
          error={errors.device_serial}
        >
          <input
            id="device_serial"
            name="device_serial"
            className={inputClass}
            value={values.device_serial}
            disabled={mode === 'edit'}
            placeholder="LAB-C701-01"
            onChange={(e) => setField('device_serial', e.target.value)}
          />
        </Field>

        <Field id="protocol" label="协议" error={errors.protocol}>
          <select
            id="protocol"
            name="protocol"
            className={inputClass}
            value={values.protocol}
            disabled={mode === 'edit'}
            onChange={(e) => setField('protocol', e.target.value)}
          >
            {PROTOCOL_OPTIONS.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
        </Field>

        <Field
          id="endpoint"
          label="端点"
          hint="file:// 读取样例目录；tcp://10.0.0.9:5150；serial:///dev/ttyUSB0"
          error={errors.endpoint}
        >
          <input
            id="endpoint"
            name="endpoint"
            className={inputClass}
            value={values.endpoint}
            onChange={(e) => setField('endpoint', e.target.value)}
          />
        </Field>

        <Field id="timezone" label="时区" error={errors.timezone}>
          <input
            id="timezone"
            name="timezone"
            className={inputClass}
            value={values.timezone}
            onChange={(e) => setField('timezone', e.target.value)}
          />
        </Field>
      </div>

      {submitError && (
        <p
          role="alert"
          data-testid="channel-form-error"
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
            data-testid="channel-form-cancel"
          >
            取消
          </Button>
        )}
        <Button
          type="submit"
          disabled={mutation.isPending}
          data-testid="channel-form-submit"
        >
          {mutation.isPending
            ? '提交中…'
            : mode === 'edit'
              ? '保存修改'
              : '登记通道'}
        </Button>
      </div>
    </form>
  );
}

export default ChannelForm;
