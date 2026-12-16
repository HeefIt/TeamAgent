import { useQuery } from '@tanstack/react-query';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import { useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';

type Condition =
  inferRouterOutputs<AppRouter>['condition']['list']['items'][number];
type Target = Omit<inferRouterInputs<AppRouter>['condition']['create'], 'text'>;
type Draft = {
  action: 'revise' | 'deactivate';
  expectedVersion: number;
  value: string;
};

function ConditionRow({
  row,
  canEdit,
  refresh,
}: {
  row: Condition;
  canEdit: boolean;
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const [draft, setDraft] = useState<Draft | null>(null);
  async function onSuccess() {
    setDraft(null);
    await refresh();
  }
  const revise = useCommand(
    trpc.condition.revise.mutationOptions({ onSuccess }),
  );
  const deactivate = useCommand(
    trpc.condition.deactivate.mutationOptions({ onSuccess }),
  );
  const editing = draft?.action === 'revise';
  const command = editing ? revise : deactivate;
  return (
    <li className="card">
      <p className="pre-wrap">{row.text}</p>
      <p>
        第 {row.versionNo} 版
        {!row.active && ` · 已停用（${row.deactivateReason}）`}
      </p>
      {canEdit &&
        row.active &&
        (draft ? (
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const versioned = {
                id: row.id,
                expectedVersion: draft.expectedVersion,
              };
              if (editing)
                void revise.execute({ ...versioned, text: draft.value });
              else
                void deactivate.execute({ ...versioned, reason: draft.value });
            }}
          >
            <fieldset disabled={command.isPending}>
              <legend>{editing ? '修改验收条件' : '停用验收条件'}</legend>
              <Field
                label={editing ? '修改条件内容' : '停用原因'}
                required
                maxLength={20000}
                value={draft.value}
                onChange={(event) =>
                  setDraft({ ...draft, value: event.target.value })
                }
              />
              <button type="submit" disabled={!draft.value.trim()}>
                {editing ? '保存修改' : '确认停用'}
              </button>
              <button type="button" onClick={() => setDraft(null)}>
                取消
              </button>
            </fieldset>
            <CommandError command={command} />
          </form>
        ) : (
          <>
            <button
              type="button"
              onClick={() =>
                setDraft({
                  action: 'revise',
                  expectedVersion: row.version,
                  value: row.text,
                })
              }
            >
              修改
            </button>
            <button
              type="button"
              onClick={() =>
                setDraft({
                  action: 'deactivate',
                  expectedVersion: row.version,
                  value: '',
                })
              }
            >
              停用
            </button>
          </>
        ))}
    </li>
  );
}

export function ConditionList(target: Target) {
  const trpc = useTRPC();
  const [text, setText] = useState('');
  const options = trpc.condition.list.queryOptions(
    target.workItemId === null
      ? { releaseId: target.scopeId }
      : { workItemId: target.workItemId },
  );
  const query = useQuery(options);
  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: options.queryKey }),
      target.kind === 'milestone_required' &&
        target.workItemId &&
        queryClient.invalidateQueries({
          queryKey: trpc.milestone.closeStatus.queryKey({
            milestoneId: target.workItemId,
          }),
        }),
    ]);
  }
  const create = useCommand(
    trpc.condition.create.mutationOptions({
      onSuccess: async () => {
        setText('');
        await refresh();
      },
    }),
  );
  return (
    <section aria-label="验收条件">
      <h2>
        {target.kind === 'milestone_required'
          ? '必要验收条件'
          : target.kind === 'release'
            ? '发布条件'
            : '验收条件'}
      </h2>
      <button
        type="button"
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        刷新条件
      </button>
      {query.isPending && <p role="status">正在读取验收条件</p>}
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.data && !query.error && (
        <>
          {query.data.inBaseline && (
            <p>
              基线内容，请通过
              <a href={`#/scopes/${target.scopeId}/change-requests/new`}>
                变更申请
              </a>
              修改
            </p>
          )}
          {query.data.items.length === 0 && <p>暂无验收条件</p>}
          <ul>
            {query.data.items.map((row) => (
              <ConditionRow
                key={row.id}
                row={row}
                canEdit={query.data.canEdit}
                refresh={refresh}
              />
            ))}
          </ul>
          {query.data.canEdit && (
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void create.execute({ ...target, text });
              }}
            >
              <fieldset disabled={create.isPending}>
                <legend>新增验收条件</legend>
                <Field
                  label="新增条件内容"
                  required
                  maxLength={20000}
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                />
                <button type="submit" disabled={!text.trim()}>
                  新增条件
                </button>
              </fieldset>
              <CommandError command={create} />
            </form>
          )}
        </>
      )}
    </section>
  );
}
