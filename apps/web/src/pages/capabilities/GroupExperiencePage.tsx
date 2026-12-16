import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { CapabilityCards } from './shared.js';

function Group({ groupId }: { groupId: string }) {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<string>();
  const query = useQuery(
    trpc.capability.forGroup.queryOptions({ groupId, cursor, limit: 20 }),
  );
  return (
    <>
      <button
        type="button"
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        刷新组员经验
      </button>
      {query.isPending && <p role="status">正在读取组员经验</p>}
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {!query.error && query.data && (
        <CapabilityCards
          {...query.data}
          cursor={cursor}
          onPage={setCursor}
          paginationLabel="组员经验"
        />
      )}
    </>
  );
}

export function GroupExperiencePage() {
  const trpc = useTRPC();
  const [groupId, setGroupId] = useState('');
  const [cursor, setCursor] = useState<string>();
  const groups = useQuery(
    trpc.summary.targets.queryOptions({ kind: 'group', limit: 20, cursor }),
  );
  return (
    <section>
      <PageHeader title="组员经验" />
      <div className="filter-bar">
        <label>
          查看小组
          <select value={groupId} onChange={(e) => setGroupId(e.target.value)}>
            <option value="">请选择小组</option>
            {groups.data?.items.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </label>
        {groups.error && <p role="alert">{commandMessage(groups.error)}</p>}
        {cursor && (
          <button
            aria-label="查看小组：回到第一页"
            type="button"
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {groups.data?.nextCursor && (
          <button
            aria-label="查看小组：下一页"
            type="button"
            onClick={() => setCursor(groups.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
      {groupId && <Group key={groupId} groupId={groupId} />}
    </section>
  );
}
