import {
  and,
  asc,
  eq,
  getTableColumns,
  inArray,
  isNull,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { type Actor, authorize } from '../../core/authz.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { notifications } from '../../core/schema.js';
import { users } from '../org/schema.js';
import { workRecords } from '../records/schema.js';
import { canSeeWholeDay, visibleRecordsWhere } from '../records/visibility.js';
import { comments, dayThreads, reactions } from './schema.js';

export const EMOJIS = ['👍', '👏', '💪', '❤️'] as const;
type Day = { ownerId: string; date: string };
type Target = Day | { recordId: string };
type SeenFeedback = {
  target: Target;
  commentIds: string[];
  snapshot: string;
};
type Page = { limit?: number; cursor?: string };
type Comment = typeof comments.$inferSelect;
const feedbackKinds = [
  'feedback.commentDay',
  'feedback.commentRecord',
  'feedback.toggleReaction',
];

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}
function limitFor(input: Page) {
  return Math.max(1, Math.min(input.limit ?? 50, 100));
}
async function target(q: Queryable, actor: Actor, input: Target) {
  if ('recordId' in input) {
    const [record] = await q
      .select()
      .from(workRecords)
      .where(
        and(
          eq(workRecords.id, input.recordId),
          await visibleRecordsWhere(q, actor),
        ),
      );
    if (!record) inaccessible();
    const actingAs = await authorize(q, actor, async () =>
      actor.userId === record.ownerId
        ? 'self'
        : actor.roles.includes('team_manager')
          ? 'team_manager'
          : ((await canSeeWholeDay(record.ownerId)(q, actor)) ?? 'root_owner'),
    );
    return {
      ownerId: record.ownerId,
      date: record.workDate,
      recordId: record.id,
      actingAs,
    };
  }
  const [owner] = await q
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, input.ownerId));
  if (!owner) inaccessible();
  const actingAs = await authorize(q, actor, canSeeWholeDay(owner.id));
  return { ownerId: owner.id, date: input.date, recordId: null, actingAs };
}
async function threadFor(q: Queryable, day: Day) {
  const [thread] = await q
    .select()
    .from(dayThreads)
    .where(
      and(
        eq(dayThreads.ownerId, day.ownerId),
        eq(dayThreads.workDate, day.date),
      ),
    );
  return thread;
}
function shownNotifications(
  objectType: 'work_record' | 'day_thread',
  objectId: string,
  commentIds: string[],
) {
  const kind =
    objectType === 'work_record'
      ? 'feedback.commentRecord'
      : 'feedback.commentDay';
  return and(
    eq(notifications.objectType, objectType),
    eq(notifications.objectId, objectId),
    or(
      commentIds.length
        ? and(
            eq(notifications.kind, kind),
            inArray(
              notifications.dedupeKey,
              commentIds.map((id) => `${kind}:${id}`),
            ),
          )
        : sql`false`,
      objectType === 'day_thread'
        ? eq(notifications.kind, 'feedback.toggleReaction')
        : sql`false`,
    ),
  );
}
async function ensureThread(
  c: CommandContext,
  day: Day,
  actingAs: Awaited<ReturnType<typeof authorize>>,
) {
  const [created] = await c.tx
    .insert(dayThreads)
    .values({
      ownerId: day.ownerId,
      workDate: day.date,
    })
    .onConflictDoNothing()
    .returning();
  if (created) {
    await c.audit({
      action: 'feedback.createThread',
      objectType: 'day_thread',
      objectId: created.id,
      actingAs,
      before: null,
      after: created,
    });
  }
  const [thread] = await c.tx
    .select()
    .from(dayThreads)
    .where(
      and(
        eq(dayThreads.ownerId, day.ownerId),
        eq(dayThreads.workDate, day.date),
      ),
    )
    .for('update');
  if (!thread) inaccessible();
  return thread;
}
function projection(row: Comment, authorName: string) {
  return {
    id: row.id,
    version: row.version,
    authorId: row.authorId,
    authorName,
    createdAt: row.createdAt,
    deleted: row.deletedAt !== null,
    text: row.deletedAt === null ? row.text : null,
  };
}
async function notifyOwner(
  c: CommandContext,
  ownerId: string,
  kind: string,
  objectType: string,
  objectId: string,
  eventId: string,
) {
  if (ownerId === c.actor.userId) return;
  await c.notify([
    {
      recipientId: ownerId,
      kind,
      title: '工作记录收到新反馈',
      objectType,
      objectId,
      dedupeKey: `${kind}:${eventId}`,
    },
  ]);
}
async function addComment(
  db: Db,
  actor: Actor,
  input: Target & { text: string },
  key?: string,
) {
  await target(db, actor, input);
  const name =
    'recordId' in input ? 'feedback.commentRecord' : 'feedback.commentDay';
  return runCommand(db, { name, actor, input, key }, async (c) => {
    const t = await target(c.tx, actor, input);
    if (!input.text.trim() || input.text.length > 20000) {
      throw new AppError('VALIDATION', '留言不能为空且不能超过两万字');
    }
    const thread = t.recordId ? null : await ensureThread(c, t, t.actingAs);
    const [after] = await c.tx
      .insert(comments)
      .values({
        authorId: actor.userId,
        text: input.text,
        workRecordId: t.recordId,
        dayThreadId: thread?.id ?? null,
      })
      .returning();
    if (!after) throw new Error('未创建留言');
    await c.audit({
      action: name,
      objectType: 'comment',
      objectId: after.id,
      actingAs: t.actingAs,
      before: null,
      after,
    });
    await notifyOwner(
      c,
      t.ownerId,
      name,
      t.recordId ? 'work_record' : 'day_thread',
      t.recordId ?? thread?.id ?? inaccessible(),
      after.id,
    );
    return { id: after.id, version: after.version };
  });
}
export function commentDay(
  db: Db,
  actor: Actor,
  input: Day & { text: string },
  key?: string,
) {
  return addComment(db, actor, input, key);
}
export function commentRecord(
  db: Db,
  actor: Actor,
  input: { recordId: string; text: string },
  key?: string,
) {
  return addComment(db, actor, input, key);
}
async function commentTarget(q: Queryable, actor: Actor, id: string) {
  const [row] = await q.select().from(comments).where(eq(comments.id, id));
  if (!row) inaccessible();
  if (row.workRecordId) await target(q, actor, { recordId: row.workRecordId });
  else if (row.dayThreadId) {
    const [thread] = await q
      .select()
      .from(dayThreads)
      .where(eq(dayThreads.id, row.dayThreadId));
    if (!thread) inaccessible();
    await target(q, actor, { ownerId: thread.ownerId, date: thread.workDate });
  } else inaccessible();
  const actingAs = await authorize(q, actor, async (_q, a) =>
    a.userId === row.authorId ? 'self' : null,
  );
  return { row, actingAs };
}
export async function deleteComment(
  db: Db,
  actor: Actor,
  input: { id: string; expectedVersion: number },
  key?: string,
) {
  await commentTarget(db, actor, input.id);
  return runCommand(
    db,
    { name: 'feedback.deleteComment', actor, input, key },
    async (c) => {
      await c.tx
        .select({ id: comments.id })
        .from(comments)
        .where(eq(comments.id, input.id))
        .for('update');
      const { row: before, actingAs } = await commentTarget(
        c.tx,
        actor,
        input.id,
      );
      if (before.version !== input.expectedVersion)
        throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
      if (before.deletedAt) return { id: before.id, version: before.version };
      const now = new Date();
      const [after] = await c.tx
        .update(comments)
        .set({
          deletedAt: now,
          updatedAt: now,
          version: before.version + 1,
        })
        .where(eq(comments.id, before.id))
        .returning();
      if (!after) inaccessible();
      await c.audit({
        action: 'feedback.deleteComment',
        objectType: 'comment',
        objectId: before.id,
        actingAs,
        before,
        after,
      });
      return { id: after.id, version: after.version };
    },
  );
}
export async function toggleReaction(
  db: Db,
  actor: Actor,
  input: Day & { emoji: (typeof EMOJIS)[number] },
  key?: string,
) {
  await target(db, actor, input);
  return runCommand(
    db,
    { name: 'feedback.toggleReaction', actor, input, key },
    async (c) => {
      const t = await target(c.tx, actor, input);
      if (!EMOJIS.includes(input.emoji))
        throw new AppError('VALIDATION', '请选择支持的表情');
      const thread = await ensureThread(c, t, t.actingAs);
      const [before] = await c.tx
        .select()
        .from(reactions)
        .where(
          and(
            eq(reactions.dayThreadId, thread.id),
            eq(reactions.userId, actor.userId),
            eq(reactions.emoji, input.emoji),
          ),
        );
      if (before) {
        await c.tx.delete(reactions).where(eq(reactions.id, before.id));
        await c.audit({
          action: 'feedback.toggleReaction',
          objectType: 'reaction',
          objectId: before.id,
          actingAs: t.actingAs,
          before,
          after: null,
        });
        return { active: false };
      }
      const [after] = await c.tx
        .insert(reactions)
        .values({
          dayThreadId: thread.id,
          emoji: input.emoji,
          userId: actor.userId,
        })
        .returning();
      if (!after) throw new Error('未创建回应');
      await c.audit({
        action: 'feedback.toggleReaction',
        objectType: 'reaction',
        objectId: after.id,
        actingAs: t.actingAs,
        before: null,
        after,
      });
      await notifyOwner(
        c,
        t.ownerId,
        'feedback.toggleReaction',
        'day_thread',
        thread.id,
        after.id,
      );
      return { active: true };
    },
  );
}
export function getDay(db: Db, actor: Actor, input: Target & Page) {
  // 留言、表情与已展示通知取同一快照，避免确认期间新到的反馈被提前标为已读。
  return db.transaction((tx) => readDay(tx, actor, input), {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  });
}
async function readDay(q: Queryable, actor: Actor, input: Target & Page) {
  const t = await target(q, actor, input);
  const thread = t.recordId ? undefined : await threadFor(q, t);
  const condition = t.recordId
    ? eq(comments.workRecordId, t.recordId)
    : thread
      ? eq(comments.dayThreadId, thread.id)
      : sql`false`;
  let cursor: SQL | undefined;
  if (input.cursor) {
    const [row] = await q
      .select({ id: comments.id })
      .from(comments)
      .where(and(eq(comments.id, input.cursor), condition));
    if (!row) inaccessible();
    cursor = sql`(${comments.createdAt}, ${comments.id}) > (select created_at, id from comments where id = ${row.id})`;
  }
  const limit = limitFor(input);
  // 删除内容在 SQL 投影时即隐藏，不进入 API 返回值或幂等回执。
  const rows = await q
    .select({
      row: {
        ...getTableColumns(comments),
        text: sql<string>`case when ${comments.deletedAt} is null then ${comments.text} else '' end`,
      },
      authorName: users.displayName,
    })
    .from(comments)
    .innerJoin(users, eq(users.id, comments.authorId))
    .where(and(condition, cursor))
    .orderBy(asc(comments.createdAt), asc(comments.id))
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const states: {
    emoji: (typeof EMOJIS)[number];
    active: boolean;
    mine: boolean;
  }[] = [];
  if (!t.recordId) {
    for (const emoji of EMOJIS) {
      if (!thread) {
        states.push({ emoji, active: false, mine: false });
        continue;
      }
      const [state] = await q
        .select({
          active: sql<boolean>`exists(select 1 from reactions where day_thread_id = ${thread.id} and emoji = ${emoji})`,
          mine: sql<boolean>`exists(select 1 from reactions where day_thread_id = ${thread.id} and emoji = ${emoji} and user_id = ${actor.userId})`,
        })
        .from(dayThreads)
        .where(eq(dayThreads.id, thread.id));
      states.push({
        emoji,
        active: state?.active ?? false,
        mine: state?.mine ?? false,
      });
    }
  }
  // 回传本页展示内容及其事务快照，不按通知数量截断。
  // 回应状态（含撤回）已展示，留言则只确认本页的 ID。
  let seen: SeenFeedback | null = null;
  const objectId = t.recordId ?? thread?.id;
  if (objectId) {
    const commentIds = page.map(({ row }) => row.id);
    const [unread] = await q
      .select({ id: notifications.id })
      .from(notifications)
      .where(
        and(
          eq(notifications.recipientId, actor.userId),
          isNull(notifications.readAt),
          shownNotifications(
            t.recordId ? 'work_record' : 'day_thread',
            objectId,
            commentIds,
          ),
        ),
      )
      .limit(1);
    if (unread) {
      const {
        rows: [snapshot],
      } = await q.execute<{ snapshot: string }>(
        sql`select txid_current_snapshot()::text as snapshot`,
      );
      if (!snapshot) throw new Error('未读取反馈快照');
      seen = {
        target: t.recordId
          ? { recordId: t.recordId }
          : { ownerId: t.ownerId, date: t.date },
        commentIds,
        snapshot: snapshot.snapshot,
      };
    }
  }
  return {
    comments: page.map(({ row, authorName }) => projection(row, authorName)),
    nextCursor: rows.length > limit ? (page.at(-1)?.row.id ?? null) : null,
    reactions: states,
    seen,
  };
}
export async function unseenForMe(
  q: Queryable,
  actor: Actor,
  input: Page = {},
) {
  const limit = limitFor(input);
  const rows = await q
    .select({
      id: notifications.id,
      objectType: notifications.objectType,
      recordId: workRecords.id,
      ownerId: sql<string>`coalesce(${dayThreads.ownerId}, ${workRecords.ownerId})`,
      date: sql<string>`coalesce(${dayThreads.workDate}, ${workRecords.workDate})::text`,
    })
    .from(notifications)
    .leftJoin(
      dayThreads,
      and(
        eq(notifications.objectType, 'day_thread'),
        eq(dayThreads.id, notifications.objectId),
      ),
    )
    .leftJoin(
      workRecords,
      and(
        eq(notifications.objectType, 'work_record'),
        eq(workRecords.id, notifications.objectId),
      ),
    )
    .where(
      and(
        eq(notifications.recipientId, actor.userId),
        isNull(notifications.readAt),
        inArray(notifications.kind, feedbackKinds),
        or(
          eq(dayThreads.ownerId, actor.userId),
          eq(workRecords.ownerId, actor.userId),
        ),
        input.cursor
          ? sql`${notifications.id} > ${input.cursor}::uuid`
          : undefined,
      ),
    )
    .orderBy(asc(notifications.id))
    .limit(limit + 1);
  return {
    items: rows.slice(0, limit),
    nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
  };
}
export async function markSeen(
  db: Db,
  actor: Actor,
  input: SeenFeedback,
  key?: string,
) {
  await target(db, actor, input.target);
  return runCommand(
    db,
    { name: 'feedback.markSeen', actor, input, key },
    async (c) => {
      const t = await target(c.tx, actor, input.target);
      const actingAs = t.actingAs;
      const thread = t.recordId ? undefined : await threadFor(c.tx, t);
      const objectId = t.recordId ?? thread?.id;
      if (!objectId) return { ok: true };
      // 先分配当前事务 ID，age(xmin) 以该 ID 为基准；恢复完整 ID，兼容 XID 回卷。
      const {
        rows: [transaction],
      } = await c.tx.execute<{ id: string }>(
        sql`select txid_current()::text as id`,
      );
      if (!transaction) throw new Error('未读取确认事务');
      const rows = await c.tx
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.recipientId, actor.userId),
            isNull(notifications.readAt),
            shownNotifications(
              t.recordId ? 'work_record' : 'day_thread',
              objectId,
              input.commentIds,
            ),
            // 只确认展示快照中已提交的事件；早已开始但稍后才提交的回应也保持未读。
            sql`txid_visible_in_snapshot(
              ${transaction.id}::bigint - age(${notifications}.xmin)::bigint,
              ${input.snapshot}::txid_snapshot
            )`,
          ),
        )
        .orderBy(asc(notifications.id))
        .for('update');
      const now = new Date();
      for (const before of rows) {
        const [after] = await c.tx
          .update(notifications)
          .set({
            readAt: now,
            updatedAt: now,
            version: before.version + 1,
          })
          .where(eq(notifications.id, before.id))
          .returning();
        await c.audit({
          action: 'feedback.markSeen',
          objectType: 'notification',
          objectId: before.id,
          actingAs,
          before,
          after,
        });
      }
      const threadIds = [
        ...new Set(
          rows.flatMap((row) =>
            row.objectType === 'day_thread' && row.objectId
              ? [row.objectId]
              : [],
          ),
        ),
      ].sort();
      for (const id of threadIds) {
        const [before] = await c.tx
          .select()
          .from(dayThreads)
          .where(
            and(eq(dayThreads.id, id), eq(dayThreads.ownerId, actor.userId)),
          )
          .for('update');
        if (!before) continue;
        const [unread] = await c.tx
          .select({ id: notifications.id })
          .from(notifications)
          .where(
            and(
              eq(notifications.recipientId, actor.userId),
              eq(notifications.objectType, 'day_thread'),
              eq(notifications.objectId, id),
              inArray(notifications.kind, feedbackKinds),
              isNull(notifications.readAt),
            ),
          )
          .limit(1);
        if (unread) continue;
        const [after] = await c.tx
          .update(dayThreads)
          .set({
            ownerSeenAt: now,
            updatedAt: now,
            version: before.version + 1,
          })
          .where(eq(dayThreads.id, id))
          .returning();
        await c.audit({
          action: 'feedback.markSeen',
          objectType: 'day_thread',
          objectId: id,
          actingAs,
          before,
          after,
        });
      }
      return { ok: true };
    },
  );
}
