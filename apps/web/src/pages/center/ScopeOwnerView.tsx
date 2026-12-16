import { useQuery } from '@tanstack/react-query';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { Portfolio, useCenterPages } from './shared.js';

export function ScopeOwnerView() {
  const trpc = useTRPC();
  const { cursors, pager } = useCenterPages();
  const query = useQuery(
    trpc.center.scopeOwner.queryOptions({ cursors }, { gcTime: 0 }),
  );
  return (
    <>
      <h2>项目和版本负责人总览</h2>
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.isPending && <p role="status">正在读取总览</p>}
      {query.isSuccess && <Portfolio data={query.data} pager={pager} />}
    </>
  );
}
