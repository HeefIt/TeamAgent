import { useId } from 'react';

export const capabilityStatuses = {
  independent: '已有独立交付证据',
  collaborative: '已有协作交付证据',
  practicing: '有学习或实践经历，待验证',
  insufficient: '信息不足',
  needs_recheck: '需要重新确认',
} as const;
export type ReviewerStatus = Exclude<
  keyof typeof capabilityStatuses,
  'needs_recheck'
>;
export const privacyLabel = '已检查描述中没有客户名称、报价和受限项目细节';

export function StatusSelect({
  value,
  onChange,
  required = true,
  current,
}: {
  value: ReviewerStatus | '';
  onChange(value: ReviewerStatus | ''): void;
  required?: boolean;
  current?: keyof typeof capabilityStatuses | null;
}) {
  return (
    <label>
      能力状态
      <select
        required={required}
        value={value}
        onChange={(e) => onChange(e.target.value as ReviewerStatus | '')}
      >
        <option value="">
          {current
            ? `沿用当前状态：${capabilityStatuses[current]}`
            : '请选择能力状态'}
        </option>
        {Object.entries(capabilityStatuses)
          .filter(([key]) => key !== 'needs_recheck')
          .map(([key, label]) => (
            <option key={key} value={key}>
              {label}
            </option>
          ))}
      </select>
    </label>
  );
}

const fields = {
  independentScope: '独立承担范围',
  limits: '限制与未验证事项',
  name: '审核后的能力名称',
  domain: '审核后的专业领域',
  scope: '审核后的适用范围',
  experience: '审核后的经验描述',
  lastEvidenceDate: '最近依据日期',
} as const;
export type CapabilityDraft = Record<keyof typeof fields, string>;
export function capabilityDraft(content: unknown): CapabilityDraft {
  const object =
    content && typeof content === 'object'
      ? (content as Record<string, unknown>)
      : {};
  return Object.fromEntries(
    Object.keys(fields).map((key) => [
      key,
      typeof object[key] === 'string' ? object[key] : '',
    ]),
  ) as CapabilityDraft;
}

export function CapabilityDescription({ content }: { content: unknown }) {
  const draft = capabilityDraft(content);
  const labels: Record<keyof CapabilityDraft, string> = {
    name: '能力名称',
    domain: '专业领域',
    scope: '适用范围',
    experience: '已有经验',
    independentScope: '独立承担范围',
    limits: '限制与未验证事项',
    lastEvidenceDate: '最近依据日期',
  };
  return (
    <dl>
      {Object.entries(labels).map(([key, label]) => (
        <div key={key}>
          <dt>{label}</dt>
          <dd className="feedback-text">
            {draft[key as keyof CapabilityDraft] || '未填写'}
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function CapabilityReview({
  draft,
  onChange,
  status,
  onStatusChange,
  checked,
  onCheck,
  current,
}: {
  draft: CapabilityDraft;
  onChange(value: CapabilityDraft): void;
  status: ReviewerStatus | '';
  onStatusChange(value: ReviewerStatus | ''): void;
  checked: boolean;
  onCheck(value: boolean): void;
  current: keyof typeof capabilityStatuses | null;
}) {
  const formId = useId();
  return (
    <fieldset>
      <legend>能力审核</legend>
      <p>
        请结合独立承担范围与未验证事项选择状态，确认前改写描述中的保密内容。
      </p>
      <StatusSelect
        value={status}
        onChange={onStatusChange}
        current={current}
        required={!current}
      />
      {Object.entries(fields).map(([key, label]) => (
        <label key={key} htmlFor={`${formId}-${key}`}>
          {label}
          {key === 'lastEvidenceDate' ? (
            <input
              id={`${formId}-${key}`}
              type="date"
              required
              value={draft.lastEvidenceDate}
              onChange={(e) =>
                onChange({ ...draft, lastEvidenceDate: e.target.value })
              }
            />
          ) : (
            <textarea
              id={`${formId}-${key}`}
              value={draft[key as keyof CapabilityDraft]}
              required={key === 'name'}
              maxLength={key === 'name' || key === 'domain' ? 200 : 20000}
              onChange={(e) => onChange({ ...draft, [key]: e.target.value })}
            />
          )}
        </label>
      ))}
      <label className="inline">
        <input
          type="checkbox"
          checked={checked}
          required
          onChange={(e) => onCheck(e.target.checked)}
        />
        {privacyLabel}
      </label>
    </fieldset>
  );
}
