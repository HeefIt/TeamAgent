import { and, asc, eq, gt, gte, lte, or, sql } from 'drizzle-orm';
import { type Actor, authorize } from '../../core/authz.js';
import { todayInShanghai, weekStart } from '../../core/calendar.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { users } from '../org/schema.js';
import { assertActiveUser } from '../org/service.js';
import { expandOccurrences } from './occurrences.js';
import { eventOccurrenceStates, eventParticipants, events } from './schema.js';

type Fields = Pick<
  typeof events.$inferInsert,
  'title' | 'startDate' | 'startTime' | 'endTime'
> &
  Partial<
    Pick<
      typeof events.$inferInsert,
      'location' | 'meetingUrl' | 'description' | 'recurrence' | 'recurrenceEnd'
    >
  > & {
    participantUserIds?: string[];
  };
type Version = { id: string; expectedVersion: number };
type Page = { limit?: number; cursor?: string };
type Range = Page & { from: string; to: string; id?: string };
function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}
async function member(q: Queryable, actor: Actor) {
  const [user] = await q
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, actor.userId));
  if (user?.status !== 'active') inaccessible();
  return authorize(q, actor, async () => 'member');
}
async function target(q: Queryable, actor: Actor, id: string, edit = false) {
  await member(q, actor);
  const [event] = await q.select().from(events).where(eq(events.id, id));
  if (!event) inaccessible();
  const actingAs = await authorize(q, actor, async () =>
    edit ? (event.createdBy === actor.userId ? 'self' : null) : 'member',
  );
  return { event, actingAs };
}
function version(before: { version: number }, expected: number) {
  if (before.version !== expected)
    throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
}
function live(event: { cancelled: boolean }) {
  if (event.cancelled) throw new AppError('INVALID_STATE', '日程已取消');
}
function validate(input: Fields) {
  weekStart(input.startDate);
  if (input.recurrenceEnd) weekStart(input.recurrenceEnd);
  if (!input.title.trim() || input.title.length > 200)
    throw new AppError('VALIDATION', '标题不能为空且不能超过两百字');
  const time = /^([01]\d|2[0-3]):[0-5]\d(:00)?$/;
  if (
    !time.test(input.startTime) ||
    !time.test(input.endTime) ||
    input.startTime.slice(0, 5) >= input.endTime.slice(0, 5)
  )
    throw new AppError('VALIDATION', '结束时间必须晚于开始时间');
  if (
    !['none', 'weekly'].includes(input.recurrence ?? 'none') ||
    (input.recurrenceEnd &&
      ((input.recurrence ?? 'none') === 'none' ||
        input.recurrenceEnd < input.startDate))
  )
    throw new AppError(
      'VALIDATION',
      '重复结束日期不能早于开始日期，且仅适用于每周重复',
    );
  if (
    (input.location?.length ?? 0) > 500 ||
    (input.description?.length ?? 0) > 20000
  )
    throw new AppError('VALIDATION', '地点或说明过长');
  if (input.meetingUrl) {
    let valid = false;
    try {
      valid = ['https:', 'http:'].includes(new URL(input.meetingUrl).protocol);
    } catch {}
    if (!valid || input.meetingUrl.length > 2000)
      throw new AppError('VALIDATION', '会议链接须为有效的网页地址');
  }
}
async function participants(
  c: CommandContext,
  eventId: string,
  ids: string[],
  eventVersion: number,
  actingAs: Awaited<ReturnType<typeof member>>,
) {
  const selected = [...new Set(ids)];
  if (selected.length > 100)
    throw new AppError('VALIDATION', '参与人不能超过一百人');
  const before = await c.tx
    .select()
    .from(eventParticipants)
    .where(eq(eventParticipants.eventId, eventId));
  const added = selected.filter(
    (id) => !before.some((p) => p.userId === id && p.active),
  );
  for (const id of added) await assertActiveUser(c.tx, id);
  for (const old of before) {
    const active = selected.includes(old.userId);
    if (old.active === active) continue;
    const [after] = await c.tx
      .update(eventParticipants)
      .set({ active, version: old.version + 1, updatedAt: new Date() })
      .where(eq(eventParticipants.id, old.id))
      .returning();
    await c.audit({
      action: 'event.participant',
      objectType: 'event_participant',
      objectId: old.id,
      actingAs,
      before: old,
      after,
    });
  }
  for (const userId of added.filter(
    (id) => !before.some((p) => p.userId === id),
  )) {
    const [after] = await c.tx
      .insert(eventParticipants)
      .values({ eventId, userId })
      .returning();
    if (!after) throw new Error('未添加参与人');
    await c.audit({
      action: 'event.participant',
      objectType: 'event_participant',
      objectId: after.id,
      actingAs,
      before: null,
      after,
    });
  }
  await c.notify(
    added.map((recipientId) => ({
      recipientId,
      kind: 'event.added',
      title: '你被加入日程',
      objectType: 'event',
      objectId: eventId,
      dedupeKey: `event.added:${eventId}:${eventVersion}`,
    })),
  );
}
export async function create(
  db: Db,
  actor: Actor,
  input: Fields,
  key?: string,
) {
  await member(db, actor);
  return runCommand(
    db,
    { name: 'event.create', actor, input, key },
    async (c) => {
      const actingAs = await member(c.tx, actor);
      validate(input);
      const { participantUserIds = [], ...fields } = input;
      const [after] = await c.tx
        .insert(events)
        .values({ ...fields, createdBy: actor.userId })
        .returning();
      if (!after) throw new Error('未创建日程');
      await participants(
        c,
        after.id,
        participantUserIds,
        after.version,
        actingAs,
      );
      await c.audit({
        action: 'event.create',
        objectType: 'event',
        objectId: after.id,
        actingAs,
        before: null,
        after,
      });
      return { id: after.id, version: after.version };
    },
  );
}
export async function update(
  db: Db,
  actor: Actor,
  input: Version & Partial<Fields>,
  key?: string,
) {
  await target(db, actor, input.id, true);
  return runCommand(
    db,
    { name: 'event.update', actor, input, key },
    async (c) => {
      await c.tx
        .select({ id: events.id })
        .from(events)
        .where(eq(events.id, input.id))
        .for('update');
      const { event: before, actingAs } = await target(
        c.tx,
        actor,
        input.id,
        true,
      );
      live(before);
      version(before, input.expectedVersion);
      const { id, expectedVersion: _, participantUserIds, ...patch } = input;
      validate({ ...before, ...patch });
      const [after] = await c.tx
        .update(events)
        .set({ ...patch, version: before.version + 1, updatedAt: new Date() })
        .where(eq(events.id, id))
        .returning();
      if (!after) inaccessible();
      if (participantUserIds !== undefined)
        await participants(c, id, participantUserIds, after.version, actingAs);
      await c.audit({
        action: 'event.update',
        objectType: 'event',
        objectId: id,
        actingAs,
        before,
        after,
      });
      return { id, version: after.version };
    },
  );
}
export async function cancel(
  db: Db,
  actor: Actor,
  input: Version,
  key?: string,
) {
  await target(db, actor, input.id, true);
  return runCommand(
    db,
    { name: 'event.cancel', actor, input, key },
    async (c) => {
      await c.tx
        .select({ id: events.id })
        .from(events)
        .where(eq(events.id, input.id))
        .for('update');
      const { event: before, actingAs } = await target(
        c.tx,
        actor,
        input.id,
        true,
      );
      version(before, input.expectedVersion);
      if (before.cancelled) return { id: before.id, version: before.version };
      const [after] = await c.tx
        .update(events)
        .set({
          cancelled: true,
          version: before.version + 1,
          updatedAt: new Date(),
        })
        .where(eq(events.id, input.id))
        .returning();
      if (!after) inaccessible();
      await c.audit({
        action: 'event.cancel',
        objectType: 'event',
        objectId: after.id,
        actingAs,
        before,
        after,
      });
      return { id: after.id, version: after.version };
    },
  );
}
export async function setOccurrenceState(
  db: Db,
  actor: Actor,
  input: {
    eventId: string;
    date: string;
    expectedVersion: number;
    state: 'done' | 'dismissed';
  },
  key?: string,
) {
  await target(db, actor, input.eventId);
  return runCommand(
    db,
    { name: 'event.setOccurrenceState', actor, input, key },
    async (c) => {
      // 与编辑/取消共用单个日程行锁，也串行化首次创建的状态行。
      await c.tx
        .select({ id: events.id })
        .from(events)
        .where(eq(events.id, input.eventId))
        .for('update');
      const { event, actingAs } = await target(c.tx, actor, input.eventId);
      live(event);
      const [participant] = await c.tx
        .select()
        .from(eventParticipants)
        .where(
          and(
            eq(eventParticipants.eventId, event.id),
            eq(eventParticipants.userId, actor.userId),
            eq(eventParticipants.active, true),
          ),
        );
      // 管理员也只能处理自己参与的日程。
      if (!participant) inaccessible();
      if (!expandOccurrences(event, input.date, input.date).length)
        throw new AppError('VALIDATION', '该日期没有这项日程');
      if (!['done', 'dismissed'].includes(input.state))
        throw new AppError('VALIDATION', '请选择有效处理状态');
      const [before] = await c.tx
        .select()
        .from(eventOccurrenceStates)
        .where(
          and(
            eq(eventOccurrenceStates.eventId, event.id),
            eq(eventOccurrenceStates.userId, actor.userId),
            eq(eventOccurrenceStates.date, input.date),
          ),
        );
      version(before ?? { version: 0 }, input.expectedVersion);
      const [after] = before
        ? await c.tx
            .update(eventOccurrenceStates)
            .set({
              state: input.state,
              version: before.version + 1,
              updatedAt: new Date(),
            })
            .where(eq(eventOccurrenceStates.id, before.id))
            .returning()
        : await c.tx
            .insert(eventOccurrenceStates)
            .values({
              eventId: event.id,
              userId: actor.userId,
              date: input.date,
              state: input.state,
            })
            .returning();
      if (!after) throw new Error('未保存日程处理状态');
      await c.audit({
        action: 'event.setOccurrenceState',
        objectType: 'event_occurrence_state',
        objectId: after.id,
        actingAs,
        before: before ?? null,
        after,
      });
      return { id: after.id, version: after.version };
    },
  );
}
async function readRange(
  q: Queryable,
  actor: Actor,
  input: Range,
  onlyMine = false,
) {
  await member(q, actor);
  weekStart(input.from);
  weekStart(input.to);
  if (
    input.from > input.to ||
    Date.parse(input.to) - Date.parse(input.from) > 30 * 86_400_000
  )
    throw new AppError('VALIDATION', '请选择不超过三十一天的有效日期范围');
  if (input.id) await target(q, actor, input.id);
  const limit = Math.max(1, Math.min(input.limit ?? 50, 100));
  const rows = await q
    .select()
    .from(events)
    .where(
      and(
        eq(events.cancelled, false),
        input.id ? eq(events.id, input.id) : undefined,
        input.cursor ? gt(events.id, input.cursor) : undefined,
        lte(events.startDate, input.to),
        or(
          and(eq(events.recurrence, 'none'), gte(events.startDate, input.from)),
          and(
            eq(events.recurrence, 'weekly'),
            sql`(${events.startDate} + (greatest(0, ceil((${input.from}::date - ${events.startDate}) / 7.0))::int * 7)) <= least(${input.to}::date, coalesce(${events.recurrenceEnd}, ${input.to}::date))`,
          ),
        ),
        onlyMine
          ? sql`exists (select 1 from ${eventParticipants} where ${eventParticipants.eventId} = ${events.id} and ${eventParticipants.userId} = ${actor.userId}::uuid and ${eventParticipants.active})`
          : undefined,
      ),
    )
    .orderBy(asc(events.id))
    .limit(limit + 1);
  const items = [];
  for (const event of rows.slice(0, limit)) {
    const people = await q
      .select({
        userId: eventParticipants.userId,
        displayName: users.displayName,
      })
      .from(eventParticipants)
      .innerJoin(users, eq(users.id, eventParticipants.userId))
      .where(
        and(
          eq(eventParticipants.eventId, event.id),
          eq(eventParticipants.active, true),
        ),
      )
      .orderBy(asc(eventParticipants.userId));
    const states = await q
      .select()
      .from(eventOccurrenceStates)
      .where(
        and(
          eq(eventOccurrenceStates.eventId, event.id),
          eq(eventOccurrenceStates.userId, actor.userId),
          gte(eventOccurrenceStates.date, input.from),
          lte(eventOccurrenceStates.date, input.to),
        ),
      );
    items.push({
      ...event,
      participants: people,
      occurrences: expandOccurrences(event, input.from, input.to).map(
        (date) => {
          const state = states.find((s) => s.date === date);
          return {
            date,
            state: state?.state ?? ('pending' as const),
            version: state?.version ?? 0,
          };
        },
      ),
    });
  }
  return {
    items,
    nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
  };
}
export function listRange(db: Db, actor: Actor, input: Range) {
  return db.transaction((tx) => readRange(tx, actor, input), {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  });
}
export function today(db: Db, actor: Actor, input: Page = {}) {
  const date = todayInShanghai();
  return db.transaction(
    async (tx) => ({
      date,
      ...(await readRange(tx, actor, { ...input, from: date, to: date }, true)),
    }),
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
