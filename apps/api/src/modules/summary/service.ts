import {
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  gte,
  ilike,
  inArray,
  lt,
  lte,
  ne,
  type SQL,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import { type Actor, authorize } from '../../core/authz.js';
import { nextWorkday } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { auditEvents } from '../../core/schema.js';
import { latestRevision } from '../deliverables/rules.js';
import { acceptanceRecords, revisions } from '../deliverables/schema.js';
import { groups, users } from '../org/schema.js';
import { workRecords } from '../records/schema.js';
import { missingRecords, withRecordLateness } from '../records/service.js';
import { recordScopeId, visibleRecordsWhere } from '../records/visibility.js';
import { resolvedRiskLinks } from '../risks/links.js';
import { visibleRisksWhere } from '../risks/rules.js';
import { riskItems } from '../risks/schema.js';
import { canManageScope, visibleScopesWhere } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { resourceNeeds, workItems } from '../workitems/schema.js';

export type SummaryRecord = typeof workRecords.$inferSelect & { late: boolean };
export type ItemRef = Pick<
  typeof workItems.$inferSelect,
  'id' | 'title' | 'scopeId' | 'ownerId' | 'type' | 'status' | 'plannedDue'
>;
export type RiskRef = Pick<
  typeof riskItems.$inferSelect,
  | 'id'
  | 'title'
  | 'kind'
  | 'level'
  | 'status'
  | 'handlerId'
  | 'impact'
  | 'response'
  | 'closeResult'
  | 'dueDate'
>;
export type ResourceRef = {
  id: string;
  workItemId: string;
  scopeId: string;
  title: string;
  kind: string;
  description: string | null;
};
export type StatusChange = {
  id: string;
  workItemId: string;
  scopeId: string;
  title: string;
  beforeStatus: string;
  afterStatus: string;
  changedAt: Date;
};
export type DailySummary = {
  date: string;
  incomplete: boolean;
  records: { ownerId: string; ownerName: string; items: SummaryRecord[] }[];
  missing: { userId: string; name: string }[];
  statusChanges: StatusChange[];
  deliveries: {
    submitted: (DeliveryRef & {
      revisionId: string;
      label: string;
      submittedAt: Date;
    })[];
    concluded: (DeliveryRef & {
      recordId: string;
      label: string;
      conclusion: typeof acceptanceRecords.$inferSelect.conclusion;
      createdAt: Date;
      isCorrection: boolean;
    })[];
  };
  dueAndOverdue: { dueSoon: ItemRef[]; overdue: ItemRef[] };
  risks: { opened: RiskRef[]; closed: RiskRef[] };
  helpNeeds: { fromRecords: SummaryRecord[]; resourceNeeds: ResourceRef[] };
  pending: {
    risks: (RiskRef & { deferredUntil: string | null })[];
    acceptances: (DeliveryRef & { revisionLabel: string; submittedAt: Date })[];
  };
};
type DeliveryRef = { deliverableId: string; title: string };
type View =
  | { kind: 'scope'; id: string }
  | { kind: 'group'; id: string }
  | { kind: 'team' };
function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}

// 精确引用且仍关联工作项的当前版本；EXISTS 不会把多项目引用变成多份成果。
function inScope(
  scopeId: string,
  currentScope: SQLWrapper,
  itemId: SQLWrapper,
): SQL {
  return sql`(${currentScope} = ${scopeId} or exists (
    select 1 from project_item_refs ref
    join project_release_links rel on rel.project_id = ref.project_id
    where ref.project_id = ${scopeId} and ref.work_item_id = ${itemId}
      and rel.release_id = ${currentScope}
  ))`;
}
function inGroup(groupId: string, owner: SQLWrapper): SQL {
  return sql`exists (select 1 from users member where member.id = ${owner} and member.group_id = ${groupId})`;
}
function recordsIn(view: View): SQL {
  return view.kind === 'scope'
    ? inScope(view.id, recordScopeId, workRecords.workItemId)
    : view.kind === 'group'
      ? inGroup(view.id, workRecords.ownerId)
      : sql`true`;
}
function itemsIn(view: View): SQL {
  return view.kind === 'scope'
    ? inScope(view.id, workItems.scopeId, workItems.id)
    : view.kind === 'group'
      ? sql`(${inGroup(view.id, workItems.ownerId)} or exists (
          select 1 from work_item_collaborators c join users member on member.id = c.user_id
          where c.work_item_id = ${workItems.id} and member.group_id = ${view.id}
        ))`
      : sql`true`;
}
export async function readableItems(q: Queryable, actor: Actor): Promise<SQL> {
  const visible = await visibleScopesWhere(q, actor);
  return sql`(exists (select 1 from scopes where scopes.id = ${workItems.scopeId} and ${visible})
    or exists (
      select 1 from project_item_refs ref
      join project_release_links rel on rel.project_id = ref.project_id and rel.release_id = ${workItems.scopeId}
      join scopes on scopes.id = ref.project_id
      where ref.work_item_id = ${workItems.id} and ${visible}
    ))`;
}

export async function forScope(
  q: Queryable,
  actor: Actor,
  input: { scopeId: string; date: string },
) {
  const [scope] = await q
    .select({ id: scopes.id })
    .from(scopes)
    .where(eq(scopes.id, input.scopeId));
  if (!scope) inaccessible();
  await authorize(q, actor, async (db, reader) =>
    reader.roles.includes('team_manager')
      ? 'team_manager'
      : canManageScope(scope.id)(db, reader),
  );
  return summarize(q, actor, input.date, { kind: 'scope', id: scope.id });
}
export async function forGroup(
  q: Queryable,
  actor: Actor,
  input: { groupId: string; date: string },
) {
  const [group] = await q
    .select()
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
  return summarize(q, actor, input.date, { kind: 'group', id: group.id });
}
export async function forTeam(
  q: Queryable,
  actor: Actor,
  input: { date: string },
) {
  await authorize(q, actor, async (_q, reader) =>
    reader.roles.includes('team_manager') ? 'team_manager' : null,
  );
  return summarize(q, actor, input.date, { kind: 'team' });
}

export async function targets(
  q: Queryable,
  actor: Actor,
  input: {
    kind: 'scope' | 'group';
    search?: string;
    cursor?: string;
    limit?: number;
  },
) {
  const identity = await authorize(q, actor, async (_q, reader) =>
    reader.roles.includes('team_manager') ? 'team_manager' : 'member',
  );
  const table = input.kind === 'scope' ? scopes : groups;
  const limit = Math.min(100, Math.max(1, input.limit ?? 20));
  const rows = await q
    .select({ id: table.id, name: table.name })
    .from(table)
    .where(
      and(
        identity === 'admin' || identity === 'team_manager'
          ? undefined
          : input.kind === 'scope'
            ? eq(scopes.rootOwnerId, actor.userId)
            : eq(groups.leaderId, actor.userId),
        input.search ? ilike(table.name, `%${input.search}%`) : undefined,
        input.cursor ? gt(table.id, input.cursor) : undefined,
      ),
    )
    .orderBy(asc(table.id))
    .limit(limit + 1);
  return {
    items: rows.slice(0, limit),
    nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
  };
}

function directMember(scopeId: string) {
  return sql`(exists (select 1 from scope_members m where m.scope_id = ${scopeId} and m.user_id = ${users.id})
    or exists (select 1 from scopes s where s.id = ${scopeId} and s.root_owner_id = ${users.id}))`;
}
function itemMember() {
  return sql`(${workItems.ownerId} = ${users.id} or ${workItems.acceptanceOwnerId} = ${users.id}
    or exists (select 1 from work_item_collaborators c where c.work_item_id = ${workItems.id} and c.user_id = ${users.id}))`;
}

// 页面只需要成员名单；问答还需区分直接成员和通过某个工作项进入名单的成员。
export async function scopeMemberSources(
  q: Queryable,
  scopeId: string,
  userIds: string[],
) {
  const candidates = inArray(users.id, userIds);
  const direct = await q
    .select({ userId: users.id })
    .from(users)
    .where(and(candidates, directMember(scopeId)));
  const items = await q
    .select({ userId: users.id, workItemId: workItems.id })
    .from(workItems)
    .innerJoin(users, itemMember())
    .where(and(candidates, itemsIn({ kind: 'scope', id: scopeId })));
  return { direct, items };
}

// 受众成员范围与“此刻是否缺失”分开，历史 AI 版本也复用相同范围。
export async function summaryMembers(q: Queryable, view: View) {
  return q
    .select({ userId: users.id, name: users.displayName })
    .from(users)
    .where(
      view.kind === 'group'
        ? eq(users.groupId, view.id)
        : view.kind === 'scope'
          ? sql`(${directMember(view.id)} or exists (
              select 1 from ${workItems} where ${itemsIn(view)} and ${itemMember()}))`
          : undefined,
    )
    .orderBy(asc(users.id));
}

async function summarize(
  q: Queryable,
  actor: Actor,
  date: string,
  view: View,
): Promise<DailySummary> {
  // adjacentWorkday 同时校验业务日期，不依赖服务器本地时区。
  let dueEnd = date;
  for (let i = 0; i < 3; i++) dueEnd = await nextWorkday(q, dueEnd);
  const start = new Date(`${date}T00:00:00+08:00`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  const recordWhere = and(await visibleRecordsWhere(q, actor), recordsIn(view));
  const rows = await q
    .select({
      ...getTableColumns(workRecords),
      scopeId: recordScopeId,
      ownerName: users.displayName,
    })
    .from(workRecords)
    .innerJoin(users, eq(users.id, workRecords.ownerId))
    .where(and(recordWhere, eq(workRecords.workDate, date)))
    .orderBy(asc(workRecords.ownerId), asc(workRecords.id));
  const records: DailySummary['records'] = [];
  for (const { ownerName, ...row } of await withRecordLateness(q, rows)) {
    let owner = records.at(-1);
    if (owner?.ownerId !== row.ownerId) {
      owner = { ownerId: row.ownerId, ownerName, items: [] };
      records.push(owner);
    }
    owner.items.push(row);
  }
  // 缺失是“该成员当天未填任何记录”，不是“没给这个项目单独填一条”。
  const candidates = await summaryMembers(q, view);
  const missingIds = new Set(
    await missingRecords(
      q,
      date,
      candidates.map((u) => u.userId),
    ),
  );
  const missing = candidates.filter((u) => missingIds.has(u.userId));
  const itemWhere = and(itemsIn(view), await readableItems(q, actor));
  const itemFields = {
    id: workItems.id,
    title: workItems.title,
    scopeId: workItems.scopeId,
    ownerId: workItems.ownerId,
    type: workItems.type,
    status: workItems.status,
    plannedDue: workItems.plannedDue,
  };
  const due = await q
    .select(itemFields)
    .from(workItems)
    .where(
      and(
        itemWhere,
        ne(workItems.status, 'done'),
        ne(workItems.status, 'cancelled'),
        lte(workItems.plannedDue, dueEnd),
      ),
    )
    .orderBy(asc(workItems.plannedDue), asc(workItems.id));
  const statusChanges = await q
    .select({
      id: auditEvents.id,
      workItemId: workItems.id,
      scopeId: workItems.scopeId,
      title: workItems.title,
      changedAt: auditEvents.createdAt,
      beforeStatus: sql<string>`${auditEvents.before}->>'status'`,
      afterStatus: sql<string>`${auditEvents.after}->>'status'`,
    })
    .from(auditEvents)
    .innerJoin(workItems, eq(workItems.id, auditEvents.objectId))
    .where(
      and(
        itemWhere,
        eq(auditEvents.objectType, 'work_item'),
        gte(auditEvents.createdAt, start),
        lt(auditEvents.createdAt, end),
        sql`${auditEvents.before}->>'status' <> ${auditEvents.after}->>'status'`,
      ),
    )
    .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id));
  const deliveryFields = {
    deliverableId: workItems.id,
    title: workItems.title,
  };
  const submitted = await q
    .select({
      ...deliveryFields,
      revisionId: revisions.id,
      label: revisions.label,
      submittedAt: revisions.submittedAt,
    })
    .from(revisions)
    .innerJoin(workItems, eq(workItems.id, revisions.deliverableId))
    .where(
      and(
        itemWhere,
        gte(revisions.submittedAt, start),
        lt(revisions.submittedAt, end),
      ),
    )
    .orderBy(revisions.submittedAt, revisions.id);
  const concluded = await q
    .select({
      ...deliveryFields,
      recordId: acceptanceRecords.id,
      label: revisions.label,
      conclusion: acceptanceRecords.conclusion,
      createdAt: acceptanceRecords.createdAt,
      isCorrection: sql<boolean>`${acceptanceRecords.correctsRecordId} is not null`,
    })
    .from(acceptanceRecords)
    .innerJoin(revisions, eq(revisions.id, acceptanceRecords.revisionId))
    .innerJoin(workItems, eq(workItems.id, revisions.deliverableId))
    .where(
      and(
        itemWhere,
        gte(acceptanceRecords.createdAt, start),
        lt(acceptanceRecords.createdAt, end),
      ),
    )
    .orderBy(acceptanceRecords.createdAt, acceptanceRecords.id);
  const acceptances = await q
    .select({
      ...deliveryFields,
      revisionLabel: revisions.label,
      submittedAt: revisions.submittedAt,
    })
    .from(workItems)
    // 日末之后若跨范围移动过，第一次移动的原范围就是日末归属。读权仍按当前可见范围。
    .innerJoin(
      scopes,
      sql`${scopes.id} = coalesce((select (e.before->>'scopeId')::uuid from audit_events e
      where e.object_type='work_item' and e.object_id=${workItems.id} and e.action='workItem.move'
        and e.created_at>=${end} and e.before->>'scopeId' <> e.after->>'scopeId'
      order by e.created_at,e.id limit 1), ${workItems.scopeId})`,
    )
    .innerJoin(
      revisions,
      sql`${revisions.id} = (select latest.id from (${latestRevision(sql`${workItems.id}`, end)}) latest)`,
    )
    .where(
      and(
        itemWhere,
        eq(workItems.type, 'deliverable'),
        // 取消和结项都是终态。有后续终态事件时，所选日结束时仍可待验收。
        sql`(${workItems.status}<>'cancelled' or exists (select 1 from audit_events e
          where e.object_type='work_item' and e.object_id=${workItems.id} and e.action='workItem.cancel' and e.created_at>=${end}))`,
        sql`(${scopes.status} not in ('closed','cancelled') or exists (select 1 from audit_events e
          where e.object_type='scope' and e.object_id=${scopes.id} and e.action in ('scope.close','scope.cancel') and e.created_at>=${end}))`,
        sql`not exists (select 1 from acceptance_records a where a.revision_id=${revisions.id} and a.created_at<${end})`,
      ),
    )
    .orderBy(revisions.submittedAt, revisions.id);
  const needs = await q
    .select({
      id: resourceNeeds.id,
      workItemId: workItems.id,
      scopeId: workItems.scopeId,
      title: workItems.title,
      kind: resourceNeeds.kind,
      description: resourceNeeds.description,
    })
    .from(resourceNeeds)
    .innerJoin(workItems, eq(workItems.id, resourceNeeds.workItemId))
    .where(
      and(
        itemWhere,
        ne(workItems.status, 'done'),
        ne(workItems.status, 'cancelled'),
      ),
    )
    .orderBy(asc(resourceNeeds.id));
  const links = resolvedRiskLinks(q);
  const riskInView =
    view.kind === 'scope'
      ? sql`(exists (select 1 from ${links} where ${links.riskItemId} = ${riskItems.id}
        and ${inScope(view.id, links.scopeId, links.workItemId)})
      or exists (select 1 from ${workRecords} where ${workRecords.riskItemId} = ${riskItems.id} and ${recordWhere}))`
      : view.kind === 'group'
        ? sql`(${inGroup(view.id, riskItems.handlerId)}
        or exists (select 1 from ${workRecords} where ${workRecords.riskItemId} = ${riskItems.id} and ${recordWhere})
        or exists (select 1 from ${links} join ${workItems} on ${workItems.id} = ${links.workItemId}
          where ${links.riskItemId} = ${riskItems.id} and ${itemWhere}))`
        : sql`true`;
  const riskWhere = and(riskInView, await visibleRisksWhere(q, actor));
  // 只投影问题自身字段，不返回所有关联项目、来源快照或业务资料。
  const riskFields = {
    id: riskItems.id,
    title: riskItems.title,
    kind: riskItems.kind,
    level: riskItems.level,
    status: riskItems.status,
    handlerId: riskItems.handlerId,
    impact: riskItems.impact,
    response: riskItems.response,
    closeResult: riskItems.closeResult,
    dueDate: riskItems.dueDate,
  };
  const opened = await q
    .select(riskFields)
    .from(riskItems)
    .where(
      and(
        riskWhere,
        gte(riskItems.createdAt, start),
        lt(riskItems.createdAt, end),
      ),
    )
    .orderBy(asc(riskItems.id));
  const closed = await q
    .select(riskFields)
    .from(riskItems)
    .where(
      and(
        riskWhere,
        sql`exists (select 1 from ${auditEvents} where ${auditEvents.objectType} = 'risk_item'
      and ${auditEvents.objectId} = ${riskItems.id} and ${auditEvents.createdAt} >= ${start}
      and ${auditEvents.createdAt} < ${end} and ${auditEvents.after}->>'status' = 'closed'
      and ${auditEvents.before}->>'status' <> 'closed')`,
      ),
    )
    .orderBy(asc(riskItems.id));
  const pending = await q
    .select({ ...riskFields, deferredUntil: riskItems.deferredUntil })
    .from(riskItems)
    .where(and(riskWhere, ne(riskItems.status, 'closed')))
    .orderBy(asc(riskItems.id));
  return {
    date,
    incomplete: missing.length > 0,
    records,
    missing,
    statusChanges,
    deliveries: { submitted, concluded },
    dueAndOverdue: {
      dueSoon: due.filter(
        (item) => item.plannedDue !== null && item.plannedDue >= date,
      ),
      overdue: due.filter(
        (item) => item.plannedDue !== null && item.plannedDue < date,
      ),
    },
    risks: { opened, closed },
    helpNeeds: {
      fromRecords: records
        .flatMap((r) => r.items)
        .filter((r) => r.helpText.trim()),
      resourceNeeds: needs,
    },
    pending: { risks: pending, acceptances },
  };
}
