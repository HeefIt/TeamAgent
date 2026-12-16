import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { CapabilityCards } from './shared.js';

export function MyExperiencePage({ userId }: { userId?: string }) {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<string>();
  const mine = useQuery(
    trpc.capability.mine.queryOptions(
      { cursor, limit: 20 },
      { enabled: !userId },
    ),
  );
  const member = useQuery(
    trpc.capability.forUser.queryOptions(
      { userId: userId ?? '', cursor, limit: 20 },
      { enabled: Boolean(userId) },
    ),
  );
  const query = userId ? member : mine;
  return (
    <section>
      <PageHeader title={userId ? '成员经验' : '我的经验'} />
      <p>能力由审核人确认；本人可以提出更正，依据按来源权限显示。</p>
      <button
        type="button"
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        刷新经验
      </button>
      {query.isPending && <p role="status">正在读取经验</p>}
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {!query.error && query.data && (
        <CapabilityCards {...query.data} cursor={cursor} onPage={setCursor} />
      )}
    </section>
  );
}
