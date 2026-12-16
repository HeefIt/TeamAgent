import { useQuery } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { type Group, GroupSelect } from '../../components/GroupSelect.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';

type Leader = NonNullable<Group['leader']>;

function LeaderSelect({
  value,
  onChange,
  disabled,
}: {
  value: Leader | null;
  onChange: (leader: Leader | null) => void;
  disabled: boolean;
}) {
  const trpc = useTRPC();
  const selectId = useId();
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const list = useQuery(
    trpc.org.listUsers.queryOptions({
      status: 'active',
      limit: 50,
      search,
      cursor,
    }),
  );
  const items = (list.data?.items ?? []).filter(
    (user) => user.status === 'active',
  );
  return (
    <div>
      <Field
        label="搜索组长"
        type="search"
        disabled={disabled}
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setCursor(undefined);
        }}
      />
      <label htmlFor={selectId}>组长</label>
      <select
        id={selectId}
        disabled={disabled || list.isPending || Boolean(list.error)}
        value={value?.id ?? ''}
        onChange={(event) => {
          if (!event.target.value) onChange(null);
          else {
            const user = items.find((item) => item.id === event.target.value);
            if (user)
              onChange({
                id: user.id,
                loginName: user.loginName,
                displayName: user.displayName,
                status: user.status,
              });
          }
        }}
      >
        <option value="">无组长</option>
        {value?.status === 'departed' && (
          <option value={value.id} disabled>
            原组长已离职，请重新选择
          </option>
        )}
        {value?.status === 'active' &&
          !items.some((user) => user.id === value.id) && (
            <option value={value.id}>
              {value.displayName}（{value.loginName}）
            </option>
          )}
        {items.map((user) => (
          <option key={user.id} value={user.id}>
            {user.displayName}（{user.loginName}）
          </option>
        ))}
      </select>
      {list.error && <p role="alert">{commandMessage(list.error)}</p>}
      <div className="actions">
        {cursor && (
          <button
            aria-label="组长候选：回到第一页"
            type="button"
            disabled={disabled || list.isFetching}
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {list.data?.nextCursor && (
          <button
            aria-label="组长候选：下一页"
            type="button"
            disabled={disabled || list.isFetching}
            onClick={() => setCursor(list.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </div>
  );
}

function GroupEditor({
  group,
  onSaved,
}: {
  group: Group | null;
  onSaved: (group: Group) => void;
}) {
  const trpc = useTRPC();
  const [name, setName] = useState(group?.name ?? '');
  const [leader, setLeader] = useState(group?.leader ?? null);
  const command = useCommand(
    trpc.org.upsertGroup.mutationOptions({
      onSuccess: async (result) => {
        await queryClient.invalidateQueries({
          queryKey: trpc.org.listGroups.queryKey(),
        });
        onSaved({ ...result, leader });
      },
    }),
  );
  return (
    <form
      className="card"
      onSubmit={(event) => {
        event.preventDefault();
        void command.execute(
          group
            ? {
                id: group.id,
                version: group.version,
                name,
                leaderId: leader?.id ?? null,
              }
            : { name, leaderId: leader?.id ?? null },
        );
      }}
    >
      <Field
        label="小组名称"
        required
        maxLength={200}
        disabled={command.isPending}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <LeaderSelect
        value={leader}
        onChange={setLeader}
        disabled={command.isPending}
      />
      <button
        disabled={command.isPending || leader?.status === 'departed'}
        type="submit"
      >
        保存小组
      </button>
      <CommandError command={command} />
    </form>
  );
}

export function GroupsPage() {
  const [selected, setSelected] = useState<Group | null>(null);
  const [notice, setNotice] = useState('');
  return (
    <>
      <PageHeader title="小组管理" />
      <div className="compose-grid">
        <GroupSelect
          label="选择小组"
          emptyLabel="新建小组"
          value={selected?.id ?? null}
          onChange={(group) => {
            setSelected(group);
            setNotice('');
          }}
        />
        <GroupEditor
          key={`${selected?.id ?? 'new'}:${selected?.version ?? 0}`}
          group={selected}
          onSaved={(group) => {
            setSelected(group);
            setNotice('小组已保存');
          }}
        />
      </div>
      {selected && (
        <button
          type="button"
          onClick={() => {
            setSelected(null);
            setNotice('');
          }}
        >
          新建小组
        </button>
      )}
      {notice && <p role="status">{notice}</p>}
    </>
  );
}
