import {
  and,
  asc,
  eq,
  getTableColumns,
  gt,
  gte,
  inArray,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import {
  isWorkday,
  previousWorkday,
  summaryTimeFor,
  todayInShanghai,
} from '../../core/calendar.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable, Tx } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { auditEvents } from '../../core/schema.js';
import { users } from '../org/schema.js';
import { assertActiveUser } from '../org/service.js';
import { maybeEnqueueRecordAssist } from '../recordAssist/trigger.js';
import { createRiskItem } from '../risks/service.js';
import { lockScopes } from '../scopes/locks.js';
import { canReadScope } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { canReadItem } from '../workitems/rules.js';
import { workItemCollaborators, workItems } from '../workitems/schema.js';
import { type WorkRecord, workRecords } from './schema.js';
import { recordScopeId, visibleRecordsWhere } from './visibility.js';

export { canSeeWholeDay, visibleRecordsWhere } from './visibility.js';

type Fields = Pick<WorkRecord, 'workDate' | 'doneText'> &
  Partial<
    Pick<
      WorkRecord,
      | 'workItemId'
      | 'scopeId'
      | 'progressText'
      | 'outputText'
      | 'problemText'
      | 'helpText'
      | 'nextText'
      | 'unplanned'
      | 'hours'
    >
  >;
type Page = { limit?: number; cursor?: string };
type Filters = Page & {
  ownerId?: string;
  dateFrom?: string;
  dateTo?: string;
  workItemId?: string;
  scopeId?: string;
};

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}
function validate(ok: unknown, message: string): asserts ok {
  if (!ok) throw new AppError('VALIDATION', message);
}
function pageSize(limit?: number) {
  return Math.max(1, Math.min(limit ?? 50, 100));
}
function page<T extends { id: string }>(rows: T[], limit: number) {
  return {
    items: rows.slice(0, limit),
    nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
  };
}
async function find(q: Queryable, actor: Actor, id: string, lock = false) {
  const query = q
    .select()
    .from(workRecords)
    .where(and(eq(workRecords.id, id), await visibleRecordsWhere(q, actor)));
  const [row] = await (lock ? query.for('update') : query);
  if (!row) inaccessible();
  return row;
}
function canEditRecord(ownerId: string): Rule {
  return async (_q, actor) => (actor.userId === ownerId ? 'self' : null);
}
type Target = { workItemId?: string | null; scopeId?: string | null };
export async function lockRecordTargets(
  tx: Tx,
  input: Target,
  previous?: Target,
  referencingProjects: readonly string[] = [],
) {
  const targets = previous ? [previous, input] : [input];
  const itemIds = [
    ...new Set(targets.flatMap((t) => (t.workItemId ? [t.workItemId] : []))),
  ];
  // 锁前只观察归属；一次收齐原关联和新关联的 scopes，不能持有业务行锁后补锁。
  const observed = itemIds.length
    ? await tx
        .select({ id: workItems.id, scopeId: workItems.scopeId })
        .from(workItems)
        .where(inArray(workItems.id, itemIds))
    : [];
  if (observed.length !== itemIds.length) inaccessible();
  await lockScopes(tx, [
    ...observed.map((item) => item.scopeId),
    ...targets.flatMap((t) => (t.scopeId ? [t.scopeId] : [])),
    ...referencingProjects,
  ]);
  const locked = itemIds.length
    ? await tx
        .select({
          id: workItems.id,
          scopeId: workItems.scopeId,
          status: workItems.status,
        })
        .from(workItems)
        .where(inArray(workItems.id, itemIds))
        .orderBy(asc(workItems.id))
        .for('share')
    : [];
  if (
    locked.length !== observed.length ||
    locked.some(
      (item) =>
        observed.find((row) => row.id === item.id)?.scopeId !== item.scopeId,
    )
  ) {
    throw new AppError('OPERATION_CONFLICT', '工作项归属已变化，请重试');
  }
  return locked;
}
export async function resolveRecordTarget(
  tx: Tx,
  reader: Actor,
  input: Target,
  locked: Awaited<ReturnType<typeof lockRecordTargets>>,
) {
  if (input.workItemId) {
    const item = locked.find((row) => row.id === input.workItemId);
    if (!item) inaccessible();
    await authorize(tx, reader, canReadItem(item.id));
    validate(
      !input.scopeId || input.scopeId === item.scopeId,
      '工作项必须属于关联的项目或版本',
    );
    return {
      workItemId: item.id,
      scopeId: null,
      resolvedScopeId: item.scopeId,
    };
  }
  if (input.scopeId) {
    const [scope] = await tx
      .select({ id: scopes.id })
      .from(scopes)
      .where(eq(scopes.id, input.scopeId));
    if (!scope) inaccessible();
    await authorize(tx, reader, canReadScope(scope.id));
  }
  return {
    workItemId: null,
    scopeId: input.scopeId ?? null,
    resolvedScopeId: input.scopeId ?? null,
  };
}
async function target(c: CommandContext, input: Target, previous?: Target) {
  return resolveRecordTarget(
    c.tx,
    c.actor,
    input,
    await lockRecordTargets(c.tx, input, previous),
  );
}
async function ensureIssue(
  c: CommandContext,
  row: WorkRecord,
  scopeId: string | null,
) {
  // 已登记问题的可见范围随来源日报实时计算。只有成员保存才会登记新问题。
  if (row.riskItemId || c.actorType === 'system' || !row.problemText.trim())
    return row;
  // target 已按统一顺序取得全部 scope 锁；内部创建问题只重入已有的锁。
  const issue = await createRiskItem(c, {
    kind: 'issue',
    title: row.problemText,
    impact: row.problemText,
    handlerId: row.ownerId,
    level: 'L1',
    source: 'work_record',
    sourceId: row.id,
    links: scopeId ? [{ scopeId, workItemId: row.workItemId }] : [],
  });
  const [after] = await c.tx
    .update(workRecords)
    .set({ riskItemId: issue.id })
    .where(eq(workRecords.id, row.id))
    .returning();
  if (!after) inaccessible();
  return after;
}
export async function create(
  db: Db,
  actor: Actor,
  input: Fields,
  key?: string,
) {
  // 幂等回执不能绕过关联对象的当前权限。
  if (input.workItemId)
    await authorize(db, actor, canReadItem(input.workItemId));
  else if (input.scopeId)
    await authorize(db, actor, canReadScope(input.scopeId));
  return runCommand(
    db,
    { name: 'record.create', actor, input, key },
    async (c) => {
      const actingAs = await authorize(
        c.tx,
        actor,
        canEditRecord(actor.userId),
      );
      const linked = await target(c, input);
      await assertActiveUser(c.tx, actor.userId);
      const now = new Date();
      const [inserted] = await c.tx
        .insert(workRecords)
        .values({
          ...input,
          workItemId: linked.workItemId,
          scopeId: linked.scopeId,
          ownerId: actor.userId,
          createdBy: actor.userId,
          updatedBy: actor.userId,
          submittedAt: now,
          createdAt: now,
          updatedAt: now,
        })
        .returning();
      if (!inserted) throw new Error('未创建记录');
      const after = await ensureIssue(c, inserted, linked.resolvedScopeId);
      await maybeEnqueueRecordAssist(c, null, after);
      await c.audit({
        action: 'record.create',
        objectType: 'work_record',
        objectId: after.id,
        actingAs,
        before: null,
        after,
      });
      return { id: after.id };
    },
  );
}
export async function saveRecordUpdate(
  c: CommandContext,
  before: WorkRecord,
  patch: Partial<Fields>,
  resolvedScopeId: string | null,
  now: Date,
) {
  const [updated] = await c.tx
    .update(workRecords)
    .set({
      ...patch,
      version: before.version + 1,
      updatedAt: now,
      ...(c.actorType === 'user' && { updatedBy: c.actor.userId }),
    })
    .where(eq(workRecords.id, before.id))
    .returning();
  if (!updated) inaccessible();
  const after = await ensureIssue(c, updated, resolvedScopeId);
  await maybeEnqueueRecordAssist(c, before, after);
  return after;
}

export async function update(
  db: Db,
  actor: Actor,
  input: Partial<Fields> & { id: string; expectedVersion: number },
  key?: string,
) {
  const existing = await find(db, actor, input.id);
  await authorize(db, actor, canEditRecord(existing.ownerId));
  return runCommand(
    db,
    { name: 'record.update', actor, input, key },
    async (c) => {
      const observed = await find(c.tx, actor, input.id);
      const { id: _id, expectedVersion: _version, ...patch } = input;
      const changesTarget =
        input.workItemId !== undefined || input.scopeId !== undefined;
      let resolvedScopeId: string | null = null;
      if (
        changesTarget ||
        (!observed.riskItemId && patch.problemText?.trim())
      ) {
        const linked = await target(c, { ...observed, ...patch }, observed);
        patch.workItemId = linked.workItemId;
        patch.scopeId = linked.scopeId;
        resolvedScopeId = linked.resolvedScopeId;
      }
      // 先 scopes、再工作项、最后记录行；锁后重读，不用锁前快照覆盖并发修改。
      const before = await find(c.tx, actor, input.id, true);
      const actingAs = await authorize(
        c.tx,
        actor,
        canEditRecord(before.ownerId),
      );
      if (before.version !== input.expectedVersion)
        throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
      const after = await saveRecordUpdate(
        c,
        before,
        patch,
        resolvedScopeId,
        new Date(),
      );
      await c.audit({
        action: 'record.update',
        objectType: 'work_record',
        objectId: before.id,
        actingAs,
        before,
        after,
      });
      return after;
    },
  );
}
export async function list(q: Queryable, actor: Actor, input: Filters = {}) {
  const limit = pageSize(input.limit);
  const rows = await q
    .select({ ...getTableColumns(workRecords), scopeId: recordScopeId })
    .from(workRecords)
    .where(
      and(
        await visibleRecordsWhere(q, actor),
        input.ownerId ? eq(workRecords.ownerId, input.ownerId) : undefined,
        input.dateFrom ? gte(workRecords.workDate, input.dateFrom) : undefined,
        input.dateTo ? lte(workRecords.workDate, input.dateTo) : undefined,
        input.workItemId
          ? eq(workRecords.workItemId, input.workItemId)
          : undefined,
        input.scopeId ? eq(recordScopeId, input.scopeId) : undefined,
        input.cursor ? gt(workRecords.id, input.cursor) : undefined,
      ),
    )
    .orderBy(asc(workRecords.id))
    .limit(limit + 1);
  const result = page(rows, limit);
  return { ...result, items: await withRecordLateness(q, result.items) };
}

// 记录列表和每日汇总共用补交判断，截止时间来自工作日历与团队设置。
export async function withRecordLateness<
  T extends { workDate: string; submittedAt: Date },
>(q: Queryable, rows: T[]): Promise<(T & { late: boolean })[]> {
  const deadlines = new Map<string, Date>();
  const result = [];
  for (const row of rows) {
    let deadline = deadlines.get(row.workDate);
    if (!deadline) {
      deadline = await summaryTimeFor(q, row.workDate);
      deadlines.set(row.workDate, deadline);
    }
    result.push({ ...row, late: row.submittedAt > deadline });
  }
  return result;
}
export function listDay(
  q: Queryable,
  actor: Actor,
  input: Page & { ownerId: string; workDate: string },
) {
  return list(q, actor, {
    ...input,
    dateFrom: input.workDate,
    dateTo: input.workDate,
  });
}
export async function history(
  q: Queryable,
  actor: Actor,
  input: Page & { id: string },
) {
  const record = await find(q, actor, input.id);
  const visibleEvent = and(
    eq(auditEvents.objectId, record.id),
    eq(auditEvents.objectType, 'work_record'),
    record.ownerId === actor.userId
      ? undefined
      : ne(auditEvents.action, 'record.autoLink'),
  );
  const limit = pageSize(input.limit);
  let cursor: SQL | undefined;
  if (input.cursor) {
    const [event] = await q
      .select({ id: auditEvents.id })
      .from(auditEvents)
      .where(and(eq(auditEvents.id, input.cursor), visibleEvent));
    if (!event) inaccessible();
    cursor = sql`(${auditEvents.createdAt}, ${auditEvents.id}) >
      (select created_at, id from audit_events where id = ${event.id})`;
  }
  const rows = await q
    .select()
    .from(auditEvents)
    .where(
      and(
        visibleEvent,
        cursor,
        // 审计读取也带上当前记录权限，不能仅凭历史快照或先前检查放行。
        sql`exists (select 1 from ${workRecords} where ${workRecords.id} = ${auditEvents.objectId}
      and ${await visibleRecordsWhere(q, actor)})`,
      ),
    )
    .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id))
    .limit(limit + 1);
  return page(rows, limit);
}
export async function missingRecords(
  q: Queryable,
  date: string,
  userIds?: string[],
): Promise<string[]> {
  if (!(await isWorkday(q, date)) || userIds?.length === 0) return [];
  // 内部缺失判定只返回候选用户 ID，不读取或暴露记录正文。
  const rows = await q
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.status, 'active'),
        eq(users.requiresDailyRecord, true),
        userIds
          ? sql`${users.id} in (${sql.join(
              userIds.map((id) => sql`${id}::uuid`),
              sql`, `,
            )})`
          : undefined,
        sql`not exists (select 1 from user_unavailability u where u.user_id = ${users.id} and u.kind = 'leave'
      and u.start_date <= ${date}::date and u.end_date >= ${date}::date)`,
        sql`not exists (select 1 from ${workRecords} where ${workRecords.ownerId} = ${users.id}
      and ${workRecords.workDate} = ${date}::date)`,
      ),
    )
    .orderBy(asc(users.id));
  return rows.map((r) => r.id);
}
export async function todaySuggestions(
  q: Queryable,
  actor: Actor,
  input: {
    date?: string;
    limit?: number;
    taskCursor?: string;
    recordCursor?: string;
  } = {},
) {
  const previousWorkDate = await previousWorkday(
    q,
    input.date ?? todayInShanghai(),
  );
  const limit = pageSize(input.limit);
  const candidates = await q
    .select()
    .from(workItems)
    .where(
      and(
        eq(workItems.type, 'task'),
        ne(workItems.status, 'done'),
        ne(workItems.status, 'cancelled'),
        or(
          eq(workItems.ownerId, actor.userId),
          sql`exists (select 1 from ${workItemCollaborators}
      where ${workItemCollaborators.workItemId} = ${workItems.id} and ${workItemCollaborators.userId} = ${actor.userId})`,
        ),
        input.taskCursor ? gt(workItems.id, input.taskCursor) : undefined,
      ),
    )
    .orderBy(asc(workItems.id))
    .limit(limit + 1);
  // 所有候选都是本人负责或参与的任务；仍复用工作项的读取契约。
  for (const item of candidates)
    await authorize(q, actor, canReadItem(item.id));
  const previousRecords = await listDay(q, actor, {
    ownerId: actor.userId,
    workDate: previousWorkDate,
    limit,
    cursor: input.recordCursor,
  });
  return { previousWorkDate, tasks: page(candidates, limit), previousRecords };
}
