import { useInfiniteQuery } from '@tanstack/react-query';
import { useId } from 'react';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { privacyLabel } from '../capabilities/CapabilityReview.js';

export const assetStatuses = {
  recorded: '已收录',
  pending_verification: '待验证',
  reusable: '可复用',
  restricted: '受限使用',
  deprecated: '已弃用',
} as const;
export type AssetStatus = keyof typeof assetStatuses;
export function AssetStatusSelect({
  value,
  onChange,
}: {
  value: AssetStatus | '';
  onChange(value: AssetStatus | ''): void;
}) {
  return (
    <label>
      资产状态
      <select
        aria-label="资产状态"
        required
        value={value}
        onChange={(e) => onChange(e.target.value as AssetStatus | '')}
      >
        <option value="">请选择资产状态</option>
        {Object.entries(assetStatuses).map(([value, label]) => (
          <option key={value} value={value}>
            {label}
          </option>
        ))}
      </select>
    </label>
  );
}
export function ProductSelect({
  value,
  onChange,
  label = '所属产品',
  empty = '未归类',
  paginationLabel,
}: {
  value: string;
  onChange(value: string): void;
  label?: string;
  empty?: string;
  paginationLabel?: string;
}) {
  const trpc = useTRPC();
  const products = useInfiniteQuery(
    trpc.product.list.infiniteQueryOptions(
      { limit: 100 },
      { getNextPageParam: (page) => page.nextCursor ?? undefined },
    ),
  );
  return (
    <div>
      <label>
        {label}
        <select value={value} onChange={(e) => onChange(e.target.value)}>
          <option value="">{empty}</option>
          {products.data?.pages
            .flatMap((p) => p.items)
            .map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
        </select>
      </label>
      {products.error && <p role="alert">{commandMessage(products.error)}</p>}
      {products.hasNextPage && (
        <button
          aria-label={
            paginationLabel ? `${paginationLabel}：下一页` : undefined
          }
          type="button"
          disabled={products.isFetching}
          onClick={() => void products.fetchNextPage()}
        >
          下一页
        </button>
      )}
    </div>
  );
}
const labels = {
  name: '资产名称',
  category: '类别',
  purpose: '用途',
  scenarios: '下一个项目拿它做什么',
};
export type AssetDraft = Record<keyof typeof labels, string>;
export function assetDraft(content: unknown): AssetDraft {
  const value =
    content && typeof content === 'object'
      ? (content as Record<string, unknown>)
      : {};
  return Object.fromEntries(
    Object.keys(labels).map((k) => [
      k,
      typeof value[k] === 'string' ? value[k] : '',
    ]),
  ) as AssetDraft;
}
export function AssetDescription({ content }: { content: unknown }) {
  const draft = assetDraft(content);
  return (
    <dl>
      {Object.entries(labels).map(([k, label]) => (
        <div key={k}>
          <dt>{label}</dt>
          <dd className="feedback-text">
            {draft[k as keyof AssetDraft] || '未填写'}
          </dd>
        </div>
      ))}
    </dl>
  );
}
export function AssetFields({
  value,
  onChange,
  reviewing = false,
}: {
  value: AssetDraft;
  onChange(value: AssetDraft): void;
  reviewing?: boolean;
}) {
  const id = useId();
  return (
    <>
      {Object.entries(labels).map(([key, label]) => (
        <label key={key} htmlFor={`${id}-${key}`}>
          {reviewing ? `审核后的${label}` : label}
          <textarea
            id={`${id}-${key}`}
            required
            maxLength={key === 'name' || key === 'category' ? 200 : 20000}
            value={value[key as keyof AssetDraft]}
            onChange={(e) => onChange({ ...value, [key]: e.target.value })}
          />
        </label>
      ))}
    </>
  );
}
export const emptyApproval = {
  status: '' as AssetStatus | '',
  productId: '',
  locationText: '',
  verificationText: '',
  maturity: '',
  restrictionsText: '',
  reuseText: '',
  confidentialityChecked: false,
};
export type AssetApproval = typeof emptyApproval;
export function AssetReview({
  draft,
  onChange,
  approval,
  onApproval,
  productPaginationLabel,
}: {
  draft: AssetDraft;
  onChange(value: AssetDraft): void;
  approval: AssetApproval;
  onApproval(value: AssetApproval): void;
  productPaginationLabel?: string;
}) {
  return (
    <fieldset>
      <legend>资产审核</legend>
      <p>确认前请改写保密内容，补全产品和成果位置。责任人默认为本次审核人。</p>
      <AssetFields value={draft} onChange={onChange} reviewing />
      <ProductSelect
        value={approval.productId}
        onChange={(productId) => onApproval({ ...approval, productId })}
        paginationLabel={productPaginationLabel}
      />
      <AssetStatusSelect
        value={approval.status}
        onChange={(status) => onApproval({ ...approval, status })}
      />
      {Object.entries({
        locationText: '成果位置',
        verificationText: '验证或测试情况',
        maturity: '成熟度',
        restrictionsText: '限制原因',
        reuseText: '使用和复用权限',
      }).map(([key, label]) => (
        <label key={key}>
          {label}
          <textarea
            maxLength={20000}
            required={
              key === 'restrictionsText' && approval.status === 'restricted'
            }
            value={
              approval[
                key as keyof Pick<
                  AssetApproval,
                  | 'locationText'
                  | 'verificationText'
                  | 'maturity'
                  | 'restrictionsText'
                  | 'reuseText'
                >
              ]
            }
            onChange={(e) => onApproval({ ...approval, [key]: e.target.value })}
          />
        </label>
      ))}
      <label className="inline">
        <input
          type="checkbox"
          required
          checked={approval.confidentialityChecked}
          onChange={(e) =>
            onApproval({
              ...approval,
              confidentialityChecked: e.target.checked,
            })
          }
        />
        {privacyLabel}
      </label>
    </fieldset>
  );
}
