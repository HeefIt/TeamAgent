import { ROLES } from '@teamhub/shared';
import { and, asc, eq, inArray, ne, type SQL, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { isWorkday, todayInShanghai } from '../../core/calendar.js';
import { runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { notifications, reminderStates } from '../../core/schema.js';
import { getSetting } from '../../core/settings.js';
import { userRoles } from '../auth/schema.js';
import { changeTodoKinds, readChangeTodos } from '../center/changeTodos.js';
import {
  type DeliveryTodoRow,
  deliveryTodoKinds,
  deliveryTodoQuery,
} from '../center/deliveryTodos.js';
import { dependencies } from '../dependencies/schema.js';
import { users } from '../org/schema.js';
import { riskItems } from '../risks/schema.js';
import { hasOpenBlocker } from '../risks/service.js';
import { readableItems } from '../summary/service.js';
import { workItems } from '../workitems/schema.js';
import { lockedDeliveryTodos } from './deliveryReminderLocks.js';

type Reminder = {
  kind: string;
  objectId: string;
  recipientId: string;
  title: string;
  objectType: string;
  notificationObjectId?: string;
  intervalKeyPrefix?: string;
  stillPending?: SQL;
};
export type ReminderSource = (
  q: Queryable,
  now: Date,
  deliveryTodos?: readonly DeliveryTodoRow[],
) => Promise<Reminder[]>;

// actorType=system 时 audit 将 actor_id/acting_as 置空，不需要虚构数据库账号。
export const systemActor = {
  userId: '00000000-0000-0000-0000-000000000000',
  roles: [],
};

export async function settingTime(q: Queryable, key: string) {
  const value = await getSetting(q, key);
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value))
    throw new AppError('VALIDATION', '任务时间配置不正确');
  return value;
}
export function shanghaiTime(now: Date) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Shanghai',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(now);
}
export async function workdayKey(q: Queryable, now: Date, setting: string) {
  const today = todayInShanghai(now);
  if (!(await isWorkday(q, today))) return null;
  return shanghaiTime(now) >= (await settingTime(q, setting)) ? today : null;
}
export async function withinWorkHours(q: Queryable, now: Date) {
  if (!(await isWorkday(q, todayInShanghai(now)))) return false;
  const time = shanghaiTime(now);
  return (
    time >= (await settingTime(q, 'work_hours_start')) &&
    time < (await settingTime(q, 'work_hours_end'))
  );
}
async function intervalMs(q: Queryable) {
  const hours = Number(await getSetting(q, 'reminder_interval_hours'));
  if (!Number.isInteger(hours) || hours <= 0)
    throw new AppError('VALIDATION', '催办间隔配置不正确');
  return hours * 3600_000;
}

const riskSource: ReminderSource = async (q, now) => {
  const interval = await intervalMs(q);
  return q
    .select({
      // 与风险退出暂缓时 resetReminder 的 kind 保持一致，三种事项共用 risk。
      kind: sql<string>`'risk'`,
      objectId: riskItems.id,
      recipientId: riskItems.handlerId,
      title: riskItems.title,
      objectType: sql<string>`'risk_item'`,
    })
    .from(riskItems)
    .innerJoin(users, eq(users.id, riskItems.handlerId))
    .where(
      and(
        ne(riskItems.status, 'closed'),
        ne(riskItems.status, 'deferred'),
        eq(users.status, 'active'),
        sql`${riskItems.createdAt} <= ${new Date(now.getTime() - interval)}`,
      ),
    )
    .orderBy(asc(riskItems.id))
    .for('share', { of: riskItems });
};
const sources: ReminderSource[] = [riskSource];
export function registerReminderSource(s: ReminderSource): void {
  if (!sources.includes(s)) sources.push(s);
}

// reminders 由 worker 的任务定义直接加载，API 路由未加载时也会注册。
const dependencySource: ReminderSource = async (q, now) => {
  const upstream = alias(workItems, 'dependency_upstream');
  const downstream = alias(workItems, 'dependency_downstream');
  const candidates = await q
    .select({
      kind: sql<string>`'dependency'`,
      objectId: dependencies.id,
      recipientId: downstream.ownerId,
      // 只在下游侧通知，不泄露上游说明、项目或日期。
      title: sql<string>`'前置工作项逾期或受阻，请查看依赖列表'`,
      objectType: sql<string>`'dependency'`,
      notificationObjectId: downstream.id,
      upstreamId: upstream.id,
      plannedDue: upstream.plannedDue,
    })
    .from(dependencies)
    .innerJoin(upstream, eq(upstream.id, dependencies.upstreamId))
    .innerJoin(downstream, eq(downstream.id, dependencies.downstreamId))
    .innerJoin(users, eq(users.id, downstream.ownerId))
    .where(
      and(
        eq(dependencies.state, 'unmet'),
        ne(upstream.status, 'cancelled'),
        ne(downstream.status, 'done'),
        ne(downstream.status, 'cancelled'),
        eq(users.status, 'active'),
      ),
    )
    .orderBy(asc(dependencies.id))
    .for('share', { of: dependencies });
  const today = todayInShanghai(now);
  const reminders = [];
  for (const { upstreamId, plannedDue, ...candidate } of candidates) {
    if (
      (plannedDue && plannedDue < today) ||
      (await hasOpenBlocker(q, upstreamId))
    ) {
      reminders.push(candidate);
    }
  }
  return reminders;
};
registerReminderSource(dependencySource);

// 每一种角色都复用现有工作项可见范围，角色是否仍授予此人由写通知的那条 SQL 读取。
async function readableByRecipient(q: Queryable, userId: string) {
  const member = await readableItems(q, { userId, roles: [] });
  const grants = await Promise.all(
    ROLES.map(
      async (role) =>
        sql`(${userRoles.role}=${role} and ${await readableItems(q, { userId, roles: [role] })})`,
    ),
  );
  return sql`(${member} or exists (select 1 from ${userRoles} where ${userRoles.userId}=${userId}
    and (${sql.join(grants, sql` or `)})))`;
}

for (const kind of deliveryTodoKinds) {
  registerReminderSource(async (q, _now, rows = []) => {
    const candidates = [];
    for (const row of rows) {
      if (row.kind !== kind) continue;
      const readable =
        kind === 'condition_confirmation'
          ? await readableByRecipient(q, row.recipientId)
          : undefined;
      candidates.push({
        kind,
        objectId: row.id,
        recipientId: row.recipientId,
        title: row.title,
        objectType: row.objectType,
        notificationObjectId:
          row.id === row.objectId ? undefined : row.objectId,
        intervalKeyPrefix: `reminder:${kind}:${row.objectId}${row.id === row.objectId ? '' : `:${row.id}`}`,
        stillPending: sql`exists (${deliveryTodoQuery(kind, { recipient: row.recipientId, ids: [row.id], readable })})`,
      });
    }
    return candidates;
  });
}

for (const kind of changeTodoKinds) {
  registerReminderSource(async (q, now) => {
    const before = new Date(now.getTime() - (await intervalMs(q)));
    const rows = await readChangeTodos(q, kind, { before });
    return rows.map(({ todo: row, stillPending }) => ({
      kind,
      objectId: kind === 'recheck_decision' ? row.id : row.objectId,
      objectType: row.objectType,
      notificationObjectId:
        kind === 'recheck_decision' ? row.objectId : undefined,
      title: row.title,
      recipientId: row.recipientId,
      intervalKeyPrefix: `reminder:${kind}:${row.objectId}:${row.id}`,
      stillPending,
    }));
  });
}

export async function sendReminders(db: Db, now: Date): Promise<void> {
  await runCommand(
    db,
    {
      name: 'job.reminders',
      actor: systemActor,
      actorType: 'system',
      input: { now: now.toISOString() },
    },
    async (c) => {
      // 手工重跑也遵守工作日/时段，不依赖调度器已经检查过。
      if (!(await withinWorkHours(c.tx, now))) return;
      const interval = await intervalMs(c.tx);
      const deliveryTodos = await lockedDeliveryTodos(
        c.tx,
        new Date(now.getTime() - interval),
      );
      const candidates: Reminder[] = [];
      for (const source of sources) {
        for (const candidate of await source(c.tx, now, deliveryTodos))
          candidates.push(candidate);
      }
      if (!candidates.length) return;
      // 预筛只用于跳过无效收件人。在职状态和待办资格在写通知时再次核对。
      const people = await c.tx
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.status, 'active'),
            inArray(users.id, [
              ...new Set(candidates.map((r) => r.recipientId)),
            ]),
          ),
        );
      const active = new Set(people.map((p) => p.id));
      for (const candidate of candidates) {
        const {
          notificationObjectId,
          intervalKeyPrefix,
          stillPending,
          ...item
        } = candidate;
        if (!active.has(item.recipientId)) continue;
        const match = and(
          eq(reminderStates.kind, item.kind),
          eq(reminderStates.objectId, item.objectId),
          eq(reminderStates.recipientId, item.recipientId),
        );
        const [inserted] = await c.tx
          .insert(reminderStates)
          .values({
            kind: item.kind,
            objectId: item.objectId,
            recipientId: item.recipientId,
            createdAt: now,
            updatedAt: now,
          })
          .onConflictDoNothing()
          .returning({ id: reminderStates.id });
        const [before] = await c.tx
          .select()
          .from(reminderStates)
          .where(match)
          .for('update');
        if (
          !before ||
          (before.lastSentAt &&
            now.getTime() - before.lastSentAt.getTime() < interval)
        )
          continue;
        const dedupeKey = intervalKeyPrefix
          ? `${intervalKeyPrefix}:${before.version}`
          : `reminder:${item.kind}:${item.objectId}:${now.toISOString()}`;
        const sent = await c.tx.execute(sql`insert into ${notifications}
          (recipient_id,kind,title,object_type,object_id,dedupe_key)
          select ${users.id},'reminder',${`待处理提醒：${item.title}`},
            ${notificationObjectId ? 'work_item' : item.objectType},${notificationObjectId ?? item.objectId}::uuid,${dedupeKey}
          from ${users} where ${users.id}=${item.recipientId} and ${users.status}='active'
            and ${stillPending ?? sql`true`}
          on conflict do nothing`);
        if (!sent.rowCount) {
          // 首次发送为并发去重占用的时钟行，仅在本事务确实发出通知时保留。
          if (inserted)
            await c.tx
              .delete(reminderStates)
              .where(eq(reminderStates.id, inserted.id));
          continue;
        }
        const [after] = await c.tx
          .update(reminderStates)
          .set({
            lastSentAt: now,
            version: before.version + 1,
            updatedAt: now,
          })
          .where(eq(reminderStates.id, before.id))
          .returning();
        await c.audit({
          action: 'job.reminders',
          objectType: 'reminder_state',
          objectId: before.id,
          actingAs: 'self',
          before: inserted ? null : before,
          after,
        });
      }
    },
  );
}
