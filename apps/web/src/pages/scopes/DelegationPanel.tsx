import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { CommandError, Field } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { type Scope, UserSelect, useUserNames } from './shared.js';

const statusText = {
  active: '生效中',
  upcoming: '未开始',
  expired: '已过期',
  ended: '已结束',
};

function EndDelegation({
  id,
  version,
  refresh,
}: {
  id: string;
  version: number;
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const end = useCommand(
    trpc.delegation.end.mutationOptions({ onSuccess: refresh }),
  );
  return (
    <>
      <button
        type="button"
        disabled={end.isPending}
        onClick={() => void end.execute({ id, expectedVersion: version })}
      >
        结束代理
      </button>
      <CommandError command={end} />
    </>
  );
}

function CreateDelegation({
  scopeId,
  refresh,
}: {
  scopeId: string;
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const [delegateId, setDelegateId] = useState('');
  const [validFrom, setValidFrom] = useState('');
  const [validTo, setValidTo] = useState('');
  const names = useUserNames([delegateId]);
  const input = { scopeId, delegateId, validFrom, validTo };
  const create = useCommand(
    trpc.delegation.create.mutationOptions({
      onSuccess: async () => {
        setDelegateId('');
        setValidFrom('');
        setValidTo('');
        await refresh();
      },
    }),
  );
  return (
    <form
      aria-label="添加代理"
      onSubmit={(event) => {
        event.preventDefault();
        void create.execute(input);
      }}
    >
      <fieldset disabled={create.isPending}>
        <legend>添加代理</legend>
        <UserSelect
          label="代理人"
          value={delegateId}
          selected={names.byId.get(delegateId)}
          onChange={setDelegateId}
        />
        <Field
          label="开始日期"
          type="date"
          required
          value={validFrom}
          onChange={(event) => setValidFrom(event.target.value)}
        />
        <Field
          label="结束日期"
          type="date"
          required
          min={validFrom || undefined}
          value={validTo}
          onChange={(event) => setValidTo(event.target.value)}
        />
        <button
          type="submit"
          disabled={
            !delegateId || !validFrom || !validTo || validFrom > validTo
          }
        >
          添加代理
        </button>
      </fieldset>
      <CommandError
        command={{
          ...create,
          canRetry: create.canRetry && create.isAttemptFor(input),
        }}
      />
    </form>
  );
}

export function DelegationPanel({
  scope,
  canManage,
  refresh,
}: {
  scope: Scope;
  canManage: boolean;
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const list = useQuery(
    trpc.delegation.list.queryOptions({ scopeId: scope.id }),
  );
  return (
    <section className="card" aria-label="基线批准代理">
      <h2>基线批准代理</h2>
      <p>代理范围：本项目（版本）的基线变更批准和下游确认</p>
      {list.isPending && <p role="status">正在读取代理</p>}
      {list.error && (
        <>
          <p role="alert">{commandMessage(list.error)}</p>
          <button
            type="button"
            disabled={list.isFetching}
            onClick={() => void list.refetch()}
          >
            重新读取代理
          </button>
        </>
      )}
      {!list.error &&
        list.data &&
        (list.data.length ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>代理人</th>
                  <th>有效期</th>
                  <th>状态</th>
                  {canManage && <th>操作</th>}
                </tr>
              </thead>
              <tbody>
                {list.data.map((row) => (
                  <tr key={row.id}>
                    <td>{row.delegateName}</td>
                    <td>
                      {row.validFrom} 至 {row.validTo}
                    </td>
                    <td>{statusText[row.status]}</td>
                    {canManage && (
                      <td>
                        {row.status !== 'ended' && (
                          <EndDelegation
                            id={row.id}
                            version={row.version}
                            refresh={refresh}
                          />
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          <p>暂无代理</p>
        ))}
      {canManage &&
        scope.status !== 'closed' &&
        scope.status !== 'cancelled' && (
          <CreateDelegation scopeId={scope.id} refresh={refresh} />
        )}
    </section>
  );
}
