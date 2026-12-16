import { and, desc, eq, inArray, type SQL, sql } from 'drizzle-orm';
import { aiEnabled } from '../../core/agent/flags.js';
import { agentJobs } from '../../core/agent/schema.js';
import { type Actor, authorize } from '../../core/authz.js';
import { runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { workRecords } from '../records/schema.js';
import { visibleScopesWhere } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { readableItems } from '../summary/service.js';
import { workItems } from '../workitems/schema.js';
import { autoLinkEnabled, inAutoLinkWindow } from './autoLink.js';
import { recordAssists } from './schema.js';

const statusFields = {
  link: 'linkStatus',
  newTask: 'newTaskStatus',
  blocker: 'blockerStatus',
  dependency: 'dependencyStatus',
} as const;
type Kind = keyof typeof statusFields;
export type RecordAssistView = Pick<
  typeof recordAssists.$inferSelect,
  | 'id'
  | 'recordId'
  | 'recordVersion'
  | 'version'
  | 'suggestions'
  | (typeof statusFields)[Kind]
> & {
  linkPath: string[];
  items: {
    id: string;
    title: string;
    scopeName: string | null;
  }[];
};

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}

async function readableLinkPath(q: Queryable, parentId: string, readable: SQL) {
  // 精确引用只放行引用的节点，路径和候选路径一样在不可读祖先处停止。
  const { rows } = await q.execute<{ title: string }>(sql`
    with recursive ancestors(id, parent_id, title, depth) as (
      select id, parent_id, title, 1 from work_items
      where ${workItems.id} = ${parentId} and ${readable}
      union all
      select ${workItems.id}, ${workItems.parentId}, ${workItems.title}, ancestors.depth + 1
      from work_items join ancestors on ${workItems.id} = ancestors.parent_id
      where ${readable}
    )
    select title from ancestors order by depth desc`);
  return rows.map(({ title }) => title);
}

export async function getForRecord(
  q: Queryable,
  actor: Actor,
  recordId: string,
): Promise<{
  recordVersion: number;
  checking: boolean;
  autoLink: boolean;
  assist: RecordAssistView | null;
}> {
  const a = recordAssists;
  const [row] = await q
    .select({
      assist: a,
      inAutoLinkWindow: inAutoLinkWindow(),
      recordVersion: workRecords.version,
      workItemId: workRecords.workItemId,
      checking: sql<boolean>`exists (
        select 1 from ${agentJobs}
        where ${agentJobs.initiatorId} = ${actor.userId}
          and ${agentJobs.kind} = 'ai_record_assist'
          and ${agentJobs.status} in ('queued', 'running')
          and ${agentJobs.params} @> jsonb_build_object(
            'recordId', ${workRecords.id}, 'recordVersion', ${workRecords.version}
          )
      )`,
    })
    .from(workRecords)
    .leftJoin(
      a,
      and(eq(a.recordId, workRecords.id), eq(a.userId, actor.userId)),
    )
    .where(
      and(eq(workRecords.id, recordId), eq(workRecords.ownerId, actor.userId)),
    )
    .orderBy(desc(a.recordVersion))
    .limit(1);
  if (!row) inaccessible();
  const { assist, recordVersion } = row;
  const checking = row.checking && (await aiEnabled(q, 'record_assist'));
  const autoLink = await autoLinkEnabled(q);
  if (
    !assist ||
    !Object.values(statusFields).some((field) => assist[field] === 'pending')
  )
    return { recordVersion, checking, autoLink, assist: null };

  const { link, newTask, blocker } = assist.suggestions;
  const otherIds = [newTask?.parent, blocker?.blockingWorkItem];
  const ids = [link?.workItem, ...otherIds].filter((id): id is string => !!id);
  const readable = await readableItems(q, actor);
  const visibleItems = ids.length
    ? await q
        .select({
          id: workItems.id,
          title: workItems.title,
          scopeName: scopes.name,
          parentId: workItems.parentId,
          status: workItems.status,
        })
        .from(workItems)
        .leftJoin(
          scopes,
          and(
            eq(scopes.id, workItems.scopeId),
            await visibleScopesWhere(q, actor),
          ),
        )
        .where(and(inArray(workItems.id, ids), readable))
    : [];
  const visible = new Set(visibleItems.map((item) => item.id));
  const linkTarget = visibleItems.find(({ id }) => id === link?.workItem);
  const linkCancelled = linkTarget?.status === 'cancelled';
  const showLink = !!linkTarget && !linkCancelled;
  const linkPath =
    showLink && assist.linkStatus === 'pending' && linkTarget.parentId
      ? await readableLinkPath(q, linkTarget.parentId, readable)
      : [];
  const showTask = !!newTask && visible.has(newTask.parent);
  const showBlocker =
    !!blocker &&
    (!blocker.blockingWorkItem || visible.has(blocker.blockingWorkItem));
  // 隐去改挂建议时，依赖只在当前关联项仍是原校验下游时保留。
  const showDependency =
    showBlocker && (!link || showLink || link.workItem === row.workItemId);
  const items = visibleItems
    .filter(
      ({ id }) =>
        !linkCancelled || id !== linkTarget.id || otherIds.includes(id),
    )
    .map(({ id, title, scopeName }) => ({ id, title, scopeName }));
  const view = {
    id: assist.id,
    recordId,
    recordVersion: assist.recordVersion,
    version: assist.version,
    linkPath,
    items,
    suggestions: {
      ...(showLink && { link }),
      ...(showTask && { newTask }),
      ...(showBlocker && { blocker }),
    },
    linkStatus: showLink ? assist.linkStatus : null,
    newTaskStatus: showTask ? assist.newTaskStatus : null,
    blockerStatus: showBlocker ? assist.blockerStatus : null,
    dependencyStatus: showDependency ? assist.dependencyStatus : null,
  };
  return {
    recordVersion,
    checking,
    autoLink: autoLink && row.inAutoLinkWindow && !linkCancelled,
    assist: Object.values(statusFields).some(
      (field) => view[field] === 'pending',
    )
      ? view
      : null,
  };
}

export function respond(
  db: Db,
  actor: Actor,
  input: {
    id: string;
    kind: Kind;
    response: 'accepted' | 'dismissed';
    expectedVersion: number;
  },
): Promise<void> {
  // 规格 FR-05 填写辅助第 4 条、NFR-09，见计划「按推荐定」第 1 条：
  // 回应不写审计，也不传幂等键生成按人的命令回执。重复点击由版本号拦下。
  return runCommand(
    db,
    { name: 'recordAssist.respond', actor, input },
    async (c) => {
      const a = recordAssists;
      const own = and(eq(a.id, input.id), eq(a.userId, actor.userId));
      const [assist] = await c.tx.select().from(a).where(own).for('update');
      if (!assist) inaccessible();
      if (assist.version !== input.expectedVersion)
        throw new AppError('STALE_VERSION', '建议已更新，请刷新后重试');
      const field = statusFields[input.kind];
      if (assist[field] !== 'pending')
        throw new AppError('INVALID_STATE', '该建议已失效或无需回应');
      await c.tx
        .update(a)
        .set({
          [field]: input.response,
          version: assist.version + 1,
          respondedAt: new Date(),
        })
        .where(own);
    },
  );
}

export async function totals(
  q: Queryable,
  actor: Actor,
): Promise<{ accepted: number; dismissed: number; autoLinked: number }> {
  await authorize(q, actor, async () => null);
  const a = recordAssists;
  const {
    rows: [counts],
  } = await q.execute<{
    accepted: number;
    dismissed: number;
    autoLinked: number;
  }>(sql`
    select count(*) filter (where status = 'accepted')::int as accepted,
           count(*) filter (where status = 'dismissed')::int as dismissed,
           count(*) filter (where status = 'auto')::int as "autoLinked"
    from ${a} cross join lateral (values
      (${a.linkStatus}), (${a.newTaskStatus}), (${a.blockerStatus}), (${a.dependencyStatus})
    ) as responses(status)`);
  if (!counts) throw new Error('无法读取建议回应总数');
  return counts;
}
