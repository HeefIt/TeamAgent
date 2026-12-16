import { and, asc, eq, gt, isNull, sql } from 'drizzle-orm';
import { type Actor, authorize } from '../../core/authz.js';
import { weekStart } from '../../core/calendar.js';
import { runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { notifications } from '../../core/schema.js';
import { comments } from '../feedback/schema.js';
import { users } from '../org/schema.js';
import { assertActiveUser } from '../org/service.js';
import { memoMentions, memos } from './schema.js';

type Fields = Pick<typeof memos.$inferInsert, 'kind' | 'text'> & {
  weekStart?: string | null;
  color?: string;
  priority?: 'low' | 'normal' | 'high';
};
type Version = { id: string; expectedVersion: number };
type Page = { limit?: number; cursor?: string };
type List = Page & {
  id?: string;
  kind?: 'weekly' | 'long_term';
  weekStart?: string;
  commentLimit?: number;
  commentCursor?: string;
};
function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}
function checkVersion(before: { version: number }, expectedVersion: number) {
  if (before.version !== expectedVersion)
    throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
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
  const [memo] = await q.select().from(memos).where(eq(memos.id, id));
  if (!memo) inaccessible();
  const actingAs = await authorize(q, actor, async () =>
    edit ? (memo.createdBy === actor.userId ? 'self' : null) : 'member',
  );
  return { memo, actingAs };
}
function validate(fields: Fields) {
  if (!fields.text.trim() || fields.text.length > 20000)
    throw new AppError('VALIDATION', '备忘不能为空且不能超过两万字');
  if (fields.kind === 'weekly') {
    if (!fields.weekStart || weekStart(fields.weekStart) !== fields.weekStart)
      throw new AppError('VALIDATION', '本周备忘的周起始日期必须是周日');
  } else if (fields.kind !== 'long_term' || fields.weekStart != null) {
    throw new AppError('VALIDATION', '长期备忘不设置周起始日期');
  }
  if (fields.color !== undefined && !/^#[\da-f]{6}$/i.test(fields.color))
    throw new AppError('VALIDATION', '请选择有效颜色');
  if (
    fields.priority !== undefined &&
    !['low', 'normal', 'high'].includes(fields.priority)
  )
    throw new AppError('VALIDATION', '请选择有效优先级');
}
export async function create(
  db: Db,
  actor: Actor,
  input: Fields & { mentionAll?: boolean; mentionUserIds?: string[] },
  key?: string,
) {
  await member(db, actor);
  return runCommand(
    db,
    { name: 'memo.create', actor, input, key },
    async (c) => {
      const actingAs = await member(c.tx, actor);
      validate(input);
      const explicit = [...new Set(input.mentionUserIds ?? [])];
      for (const id of explicit) await assertActiveUser(c.tx, id);
      // 只快照发布时的在职成员；内容编辑不会重建提及或重发通知。
      const recipients = input.mentionAll
        ? (
            await c.tx
              .select({ id: users.id })
              .from(users)
              .where(eq(users.status, 'active'))
              .orderBy(asc(users.id))
          ).map((u) => u.id)
        : explicit;
      const [after] = await c.tx
        .insert(memos)
        .values({
          kind: input.kind,
          weekStart: input.weekStart ?? null,
          text: input.text,
          color: input.color,
          priority: input.priority,
          mentionAll: input.mentionAll ?? false,
          createdBy: actor.userId,
        })
        .returning();
      if (!after) throw new Error('未创建备忘');
      await c.audit({
        action: 'memo.create',
        objectType: 'memo',
        objectId: after.id,
        actingAs,
        before: null,
        after,
      });
      for (const userId of recipients) {
        const [mention] = await c.tx
          .insert(memoMentions)
          .values({ memoId: after.id, userId })
          .returning();
        if (!mention) throw new Error('未创建提及');
        await c.audit({
          action: 'memo.mention',
          objectType: 'memo_mention',
          objectId: mention.id,
          actingAs,
          before: null,
          after: mention,
        });
      }
      await c.notify(
        recipients.map((recipientId) => ({
          recipientId,
          kind: 'memo.mention',
          title: '有人在备忘中提及你',
          objectType: 'memo',
          objectId: after.id,
          dedupeKey: `memo.mention:${after.id}`,
        })),
      );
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
    { name: 'memo.update', actor, input, key },
    async (c) => {
      await c.tx
        .select({ id: memos.id })
        .from(memos)
        .where(eq(memos.id, input.id))
        .for('update');
      const { memo: before, actingAs } = await target(
        c.tx,
        actor,
        input.id,
        true,
      );
      checkVersion(before, input.expectedVersion);
      const { id, expectedVersion: _, ...patch } = input;
      validate({ ...before, ...patch });
      const [after] = await c.tx
        .update(memos)
        .set({ ...patch, updatedAt: new Date(), version: before.version + 1 })
        .where(eq(memos.id, id))
        .returning();
      if (!after) inaccessible();
      await c.audit({
        action: 'memo.update',
        objectType: 'memo',
        objectId: id,
        actingAs,
        before,
        after,
      });
      return { id: after.id, version: after.version };
    },
  );
}
export async function complete(
  db: Db,
  actor: Actor,
  input: Version,
  key?: string,
) {
  await target(db, actor, input.id, true);
  return runCommand(
    db,
    { name: 'memo.complete', actor, input, key },
    async (c) => {
      await c.tx
        .select({ id: memos.id })
        .from(memos)
        .where(eq(memos.id, input.id))
        .for('update');
      const { memo: before, actingAs } = await target(
        c.tx,
        actor,
        input.id,
        true,
      );
      checkVersion(before, input.expectedVersion);
      if (before.completed) return { id: before.id, version: before.version };
      const now = new Date();
      const [after] = await c.tx
        .update(memos)
        .set({
          completed: true,
          completedBy: actor.userId,
          completedAt: now,
          updatedAt: now,
          version: before.version + 1,
        })
        .where(eq(memos.id, input.id))
        .returning();
      if (!after) inaccessible();
      await c.audit({
        action: 'memo.complete',
        objectType: 'memo',
        objectId: after.id,
        actingAs,
        before,
        after,
      });
      return { id: after.id, version: after.version };
    },
  );
}
export async function setMentionState(
  db: Db,
  actor: Actor,
  input: {
    memoId: string;
    expectedVersion: number;
    state: 'done' | 'dismissed';
  },
  key?: string,
) {
  await target(db, actor, input.memoId);
  // 提及处理只作用于本人；管理员同样不能代替别人处理。
  const own = and(
    eq(memoMentions.memoId, input.memoId),
    eq(memoMentions.userId, actor.userId),
  );
  const [existing] = await db
    .select({ id: memoMentions.id })
    .from(memoMentions)
    .where(own);
  if (!existing) inaccessible();
  return runCommand(
    db,
    { name: 'memo.setMentionState', actor, input, key },
    async (c) => {
      const actingAs = await member(c.tx, actor);
      const [before] = await c.tx
        .select()
        .from(memoMentions)
        .where(own)
        .for('update');
      if (!before) inaccessible();
      checkVersion(before, input.expectedVersion);
      const now = new Date();
      const [after] = await c.tx
        .update(memoMentions)
        .set({
          state: input.state,
          updatedAt: now,
          version: before.version + 1,
        })
        .where(eq(memoMentions.id, before.id))
        .returning();
      if (!after) inaccessible();
      await c.audit({
        action: 'memo.setMentionState',
        objectType: 'memo_mention',
        objectId: before.id,
        actingAs,
        before,
        after,
      });
      const unread = await c.tx
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.recipientId, actor.userId),
            eq(notifications.dedupeKey, `memo.mention:${input.memoId}`),
            isNull(notifications.readAt),
          ),
        )
        .for('update');
      for (const notice of unread) {
        const [read] = await c.tx
          .update(notifications)
          .set({ readAt: now, updatedAt: now, version: notice.version + 1 })
          .where(eq(notifications.id, notice.id))
          .returning();
        await c.audit({
          action: 'memo.readMention',
          objectType: 'notification',
          objectId: notice.id,
          actingAs,
          before: notice,
          after: read,
        });
      }
      return { id: after.id, version: after.version };
    },
  );
}
export async function addComment(
  db: Db,
  actor: Actor,
  input: { memoId: string; text: string },
  key?: string,
) {
  await target(db, actor, input.memoId);
  return runCommand(
    db,
    { name: 'memo.addComment', actor, input, key },
    async (c) => {
      const { actingAs } = await target(c.tx, actor, input.memoId);
      if (!input.text.trim() || input.text.length > 20000)
        throw new AppError('VALIDATION', '留言不能为空且不能超过两万字');
      const [after] = await c.tx
        .insert(comments)
        .values({
          memoId: input.memoId,
          text: input.text,
          authorId: actor.userId,
        })
        .returning();
      if (!after) throw new Error('未创建留言');
      await c.audit({
        action: 'memo.addComment',
        objectType: 'comment',
        objectId: after.id,
        actingAs,
        before: null,
        after,
      });
      return { id: after.id, version: after.version };
    },
  );
}
const limitFor = (limit = 50) => Math.max(1, Math.min(limit, 100));
async function readList(
  q: Queryable,
  actor: Actor,
  input: List,
  onlyMentions: boolean,
) {
  await member(q, actor);
  if (input.id) await target(q, actor, input.id);
  const limit = limitFor(input.limit);
  const rows = await q
    .select({
      memo: memos,
      authorName: users.displayName,
      mention: memoMentions,
    })
    .from(memos)
    .innerJoin(users, eq(users.id, memos.createdBy))
    .leftJoin(
      memoMentions,
      and(
        eq(memoMentions.memoId, memos.id),
        eq(memoMentions.userId, actor.userId),
      ),
    )
    .where(
      and(
        input.id ? eq(memos.id, input.id) : undefined,
        input.kind ? eq(memos.kind, input.kind) : undefined,
        input.weekStart ? eq(memos.weekStart, input.weekStart) : undefined,
        input.cursor ? gt(memos.id, input.cursor) : undefined,
        onlyMentions
          ? and(eq(memoMentions.state, 'pending'), eq(memos.completed, false))
          : undefined,
      ),
    )
    .orderBy(asc(memos.id))
    .limit(limit + 1);
  const items = [];
  for (const { memo, authorName, mention } of rows.slice(0, limit)) {
    const commentLimit = limitFor(input.commentLimit ?? 20);
    if (input.commentCursor) {
      if (!input.id)
        throw new AppError('VALIDATION', '翻页留言时请选择一个备忘');
      const [cursor] = await q
        .select({ id: comments.id })
        .from(comments)
        .where(
          and(
            eq(comments.id, input.commentCursor),
            eq(comments.memoId, memo.id),
          ),
        );
      if (!cursor) inaccessible();
    }
    const page = await q
      .select({
        id: comments.id,
        version: comments.version,
        authorId: comments.authorId,
        authorName: users.displayName,
        createdAt: comments.createdAt,
        deleted: sql<boolean>`${comments.deletedAt} is not null`,
        text: sql<
          string | null
        >`case when ${comments.deletedAt} is null then ${comments.text} else null end`,
      })
      .from(comments)
      .innerJoin(users, eq(users.id, comments.authorId))
      .where(
        and(
          eq(comments.memoId, memo.id),
          input.commentCursor
            ? sql`(${comments.createdAt}, ${comments.id}) > (select created_at, id from comments where id = ${input.commentCursor}::uuid)`
            : undefined,
        ),
      )
      .orderBy(asc(comments.createdAt), asc(comments.id))
      .limit(commentLimit + 1);
    items.push({
      ...memo,
      authorName,
      mention: mention
        ? { id: mention.id, state: mention.state, version: mention.version }
        : null,
      comments: page.slice(0, commentLimit),
      nextCommentCursor:
        page.length > commentLimit
          ? (page[commentLimit - 1]?.id ?? null)
          : null,
    });
  }
  return {
    items,
    nextCursor: rows.length > limit ? (rows[limit - 1]?.memo.id ?? null) : null,
  };
}
export function list(db: Db, actor: Actor, input: List = {}) {
  return db.transaction((tx) => readList(tx, actor, input, false), {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  });
}
export function mentionsForMe(db: Db, actor: Actor, input: Page = {}) {
  return db.transaction((tx) => readList(tx, actor, input, true), {
    isolationLevel: 'repeatable read',
    accessMode: 'read only',
  });
}
