import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { inferRouterInputs } from '@trpc/server';
import { useEffect, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC, useTRPCClient } from '../../trpc.js';
import { AlertCard, alertStatuses } from './AlertCard.js';

type ListInput = inferRouterInputs<AppRouter>['alert']['list'];

export function AlertsPage({
  search,
  userId,
  admin,
}: {
  search: string;
  userId: string;
  admin: boolean;
}) {
  const trpc = useTRPC();
  const api = useTRPCClient();
  const params = new URLSearchParams(search);
  const scopeParam = params.get('scopeId')?.toLowerCase() ?? '';
  const requestedTab = params.get('tab') === 'scopes' ? 'scopes' : 'mine';
  const [scopeId, setScopeId] = useState(scopeParam);
  const [state, setState] = useState<ListInput['state']>('open');
  const [level, setLevel] = useState<ListInput['level']>();
  const scopes = useInfiniteQuery(
    trpc.scope.list.infiniteQueryOptions(
      { limit: 50 },
      { getNextPageParam: (page) => page.nextCursor ?? undefined },
    ),
  );
  const { error: scopesError, fetchNextPage, hasNextPage, isFetching } = scopes;
  useEffect(() => {
    if (hasNextPage && !isFetching && !scopesError) void fetchNextPage();
  }, [fetchNextPage, hasNextPage, isFetching, scopesError]);

  const visibleScopes = scopes.data?.pages.flatMap((page) => page.items) ?? [];
  const ownedScopes = visibleScopes.filter(
    (scope) => admin || scope.rootOwnerId === userId,
  );
  const canSeeScopesTab = admin || ownedScopes.length > 0;
  const tab = canSeeScopesTab ? requestedTab : 'mine';
  const options = tab === 'scopes' ? ownedScopes : visibleScopes;
  const selectedScope = options.find((scope) => scope.id === scopeId);
  const loadingScopes = scopes.isPending || (!scopesError && hasNextPage);
  const waitingForScope =
    loadingScopes &&
    ((requestedTab === 'scopes' && !canSeeScopesTab) ||
      (scopeId !== '' && !selectedScope));
  const input: ListInput = {
    tab,
    state,
    level,
    scopeId: selectedScope?.id,
    limit: 20,
  };
  const list = useInfiniteQuery({
    queryKey: trpc.alert.list.infiniteQueryKey(input),
    enabled: !waitingForScope,
    gcTime: 0,
    refetchOnMount: 'always',
    initialPageParam: undefined as string | undefined,
    // 告警的严格输入只接受 cursor。
    queryFn: ({ pageParam, signal }) =>
      api.alert.list.query({ ...input, cursor: pageParam }, { signal }),
    getNextPageParam: (page) => page.nextCursor ?? undefined,
  });
  const loading = waitingForScope || !list.isFetchedAfterMount;
  const cards =
    !loading && list.isSuccess
      ? list.data.pages.flatMap((page) => page.items)
      : undefined;
  return (
    <>
      <PageHeader title="告警" />
      <nav className="section-nav" aria-label="告警页签">
        <a href="#/alerts" aria-current={tab === 'mine' ? 'page' : undefined}>
          发给我的
        </a>
        {canSeeScopesTab && (
          <a
            href="#/alerts?tab=scopes"
            aria-current={tab === 'scopes' ? 'page' : undefined}
          >
            我负责的范围
          </a>
        )}
      </nav>
      <div className="alert-filters">
        <label>
          状态
          <select
            value={state ?? ''}
            onChange={(event) =>
              setState((event.target.value || undefined) as ListInput['state'])
            }
          >
            <option value="">全部状态</option>
            {Object.entries(alertStatuses).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          等级
          <select
            value={level ?? ''}
            onChange={(event) =>
              setLevel((event.target.value || undefined) as ListInput['level'])
            }
          >
            <option value="">全部等级</option>
            <option value="L1">L1</option>
            <option value="L2">L2</option>
            <option value="L3">L3</option>
          </select>
        </label>
        <label>
          范围
          <select
            aria-label="范围"
            value={selectedScope?.id ?? ''}
            onChange={(event) => setScopeId(event.target.value)}
          >
            <option value="">全部项目与版本</option>
            {options.map((scope) => (
              <option key={scope.id} value={scope.id}>
                {scope.name}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          disabled={waitingForScope || list.isFetching}
          onClick={() => void list.refetch()}
        >
          刷新告警
        </button>
      </div>
      {scopesError && <p role="alert">{commandMessage(scopesError)}</p>}
      {loading && <p role="status">正在读取告警</p>}
      {!loading && list.error && (
        <p role="alert">{commandMessage(list.error)}</p>
      )}
      <div className="stack-list">
        {cards?.map((alert) => (
          <AlertCard key={alert.id} alert={alert} />
        ))}
      </div>
      {cards?.length === 0 && !list.hasNextPage && <p>暂无符合条件的告警</p>}
      {cards && list.hasNextPage && (
        <button
          type="button"
          disabled={list.isFetching}
          onClick={() => void list.fetchNextPage()}
        >
          查看更多告警
        </button>
      )}
    </>
  );
}

export function AlertDetailPage({ id }: { id: string }) {
  const trpc = useTRPC();
  const alert = useQuery(
    trpc.alert.get.queryOptions(
      { id: id.toLowerCase() },
      { gcTime: 0, refetchOnMount: 'always', trpc: { abortOnUnmount: true } },
    ),
  );
  const loading = !alert.isFetchedAfterMount;
  return (
    <>
      <a href="#/alerts">返回告警列表</a>
      <PageHeader title="告警" />
      <button
        type="button"
        disabled={alert.isFetching}
        onClick={() => void alert.refetch()}
      >
        刷新告警
      </button>
      {loading && <p role="status">正在读取告警</p>}
      {!loading && alert.error && (
        <p role="alert">{commandMessage(alert.error)}</p>
      )}
      {!loading && alert.isSuccess && <AlertCard alert={alert.data} detail />}
    </>
  );
}
