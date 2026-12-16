import { useQuery } from '@tanstack/react-query';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import {
  Availability,
  Members,
  Portfolio,
  Risks,
  Section,
  TaskCards,
  useCenterPages,
} from './shared.js';

export function TeamManagerView() {
  const trpc = useTRPC();
  const { cursors, pager } = useCenterPages();
  const query = useQuery(
    trpc.center.teamManager.queryOptions({ cursors }, { gcTime: 0 }),
  );
  const data = query.isSuccess ? query.data : undefined;
  return (
    <>
      <div className="page-heading">
        <h2>团队管理者总览</h2>
        {data && <a href={`#/summaries/${data.date}?view=team`}>团队日汇总</a>}
      </div>
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.isPending && <p role="status">正在读取总览</p>}
      {data && (
        <Portfolio data={data} pager={pager}>
          <Section title="成员任务">
            <TaskCards items={data.tasks.items} />
            {pager('tasks', data.tasks.nextCursor, '成员任务')}
          </Section>
          <Section title="团队成员">
            <Members items={data.members.items} />
            {pager('members', data.members.nextCursor, '团队成员')}
          </Section>
          <Section title="可用时间">
            <Availability items={data.availability.items} />
            {pager('availability', data.availability.nextCursor, '可用时间')}
          </Section>
          <Section title="重大风险">
            <Risks items={data.majorRisks.items} />
            {pager('majorRisks', data.majorRisks.nextCursor, '重大风险')}
          </Section>
        </Portfolio>
      )}
    </>
  );
}
