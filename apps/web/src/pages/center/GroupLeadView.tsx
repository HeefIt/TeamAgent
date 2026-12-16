import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import {
  Availability,
  Members,
  Plans,
  Section,
  TaskCards,
  useCenterPages,
} from './shared.js';

export function GroupLeadView({ groupId }: { groupId?: string }) {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<string>();
  const targets = useQuery(
    trpc.summary.targets.queryOptions({ kind: 'group', cursor, limit: 20 }),
  );
  const available = targets.isSuccess ? targets.data.items : [];
  // 只在确定唯一候选时默认进入，翻阅候选页不能切换当前总览。
  const current =
    groupId ??
    (!cursor && !targets.data?.nextCursor && available.length === 1
      ? available[0]?.id
      : undefined);
  return (
    <>
      <h2>直属负责人总览</h2>
      <div className="group-picker">
        <label>
          负责的小组
          <select
            value={current ?? ''}
            onChange={(e) => {
              if (e.target.value)
                window.location.hash = `/center/group/${e.target.value}`;
            }}
          >
            <option value="" disabled>
              请选择小组
            </option>
            {groupId && !available.some((group) => group.id === groupId) && (
              <option value={groupId}>当前小组</option>
            )}
            {available.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name}
              </option>
            ))}
          </select>
        </label>
        {targets.error && <p role="alert">{commandMessage(targets.error)}</p>}
        {cursor && (
          <button
            aria-label={groupId ? '查看小组：回到第一页' : undefined}
            type="button"
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {targets.data?.nextCursor && (
          <button
            aria-label={groupId ? '查看小组：下一页' : undefined}
            type="button"
            onClick={() => setCursor(targets.data.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
      {targets.isPending && !groupId && <p role="status">正在读取小组</p>}
      {current && <Group key={current} groupId={current} />}
      {!current && !cursor && targets.isSuccess && !available.length && (
        <p className="muted">暂无可查看的小组</p>
      )}
    </>
  );
}
function Group({ groupId }: { groupId: string }) {
  const trpc = useTRPC();
  const { cursors, pager } = useCenterPages();
  const query = useQuery(
    trpc.center.groupLead.queryOptions({ groupId, cursors }, { gcTime: 0 }),
  );
  const data = query.isSuccess ? query.data : undefined;
  if (!data)
    return query.error ? (
      <p role="alert">{commandMessage(query.error)}</p>
    ) : (
      <p role="status">正在读取小组</p>
    );
  return (
    <>
      <div className="page-heading">
        <h2>{data.group.name}</h2>
        <a href={`#/summaries/${data.date}?view=group&id=${data.group.id}`}>
          小组日汇总
        </a>
      </div>
      <div className="manage-spread">
        <div>
          <Section title="本组任务">
            <TaskCards items={data.tasks.items} />
            {pager('tasks', data.tasks.nextCursor, '本组任务')}
          </Section>
          <Section title="本组工作记录">
            {data.records.items.length > 0 && <p>{data.date}</p>}
            <ul>
              {data.records.items.map((r) => (
                <li key={r.id}>
                  <a
                    href={`#/records/feedback/${r.ownerId}/${r.workDate}/${r.id}`}
                  >
                    {r.ownerName}的工作记录
                  </a>
                  <p className="feedback-text">{r.doneText}</p>
                </li>
              ))}
            </ul>
            {pager('records', data.records.nextCursor, '本组工作记录')}
          </Section>
          <Section title="本组周计划">
            <Plans items={data.weekPlan.items} />
            {pager('weekPlan', data.weekPlan.nextCursor, '本组周计划')}
          </Section>
        </div>
        <div>
          <Section title="本组成员">
            <Members items={data.members.items} />
            {pager('members', data.members.nextCursor, '本组成员')}
          </Section>
          <Section title="可用时间">
            <Availability items={data.availability.items} />
            {pager('availability', data.availability.nextCursor, '可用时间')}
          </Section>
        </div>
      </div>
    </>
  );
}
