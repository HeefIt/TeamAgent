import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useId, useState } from 'react';
import type { AppRouter } from '../../../api/src/router.js';
import { commandMessage } from '../lib/useCommand.js';
import { useTRPC } from '../trpc.js';
import { Field } from './ui/Form.js';

export type Group =
  inferRouterOutputs<AppRouter>['org']['listGroups']['items'][number];

export function GroupSelect({
  value,
  onChange,
  label,
  paginationLabel = label,
  emptyLabel,
  disabled = false,
}: {
  value: string | null;
  onChange: (group: Group | null) => void;
  label: string;
  paginationLabel?: string;
  emptyLabel: string;
  disabled?: boolean;
}) {
  const trpc = useTRPC();
  const selectId = useId();
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const list = useQuery(
    trpc.org.listGroups.queryOptions({ limit: 20, search, cursor }),
  );
  const selected = useQuery(
    trpc.org.listGroups.queryOptions(
      { id: value ?? undefined, limit: 1 },
      { enabled: value !== null },
    ),
  );
  const items = list.data?.items ?? [];
  const current =
    items.find((group) => group.id === value) ?? selected.data?.items[0];
  return (
    <div>
      <Field
        label="搜索小组"
        type="search"
        value={search}
        disabled={disabled}
        onChange={(event) => {
          setSearch(event.target.value);
          setCursor(undefined);
        }}
      />
      <label htmlFor={selectId}>{label}</label>
      <select
        id={selectId}
        value={value ?? ''}
        disabled={disabled || list.isPending || Boolean(list.error)}
        onChange={(event) => {
          const id = event.target.value;
          if (!id) onChange(null);
          else {
            const group =
              items.find((item) => item.id === id) ??
              (current?.id === id ? current : undefined);
            if (group) onChange(group);
          }
        }}
      >
        <option value="">{emptyLabel}</option>
        {value && !items.some((group) => group.id === value) && (
          <option value={value} disabled={!current}>
            {current?.name ?? '正在读取当前小组'}
          </option>
        )}
        {items.map((group) => (
          <option key={group.id} value={group.id}>
            {group.name}
          </option>
        ))}
      </select>
      {list.error && <p role="alert">{commandMessage(list.error)}</p>}
      {selected.error && <p role="alert">{commandMessage(selected.error)}</p>}
      <div className="actions">
        {cursor && (
          <button
            aria-label={`${paginationLabel}：回到第一页`}
            disabled={disabled || list.isFetching}
            type="button"
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {list.data?.nextCursor && (
          <button
            aria-label={`${paginationLabel}：下一页`}
            disabled={disabled || list.isFetching}
            type="button"
            onClick={() => setCursor(list.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </div>
  );
}
