import { useQuery } from '@tanstack/react-query';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { ConditionList } from './ConditionList.js';
import { DeliverablePanel, useRecheckReason } from './DeliverablePanel.js';
import { DependencyPanel } from './DependencyPanel.js';
import { MilestoneClosePanel } from './MilestoneClosePanel.js';
import { itemStatuses, useUserNames } from './shared.js';

export function WorkItemDetailPage({ id }: { id: string }) {
  const recheckReason = useRecheckReason();
  const trpc = useTRPC();
  const query = useQuery(trpc.workItem.get.queryOptions({ id }));
  const names = useUserNames([query.data?.ownerId ?? null]);
  if (query.isPending) return <p role="status">正在读取工作项</p>;
  if (query.error)
    return (
      <>
        <p role="alert">{commandMessage(query.error)}</p>
        <button
          type="button"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          重新读取工作项
        </button>
      </>
    );
  if (!query.data) return null;
  const item = query.data;
  return (
    <section>
      <PageHeader title={item.title} />
      <p>
        {names.name(item.ownerId)} · {itemStatuses[item.status]}
      </p>
      <p className="pre-wrap">{item.description}</p>
      {names.error && <p role="alert">{commandMessage(names.error)}</p>}
      {(item.type === 'milestone' || item.type === 'deliverable') && (
        <ConditionList
          key={id}
          workItemId={id}
          scopeId={item.scopeId}
          kind={
            item.type === 'milestone' ? 'milestone_required' : 'deliverable'
          }
        />
      )}
      {item.type === 'deliverable' && (
        <DeliverablePanel
          key={`deliverable-${id}`}
          deliverableId={id}
          reasonState={recheckReason}
        />
      )}
      {item.type === 'milestone' && (
        <MilestoneClosePanel key={`milestone-${id}`} milestoneId={id} />
      )}
      <DependencyPanel
        workItemId={id}
        scopeId={item.scopeId}
        version={item.version}
      />
    </section>
  );
}
