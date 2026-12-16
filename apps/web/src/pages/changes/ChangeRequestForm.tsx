import { useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useEffect, useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC, useTRPCClient } from '../../trpc.js';
import type { Item } from '../scopes/shared.js';
import {
  BaselineDraftEditor,
  type ChangeInput,
  type Draft,
  fromView,
} from './BaselineDraftEditor.js';
import { AffectedList, refreshChanges } from './ChangeRequestPage.js';

type Output = inferRouterOutputs<AppRouter>;
type Target = ChangeInput['payload']['targets'][number] & {
  baseId: string | null;
};
type Move = ChangeInput['payload']['moves'][number];
function movedItems(items: Item[], moves: Move[]) {
  const nodes = items.map((row) => ({ ...row }));
  for (const move of moves) {
    const root = nodes.find((i) => i.id === move.workItemId);
    if (!root) continue;
    const subtree = new Set([root.id]);
    for (const id of subtree)
      for (const child of nodes)
        if (child.parentId === id) subtree.add(child.id);
    if (move.toParentId && subtree.has(move.toParentId)) continue;
    root.parentId = move.toParentId;
    for (const node of nodes)
      if (subtree.has(node.id)) node.scopeId = move.toScopeId;
  }
  return nodes;
}
function Outstanding({
  id,
  selected,
  change,
}: {
  id: string;
  selected: string[];
  change: (ids: string[]) => void;
}) {
  const trpc = useTRPC();
  const query = useQuery(
    trpc.delivery.listForProject.queryOptions({ projectId: id }),
  );
  return (
    <fieldset>
      <legend>调出未完成内容</legend>
      {query.error && (
        <p role="alert">
          {commandMessage(query.error)}{' '}
          <button type="button" onClick={() => void query.refetch()}>
            重新读取未完成内容
          </button>
        </p>
      )}
      {query.data?.outstanding
        .filter((r) => r.state === 'open')
        .map((row) => (
          <label key={row.id}>
            <input
              type="checkbox"
              checked={selected.includes(row.id)}
              onChange={(e) =>
                change(
                  e.target.checked
                    ? [...selected, row.id]
                    : selected.filter((v) => v !== row.id),
                )
              }
            />
            {row.text}
          </label>
        ))}
    </fieldset>
  );
}
export function ChangeRequestForm({
  scopeId,
  requestId,
}: {
  scopeId?: string;
  requestId?: string;
}) {
  const trpc = useTRPC(),
    client = useTRPCClient();
  const request = useQuery(
    trpc.changeRequest.get.queryOptions(
      { id: requestId ?? '' },
      { enabled: !!requestId },
    ),
  );
  const [revision, setRevision] = useState<number>();
  const [ids, setIds] = useState<string[]>(scopeId ? [scopeId] : []);
  const [targets, setTargets] = useState<Record<string, Target>>({});
  const [title, setTitle] = useState(''),
    [reason, setReason] = useState(''),
    [impact, setImpact] = useState(''),
    [marks, setMarks] = useState(false);
  const [moves, setMoves] = useState<Move[]>([]),
    [outstanding, setOutstanding] = useState<string[]>([]);
  const [search, setSearch] = useState(''),
    [addId, setAddId] = useState('');
  const [moveItem, setMoveItem] = useState(''),
    [dest, setDest] = useState(''),
    [parent, setParent] = useState('');
  const [preview, setPreview] = useState<{
      input: string;
      result: Output['changeRequest']['preview'];
    } | null>(null),
    [previewing, setPreviewing] = useState(false),
    [error, setError] = useState('');
  const catalog = useInfiniteQuery(
    trpc.scope.list.infiniteQueryOptions(
      { search, limit: 50 },
      { getNextPageParam: (p) => p.nextCursor ?? undefined },
    ),
  );
  useEffect(() => {
    const row = request.data;
    if (
      !row ||
      revision !== undefined ||
      !row.canManage ||
      row.state !== 'pending'
    )
      return;
    const r = row.currentRevision;
    setRevision(r.revisionNo);
    setTitle(row.title);
    setReason(r.reason);
    setImpact(r.impact);
    setMarks(r.externalTriggers.includes('applicant'));
    setIds(r.targets.map((t) => t.scope.id));
    setTargets(
      Object.fromEntries(
        r.targets.map((t) => [
          t.scope.id,
          {
            scopeId: t.scope.id,
            baseId: t.baseVersionId,
            draft: t.draft
              ? {
                  ...t.draft,
                  externalCommitments:
                    t.draft.externalCommitments ?? t.base?.externalCommitments,
                }
              : null,
          },
        ]),
      ),
    );
    setMoves(r.moves);
    setOutstanding(r.outstandingRemovals);
  }, [request.data, revision]);
  const scopes = useQueries({
    queries: ids.map((id) => trpc.scope.get.queryOptions({ id })),
  });
  const bases = useQueries({
    queries: ids.map((scopeId) =>
      trpc.baseline.current.queryOptions({ scopeId }),
    ),
  });
  const trees = useQueries({
    queries: ids.map((id) => trpc.scope.items.queryOptions({ id })),
  });
  useEffect(() => {
    const missing = ids.flatMap((id, i) => {
      const base = bases[i];
      return !targets[id] && base?.isSuccess
        ? [
            {
              scopeId: id,
              baseId: base.data?.id ?? null,
              draft: base.data ? fromView(base.data.content) : null,
            },
          ]
        : [];
    });
    if (missing.length)
      setTargets((old) => ({
        ...old,
        ...Object.fromEntries(
          missing.filter((t) => !old[t.scopeId]).map((t) => [t.scopeId, t]),
        ),
      }));
  }, [ids, bases, targets]);
  const nodes = movedItems(
    trees.flatMap((t) => t.data?.filter((i) => !i.referenced) ?? []),
    moves,
  );
  const data: ChangeInput = {
    title,
    reason,
    impact,
    marksExternal: marks,
    payload: {
      targets: ids.map((scopeId, i) => {
        let draft = targets[scopeId]?.draft ?? null;
        if (
          draft &&
          bases[i]?.data?.content.externalCommitments === undefined
        ) {
          draft = { ...draft };
          delete draft.externalCommitments;
        }
        return { scopeId, draft };
      }),
      moves,
      outstandingRemovals: outstanding,
    },
  };
  const serialized = JSON.stringify(data);
  const staleRevision =
    requestId && revision !== request.data?.currentRevision.revisionNo;
  const readError =
    (requestId && request.error) ||
    [...scopes, ...bases, ...trees].find((q) => q.error)?.error;
  const blocked =
    !!readError ||
    !!staleRevision ||
    !ids.length ||
    ids.some(
      (id, i) =>
        !targets[id] ||
        scopes[i]?.isFetching ||
        bases[i]?.isFetching ||
        trees[i]?.isFetching ||
        !scopes[i]?.isSuccess ||
        !trees[i]?.isSuccess ||
        !bases[i]?.isSuccess ||
        targets[id]?.baseId !== (bases[i]?.data?.id ?? null),
    ) ||
    !!(
      requestId &&
      (!request.data?.canManage || request.data.state !== 'pending')
    );
  async function saved(id: string) {
    await refreshChanges(trpc);
    window.location.hash = `/change-requests/${id}`;
  }
  const submit = useCommand(
    trpc.changeRequest.submit.mutationOptions({
      onSuccess: (r) => saved(r.id),
    }),
  );
  const revise = useCommand(
    trpc.changeRequest.revise.mutationOptions({
      onSuccess: (_result, input) => saved(input.id),
    }),
  );
  const [checking, setChecking] = useState(false);
  const [including, setIncluding] = useState(false);
  const busy =
    submit.isPending || revise.isPending || previewing || checking || including;
  const command = requestId ? revise : submit;
  // 基线决定旧草稿能否重发。幂等键由 useCommand 按实际请求体复用。
  const baseVersions = JSON.stringify(
    ids.map((id) => [id, targets[id]?.baseId]),
  );
  const previousAttempt = useRef<{
    baseVersions: string;
    businessScopes: Set<string>;
  } | null>(null);
  const last = previousAttempt.current;
  const retryBlocked =
    blocked ||
    busy ||
    last?.baseVersions !== baseVersions ||
    ids.some(
      (id, i) =>
        last.businessScopes.has(id) &&
        !bases[i]?.data?.content.externalCommitments,
    );
  async function save(retry = false) {
    if (blocked || busy || (retry && retryBlocked)) return;
    const businessScopes =
      retry && last
        ? last.businessScopes
        : new Set(
            data.payload.targets
              .filter((t) => t.draft?.externalCommitments !== undefined)
              .map((t) => t.scopeId),
          );
    setChecking(true);
    try {
      const latest = await Promise.all(bases.map((query) => query.refetch()));
      if (
        latest.some(
          (q, i) =>
            q.error ||
            (q.data?.id ?? null) !== targets[ids[i] ?? '']?.baseId ||
            (businessScopes.has(ids[i] ?? '') &&
              q.data?.content.externalCommitments === undefined),
        )
      )
        return;
      if (retry) {
        await command.retry();
        return;
      }
      previousAttempt.current = { baseVersions, businessScopes };
      if (requestId && revision !== undefined)
        await revise.execute({
          ...data,
          id: requestId,
          expectedRevisionNo: revision,
        });
      else await submit.execute(data);
    } finally {
      setChecking(false);
    }
  }
  function add(id: string) {
    if (id && !ids.includes(id)) setIds((old) => [...old, id]);
    setAddId('');
  }
  function patch(id: string, draft: Draft) {
    setTargets((old) =>
      old[id] ? { ...old, [id]: { ...old[id], draft } } : old,
    );
  }
  async function showPreview() {
    setPreviewing(true);
    setError('');
    setPreview(null);
    try {
      setPreview({
        input: serialized,
        result: await client.changeRequest.preview.query(data),
      });
    } catch (e) {
      setError(commandMessage(e));
    } finally {
      setPreviewing(false);
    }
  }
  function refresh() {
    void Promise.all([...scopes, ...bases, ...trees].map((q) => q.refetch()));
    if (requestId) void request.refetch();
  }
  if (
    requestId &&
    (!request.data?.canManage || request.data.state !== 'pending') &&
    !request.isPending &&
    !request.error
  )
    return <p>当前申请无法修改</p>;
  if (
    [requestId ? request : null, ...scopes, ...bases, ...trees].some(
      (q) => q?.error?.data?.httpStatus === 403,
    )
  )
    return (
      <p role="alert">
        无权访问或内容不存在{' '}
        <button type="button" onClick={refresh}>
          重新读取申请
        </button>
      </p>
    );
  const choices = catalog.data?.pages
    .flatMap((p) => p.items)
    .filter(
      (r) =>
        !ids.includes(r.id) &&
        r.status !== 'closed' &&
        r.status !== 'cancelled',
    );
  const writable = !blocked && title.trim() && reason.trim() && impact.trim();
  return (
    <form
      className="card"
      onSubmit={(e) => {
        e.preventDefault();
        if (!writable || busy) return;
        void save();
      }}
    >
      <PageHeader title={requestId ? '修改变更申请' : '发起变更申请'}>
        <button type="button" disabled={busy} onClick={refresh}>
          刷新范围与基线
        </button>
      </PageHeader>
      {readError && (
        <p role="alert">读取失败，草稿已保留。{commandMessage(readError)}</p>
      )}

      {staleRevision && revision !== undefined && (
        <p role="alert">
          申请已有新修订，草稿已保留。
          <a href={`#/change-requests/${requestId}`}>查看最新修订</a>
        </p>
      )}
      <fieldset disabled={busy || !!(requestId && revision === undefined)}>
        <legend>申请内容</legend>
        <Field
          label="申请标题"
          value={title}
          required
          maxLength={200}
          onChange={(e) => setTitle(e.target.value)}
        />
        <label>
          申请原因
          <textarea
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        </label>
        <label>
          影响说明
          <textarea
            required
            value={impact}
            onChange={(e) => setImpact(e.target.value)}
          />
        </label>
        <label>
          <input
            type="checkbox"
            checked={marks}
            onChange={(e) => setMarks(e.target.checked)}
          />
          涉及对外承诺
        </label>
        <fieldset>
          <legend>目标范围</legend>
          <Field
            label="搜索项目或版本"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <label>
            其他目标
            <select value={addId} onChange={(e) => setAddId(e.target.value)}>
              <option value="">请选择项目或版本</option>
              {choices?.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))}
            </select>
          </label>
          {catalog.hasNextPage && (
            <button type="button" onClick={() => void catalog.fetchNextPage()}>
              更多范围
            </button>
          )}
          {catalog.error && <p role="alert">{commandMessage(catalog.error)}</p>}
          <button type="button" disabled={!addId} onClick={() => add(addId)}>
            添加目标
          </button>
        </fieldset>
        {ids.map((id, i) => {
          const scope = scopes[i]?.data,
            target = targets[id],
            base = bases[i];
          const stale =
            target &&
            base?.isSuccess &&
            target.baseId !== (base.data?.id ?? null);
          return (
            <section key={id}>
              <h2>{scope?.name ?? '目标范围'}</h2>
              {stale && (
                <p role="alert">
                  基线已变化，草稿已保留。
                  <button
                    type="button"
                    onClick={() =>
                      setTargets((old) => ({
                        ...old,
                        [id]: {
                          scopeId: id,
                          baseId: base.data?.id ?? null,
                          draft: base.data ? fromView(base.data.content) : null,
                        },
                      }))
                    }
                  >
                    按当前基线重填此目标
                  </button>
                </p>
              )}
              {target &&
                scope &&
                (target.draft ? (
                  <>
                    <BaselineDraftEditor
                      setIncluding={setIncluding}
                      draft={target.draft}
                      change={(d) => patch(id, d)}
                      release={scope.kind === 'release'}
                      business={!!base?.data?.content.externalCommitments}
                      items={nodes.filter((n) => n.scopeId === id)}
                    />
                    {scope.kind === 'project' && (
                      <Outstanding
                        id={id}
                        selected={outstanding}
                        change={setOutstanding}
                      />
                    )}
                  </>
                ) : (
                  <p>尚无基线，只能接收移动的工作项。</p>
                ))}
              {ids.length > 1 && (
                <button
                  type="button"
                  onClick={() => {
                    setIds(ids.filter((v) => v !== id));
                    setTargets((old) => {
                      const next = { ...old };
                      delete next[id];
                      return next;
                    });
                    const ownIds = new Set(trees[i]?.data?.map((r) => r.id));
                    setMoves(
                      moves.filter(
                        (m) => m.toScopeId !== id && !ownIds.has(m.workItemId),
                      ),
                    );
                    const removed = queryClient.getQueryData(
                      trpc.delivery.listForProject.queryKey({ projectId: id }),
                    )?.outstanding;
                    setOutstanding(
                      outstanding.filter(
                        (v) => !removed?.some((r) => r.id === v),
                      ),
                    );
                  }}
                >
                  移除目标
                </button>
              )}
            </section>
          );
        })}
        <fieldset>
          <legend>移动工作项</legend>
          <label>
            移动的工作项
            <select
              value={moveItem}
              onChange={(e) => setMoveItem(e.target.value)}
            >
              <option value="">请选择工作项</option>
              {nodes
                .filter(
                  (n) =>
                    n.status !== 'cancelled' &&
                    !moves.some((m) => m.workItemId === n.id),
                )
                .map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.title}
                  </option>
                ))}
            </select>
          </label>
          <label>
            目的范围
            <select
              value={dest}
              onChange={(e) => {
                setDest(e.target.value);
                setParent('');
              }}
            >
              <option value="">请选择目的范围</option>
              {scopes.map(
                (q) =>
                  q.data && (
                    <option key={q.data.id} value={q.data.id}>
                      {q.data.name}
                    </option>
                  ),
              )}
            </select>
          </label>
          <label>
            目的父项
            <select value={parent} onChange={(e) => setParent(e.target.value)}>
              <option value="">根级</option>
              {nodes
                .filter((n) => n.scopeId === dest && n.id !== moveItem)
                .map((n) => (
                  <option key={n.id} value={n.id}>
                    {n.title}
                  </option>
                ))}
            </select>
          </label>
          <button
            type="button"
            disabled={!moveItem || !dest}
            onClick={() => {
              setMoves([
                ...moves,
                {
                  workItemId: moveItem,
                  toScopeId: dest,
                  toParentId: parent || null,
                },
              ]);
              setMoveItem('');
            }}
          >
            添加移动
          </button>
          {moves.map((m) => (
            <p key={m.workItemId}>
              {nodes.find((n) => n.id === m.workItemId)?.title} →{' '}
              {scopes.find((q) => q.data?.id === m.toScopeId)?.data?.name} ·{' '}
              {nodes.find((n) => n.id === m.toParentId)?.title ?? '根级'}{' '}
              <button
                type="button"
                onClick={() => setMoves(moves.filter((r) => r !== m))}
              >
                取消移动
              </button>
            </p>
          ))}
        </fieldset>
        <button
          type="button"
          disabled={!writable}
          onClick={() => void showPreview()}
        >
          预览影响
        </button>
        {preview && preview.input === serialized && !blocked && (
          <AffectedList rows={preview.result.affected} include={add} />
        )}
        <button type="submit" disabled={!writable}>
          {requestId ? '保存修订' : '提交申请'}
        </button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <CommandError
        command={{
          ...command,
          isPending: retryBlocked,
          retry: () => save(true),
        }}
      />
    </form>
  );
}
