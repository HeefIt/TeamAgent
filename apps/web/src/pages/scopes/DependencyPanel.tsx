import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { itemStatuses, UserSelect } from './shared.js';

type Entry =
  inferRouterOutputs<AppRouter>['dependency']['listFor']['upstreams'][number];
const states = { unmet: '未满足', met: '已满足', cancelled: '已取消' };
const kinds = {
  completion: '完成型',
  acceptance: '验收型',
  condition: '条件型',
};
const decisionLabels = {
  cancel: { title: '取消依赖', field: '取消依赖原因', submit: '确认取消依赖' },
  confirm: { title: '确认满足', field: '确认依据', submit: '保存确认' },
  keep: { title: '保持已满足', field: '复核依据', submit: '保存复核' },
  reset: {
    title: '改为未满足并重新判定',
    field: '复核依据',
    submit: '保存复核',
  },
};

function DependencyRow({
  entry,
  onSaved,
}: {
  entry: Entry;
  onSaved: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const [draft, setDraft] = useState<{
    action: keyof typeof decisionLabels;
    version: number;
    reason: string;
  } | null>(null);
  const onSuccess = async () => {
    setDraft(null);
    await onSaved();
  };
  const cancel = useCommand(
    trpc.dependency.cancel.mutationOptions({ onSuccess }),
  );
  const confirm = useCommand(
    trpc.dependency.confirmCondition.mutationOptions({ onSuccess }),
  );
  const review = useCommand(
    trpc.dependency.resolveReview.mutationOptions({ onSuccess }),
  );
  function start(action: keyof typeof decisionLabels) {
    setDraft({ action, version: entry.version, reason: '' });
  }
  const cancelling = draft?.action === 'cancel';
  const confirming = draft?.action === 'confirm';
  const command = cancelling ? cancel : confirming ? confirm : review;
  return (
    <li className="card">
      <p>
        {entry.item.canOpen ? (
          <a href={`#/workitems/${entry.item.id}`}>{entry.item.title}</a>
        ) : (
          <span>{entry.item.title}</span>
        )}
        {' · '}
        {entry.item.ownerName}
        {' · '}
        {itemStatuses[entry.item.status as keyof typeof itemStatuses] ??
          '未知状态'}
      </p>
      <p>
        {kinds[entry.kind]}依赖：{states[entry.state]}
        {entry.reviewPending && ' · 待复核'}
        {entry.blocked && ' · 阻塞'}
      </p>
      {entry.conditionText && <p>条件：{entry.conditionText}</p>}
      {entry.confirmer && <p>确认人：{entry.confirmer.name}</p>}
      {entry.metRevision && <p>依据修订：{entry.metRevision.label}</p>}
      {entry.cancelReason && <p>取消原因：{entry.cancelReason}</p>}
      {entry.canCancel && !draft && (
        <button type="button" onClick={() => start('cancel')}>
          取消依赖
        </button>
      )}
      {entry.canConfirm && !draft && (
        <button type="button" onClick={() => start('confirm')}>
          确认满足
        </button>
      )}
      {entry.canResolveReview && !draft && (
        <>
          <button type="button" onClick={() => start('keep')}>
            保持
          </button>
          <button type="button" onClick={() => start('reset')}>
            改为未满足
          </button>
        </>
      )}
      {draft && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const input = { id: entry.id, expectedVersion: draft.version };
            if (cancelling)
              void cancel.execute({ ...input, reason: draft.reason });
            else if (confirming)
              void confirm.execute({ ...input, basis: draft.reason });
            else
              void review.execute({
                ...input,
                keep: draft.action === 'keep',
                basis: draft.reason,
              });
          }}
        >
          <fieldset disabled={command.isPending}>
            <legend>{decisionLabels[draft.action].title}</legend>
            <Field
              label={decisionLabels[draft.action].field}
              required
              maxLength={20000}
              value={draft.reason}
              onChange={(event) => {
                command.discardAttempt();
                setDraft({ ...draft, reason: event.target.value });
              }}
            />
            <button type="submit" disabled={!draft.reason.trim()}>
              {decisionLabels[draft.action].submit}
            </button>
            <button
              type="button"
              onClick={() => {
                command.discardAttempt();
                setDraft(null);
              }}
            >
              {cancelling ? '保留依赖' : '返回'}
            </button>
          </fieldset>
        </form>
      )}
      {draft && <CommandError command={command} />}
    </li>
  );
}

export function DependencyPanel({
  workItemId,
  scopeId,
  version,
  paginationLabel,
}: {
  workItemId: string;
  scopeId: string;
  version: number;
  paginationLabel?: string;
}) {
  const trpc = useTRPC();
  async function refreshDependencies() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: trpc.dependency.pathKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.notification.pathKey() }),
    ]);
  }
  const query = useQuery(trpc.dependency.listFor.queryOptions({ workItemId }));
  const [selectedScope, setSelectedScope] = useState(scopeId);
  const [upstreamId, setUpstreamId] = useState('');
  const [kind, setKind] = useState<Entry['kind']>('completion');
  const [conditionText, setConditionText] = useState('');
  const [chooseConfirmer, setChooseConfirmer] = useState(false);
  const [confirmerId, setConfirmerId] = useState('');
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const scopes = useQuery(
    trpc.scope.list.queryOptions(
      { search, cursor, limit: 50 },
      { enabled: query.data?.canCreate === true },
    ),
  );
  const items = useQuery(
    trpc.scope.items.queryOptions(
      { id: selectedScope },
      { enabled: query.data?.canCreate === true && Boolean(selectedScope) },
    ),
  );
  const create = useCommand(
    trpc.dependency.create.mutationOptions({
      onSuccess: async () => {
        setUpstreamId('');
        setConditionText('');
        setConfirmerId('');
        setChooseConfirmer(false);
        await refreshDependencies();
      },
    }),
  );
  return (
    <section aria-label="工作项依赖">
      <h2>工作项依赖</h2>
      <button
        type="button"
        disabled={query.isFetching || create.isPending}
        onClick={() => void query.refetch()}
      >
        刷新依赖
      </button>
      {query.isPending && <p role="status">正在读取依赖</p>}
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.data && (
        <>
          <section aria-label="前置依赖">
            <h3>前置依赖</h3>
            {query.data.upstreams.length === 0 && <p>暂无前置依赖</p>}
            <ul>
              {query.data.upstreams.map((entry) => (
                <DependencyRow
                  key={entry.id}
                  entry={entry}
                  onSaved={refreshDependencies}
                />
              ))}
            </ul>
          </section>
          <section aria-label="后续依赖">
            <h3>后续依赖</h3>
            {query.data.downstreams.length === 0 && <p>暂无后续依赖</p>}
            <ul>
              {query.data.downstreams.map((entry) => (
                <DependencyRow
                  key={entry.id}
                  entry={entry}
                  onSaved={refreshDependencies}
                />
              ))}
            </ul>
          </section>
          {query.data.canCreate && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void create.execute({
                  upstreamId,
                  kind,
                  ...(kind === 'condition' && {
                    conditionText,
                    confirmerId: chooseConfirmer ? confirmerId : undefined,
                  }),
                  downstreamId: workItemId,
                  expectedVersion: version,
                });
              }}
            >
              <fieldset disabled={create.isPending}>
                <legend>新增前置依赖</legend>
                <label>
                  依赖类型
                  <select
                    value={kind}
                    onChange={(event) => {
                      setKind(event.target.value as Entry['kind']);
                      setUpstreamId('');
                    }}
                  >
                    {Object.entries(kinds).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                </label>
                {kind === 'condition' && (
                  <>
                    <Field
                      label="条件内容"
                      value={conditionText}
                      required
                      maxLength={20000}
                      onChange={(event) => setConditionText(event.target.value)}
                    />
                    <label>
                      <input
                        type="checkbox"
                        checked={chooseConfirmer}
                        onChange={(event) =>
                          setChooseConfirmer(event.target.checked)
                        }
                      />
                      指定其他确认人（默认下游负责人）
                    </label>
                    {chooseConfirmer && (
                      <UserSelect
                        label="确认人"
                        value={confirmerId}
                        onChange={setConfirmerId}
                      />
                    )}
                  </>
                )}
                <Field
                  label="搜索前置项目或版本"
                  value={search}
                  onChange={(event) => {
                    setSearch(event.target.value);
                    setCursor(undefined);
                  }}
                />
                <label>
                  前置项目或版本
                  <select
                    aria-label="前置项目或版本"
                    value={selectedScope}
                    onChange={(event) => {
                      setSelectedScope(event.target.value);
                      setUpstreamId('');
                    }}
                  >
                    <option value="">请选择项目或版本</option>
                    {selectedScope &&
                      !scopes.data?.items.some(
                        (scope) => scope.id === selectedScope,
                      ) && (
                        <option value={selectedScope}>
                          当前所选项目或版本
                        </option>
                      )}
                    {scopes.data?.items.map((scope) => (
                      <option key={scope.id} value={scope.id}>
                        {scope.name}
                      </option>
                    ))}
                  </select>
                </label>
                {cursor && (
                  <button
                    aria-label={
                      paginationLabel
                        ? `${paginationLabel}：回到第一页`
                        : undefined
                    }
                    type="button"
                    onClick={() => setCursor(undefined)}
                  >
                    回到第一页
                  </button>
                )}
                {scopes.data?.nextCursor && (
                  <button
                    aria-label={
                      paginationLabel ? `${paginationLabel}：下一页` : undefined
                    }
                    type="button"
                    disabled={scopes.isFetching}
                    onClick={() =>
                      setCursor(scopes.data?.nextCursor ?? undefined)
                    }
                  >
                    下一页
                  </button>
                )}
                <label>
                  前置工作项
                  <select
                    aria-label="前置工作项"
                    required
                    value={upstreamId}
                    disabled={
                      !selectedScope || items.isFetching || Boolean(items.error)
                    }
                    onChange={(event) => setUpstreamId(event.target.value)}
                  >
                    <option value="">请选择前置工作项</option>
                    {items.data
                      ?.filter(
                        (item) =>
                          item.id !== workItemId &&
                          (kind !== 'acceptance' ||
                            item.type === 'deliverable'),
                      )
                      .map((item) => (
                        <option key={item.id} value={item.id}>
                          {item.title}
                        </option>
                      ))}
                  </select>
                </label>
                <button
                  type="submit"
                  disabled={
                    !upstreamId ||
                    (kind === 'condition' &&
                      (!conditionText.trim() ||
                        (chooseConfirmer && !confirmerId)))
                  }
                >
                  新增前置依赖
                </button>
              </fieldset>
              {scopes.error && (
                <p role="alert">{commandMessage(scopes.error)}</p>
              )}
              {items.error && <p role="alert">{commandMessage(items.error)}</p>}
              <CommandError command={create} />
            </form>
          )}
        </>
      )}
    </section>
  );
}
