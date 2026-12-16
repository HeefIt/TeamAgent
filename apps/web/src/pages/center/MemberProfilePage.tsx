import { useQuery } from '@tanstack/react-query';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { scopeStatuses } from '../scopes/shared.js';
import {
  Availability,
  Plans,
  Records,
  Section,
  TaskCards,
  useCenterPages,
} from './shared.js';

export function MemberProfilePage({ userId }: { userId: string }) {
  const trpc = useTRPC();
  const { cursors, pager } = useCenterPages();
  const query = useQuery(
    trpc.org.memberProfile.queryOptions({ userId, cursors }, { gcTime: 0 }),
  );
  const data = query.isSuccess ? query.data : undefined;
  return (
    <>
      <h1>成员资料</h1>
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.isPending && <p role="status">正在读取成员资料</p>}
      {data && (
        <>
          <div className="profile-heading">
            <h2>
              {data.member.name}
              {data.member.status === 'departed' && '（已离职）'}
            </h2>
            {data.member.groupName && <p>小组：{data.member.groupName}</p>}
            <p>
              工作领域：
              {data.member.domains
                .map((d) => `${d.name}${d.isPrimary ? '（主领域）' : ''}`)
                .join('、') || '未填写'}
            </p>
          </div>
          <div className="manage-spread">
            <div>
              <Section title="当前参与项目">
                <ul>
                  {data.projects.items.map((project) => (
                    <li key={project.id}>
                      <a href={`#/scopes/${project.id}`}>{project.name}</a> ·{' '}
                      {scopeStatuses[project.status]}
                    </li>
                  ))}
                </ul>
                {data.projects.items.length === 0 && (
                  <p>暂无可见的当前参与项目</p>
                )}
                {pager('scopes', data.projects.nextCursor, '当前参与项目')}
              </Section>
              <Section title="成员任务">
                <TaskCards items={data.tasks.items} />
                {pager('tasks', data.tasks.nextCursor, '成员任务')}
              </Section>
              <Section title="可用时间">
                <Availability items={data.availability.items} />
                {pager(
                  'availability',
                  data.availability.nextCursor,
                  '可用时间',
                )}
              </Section>
            </div>
            <div>
              <Section title="工作记录">
                <Records items={data.records.items} />
                {pager('records', data.records.nextCursor, '工作记录')}
              </Section>
              <Section title="本周计划">
                <Plans items={data.weekPlan.items} />
                {pager('weekPlan', data.weekPlan.nextCursor, '本周计划')}
              </Section>
            </div>
          </div>
        </>
      )}
    </>
  );
}
