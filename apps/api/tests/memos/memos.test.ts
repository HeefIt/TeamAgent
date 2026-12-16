import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import type { Db } from '../../src/core/db.js';
import { buildServer } from '../../src/core/http.js';
import { auditEvents, notifications } from '../../src/core/schema.js';
import { sessions } from '../../src/modules/auth/schema.js';
import { tokenHash } from '../../src/modules/auth/service.js';
import { comments } from '../../src/modules/feedback/schema.js';
import { users } from '../../src/modules/org/schema.js';
import { riskItems } from '../../src/modules/risks/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

let db: Db;
let author: Actor;
let member: Actor;
let departed: Actor;
let admin: Actor;
const fields = () => ({
  kind: 'weekly' as const,
  weekStart: '2026-11-15',
  text: '虚构团队备忘',
  color: '#fff3cd',
  priority: 'normal' as const,
});
const api = (actor = author, key?: string) => callerFor(db, actor, key).memo;
async function error(p: Promise<unknown>, code: string) {
  await expect(p).rejects.toMatchObject({ cause: { code } });
}
beforeEach(async () => {
  db = testDb();
  author = await makeUser(db, { mustChangePassword: false });
  member = await makeUser(db, { mustChangePassword: false });
  departed = await makeUser(db, {
    status: 'departed',
    mustChangePassword: false,
  });
  admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
});

test('mentioning a person notifies once; mentioning all notifies every active user', async () => {
  const key = randomUUID();
  const input = { ...fields(), mentionUserIds: [member.userId, member.userId] };
  const [first, replay] = await Promise.all([
    api(author, key).create(input),
    api(author, key).create(input),
  ]);
  expect(replay).toEqual(first);
  await api().update({ id: first.id, expectedVersion: 1, text: '虚构修改' });
  const notices = await db
    .select()
    .from(notifications)
    .where(eq(notifications.objectId, first.id));
  expect(notices).toEqual([
    expect.objectContaining({ recipientId: member.userId }),
  ]);
  const all = await api().create({
    ...fields(),
    mentionAll: true,
    mentionUserIds: [member.userId],
  });
  const active = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.status, 'active'));
  const broadcast = await db
    .select()
    .from(notifications)
    .where(eq(notifications.objectId, all.id));
  expect(broadcast.map((n) => n.recipientId).sort()).toEqual(
    active.map((u) => u.id).sort(),
  );
  expect(broadcast.some((n) => n.recipientId === departed.userId)).toBe(false);
});

test('a mentioned person marks done or dismissed and it leaves their list', async () => {
  for (const state of ['done', 'dismissed'] as const) {
    const memo = await api().create({
      ...fields(),
      mentionUserIds: [member.userId],
    });
    const mentioned = (await api(member).mentionsForMe({})).items.find(
      (m) => m.id === memo.id,
    );
    expect(mentioned).toMatchObject({
      text: '虚构团队备忘',
      mention: { state: 'pending', version: 1 },
    });
    await api(member).setMentionState({
      memoId: memo.id,
      expectedVersion: 1,
      state,
    });
    expect(
      (await api(member).mentionsForMe({})).items.some((m) => m.id === memo.id),
    ).toBe(false);
    await api().update({
      id: memo.id,
      expectedVersion: 1,
      text: '虚构修改后不重复提醒',
    });
    expect(
      (await api(member).mentionsForMe({})).items.some((m) => m.id === memo.id),
    ).toBe(false);
    await error(
      api(member).setMentionState({
        memoId: memo.id,
        expectedVersion: 1,
        state: 'done',
      }),
      'STALE_VERSION',
    );
    const notices = await db
      .select()
      .from(notifications)
      .where(eq(notifications.objectId, memo.id));
    expect(notices).toHaveLength(1);
    expect(notices[0]?.readAt).toBeInstanceOf(Date);
  }
});

test('a departed user cannot be mentioned', async () => {
  for (const actor of [author, admin]) {
    await error(
      api(actor).create({ ...fields(), mentionUserIds: [departed.userId] }),
      'INVALID_OWNER',
    );
    await error(
      api(actor).create({ ...fields(), mentionUserIds: [randomUUID()] }),
      'INVALID_OWNER',
    );
  }
  expect(
    (await api().list({})).items.filter(
      (m) => m.createdBy === author.userId || m.createdBy === admin.userId,
    ),
  ).toEqual([]);
});

test('every active member can read a memo', async () => {
  const memo = await api().create({
    ...fields(),
    kind: 'long_term',
    weekStart: null,
  });
  for (const actor of [author, member, admin]) {
    expect((await api(actor).list({ id: memo.id })).items[0]).toMatchObject({
      id: memo.id,
      kind: 'long_term',
      weekStart: null,
      createdBy: author.userId,
    });
  }
  await expect(api(departed).list({})).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});

test('only the creator or admin edits and completes; stale saves never overwrite', async () => {
  const memo = await api().create(fields());
  await error(
    api(member).update({ id: memo.id, expectedVersion: 1, text: '不应覆盖' }),
    'INACCESSIBLE',
  );
  await error(
    api(member).complete({ id: memo.id, expectedVersion: 1 }),
    'INACCESSIBLE',
  );
  await error(
    api(admin).update({ id: randomUUID(), expectedVersion: 1, text: '不存在' }),
    'INACCESSIBLE',
  );
  const changed = await api().update({
    id: memo.id,
    expectedVersion: 1,
    text: '虚构更新',
    priority: 'high',
    color: '#dbeafe',
  });
  expect(changed.version).toBe(2);
  await error(
    api().update({ id: memo.id, expectedVersion: 1, text: '过期覆盖' }),
    'STALE_VERSION',
  );
  await api(admin).complete({ id: memo.id, expectedVersion: 2 });
  expect((await api().list({ id: memo.id })).items[0]).toMatchObject({
    text: '虚构更新',
    priority: 'high',
    color: '#dbeafe',
    completed: true,
    completedBy: admin.userId,
    version: 3,
  });
  const audits = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, memo.id));
  expect(audits).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: 'memo.update',
        actorId: author.userId,
        actingAs: 'self',
        before: expect.objectContaining({ text: '虚构团队备忘' }),
        after: expect.objectContaining({ text: '虚构更新' }),
      }),
      expect.objectContaining({
        action: 'memo.complete',
        actorId: admin.userId,
        actingAs: 'admin',
      }),
    ]),
  );
});

test('comments remain plain text, are paginated and have exactly one target', async () => {
  const memo = await api().create({
    ...fields(),
    text: '<script>虚构文字</script>',
  });
  const other = await api().create(fields());
  const text = '<img src=x onerror="window.__xss=1">';
  const key = randomUUID();
  const input = { memoId: memo.id, text };
  const first = await api(member, key).addComment(input);
  expect(await api(member, key).addComment(input)).toEqual(first);
  const second = await api().addComment({
    memoId: memo.id,
    text: '虚构第二条',
  });
  await api().addComment({ memoId: other.id, text: '虚构另一个备忘' });
  const page = await api(member).list({ id: memo.id, commentLimit: 1 });
  expect(page.items[0]?.text).toBe('<script>虚构文字</script>');
  expect(page.items[0]?.comments).toEqual([
    expect.objectContaining({ id: first.id, text, authorId: member.userId }),
  ]);
  expect(page.items[0]?.nextCommentCursor).toBe(first.id);
  const next = await api().list({
    id: memo.id,
    commentLimit: 1,
    commentCursor: first.id,
  });
  expect(next.items[0]?.comments.map((c) => c.id)).toEqual([second.id]);
  const [risk] = await db
    .insert(riskItems)
    .values({
      kind: 'risk',
      title: '虚构有效风险目标',
      handlerId: author.userId,
    })
    .returning();
  if (!risk) throw new Error('未创建测试风险');
  await expect(
    db
      .update(comments)
      .set({ memoId: other.id, riskItemId: risk.id })
      .where(eq(comments.id, first.id)),
  ).rejects.toMatchObject({
    cause: {
      code: '23514',
      constraint: 'comments_exactly_one_target_check',
    },
  });
  await expect(
    db.insert(comments).values({ authorId: author.userId, text: '无目标' }),
  ).rejects.toThrow();
  await error(api().addComment({ memoId: randomUUID(), text }), 'INACCESSIBLE');
  const audit = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectId, first.id),
        eq(auditEvents.action, 'memo.addComment'),
      ),
    );
  expect(audit).toEqual([
    expect.objectContaining({
      before: null,
      after: expect.objectContaining({ memoId: memo.id, text }),
    }),
  ]);
});

test('memo and mention lists paginate; unrelated members cannot change another mention', async () => {
  const ids: string[] = [];
  for (let i = 0; i < 3; i++)
    ids.push(
      (await api().create({ ...fields(), mentionUserIds: [member.userId] })).id,
    );
  for (const list of [api().list, api(member).mentionsForMe]) {
    const found: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ limit: 1, cursor });
      found.push(...page.items.map((m) => m.id));
      cursor = page.nextCursor ?? undefined;
    } while (cursor);
    expect(found.filter((id) => ids.includes(id)).sort()).toEqual(ids.sort());
    expect(new Set(found).size).toBe(found.length);
  }
  for (const actor of [author, admin]) {
    await error(
      api(actor).setMentionState({
        memoId: ids[0] as string,
        expectedVersion: 1,
        state: 'done',
      }),
      'INACCESSIBLE',
    );
  }
});

test('invalid weekly dates, empty text and unsafe colors are rejected without writes', async () => {
  const app = buildServer(db);
  const token = randomUUID();
  await db.insert(sessions).values({
    userId: admin.userId,
    tokenHash: tokenHash(token),
    expiresAt: new Date(Date.now() + 60_000),
  });
  try {
    for (const patch of [
      { weekStart: '2026-11-16' },
      { weekStart: null },
      { text: '' },
      { text: '   ' },
      { color: 'url(javascript:alert(1))' },
      { kind: 'long_term' as const, weekStart: '2026-11-15' },
    ]) {
      // HTTP 投影统一将 Zod 和业务校验映射为 VALIDATION。
      const response = await app.inject({
        method: 'POST',
        url: '/trpc/memo.create',
        headers: { 'x-teamhub-csrf': '1' },
        cookies: { teamhub_session: token },
        payload: { ...fields(), ...patch },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.data.appCode).toBe('VALIDATION');
    }
  } finally {
    await app.close();
  }
  expect(
    (await api().list({})).items.filter((m) => m.createdBy === admin.userId),
  ).toEqual([]);
});
