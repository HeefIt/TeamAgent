import {
  and,
  asc,
  eq,
  getTableColumns,
  isNull,
  lt,
  or,
  sql,
} from 'drizzle-orm';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import { weekStart } from '../../core/calendar.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { assertActiveUser, directLeads } from '../org/service.js';
import { visibleOwnerWhere } from '../records/visibility.js';
import { canReadItem } from '../workitems/rules.js';
import { weeklyPlanItems as plans } from './schema.js';

type Plan = typeof plans.$inferSelect;
type Fields = Pick<Plan, 'weekStart' | 'detail'> & {
  workItemId?: string | null;
};
type Version = { id: string; expectedVersion: number };
type Page = { weekStart: string; limit?: number; cursor?: string };

const visible = (q: Queryable, actor: Actor) =>
  visibleOwnerWhere(q, actor, plans.ownerId, plans.workItemId);
const canEdit =
  (ownerId: string): Rule =>
  async (_q, actor) =>
    actor.userId === ownerId ? 'self' : null;
const canReview =
  (ownerId: string): Rule =>
  async (q, actor) =>
    (await directLeads(q, ownerId)).includes(actor.userId)
      ? 'group_leader'
      : null;
function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}
async function find(q: Queryable, actor: Actor, id: string, lock = false) {
  const query = q
    .select()
    .from(plans)
    .where(and(eq(plans.id, id), await visible(q, actor)));
  const [row] = await (lock ? query.for('update') : query);
  if (!row) inaccessible();
  return row;
}
async function checkTarget(
  q: Queryable,
  actor: Actor,
  workItemId?: string | null,
) {
  if (workItemId) {
    // authorize 的管理员放行不承担对象存在性验证。
    const result = await q.execute(
      sql`select id from work_items where id = ${workItemId} for share`,
    );
    if (!result.rows.length) inaccessible();
    await authorize(q, actor, canReadItem(workItemId));
  }
}
export async function create(
  db: Db,
  actor: Actor,
  input: Fields,
  key?: string,
) {
  await checkTarget(db, actor, input.workItemId);
  return runCommand(
    db,
    { name: 'plan.create', actor, input, key },
    async (c) => {
      const actingAs = await authorize(c.tx, actor, canEdit(actor.userId));
      await assertActiveUser(c.tx, actor.userId);
      await checkTarget(c.tx, actor, input.workItemId);
      const [after] = await c.tx
        .insert(plans)
        .values({
          ...input,
          weekStart: weekStart(input.weekStart),
          ownerId: actor.userId,
        })
        .returning();
      if (!after) throw new Error('未创建周计划');
      await c.audit({
        action: 'plan.create',
        objectType: 'weekly_plan_item',
        objectId: after.id,
        actingAs,
        before: null,
        after,
      });
      return after;
    },
  );
}

async function mutate(
  db: Db,
  actor: Actor,
  input: Version,
  key: string | undefined,
  action: 'update' | 'complete' | 'cancel' | 'review',
  change: (c: CommandContext, before: Plan) => Promise<Partial<Plan>>,
  prepare?: (c: CommandContext) => Promise<void>,
) {
  const rule = action === 'review' ? canReview : canEdit;
  const existing = await find(db, actor, input.id);
  await authorize(db, actor, rule(existing.ownerId));
  return runCommand(
    db,
    { name: `plan.${action}`, actor, input, key },
    async (c) => {
      await prepare?.(c);
      const before = await find(c.tx, actor, input.id, true);
      const actingAs = await authorize(c.tx, actor, rule(before.ownerId));
      if (before.version !== input.expectedVersion)
        throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
      const patch = await change(c, before);
      const [after] = await c.tx
        .update(plans)
        .set({
          ...patch,
          version: before.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(plans.id, before.id))
        .returning();
      if (!after) inaccessible();
      await c.audit({
        action: `plan.${action}`,
        objectType: 'weekly_plan_item',
        objectId: before.id,
        actingAs,
        before,
        after,
      });
      return after;
    },
  );
}
export async function update(
  db: Db,
  actor: Actor,
  input: Version & Partial<Fields>,
  key?: string,
) {
  if (input.workItemId) await checkTarget(db, actor, input.workItemId);
  // 先锁关联工作项，再锁计划行，与跨项目移动的锁顺序一致。
  const { id: _id, expectedVersion: _version, ...fields } = input;
  return mutate(
    db,
    actor,
    input,
    key,
    'update',
    async () => {
      return {
        ...fields,
        ...(fields.weekStart ? { weekStart: weekStart(fields.weekStart) } : {}),
      };
    },
    (c) => checkTarget(c.tx, actor, fields.workItemId),
  );
}
function assertOpen(before: Plan) {
  if (before.completed || before.cancelledAt)
    throw new AppError('INVALID_STATE', '计划已完成或已取消');
}
export function complete(db: Db, actor: Actor, input: Version, key?: string) {
  return mutate(db, actor, input, key, 'complete', async (_c, before) => {
    assertOpen(before);
    return { completed: true, completedAt: new Date() };
  });
}
export function cancel(db: Db, actor: Actor, input: Version, key?: string) {
  return mutate(db, actor, input, key, 'cancel', async (_c, before) => {
    assertOpen(before);
    return { cancelledAt: new Date() };
  });
}
export function review(
  db: Db,
  actor: Actor,
  input: Version & { reviewComment: string; confirmed: boolean },
  key?: string,
) {
  return mutate(db, actor, input, key, 'review', async () => ({
    reviewComment: input.reviewComment,
    confirmed: input.confirmed,
    reviewedBy: actor.userId,
    reviewedAt: new Date(),
  }));
}
export function plansInWeekWhere(date: string) {
  const start = weekStart(date);
  return or(
    eq(plans.weekStart, start),
    and(
      lt(plans.weekStart, start),
      eq(plans.completed, false),
      isNull(plans.cancelledAt),
    ),
  );
}

export async function listWeek(
  q: Queryable,
  actor: Actor,
  input: Page & { ownerId?: string },
) {
  const limit = Math.max(1, Math.min(input.limit ?? 50, 100));
  const rows = await q
    .select({
      ...getTableColumns(plans),
      scopeId: sql<
        string | null
      >`(select w.scope_id from work_items w where w.id = ${plans.workItemId})`,
    })
    .from(plans)
    .where(
      and(
        await visible(q, actor),
        input.ownerId ? eq(plans.ownerId, input.ownerId) : undefined,
        plansInWeekWhere(input.weekStart),
        input.cursor
          ? sql`(${plans.weekStart}, ${plans.id}) >
      (select week_start, id from weekly_plan_items where id = ${input.cursor})`
          : undefined,
      ),
    )
    .orderBy(asc(plans.weekStart), asc(plans.id))
    .limit(limit + 1);
  const permissions = new Map<
    string,
    { canEdit: boolean; canReview: boolean }
  >();
  async function allowed(rule: Rule) {
    try {
      await authorize(q, actor, rule);
      return true;
    } catch (error) {
      if (error instanceof AppError && error.code === 'INACCESSIBLE')
        return false;
      throw error;
    }
  }
  const items = [];
  for (const row of rows.slice(0, limit)) {
    let permission = permissions.get(row.ownerId);
    if (!permission) {
      permission = {
        canEdit: await allowed(canEdit(row.ownerId)),
        canReview: await allowed(canReview(row.ownerId)),
      };
      permissions.set(row.ownerId, permission);
    }
    items.push({ ...row, ...permission });
  }
  return {
    items,
    nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
  };
}
export function listMine(q: Queryable, actor: Actor, input: Page) {
  return listWeek(q, actor, { ...input, ownerId: actor.userId });
}
