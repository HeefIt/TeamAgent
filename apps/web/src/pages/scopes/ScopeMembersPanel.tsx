import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { type User, UserSelect } from './shared.js';

type Member =
  inferRouterOutputs<AppRouter>['scope']['members']['items'][number];

function RemoveMember({
  member,
  scopeId,
  onSaved,
}: {
  member: Member;
  scopeId: string;
  onSaved: (message: string) => Promise<void>;
}) {
  const trpc = useTRPC();
  const [confirming, setConfirming] = useState(false);
  const remove = useCommand(
    trpc.scope.removeMember.mutationOptions({
      onSuccess: () => onSaved(`已移除 ${member.displayName}`),
    }),
  );
  if (!confirming)
    return (
      <button
        type="button"
        aria-label={`移除${member.displayName}`}
        onClick={() => setConfirming(true)}
      >
        移除
      </button>
    );
  return (
    <>
      <span>确定移除 {member.displayName}？</span>
      <button
        type="button"
        disabled={remove.isPending}
        onClick={() =>
          void remove.execute({
            scopeId,
            userId: member.userId,
            id: member.id,
            expectedVersion: member.version,
          })
        }
      >
        确定
      </button>
      <button
        type="button"
        disabled={remove.isPending}
        onClick={() => setConfirming(false)}
      >
        取消
      </button>
      <CommandError command={remove} />
    </>
  );
}

export function ScopeMembersPanel({
  scopeId,
  kind,
  draft: selected,
  onDraftChange: setSelected,
}: {
  scopeId: string;
  kind: 'project' | 'release';
  draft: User | undefined;
  onDraftChange: (user: User | undefined) => void;
}) {
  const trpc = useTRPC();
  const members = useQuery(trpc.scope.members.queryOptions({ scopeId }));
  const submitted = useRef<User | undefined>(undefined);
  const [notice, setNotice] = useState('');
  const scopeName = kind === 'project' ? '项目' : '版本';
  async function saved(message: string) {
    setNotice(message);
    await Promise.all([
      queryClient.invalidateQueries(
        trpc.scope.members.queryFilter({ scopeId }),
      ),
      queryClient.invalidateQueries(trpc.scope.list.queryFilter()),
    ]);
  }
  const add = useCommand(
    trpc.scope.addMember.mutationOptions({
      onSuccess: async () => {
        setSelected(undefined);
        await saved(`已添加 ${submitted.current?.displayName}`);
      },
    }),
  );
  const data =
    members.error?.data?.appCode === 'INACCESSIBLE' ? undefined : members.data;
  const memberIds = new Set(data?.items.map((member) => member.userId));
  return (
    <section className="card" aria-label="成员">
      <h2>成员</h2>
      <p>{`成员可以查看本${scopeName}的全部工作项和问题。根负责人，以及工作项的负责人、验收负责人和协作人，不在名单里也能查看；移除成员后，他名下还有本${scopeName}的工作项时，仍然能查看。`}</p>
      {members.isPending && <p role="status">正在读取成员</p>}
      {members.error && <p role="alert">{commandMessage(members.error)}</p>}
      {data?.canManage && (
        <>
          <UserSelect
            label="选择成员"
            value={selected?.id ?? ''}
            selected={selected}
            onChange={(_id, user) => setSelected(user)}
            excludeUserIds={memberIds}
            disabled={add.isPending || Boolean(members.error)}
          />
          <button
            type="button"
            disabled={
              !selected ||
              memberIds.has(selected.id) ||
              add.isPending ||
              Boolean(members.error)
            }
            onClick={() => {
              if (!selected) return;
              submitted.current = selected;
              void add.execute({ scopeId, userId: selected.id });
            }}
          >
            添加成员
          </button>
          {selected?.id === submitted.current?.id && (
            <CommandError command={add} />
          )}
        </>
      )}
      {!members.error &&
        data &&
        (data.items.length ? (
          <ul>
            {data.items.map((member) => (
              <li key={member.id}>
                {member.displayName}
                {member.status === 'departed' && '（已离职）'}
                {data.canManage && (
                  <RemoveMember
                    member={member}
                    scopeId={scopeId}
                    onSaved={saved}
                  />
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p>还没有成员</p>
        ))}
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}
