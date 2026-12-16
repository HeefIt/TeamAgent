import { randomUUID } from 'node:crypto';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import type { Db } from '../../src/core/db.js';
import { auditEvents, notifications } from '../../src/core/schema.js';
import {
  comments,
  dayThreads,
  reactions,
} from '../../src/modules/feedback/schema.js';
import { groups } from '../../src/modules/org/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { fixture } from '../records/fixture.js';

let db: Db;
let f: Awaited<ReturnType<typeof fixture>>;
const date = '2026-11-01';
let ownerId: string;
const day = () => ({ ownerId, date });
const getDay = () => f.api().feedback.getDay(day());
function acknowledgement(view: Awaited<ReturnType<typeof getDay>>) {
  expect(view.seen).not.toBeNull();
  if (!view.seen) throw new Error('未取得本次展示的反馈确认信息');
  return view.seen;
}

async function expectAppError(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toMatchObject({
    code: code === 'INACCESSIBLE' ? 'FORBIDDEN' : 'CONFLICT',
    cause: { code },
  });
}
async function unread() {
  return db
    .select()
    .from(notifications)
    .where(
      and(eq(notifications.recipientId, ownerId), isNull(notifications.readAt)),
    );
}
beforeEach(async () => {
  db = testDb();
  f = await fixture(db);
  ownerId = f.owner.userId;
});

test('the direct lead comments on a day and the owner is notified', async () => {
  const result = await f.api(f.leader).feedback.commentDay({
    ...day(),
    text: '虚构负责人留言',
  });
  expect((await getDay()).comments).toEqual([
    expect.objectContaining({
      id: result.id,
      authorId: f.leader.userId,
      text: '虚构负责人留言',
      deleted: false,
    }),
  ]);
  expect(await unread()).toEqual([
    expect.objectContaining({
      kind: 'feedback.commentDay',
      objectType: 'day_thread',
    }),
  ]);
  const audit = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, result.id));
  expect(audit).toEqual([
    expect.objectContaining({
      actorId: f.leader.userId,
      actingAs: 'group_leader',
      before: null,
      after: expect.objectContaining({ text: '虚构负责人留言' }),
    }),
  ]);
});

test('a leader in their own group can read day feedback with either UUID casing', async () => {
  const comment = await f
    .api(f.leader)
    .feedback.commentDay({ ...day(), text: '虚构组内反馈' });
  await db
    .update(groups)
    .set({ leaderId: ownerId })
    .where(eq(groups.id, f.group.id));
  for (const id of [ownerId, ownerId.toUpperCase()]) {
    const view = await f.api().feedback.getDay({ ownerId: id, date });
    expect(view.comments).toMatchObject([
      { id: comment.id, text: '虚构组内反馈' },
    ]);
    expect(view.seen?.target).toEqual({ ownerId, date });
  }
});

test('a root owner with partial visibility cannot see or post on the day thread', async () => {
  const rootOwner = f.root;
  await f.create();
  await f.create({ workItemId: null, doneText: '虚构私有工作' });
  await f.api(f.leader).feedback.commentDay({ ...day(), text: '虚构全天留言' });
  await expectAppError(
    callerFor(db, rootOwner).feedback.getDay({ ownerId, date }),
    'INACCESSIBLE',
  );
  await expectAppError(
    f.api(rootOwner).feedback.commentDay({ ...day(), text: '不应写入' }),
    'INACCESSIBLE',
  );
  await expectAppError(
    f.api(rootOwner).feedback.toggleReaction({ ...day(), emoji: '👍' }),
    'INACCESSIBLE',
  );
});

test('that root owner can comment on a record linked to their project', async () => {
  const record = await f.create();
  const privateRecord = await f.create({ workItemId: null });
  await f.api().feedback.commentDay({ ...day(), text: '虚构全天私有留言' });
  const result = await f.api(f.root).feedback.commentRecord({
    recordId: record.id,
    text: '<img src=x onerror=alert(1)>',
  });
  const feedback = await f.api(f.root).feedback.getDay({ recordId: record.id });
  expect(feedback.comments).toEqual([
    expect.objectContaining({
      id: result.id,
      text: '<img src=x onerror=alert(1)>',
    }),
  ]);
  expect(feedback.reactions).toEqual([]);
  for (const actor of [f.root, f.outsider]) {
    await expectAppError(
      f.api(actor).feedback.getDay({ recordId: privateRecord.id }),
      'INACCESSIBLE',
    );
    await expectAppError(
      f.api(actor).feedback.commentRecord({
        recordId: privateRecord.id,
        text: '不应写入',
      }),
      'INACCESSIBLE',
    );
  }
  expect(await unread()).toEqual([
    expect.objectContaining({
      kind: 'feedback.commentRecord',
      objectId: record.id,
    }),
  ]);
});

test('commenting on your own day does not notify you', async () => {
  await f.api().feedback.commentDay({ ...day(), text: '虚构本人留言' });
  const record = await f.create();
  await f
    .api()
    .feedback.commentRecord({ recordId: record.id, text: '虚构本人记录留言' });
  await f.api().feedback.toggleReaction({ ...day(), emoji: '👍' });
  expect(await unread()).toEqual([]);
});

test('reacting twice toggles off', async () => {
  await f.api(f.leader).feedback.toggleReaction({ ...day(), emoji: '👍' });
  expect((await getDay()).reactions).toContainEqual({
    emoji: '👍',
    active: true,
    mine: false,
  });
  expect(
    (await f.api(f.leader).feedback.getDay(day())).reactions,
  ).toContainEqual({ emoji: '👍', active: true, mine: true });
  expect(await unread()).toEqual([
    expect.objectContaining({ kind: 'feedback.toggleReaction' }),
  ]);
  await f.api(f.leader).feedback.toggleReaction({ ...day(), emoji: '👍' });
  expect((await getDay()).reactions).toContainEqual({
    emoji: '👍',
    active: false,
    mine: false,
  });
  const key = randomUUID();
  await Promise.all([
    f.api(f.leader, key).feedback.toggleReaction({ ...day(), emoji: '💪' }),
    f.api(f.leader, key).feedback.toggleReaction({ ...day(), emoji: '💪' }),
  ]);
  expect((await getDay()).reactions).toContainEqual({
    emoji: '💪',
    active: true,
    mine: false,
  });
});

test('a deleted comment keeps its place but hides its text', async () => {
  const first = await f
    .api(f.leader)
    .feedback.commentDay({ ...day(), text: '应隐藏的文字' });
  const second = await f
    .api()
    .feedback.commentDay({ ...day(), text: '保留位置之后' });
  await f
    .api(f.leader)
    .feedback.deleteComment({ id: first.id, expectedVersion: first.version });
  const [c] = (await getDay()).comments;
  expect(c?.deleted).toBe(true);
  expect(c?.text).toBeNull();
  expect((await getDay()).comments.map((r) => r.id)).toEqual([
    first.id,
    second.id,
  ]);
  const [stored] = await db
    .select()
    .from(comments)
    .where(eq(comments.id, first.id));
  expect(stored?.deletedAt).not.toBeNull();
  await expectAppError(
    f
      .api(f.leader)
      .feedback.deleteComment({ id: first.id, expectedVersion: first.version }),
    'STALE_VERSION',
  );
});

test('only the author or admin can delete a comment', async () => {
  const comment = await f
    .api(f.leader)
    .feedback.commentDay({ ...day(), text: '虚构留言' });
  for (const actor of [f.owner, f.manager, f.outsider]) {
    await expectAppError(
      f.api(actor).feedback.deleteComment({
        id: comment.id,
        expectedVersion: comment.version,
      }),
      'INACCESSIBLE',
    );
  }
  await f.api(f.admin).feedback.deleteComment({
    id: comment.id,
    expectedVersion: comment.version,
  });
  expect((await getDay()).comments[0]?.text).toBeNull();
});

test('marking seen clears unseen', async () => {
  await f.api(f.leader).feedback.commentDay({ ...day(), text: '虚构新反馈' });
  const record = await f.create();
  await f
    .api(f.root)
    .feedback.commentRecord({ recordId: record.id, text: '虚构记录反馈' });
  const unseen = await f.api().feedback.unseenForMe({});
  expect(unseen.items).toHaveLength(2);
  expect(
    unseen.items.every((r) => r.ownerId === ownerId && r.date === date),
  ).toBe(true);
  const dayView = acknowledgement(await getDay());
  const recordView = acknowledgement(
    await f.api().feedback.getDay({ recordId: record.id }),
  );
  await f.api(f.leader).feedback.markSeen(dayView);
  await f.api(f.leader).feedback.markSeen(recordView);
  expect((await f.api().feedback.unseenForMe({})).items).toHaveLength(2);
  await f.api().feedback.markSeen(dayView);
  await f.api().feedback.markSeen(recordView);
  expect((await f.api().feedback.unseenForMe({})).items).toEqual([]);
  expect(await unread()).toEqual([]);
});

test('reads and record comments do not create day threads; concurrent first writes share one', async () => {
  expect((await getDay()).comments).toEqual([]);
  expect(
    (
      await db.execute(
        sql`select id from day_threads where owner_id = ${ownerId}`,
      )
    ).rows,
  ).toEqual([]);
  const record = await f.create();
  await f
    .api(f.root)
    .feedback.commentRecord({ recordId: record.id, text: '虚构记录反馈' });
  expect(
    (
      await db.execute(
        sql`select id from day_threads where owner_id = ${ownerId}`,
      )
    ).rows,
  ).toEqual([]);
  await Promise.all([
    f.api(f.leader).feedback.commentDay({ ...day(), text: '虚构首条留言' }),
    f.api(f.manager).feedback.toggleReaction({ ...day(), emoji: '👏' }),
  ]);
  expect(
    (
      await db.execute(
        sql`select id from day_threads where owner_id = ${ownerId}`,
      )
    ).rows,
  ).toHaveLength(1);
});

test('pagination includes tombstones and never leaks another target', async () => {
  const one = await f
    .api()
    .feedback.commentDay({ ...day(), text: '虚构第一页' });
  const two = await f
    .api()
    .feedback.commentDay({ ...day(), text: '虚构第二页' });
  await f
    .api()
    .feedback.commentDay({ ...day(), date: '2026-11-02', text: '别的日期' });
  await f
    .api()
    .feedback.deleteComment({ id: one.id, expectedVersion: one.version });
  const first = await f.api().feedback.getDay({ ...day(), limit: 1 });
  expect(first.comments.map((r) => r.id)).toEqual([one.id]);
  const second = await f.api().feedback.getDay({
    ...day(),
    limit: 1,
    cursor: first.nextCursor ?? undefined,
  });
  expect(second.comments.map((r) => r.id)).toEqual([two.id]);
  expect(second.nextCursor).toBeNull();
  await expectAppError(
    f.api().feedback.getDay({ ...day(), cursor: randomUUID() }),
    'INACCESSIBLE',
  );
});

test('current visibility is checked before replaying an idempotent write', async () => {
  const key = randomUUID();
  const input = { ...day(), text: '虚构幂等留言' };
  const first = await f.api(f.leader, key).feedback.commentDay(input);
  expect(await f.api(f.leader, key).feedback.commentDay(input)).toEqual(first);
  expect((await getDay()).comments).toHaveLength(1);
  expect(await unread()).toHaveLength(1);
  await db
    .update(groups)
    .set({ leaderId: f.outsider.userId })
    .where(eq(groups.id, f.group.id));
  await expectAppError(
    f.api(f.leader, key).feedback.commentDay(input),
    'INACCESSIBLE',
  );
  const record = await f.create();
  const recordInput = { recordId: record.id, text: '虚构项目留言' };
  const recordKey = randomUUID();
  await f.api(f.root, recordKey).feedback.commentRecord(recordInput);
  await db
    .update(workRecords)
    .set({ workItemId: null })
    .where(eq(workRecords.id, record.id));
  await expectAppError(
    f.api(f.root, recordKey).feedback.commentRecord(recordInput),
    'INACCESSIBLE',
  );
});

test('the database enforces exactly one comment target', async () => {
  const record = await f.create();
  const comment = await f
    .api()
    .feedback.commentDay({ ...day(), text: '虚构约束测试' });
  await expect(
    db
      .update(comments)
      .set({ workRecordId: record.id })
      .where(eq(comments.id, comment.id)),
  ).rejects.toThrow();
  await expect(
    db.insert(comments).values({ authorId: ownerId, text: '没有目标' }),
  ).rejects.toThrow();
  await expectAppError(
    f.api(f.admin).feedback.getDay({ ownerId: randomUUID(), date }),
    'INACCESSIBLE',
  );
});

test('viewing one page only acknowledges the comments actually shown', async () => {
  await f
    .api(f.leader)
    .feedback.commentDay({ ...day(), text: '虚构第一页反馈' });
  await f
    .api(f.leader)
    .feedback.commentDay({ ...day(), text: '虚构第二页反馈' });
  const first = await f.api().feedback.getDay({ ...day(), limit: 1 });
  expect(acknowledgement(first).commentIds).toHaveLength(1);
  await f.api().feedback.markSeen(acknowledgement(first));
  expect((await f.api().feedback.unseenForMe({})).items).toHaveLength(1);
  const second = await f.api().feedback.getDay({
    ...day(),
    limit: 1,
    cursor: first.nextCursor ?? undefined,
  });
  await f.api().feedback.markSeen(acknowledgement(second));
  expect((await f.api().feedback.unseenForMe({})).items).toEqual([]);
});

test('a withdrawn reaction can be acknowledged and records when the owner saw the thread', async () => {
  await f.api(f.leader).feedback.toggleReaction({ ...day(), emoji: '👍' });
  await f.api(f.leader).feedback.toggleReaction({ ...day(), emoji: '👍' });
  const viewed = await getDay();
  await f.api().feedback.markSeen(acknowledgement(viewed));
  expect((await f.api().feedback.unseenForMe({})).items).toEqual([]);
  const [thread] = await db
    .select()
    .from(dayThreads)
    .where(and(eq(dayThreads.ownerId, ownerId), eq(dayThreads.workDate, date)));
  expect(thread?.ownerSeenAt).toBeInstanceOf(Date);
});

test.each(['owner', 'leader', 'manager', 'admin'] as const)(
  '%s can read and write whole-day feedback',
  async (who) => {
    await f.api(f[who]).feedback.commentDay({ ...day(), text: '虚构全天权限' });
    expect((await f.api(f[who]).feedback.getDay(day())).comments[0]?.text).toBe(
      '虚构全天权限',
    );
  },
);

test('markSeen cannot change another recipient or non-feedback notifications even for an admin', async () => {
  await f.api(f.leader).feedback.commentDay({ ...day(), text: '虚构权限验证' });
  const [otherKind] = await db
    .insert(notifications)
    .values({
      recipientId: ownerId,
      kind: 'other',
      title: '虚构其他通知',
      dedupeKey: randomUUID(),
    })
    .returning();
  const shown = acknowledgement(await getDay());
  await f.api(f.admin).feedback.markSeen(shown);
  expect(await unread()).toHaveLength(2);
  await f.api().feedback.markSeen(shown);
  expect(await unread()).toEqual([
    expect.objectContaining({ id: otherKind?.id }),
  ]);
});

// 201 次顺序接口调用在全量并发时可能超过默认的 5 秒。
test('viewing reactions acknowledges all 101 notifications but not comments on another page or day', async () => {
  for (let index = 0; index < 201; index++) {
    await f.api(f.leader).feedback.toggleReaction({ ...day(), emoji: '👍' });
  }
  await f
    .api(f.leader)
    .feedback.commentDay({ ...day(), text: '虚构已展示留言' });
  const hidden = await f
    .api(f.leader)
    .feedback.commentDay({ ...day(), text: '虚构未翻页留言' });
  const otherDay = await f.api(f.leader).feedback.commentDay({
    ...day(),
    date: '2026-11-02',
    text: '虚构其他日期留言',
  });
  expect(await unread()).toHaveLength(104);
  const viewed = await f.api().feedback.getDay({ ...day(), limit: 1 });
  await f.api(f.manager).feedback.toggleReaction({ ...day(), emoji: '👏' });
  await f.api().feedback.markSeen(acknowledgement(viewed));
  const remaining = await unread();
  expect(remaining).toHaveLength(3);
  expect(
    remaining.filter((row) => row.kind === 'feedback.toggleReaction'),
  ).toHaveLength(1);
  expect(
    remaining
      .filter((row) => row.kind === 'feedback.commentDay')
      .map((row) => row.dedupeKey)
      .sort(),
  ).toEqual(
    [
      `feedback.commentDay:${hidden.id}`,
      `feedback.commentDay:${otherDay.id}`,
    ].sort(),
  );
}, 20_000);

test('a reaction transaction that commits after display remains unread even if it started earlier', async () => {
  await f.api(f.leader).feedback.toggleReaction({ ...day(), emoji: '👍' });
  const [thread] = await db
    .select()
    .from(dayThreads)
    .where(eq(dayThreads.ownerId, ownerId));
  if (!thread) throw new Error('未取得虚构日线程');
  let release = () => {};
  let inserted = (_id: string) => {};
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  const started = new Promise<string>((resolve) => {
    inserted = resolve;
  });
  const pending = db.transaction(async (tx) => {
    const [reaction] = await tx
      .insert(reactions)
      .values({
        dayThreadId: thread.id,
        emoji: '👏',
        userId: f.manager.userId,
      })
      .returning();
    if (!reaction) throw new Error('未创建虚构并发回应');
    const [notification] = await tx
      .insert(notifications)
      .values({
        recipientId: ownerId,
        kind: 'feedback.toggleReaction',
        title: '虚构并发反馈',
        objectType: 'day_thread',
        objectId: thread.id,
        dedupeKey: `feedback.toggleReaction:${reaction.id}`,
      })
      .returning();
    if (!notification) throw new Error('未创建虚构并发通知');
    inserted(notification.id);
    await hold;
  });
  try {
    const pendingId = await started;
    const viewed = await getDay();
    expect(viewed.reactions).toContainEqual({
      emoji: '👏',
      active: false,
      mine: false,
    });
    release();
    await pending;
    await f.api().feedback.markSeen(acknowledgement(viewed));
    expect((await unread()).map((row) => row.id)).toEqual([pendingId]);
  } finally {
    release();
    await pending;
  }
});
