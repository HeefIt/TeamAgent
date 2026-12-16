import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC, useTRPCClient } from '../../trpc.js';
import { type User, UserSelect, useUserNames } from '../scopes/shared.js';

type Draft = {
  version: number;
  workItemsTo: string;
  risksTo: string;
  reason: string;
};
const empty = (version: number): Draft => ({
  version,
  workItemsTo: '',
  risksTo: '',
  reason: '',
});

function DepartureForm({
  user,
  draft,
  change,
  onSaved,
}: {
  user: User;
  draft: Draft | undefined;
  change: (fn: (current: Draft | undefined) => Draft | undefined) => void;
  onSaved: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const edit = draft ?? empty(user.version);
  const names = useUserNames([edit.workItemsTo, edit.risksTo]);
  const submitted = useRef<Draft | undefined>(undefined);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const command = useCommand(
    trpc.org.markDeparted.mutationOptions({
      onSuccess: async () => {
        change((current) =>
          current === submitted.current ? undefined : current,
        );
        await onSaved();
      },
    }),
  );
  const pending = checking || command.isPending;
  const stale = edit.version !== user.version;
  const patch = (value: Partial<Draft>) =>
    change((current) => ({ ...(current ?? empty(user.version)), ...value }));
  function submit() {
    setError('');
    submitted.current = draft;
    return command.execute({
      userId: user.id,
      expectedVersion: edit.version,
      transfers: { workItemsTo: edit.workItemsTo, risksTo: edit.risksTo },
      reason: edit.reason,
    });
  }
  return (
    <form
      aria-label={`离职移交：${user.displayName}`}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <p>
        将停止成员访问，移交未完成工作项和未关闭风险；暂缓保持不变，历史记录保留。根负责人和验收负责人仅通知有权任命的人处理。
      </p>
      <fieldset disabled={pending}>
        <legend>离职移交</legend>
        <UserSelect
          label="工作项接手人"
          paginationLabel={`${user.loginName}的工作项接手人`}
          value={edit.workItemsTo}
          selected={names.byId.get(edit.workItemsTo)}
          onChange={(workItemsTo) => patch({ workItemsTo })}
        />
        <UserSelect
          label="风险接手人"
          paginationLabel={`${user.loginName}的风险接手人`}
          value={edit.risksTo}
          selected={names.byId.get(edit.risksTo)}
          onChange={(risksTo) => patch({ risksTo })}
        />
        <Field
          label="离职原因"
          required
          maxLength={20000}
          value={edit.reason}
          onChange={(event) => patch({ reason: event.target.value })}
        />
        {stale && (
          <p role="status">成员已更新，草稿保留；请重新读取后再提交。</p>
        )}
        <button
          type="submit"
          disabled={
            stale ||
            !edit.reason.trim() ||
            !edit.workItemsTo ||
            !edit.risksTo ||
            edit.workItemsTo === user.id ||
            edit.risksTo === user.id
          }
        >
          确认离职并移交
        </button>
        <button
          type="button"
          onClick={async () => {
            setChecking(true);
            setError('');
            try {
              const latest = (
                await client.org.listUsers.query({
                  id: user.id,
                })
              ).items.find((u) => u.id === user.id);
              if (!latest) throw new Error('未读取成员');
              change(() => empty(latest.version));
              await queryClient.invalidateQueries({
                queryKey: trpc.org.listUsers.queryKey(),
              });
            } catch (failure) {
              setError(commandMessage(failure));
            } finally {
              setChecking(false);
            }
          }}
        >
          重新读取成员并重填
        </button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {names.error && <p role="alert">{commandMessage(names.error)}</p>}
      <CommandError command={command} />
    </form>
  );
}

export function DeparturePage() {
  const trpc = useTRPC();
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const [notice, setNotice] = useState('');
  const [drafts, setDrafts] = useState(() => new Map<string, Draft>());
  const list = useQuery(
    trpc.org.listUsers.queryOptions({ limit: 20, cursor, search }),
  );
  async function refresh() {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: trpc.org.pathKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.center.pathKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.workItem.pathKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.risk.pathKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.notification.pathKey() }),
    ]);
  }
  return (
    <>
      <PageHeader title="离职移交" />
      <p className="muted">
        直属负责人可办理本组成员离职，团队管理者和管理员可办理团队成员离职。
      </p>
      <div className="filter-bar">
        <Field
          label="搜索离职成员"
          type="search"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setCursor(undefined);
          }}
        />
        <button
          type="button"
          disabled={list.isFetching}
          onClick={() => void refresh()}
        >
          刷新成员
        </button>
      </div>
      {notice && <p role="status">{notice}</p>}
      {list.isPending && <p role="status">正在读取成员</p>}
      {list.error && <p role="alert">{commandMessage(list.error)}</p>}
      <ul className="cards">
        {list.data?.items.map((user) => (
          <li className="card" key={user.id}>
            <h2>{user.displayName}</h2>
            <p>
              {user.loginName} · {user.status === 'active' ? '在职' : '已离职'}
            </p>
            {user.canMarkDeparted && (
              <DepartureForm
                user={user}
                draft={drafts.get(user.id)}
                change={(fn) =>
                  setDrafts((current) => {
                    const next = new Map(current);
                    const value = fn(current.get(user.id));
                    if (value) next.set(user.id, value);
                    else next.delete(user.id);
                    return next;
                  })
                }
                onSaved={async () => {
                  setNotice('离职移交已完成');
                  await refresh();
                }}
              />
            )}
          </li>
        ))}
      </ul>
      <div className="actions">
        {cursor && (
          <button
            aria-label="成员列表：回到第一页"
            type="button"
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {list.data?.nextCursor && (
          <button
            aria-label="成员列表：下一页"
            type="button"
            disabled={list.isFetching}
            onClick={() => setCursor(list.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </>
  );
}
