import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useEffect, useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { AssetFields, assetDraft, assetStatuses } from './shared.js';

type Result = inferRouterOutputs<AppRouter>['asset']['propose'];
export function ProposeAssetDialog({ onClose }: { onClose(): void }) {
  const trpc = useTRPC();
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const [draft, setDraft] = useState(() => assetDraft(null));
  const [scopeId, setScopeId] = useState('');
  const [workItemId, setWorkItemId] = useState('');
  const [result, setResult] = useState<Result>();
  const scopes = useInfiniteQuery(
    trpc.scope.list.infiniteQueryOptions(
      { limit: 100 },
      { getNextPageParam: (page) => page.nextCursor ?? undefined },
    ),
  );
  const items = useQuery(
    trpc.scope.items.queryOptions(
      { id: scopeId },
      { enabled: Boolean(scopeId) },
    ),
  );
  const propose = useCommand(
    trpc.asset.propose.mutationOptions({
      onSuccess: async (data) => {
        setResult(data);
        await queryClient.invalidateQueries({
          queryKey: trpc.suggestion.pathKey(),
        });
      },
    }),
  );
  return (
    <dialog
      ref={dialog}
      aria-label="提议资产"
      onCancel={(event) => {
        event.preventDefault();
        if (!propose.isPending) onClose();
      }}
    >
      <h2>提议资产</h2>
      {result ? (
        <>
          <p role="status">候选已提交，待审核后进入正式资产库</p>
          <h3>相似资产</h3>
          {result.similarAssets.length ? (
            <ul>
              {result.similarAssets.map((asset) => (
                <li key={asset.id}>
                  <a href={`#/assets/${asset.id}`}>{asset.name}</a>：
                  {assetStatuses[asset.status]}
                </li>
              ))}
            </ul>
          ) : (
            <p>未找到相似的已确认资产</p>
          )}
        </>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void propose.execute({
              ...draft,
              sourceScopeId: scopeId || null,
              sourceWorkItemId: workItemId || null,
              evidenceIds: workItemId ? [workItemId] : [],
            });
          }}
        >
          <p>先形成候选，由来源根负责人审核；无来源时由团队管理者审核。</p>
          <AssetFields value={draft} onChange={setDraft} />
          <label>
            来源项目或版本
            <select
              value={scopeId}
              onChange={(e) => {
                setScopeId(e.target.value);
                setWorkItemId('');
              }}
            >
              <option value="">无来源</option>
              {scopes.data?.pages
                .flatMap((p) => p.items)
                .map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
            </select>
          </label>
          {scopes.hasNextPage && (
            <button
              type="button"
              disabled={scopes.isFetching}
              onClick={() => void scopes.fetchNextPage()}
            >
              下一页
            </button>
          )}
          {scopes.error && <p role="alert">{commandMessage(scopes.error)}</p>}
          {scopeId && (
            <label>
              来源工作项
              <select
                value={workItemId}
                onChange={(e) => setWorkItemId(e.target.value)}
              >
                <option value="">不指定工作项</option>
                {items.data
                  ?.filter((i) => i.scopeId === scopeId)
                  .map((i) => (
                    <option key={i.id} value={i.id}>
                      {i.title}
                    </option>
                  ))}
              </select>
            </label>
          )}
          {items.error && <p role="alert">{commandMessage(items.error)}</p>}
          <button type="submit" disabled={propose.isPending}>
            提交候选
          </button>
          <CommandError command={propose} />
        </form>
      )}
      <button type="button" disabled={propose.isPending} onClick={onClose}>
        关闭
      </button>
    </dialog>
  );
}
