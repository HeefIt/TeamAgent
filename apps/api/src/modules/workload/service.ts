import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  notInArray,
  or,
  sql,
  sum,
} from 'drizzle-orm';
import { type Actor, authorize } from '../../core/authz.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { calendarExceptions, workCalendar } from '../../core/schema.js';
import { groups, users, userUnavailability } from '../org/schema.js';
import { workRecords } from '../records/schema.js';
import { canReadScope } from '../scopes/rules.js';
import { workItemCollaborators, workItems } from '../workitems/schema.js';

export type Commitment = {
  workItemId: string;
  scopeId: string;
  title: string;
  start: string | null;
  due: string | null;
  estimateHours: number | null;
};
export type CommitmentView =
  | Commitment
  | { occupied: true; start: string | null; due: string | null };

export async function commitmentsUntil(
  q: Queryable,
  userIds: string[],
  until: string,
): Promise<Map<string, Commitment[]>> {
  if (userIds.length === 0) return new Map();
  const byUser = new Map<string, Commitment[]>(
    userIds.map((id) => [id.toLowerCase(), []]),
  );
  const ids = [...byUser.keys()];

  const fields = {
    workItemId: workItems.id,
    scopeId: workItems.scopeId,
    title: workItems.title,
    start: workItems.plannedStart,
    due: workItems.plannedDue,
    estimateHours: workItems.estimateHours,
  };
  const unfinishedByDate = and(
    notInArray(workItems.status, ['done', 'cancelled']),
    or(isNull(workItems.plannedStart), lte(workItems.plannedStart, until)),
  );
  const rows = await q
    .select({ userId: workItems.ownerId, ...fields })
    .from(workItems)
    .where(and(inArray(workItems.ownerId, ids), unfinishedByDate))
    .union(
      q
        .select({ userId: workItemCollaborators.userId, ...fields })
        .from(workItems)
        .innerJoin(
          workItemCollaborators,
          eq(workItemCollaborators.workItemId, workItems.id),
        )
        .where(
          and(inArray(workItemCollaborators.userId, ids), unfinishedByDate),
        ),
    )
    // 页面投影与同一快照内补查的归属，按每人的工作项 ID 一一对应。
    .orderBy(workItems.id);
  for (const { userId, ...commitment } of rows) {
    byUser.get(userId)?.push(commitment);
  }
  return new Map(userIds.map((id) => [id, byUser.get(id.toLowerCase()) ?? []]));
}

async function commitmentViewFor(
  q: Queryable,
  actor: Actor,
  commitments: Commitment[],
) {
  const scopeIds = [...new Set(commitments.map((item) => item.scopeId))];
  const readable = new Set<string>();
  for (const scopeId of scopeIds) {
    try {
      await authorize(q, actor, canReadScope(scopeId));
      readable.add(scopeId);
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'INACCESSIBLE')) {
        throw error;
      }
    }
  }
  return (item: Commitment): CommitmentView =>
    readable.has(item.scopeId)
      ? item
      : { occupied: true, start: item.start, due: item.due };
}

export async function redactFor(
  q: Queryable,
  actor: Actor,
  c: Commitment[],
): Promise<CommitmentView[]> {
  return c.map(await commitmentViewFor(q, actor, c));
}

export function timeConflicts(
  c: Commitment[],
  window: { from: string; to: string },
): Commitment[] {
  if (window.from > window.to) return [];
  return c.filter((item) => {
    const start = item.start ?? item.due;
    const due = item.due ?? item.start;
    return (
      start !== null && due !== null && start <= window.to && due >= window.from
    );
  });
}

export async function availableWorkdays(
  q: Queryable,
  userId: string,
  from: string,
  to: string,
): Promise<number> {
  if (from > to) return 0;
  // 承接评估按整个交付周期查询；一次查完日历，避免按成员、按日往返数据库。
  const result = await q.execute<{ days: number }>(sql`
    with dates as (select ${from}::date + n as day
      from generate_series(0, ${to}::date - ${from}::date) as n)
    select count(*)::int as days from dates
    left join ${calendarExceptions} on ${calendarExceptions.date} = dates.day
    left join ${workCalendar} on ${workCalendar.weekday} = extract(dow from dates.day)
    where coalesce(${calendarExceptions.isWorkday}, ${workCalendar.weekday} is not null)
      and not exists (select 1 from ${userUnavailability}
        where ${userUnavailability.userId} = ${userId}
        and dates.day between ${userUnavailability.startDate} and ${userUnavailability.endDate})
  `);
  return result.rows[0]?.days ?? 0;
}

export async function historicalHours(
  q: Queryable,
  workItemIds: string[],
): Promise<Map<string, number>> {
  if (workItemIds.length === 0) return new Map();
  const rows = await q
    .select({
      workItemId: workRecords.workItemId,
      hours: sum(workRecords.hours).mapWith(Number),
    })
    .from(workRecords)
    .where(
      and(
        inArray(workRecords.workItemId, workItemIds),
        isNotNull(workRecords.hours),
      ),
    )
    .groupBy(workRecords.workItemId);
  const result = new Map<string, number>();
  for (const { workItemId, hours } of rows) {
    if (workItemId !== null) result.set(workItemId, hours);
  }
  return result;
}

export async function authorizedWorkloadMembers(
  q: Queryable,
  actor: Actor,
  userIds: string[],
) {
  const ids = [...new Set(userIds.map((id) => id.toLowerCase()))];
  const members = await q
    .select({
      userId: users.id,
      name: users.displayName,
      leaderId: groups.leaderId,
    })
    .from(users)
    .leftJoin(groups, eq(groups.id, users.groupId))
    .where(inArray(users.id, ids));
  if (!ids.length || members.length !== ids.length) {
    throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  }
  await authorize(q, actor, async (_q, reader) => {
    if (reader.roles.includes('team_manager')) return 'team_manager';
    if (reader.roles.includes('business')) return 'business';
    return members.every((member) => member.leaderId === reader.userId)
      ? 'group_leader'
      : null;
  });
  return members;
}

export async function forUsers(
  q: Queryable,
  actor: Actor,
  { userIds, until }: { userIds: string[]; until: string },
) {
  const members = await authorizedWorkloadMembers(q, actor, userIds);
  const commitments = await commitmentsUntil(
    q,
    members.map((m) => m.userId),
    until,
  );
  const redact = await commitmentViewFor(
    q,
    actor,
    [...commitments.values()].flat(),
  );
  return members
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, 'zh-CN') ||
        a.userId.localeCompare(b.userId),
    )
    .map(({ userId, name }) => ({
      userId,
      name,
      commitments: (commitments.get(userId) ?? []).map(redact),
    }));
}
