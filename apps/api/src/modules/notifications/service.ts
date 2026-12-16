import { and, count, desc, eq, isNull, sql } from 'drizzle-orm';
import type { Actor } from '../../core/authz.js';
import { runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { notifications } from '../../core/schema.js';
import { capabilities } from '../capabilities/schema.js';
import { dayThreads } from '../feedback/schema.js';
import { workRecords } from '../records/schema.js';

export type PageInput = {
  limit?: number;
  cursor?: { createdAt: string; id: string };
  unreadOnly?: boolean;
};

export async function list(q: Queryable, actor: Actor, input: PageInput = {}) {
  const limit = Math.min(100, Math.max(1, input.limit ?? 50));
  const rows = await q
    .select({
      id: notifications.id,
      kind: notifications.kind,
      title: notifications.title,
      objectType: notifications.objectType,
      objectId: notifications.objectId,
      readAt: notifications.readAt,
      version: notifications.version,
      // 保留 PostgreSQL 的微秒精度；Date 会截到毫秒，导致同毫秒通知跨页漏项。
      createdAt: sql<string>`to_char(${notifications.createdAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      feedbackOwnerId: sql<
        string | null
      >`coalesce(${workRecords.ownerId}, ${dayThreads.ownerId})`,
      feedbackDate: sql<
        string | null
      >`coalesce(${workRecords.workDate}, ${dayThreads.workDate})::text`,
      recordId: workRecords.id,
      capabilityUserId: capabilities.userId,
      // 去重键已持久化原汇总日期；重跑时间和展示标题都不能代替它。
      summaryDate: sql<string | null>`case
        when ${notifications.kind} = 'summary_ready'
          and ${notifications.objectType} = 'daily_summary'
          and ${notifications.dedupeKey} ~ '^summary_ready:[0-9]{4}-[0-9]{2}-[0-9]{2}$'
        then split_part(${notifications.dedupeKey}, ':', 2) else null end`,
    })
    .from(notifications)
    .leftJoin(
      capabilities,
      and(
        eq(notifications.objectType, 'capability'),
        eq(capabilities.id, notifications.objectId),
      ),
    )
    // 反馈通知只发给记录本人，沿用 unseenForMe 的当前归属边界；不因历史通知扩大权限。
    .leftJoin(
      workRecords,
      and(
        eq(notifications.objectType, 'work_record'),
        eq(workRecords.id, notifications.objectId),
        eq(workRecords.ownerId, actor.userId),
      ),
    )
    .leftJoin(
      dayThreads,
      and(
        eq(notifications.objectType, 'day_thread'),
        eq(dayThreads.id, notifications.objectId),
        eq(dayThreads.ownerId, actor.userId),
      ),
    )
    .where(
      and(
        eq(notifications.recipientId, actor.userId),
        input.unreadOnly ? isNull(notifications.readAt) : undefined,
        input.cursor
          ? sql`(${notifications.createdAt}, ${notifications.id}) < (${input.cursor.createdAt}::timestamptz, ${input.cursor.id}::uuid)`
          : undefined,
      ),
    )
    .orderBy(desc(notifications.createdAt), desc(notifications.id))
    .limit(limit + 1);
  const items = rows
    .slice(0, limit)
    .map(({ feedbackOwnerId, feedbackDate, recordId, ...row }) => ({
      ...row,
      feedbackTarget:
        feedbackOwnerId && feedbackDate
          ? { ownerId: feedbackOwnerId, date: feedbackDate, recordId }
          : null,
    }));
  const last = items.at(-1);
  return {
    items,
    nextCursor:
      rows.length > limit && last
        ? { createdAt: last.createdAt, id: last.id }
        : null,
  };
}

export async function unreadCount(q: Queryable, actor: Actor) {
  const [result] = await q
    .select({ value: count() })
    .from(notifications)
    .where(
      and(
        eq(notifications.recipientId, actor.userId),
        isNull(notifications.readAt),
      ),
    );
  return result?.value ?? 0;
}

export function markRead(
  db: Db,
  actor: Actor,
  input: { id: string; expectedVersion: number },
  key?: string,
  now = new Date(),
) {
  return runCommand(
    db,
    { name: 'notification.markRead', actor, key, input },
    async (c) => {
      // 通知属于个人收件箱；管理员也不能借此读写其他人的通知。
      const [before] = await c.tx
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.id, input.id),
            eq(notifications.recipientId, actor.userId),
          ),
        )
        .for('update');
      if (!before) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
      if (before.version !== input.expectedVersion) {
        throw new AppError('STALE_VERSION', '内容已被其他人修改，请刷新后重试');
      }
      if (before.readAt) return { id: before.id, version: before.version };
      const [after] = await c.tx
        .update(notifications)
        .set({
          readAt: now,
          updatedAt: now,
          version: before.version + 1,
        })
        .where(eq(notifications.id, before.id))
        .returning();
      if (!after) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
      await c.audit({
        action: 'notification.markRead',
        objectType: 'notification',
        objectId: before.id,
        actingAs: 'self',
        before: { readAt: before.readAt, version: before.version },
        after: { readAt: after.readAt, version: after.version },
      });
      return { id: after.id, version: after.version };
    },
  );
}
