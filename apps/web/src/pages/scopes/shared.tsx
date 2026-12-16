import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useEffect, useId, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { Field } from '../../components/ui/Form.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';

type Outputs = inferRouterOutputs<AppRouter>;
export type Scope = Outputs['scope']['get'];
export type Item = Outputs['scope']['items'][number];
export type User = Outputs['org']['listUsers']['items'][number];
export const itemTypes = {
  work_package: '工作包',
  task: '任务',
  milestone: '里程碑',
  deliverable: '交付物',
};
export const itemStatuses = {
  todo: '未开始',
  in_progress: '进行中',
  done: '已完成',
  cancelled: '已取消',
};
export const scopeStatuses = {
  draft: '草稿',
  active: '进行中',
  delivered: '交付完成',
  published: '已发布',
  closed: '已结项',
  cancelled: '已取消',
};
export function scopeStatusText(scope: Scope) {
  return scope.hasPartialDelivery ? '部分交付' : scopeStatuses[scope.status];
}
export function progressText(progress: number | null) {
  return progress === null ? '暂无可计算进度' : `${Math.round(progress)}%`;
}

// 通过已有分页接口查找所需姓名，历史查询不排除离职成员。
export function useUserNames(ids: (string | null)[]) {
  const trpc = useTRPC();
  const users = useInfiniteQuery(
    trpc.org.listUsers.infiniteQueryOptions(
      { limit: 100 },
      { getNextPageParam: (page) => page.nextCursor ?? undefined },
    ),
  );
  const byId = new Map(
    users.data?.pages
      .flatMap((page) => page.items)
      .map((user) => [user.id, user]),
  );
  const nextCursor = users.data?.pages.at(-1)?.nextCursor;
  const missing = ids.some((id) => id && !byId.has(id));
  useEffect(() => {
    if (missing && nextCursor && !users.isFetching && !users.error) {
      void users.fetchNextPage();
    }
  }, [missing, nextCursor, users.isFetching, users.error, users.fetchNextPage]);
  return {
    byId,
    name: (id: string | null) =>
      id
        ? (byId.get(id)?.displayName ??
          (!users.error && (users.isFetching || users.hasNextPage)
            ? '正在读取成员'
            : '成员资料不可用'))
        : '系统',
    error: users.error,
  };
}

export function UserSelect({
  label,
  paginationLabel = label,
  value,
  onChange,
  disabled = false,
  selected,
  excludeUserIds,
}: {
  label: string;
  paginationLabel?: string;
  value: string;
  onChange: (id: string, user?: User) => void;
  disabled?: boolean;
  selected?: User;
  excludeUserIds?: ReadonlySet<string>;
}) {
  const trpc = useTRPC();
  const id = useId();
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const users = useQuery(
    trpc.org.listUsers.queryOptions({
      search,
      cursor,
      status: 'active',
      limit: 20,
    }),
  );
  const items =
    users.data?.items.filter(
      (user) => user.status === 'active' && !excludeUserIds?.has(user.id),
    ) ?? [];
  return (
    <div>
      <Field
        label={`搜索${label}`}
        type="search"
        value={search}
        disabled={disabled}
        onChange={(event) => {
          setSearch(event.target.value);
          setCursor(undefined);
        }}
      />
      <label htmlFor={id}>{label}</label>
      <select
        id={id}
        required
        value={value}
        disabled={disabled || users.isPending || Boolean(users.error)}
        onChange={(event) => {
          const id = event.target.value;
          onChange(
            id,
            items.find((user) => user.id === id),
          );
        }}
      >
        <option value="">请选择{label}</option>
        {value &&
          !excludeUserIds?.has(value) &&
          !items.some((user) => user.id === value) && (
            <option value={value} disabled={selected?.status !== 'active'}>
              {selected
                ? `${selected.displayName}${selected.status === 'departed' ? '（已离职，请重新选择）' : ''}`
                : '正在读取成员'}
            </option>
          )}
        {items.map((user) => (
          <option key={user.id} value={user.id}>
            {user.displayName}（{user.loginName}）
          </option>
        ))}
      </select>
      {users.error && <p role="alert">{commandMessage(users.error)}</p>}
      <div className="actions">
        {cursor && (
          <button
            aria-label={`${paginationLabel}：回到第一页`}
            type="button"
            disabled={disabled || users.isFetching}
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {users.data?.nextCursor && (
          <button
            aria-label={`${paginationLabel}：下一页`}
            type="button"
            disabled={disabled || users.isFetching}
            onClick={() => setCursor(users.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </div>
  );
}
