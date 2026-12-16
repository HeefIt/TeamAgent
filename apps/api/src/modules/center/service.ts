import {
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  isNull,
  lt,
  ne,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';
import { type Actor, authorize } from '../../core/authz.js';
import { todayInShanghai, weekStart } from '../../core/calendar.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import * as events from '../calendar/service.js';
import {
  afterChange,
  changeListOrder,
  cursorColumn,
} from '../changes/pagination.js';
import { changeRequests } from '../changes/schema.js';
import {
  type DeliverableState,
  deliveryStatus,
} from '../deliverables/rules.js';
import * as feedback from '../feedback/service.js';
import * as memos from '../memos/service.js';
import {
  domains,
  groups,
  userDomains,
  users,
  userUnavailability,
} from '../org/schema.js';
import { canSeeMemberProfile } from '../org/service.js';
import { weeklyPlanItems } from '../plans/schema.js';
import * as plans from '../plans/service.js';
import { workRecords } from '../records/schema.js';
import * as records from '../records/service.js';
import {
  recordScopeId,
  visibleOwnerWhere,
  visibleRecordsWhere,
} from '../records/visibility.js';
import { resolvedRiskLinks } from '../risks/links.js';
import { visibleRisksWhere } from '../risks/rules.js';
import { riskItems } from '../risks/schema.js';
import { hasOpenBlocker } from '../risks/service.js';
import { visibleScopesWhere } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { readableItems } from '../summary/service.js';
import { workItems } from '../workitems/schema.js';
import { effectiveLeafWhere, mine, progressOf } from '../workitems/service.js';
import {
  type ChangeTodoKind,
  changeTodoKinds,
  readChangeTodos,
} from './changeTodos.js';
import {
  type DeliveryTodoKind,
  type DeliveryTodoRow,
  deliveryTodoKinds,
  deliveryTodoQuery,
} from './deliveryTodos.js';

export type Todo = {
  kind: 'risk' | 'needs_recheck' | DeliveryTodoKind | ChangeTodoKind;
  id?: string;
  objectType: string;
  objectId: string;
  title: string;
  dueDate: string | null;
};
export type Cursors = Partial<
  Record<
    | 'tasks'
    | 'members'
    | 'availability'
    | 'records'
    | 'weekPlan'
    | 'risks'
    | 'rechecks'
    | DeliveryTodoKind
    | ChangeTodoKind
    | 'changes'
    | 'blockers'
    | 'events'
    | 'mentions'
    | 'feedback'
    | 'scopes'
    | 'milestones'
    | 'domains'
    | 'pending'
    | 'majorRisks',
    string
  >
>;
export type Pages = { cursors?: Cursors };
const limit = 50;
function page<T extends { id: string }>(rows: T[]) {
  return {
    items: rows.slice(0, limit),
    nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
  };
}
function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}
const after = (column: AnyPgColumn, cursor?: string) =>
  cursor ? gt(column, cursor) : undefined;
const participant = (
  userId: string,
) => sql`(${workItems.ownerId} = ${userId} or exists (
  select 1 from work_item_collaborators c where c.work_item_id = ${workItems.id} and c.user_id = ${userId}))`;
const groupParticipant = (groupId: string) => sql`(
  exists (select 1 from users u where u.id = ${workItems.ownerId} and u.group_id = ${groupId})
  or exists (select 1 from work_item_collaborators c join users u on u.id = c.user_id
    where c.work_item_id = ${workItems.id} and u.group_id = ${groupId}))`;

export const taskCardId = Symbol('taskCardId');

export type TaskCard = {
  title: string;
  status: typeof workItems.$inferSelect.status;
  owner: { id: string; name: string };
  [taskCardId]: string;
};
// 跨项目的组长卡片只投影这三个字段；游标保留在卡片外。
export async function taskCards(q: Queryable, where: SQL, cursor?: string) {
  const rows = await q
    .select({
      id: workItems.id,
      title: workItems.title,
      owner: { id: users.id, name: users.displayName },
      status: workItems.status,
    })
    .from(workItems)
    .innerJoin(users, eq(users.id, workItems.ownerId))
    .where(and(where, eq(workItems.type, 'task'), after(workItems.id, cursor)))
    .orderBy(asc(workItems.id))
    .limit(limit + 1);
  const result = page(rows);
  return {
    ...result,
    items: result.items.map(
      ({ id, ...card }) =>
        Object.defineProperty(card, taskCardId, { value: id }) as TaskCard,
    ),
  };
}
async function availability(q: Queryable, where: SQL, cursor?: string) {
  return page(
    await q
      .select({
        ...getTableColumns(userUnavailability),
        userName: users.displayName,
      })
      .from(userUnavailability)
      .innerJoin(users, eq(users.id, userUnavailability.userId))
      .where(
        and(
          where,
          gte(userUnavailability.endDate, todayInShanghai()),
          after(userUnavailability.id, cursor),
        ),
      )
      .orderBy(asc(userUnavailability.id))
      .limit(limit + 1),
  );
}
async function riskPage(
  q: Queryable,
  actor: Actor,
  where: SQL,
  cursor?: string,
) {
  return page(
    await q
      .select({
        id: riskItems.id,
        title: riskItems.title,
        kind: riskItems.kind,
        level: riskItems.level,
        status: riskItems.status,
        handlerId: riskItems.handlerId,
        dueDate: riskItems.dueDate,
        deferredUntil: riskItems.deferredUntil,
      })
      .from(riskItems)
      .where(
        and(
          await visibleRisksWhere(q, actor),
          where,
          after(riskItems.id, cursor),
        ),
      )
      .orderBy(asc(riskItems.id))
      .limit(limit + 1),
  );
}

async function centerTodos(q: Queryable, actor: Actor, cursors: Cursors) {
  const readable = await readableItems(q, actor);
  const queries = deliveryTodoKinds.map(
    (kind) =>
      sql`(${deliveryTodoQuery(kind, {
        recipient: actor.userId,
        cursor: cursors[kind],
        limit: limit + 1,
        readable,
      })})`,
  );
  const [delivery, ...changes] = await Promise.all([
    q.execute<DeliveryTodoRow>(
      sql`${sql.join(queries, sql` union all `)} order by kind,id`,
    ),
    ...changeTodoKinds.map((kind) =>
      readChangeTodos(q, kind, {
        recipient: actor.userId,
        cursor: cursors[kind],
        limit: limit + 1,
      }),
    ),
  ] as const);
  const rows = [...delivery.rows, ...changes.flat().map(({ todo }) => todo)];
  const todos: Todo[] = [];
  const next: Partial<
    Record<DeliveryTodoKind | ChangeTodoKind, string | null>
  > = {};
  for (const kind of [...deliveryTodoKinds, ...changeTodoKinds]) {
    const result = page(rows.filter((r) => r.kind === kind));
    next[kind] = result.nextCursor;
    for (const { recipientId: _recipient, ...todo } of result.items)
      todos.push(todo);
  }
  return { todos, next };
}

export async function my(db: Db, actor: Actor, input: Pages = {}) {
  const date = todayInShanghai();
  const c = input.cursors ?? {};
  const [
    tasks,
    suggestions,
    handled,
    rechecks,
    blockers,
    weekPlan,
    dayEvents,
    mentions,
    newFeedback,
    missing,
    center,
  ] = await Promise.all([
    mine(db, actor, { limit, cursor: c.tasks }),
    records.todaySuggestions(db, actor, { limit, recordCursor: c.records }),
    riskPage(
      db,
      actor,
      and(
        eq(riskItems.handlerId, actor.userId),
        ne(riskItems.status, 'closed'),
        ne(riskItems.status, 'deferred'),
      ) as SQL,
      c.risks,
    ),
    db
      .select()
      .from(workItems)
      .where(
        and(
          eq(workItems.ownerId, actor.userId),
          eq(workItems.needsRecheck, true),
          after(workItems.id, c.rechecks),
        ),
      )
      .orderBy(asc(workItems.id))
      .limit(limit + 1)
      .then(page),
    riskPage(
      db,
      actor,
      sql`${riskItems.status} <> 'closed' and (${riskItems.kind} = 'blocker' or ${riskItems.blocksClosure} = true)
        and (${riskItems.handlerId} = ${actor.userId} or exists (
          with recursive my_work as (
            select ${workItems.id} as id from ${workItems} where ${participant(actor.userId)}
            union select w.id from work_items w join my_work parent on w.parent_id = parent.id
          ) select 1 from risk_item_links l where l.risk_item_id = ${riskItems.id}
            and l.work_item_id in (select id from my_work)
        ))`,
      c.blockers,
    ),
    plans.listMine(db, actor, {
      weekStart: weekStart(date),
      limit,
      cursor: c.weekPlan,
    }),
    events.today(db, actor, { limit, cursor: c.events }),
    memos.mentionsForMe(db, actor, { limit, cursor: c.mentions }),
    feedback.unseenForMe(db, actor, { limit, cursor: c.feedback }),
    records.missingRecords(db, date, [actor.userId]),
    centerTodos(db, actor, c),
  ]);
  const previous = suggestions.previousRecords.items;
  const itemIds = previous.flatMap((r) => (r.workItemId ? [r.workItemId] : []));
  const currentScopes = itemIds.length
    ? await db
        .select({ id: workItems.id, scopeId: workItems.scopeId })
        .from(workItems)
        .where(inArray(workItems.id, itemIds))
    : [];
  const todos: Todo[] = [
    ...handled.items.map(
      (r): Todo => ({
        kind: 'risk',
        objectType: 'risk_item',
        objectId: r.id,
        title: r.title,
        dueDate: r.dueDate,
      }),
    ),
    ...rechecks.items.map(
      (w): Todo => ({
        kind: 'needs_recheck',
        objectType: 'work_item',
        objectId: w.id,
        title: w.title,
        dueDate: w.plannedDue,
      }),
    ),
    ...center.todos,
  ];
  return {
    date,
    previousWorkDate: suggestions.previousWorkDate,
    todos,
    todoCursors: {
      risks: handled.nextCursor,
      rechecks: rechecks.nextCursor,
      ...center.next,
    },
    tasks: {
      ...tasks,
      items: await Promise.all(
        tasks.items.map(async (item) => ({
          ...item,
          hasOpenBlocker: await hasOpenBlocker(db, item.id),
        })),
      ),
    },
    todayPlan: previous
      .filter((r) => r.nextText.trim())
      .map((r) => ({
        id: r.id,
        text: r.nextText,
        version: r.version,
        workItemId: r.workItemId,
        scopeId: r.workItemId
          ? (currentScopes.find((w) => w.id === r.workItemId)?.scopeId ?? null)
          : r.scopeId,
      })),
    todayPlanNextCursor: suggestions.previousRecords.nextCursor,
    blockers,
    recordReminder: missing.includes(actor.userId),
    weekPlan,
    events: dayEvents,
    mentions,
    feedback: newFeedback,
  };
}

export async function memberProfile(
  q: Queryable,
  actor: Actor,
  input: Pages & { userId: string },
) {
  const [member] = await q
    .select({
      id: users.id,
      name: users.displayName,
      status: users.status,
      color: users.color,
      groupId: users.groupId,
      groupName: groups.name,
    })
    .from(users)
    .leftJoin(groups, eq(groups.id, users.groupId))
    .where(eq(users.id, input.userId));
  if (!member) inaccessible();
  await authorize(q, actor, canSeeMemberProfile(member.id));
  const c = input.cursors ?? {};
  return {
    member: {
      ...member,
      domains: await q
        .select({
          id: domains.id,
          name: domains.name,
          isPrimary: userDomains.isPrimary,
        })
        .from(userDomains)
        .innerJoin(domains, eq(domains.id, userDomains.domainId))
        .where(eq(userDomains.userId, member.id)),
    },
    projects: page(
      await q
        .select({
          id: scopes.id,
          name: scopes.name,
          status: scopes.status,
        })
        .from(scopes)
        .where(
          and(
            eq(scopes.kind, 'project'),
            ne(scopes.status, 'closed'),
            ne(scopes.status, 'cancelled'),
            await visibleScopesWhere(q, { userId: member.id, roles: [] }),
            await visibleScopesWhere(q, actor),
            after(scopes.id, c.scopes),
          ),
        )
        .orderBy(asc(scopes.id))
        .limit(limit + 1),
    ),
    tasks: await taskCards(q, participant(member.id), c.tasks),
    availability: await availability(
      q,
      eq(userUnavailability.userId, member.id),
      c.availability,
    ),
    records: await records.list(q, actor, {
      ownerId: member.id,
      limit,
      cursor: c.records,
    }),
    weekPlan: await plans.listWeek(q, actor, {
      ownerId: member.id,
      weekStart: weekStart(todayInShanghai()),
      limit,
      cursor: c.weekPlan,
    }),
  };
}

export async function groupLead(
  q: Queryable,
  actor: Actor,
  input: Pages & { groupId: string },
) {
  const [group] = await q
    .select({ id: groups.id, name: groups.name, leaderId: groups.leaderId })
    .from(groups)
    .where(eq(groups.id, input.groupId));
  if (!group) inaccessible();
  await authorize(q, actor, async (_q, reader) =>
    reader.roles.includes('team_manager')
      ? 'team_manager'
      : group.leaderId === reader.userId
        ? 'group_leader'
        : null,
  );
  const c = input.cursors ?? {};
  const inGroup = (column: AnyPgColumn) =>
    sql`exists (select 1 from users u where u.id = ${column} and u.group_id = ${group.id})`;
  const date = todayInShanghai();
  return {
    group,
    date,
    tasks: await taskCards(q, groupParticipant(group.id), c.tasks),
    members: page(
      await q
        .select({ id: users.id, name: users.displayName, status: users.status })
        .from(users)
        .where(and(eq(users.groupId, group.id), after(users.id, c.members)))
        .orderBy(asc(users.id))
        .limit(limit + 1),
    ),
    availability: await availability(
      q,
      inGroup(userUnavailability.userId),
      c.availability,
    ),
    records: page(
      await records.withRecordLateness(
        q,
        await q
          .select({
            ...getTableColumns(workRecords),
            scopeId: recordScopeId,
            ownerName: users.displayName,
          })
          .from(workRecords)
          .innerJoin(users, eq(users.id, workRecords.ownerId))
          .where(
            and(
              inGroup(workRecords.ownerId),
              await visibleRecordsWhere(q, actor),
              eq(workRecords.workDate, date),
              after(workRecords.id, c.records),
            ),
          )
          .orderBy(asc(workRecords.id))
          .limit(limit + 1),
      ),
    ),
    weekPlan: page(
      await q
        .select({
          ...getTableColumns(weeklyPlanItems),
          ownerName: users.displayName,
        })
        .from(weeklyPlanItems)
        .innerJoin(users, eq(users.id, weeklyPlanItems.ownerId))
        .where(
          and(
            inGroup(weeklyPlanItems.ownerId),
            await visibleOwnerWhere(
              q,
              actor,
              weeklyPlanItems.ownerId,
              weeklyPlanItems.workItemId,
            ),
            or(
              eq(weeklyPlanItems.weekStart, weekStart(date)),
              and(
                lt(weeklyPlanItems.weekStart, weekStart(date)),
                eq(weeklyPlanItems.completed, false),
                isNull(weeklyPlanItems.cancelledAt),
              ),
            ),
            after(weeklyPlanItems.id, c.weekPlan),
          ),
        )
        .orderBy(asc(weeklyPlanItems.id))
        .limit(limit + 1),
    ),
  };
}

async function portfolio(
  q: Queryable,
  actor: Actor,
  input: Pages,
  team: boolean,
) {
  const identity = await authorize(q, actor, async (_q, reader) =>
    reader.roles.includes('team_manager')
      ? 'team_manager'
      : team
        ? null
        : 'member',
  );
  const c = input.cursors ?? {};
  const own =
    identity === 'admin' || identity === 'team_manager'
      ? sql`true`
      : eq(scopes.rootOwnerId, actor.userId);
  const scopeWhere = and(
    own,
    ne(scopes.status, 'closed'),
    ne(scopes.status, 'cancelled'),
  ) as SQL;
  // 引用只开放精确节点，且必须仍属于项目关联的版本；EXISTS 自然去重。
  const scopeMatch = (currentScope: SQLWrapper, itemId: SQLWrapper) => sql`(
    ${scopes.id} = ${currentScope} or exists (
      select 1 from project_item_refs ref
      join project_release_links rel on rel.project_id = ref.project_id
      where ref.project_id = ${scopes.id} and ref.work_item_id = ${itemId}
        and rel.release_id = ${currentScope}
    ))`;
  const inPortfolio = (
    currentScope: SQLWrapper,
    itemId: SQLWrapper,
  ) => sql`exists (
    select 1 from ${scopes} where ${scopeWhere} and ${scopeMatch(currentScope, itemId)}
  )`;
  const itemWhere = inPortfolio(workItems.scopeId, workItems.id);
  const links = resolvedRiskLinks(q);
  const riskWhere = sql`${riskItems.status} <> 'closed' and exists (
    select 1 from ${links} where ${links.riskItemId} = ${riskItems.id}
      and ${inPortfolio(links.scopeId, links.workItemId)})`;
  const milestoneRows = page(
    await q
      .select({
        id: workItems.id,
        title: workItems.title,
        scopeId: workItems.scopeId,
        viewScopeId: sql<string>`coalesce((select ${scopes.id} from ${scopes}
          where ${scopeWhere} and ${scopeMatch(workItems.scopeId, workItems.id)}
          order by (${scopes.id} = ${workItems.scopeId}) desc, ${scopes.id} limit 1),${workItems.scopeId})`,
        status: workItems.status,
        plannedDue: workItems.plannedDue,
        closureState: workItems.closureState,
      })
      .from(workItems)
      .where(
        and(
          or(
            itemWhere,
            and(
              eq(workItems.ownerId, actor.userId),
              sql`exists (select 1 from scopes s where s.id=${workItems.scopeId} and s.status not in ('closed','cancelled'))`,
            ),
          ),
          eq(workItems.type, 'milestone'),
          after(workItems.id, c.milestones),
        ),
      )
      .orderBy(asc(workItems.id))
      .limit(limit + 1),
  );
  const milestoneIds = milestoneRows.items.map((w) => w.id);
  const deliverables = milestoneIds.length
    ? (
        await q.execute<{
          milestoneId: string;
          id: string;
          title: string;
          state: DeliverableState;
        }>(sql`with recursive subtree(milestone_id,id) as (
    select id,id from work_items where ${inArray(workItems.id, milestoneIds)}
    union all select p.milestone_id,w.id from subtree p join work_items w on w.parent_id=p.id)
    select p.milestone_id as "milestoneId",work_items.id,work_items.title,coalesce(s.state,'not_submitted') as state
    from subtree p join work_items on work_items.id=p.id
    left join lateral (${deliveryStatus(sql`work_items.id`)}) s on true
    where work_items.type='deliverable' and work_items.status<>'cancelled' and ${await readableItems(q, actor)} order by work_items.title,work_items.id`)
      ).rows
    : [];
  const riskList = await riskPage(q, actor, riskWhere, c.risks);
  const date = todayInShanghai();
  const changeRows = await q
    .select({
      id: changeRequests.id,
      title: changeRequests.title,
      state: changeRequests.state,
      effectiveAt: changeRequests.effectiveAt,
      cursor: cursorColumn,
    })
    .from(changeRequests)
    .where(
      and(
        afterChange(c.changes),
        sql`(${changeRequests.state}='pending' or (${changeRequests.state}='effective' and
      (${changeRequests.effectiveAt} at time zone 'Asia/Shanghai')::date between ${date}::date-29 and ${date}::date))`,
        team
          ? undefined
          : sql`exists(select 1 from ${scopes} where ${scopes.rootOwnerId}=${actor.userId} and (
      exists(select 1 from change_targets t where t.revision_id=${changeRequests.currentRevisionId} and t.scope_id=${scopes.id})
      or exists(select 1 from change_downstream d where d.revision_id=${changeRequests.currentRevisionId} and d.requires_confirmation and d.scope_id=${scopes.id})))`,
      ),
    )
    .orderBy(...changeListOrder())
    .limit(limit + 1);
  return {
    date,
    changes: {
      items: changeRows.slice(0, limit).map(({ cursor: _, ...row }) => ({
        ...row,
        effectiveAt: row.effectiveAt?.toISOString() ?? null,
      })),
      nextCursor:
        changeRows.length > limit
          ? (changeRows[limit - 1]?.cursor ?? null)
          : null,
    },
    scopes: page(
      await q
        .select({
          id: scopes.id,
          name: scopes.name,
          kind: scopes.kind,
          status: scopes.status,
          plannedEnd: scopes.plannedEnd,
        })
        .from(scopes)
        .where(and(scopeWhere, after(scopes.id, c.scopes)))
        .orderBy(asc(scopes.id))
        .limit(limit + 1),
    ),
    milestones: {
      ...milestoneRows,
      items: await Promise.all(
        milestoneRows.items.map(async (w) => ({
          ...w,
          progress: await progressOf(q, w.id),
          deliverables: deliverables
            .filter((d) => d.milestoneId === w.id)
            .map(({ id, title, state }) => ({ id, title, state })),
        })),
      ),
    },
    domainProgress: page(
      await q
        .select({
          id: domains.id,
          name: domains.name,
          total: sql<number>`count(*)::int`,
          done: sql<number>`count(*) filter (where ${workItems.status} = 'done')::int`,
        })
        .from(domains)
        .innerJoin(workItems, eq(workItems.domainId, domains.id))
        .where(
          and(itemWhere, effectiveLeafWhere(), after(domains.id, c.domains)),
        )
        .groupBy(domains.id)
        .orderBy(asc(domains.id))
        .limit(limit + 1),
    ),
    risks: riskList,
    // 暂缓仍是待决；与个人待办的过滤规则不同。
    pending: await riskPage(q, actor, riskWhere, c.pending),
  };
}
export function scopeOwner(q: Queryable, actor: Actor, input: Pages = {}) {
  return portfolio(q, actor, input, false);
}
export async function teamManager(
  q: Queryable,
  actor: Actor,
  input: Pages = {},
) {
  await authorize(q, actor, async (_q, reader) =>
    reader.roles.includes('team_manager') ? 'team_manager' : null,
  );
  const c = input.cursors ?? {};
  return {
    ...(await portfolio(q, actor, input, true)),
    members: page(
      await q
        .select({ id: users.id, name: users.displayName, status: users.status })
        .from(users)
        .where(and(eq(users.status, 'active'), after(users.id, c.members)))
        .orderBy(asc(users.id))
        .limit(limit + 1),
    ),
    tasks: await taskCards(q, sql`true`, c.tasks),
    availability: await availability(q, sql`true`, c.availability),
    majorRisks: await riskPage(
      q,
      actor,
      and(ne(riskItems.status, 'closed'), eq(riskItems.level, 'L3')) as SQL,
      c.majorRisks,
    ),
    pending: await riskPage(
      q,
      actor,
      ne(riskItems.status, 'closed'),
      c.pending,
    ),
  };
}
