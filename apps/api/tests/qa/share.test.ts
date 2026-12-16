import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { agentRuns } from '../../src/core/agent/schema.js';
import {
  auditEvents,
  commandReceipts,
  notifications,
} from '../../src/core/schema.js';
import { userRoles } from '../../src/modules/auth/schema.js';
import {
  qaAnswers,
  qaConversations,
  qaQuestions,
  qaShares,
} from '../../src/modules/qa/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser } from '../helpers/factory.js';

async function fixture() {
  const db = testDb();
  const asker = await makeUser(db, { mustChangePassword: false });
  const admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: '虚构值',
  });
  const conversationId = randomUUID();
  const questionId = randomUUID();
  await db
    .insert(qaConversations)
    .values({ id: conversationId, userId: asker.userId, title: '虚构对话' });
  const question = {
    conversationId,
    userId: asker.userId,
    text: '虚构问题原文',
  };
  await db.insert(qaQuestions).values({ ...question, id: questionId });
  const runId = randomUUID();
  await testAgentDb().insert(agentRuns).values({
    id: runId,
    feature: 'qa',
    taskName: 'qa_answer',
    params: { questionId },
    promptVersion: '测试',
    status: 'succeeded',
  });
  const answer = {
    questionId,
    runId,
    kind: 'answer' as const,
    segments: [{ text: '虚构回答原文', citations: [] as string[] }],
    sourceIds: [],
    unknowns: [],
    notices: { excludedScopeIds: [], roundLimit: false },
  };
  return {
    db,
    asker,
    admin,
    questionId,
    question,
    answer,
    review: callerFor(db, admin).qa,
  };
}

const inaccessible = { cause: { code: 'INACCESSIBLE' } };

test('the asker shares and unshares an answered question; admins are notified without content', async () => {
  const { db, asker, admin, questionId, answer, review } = await fixture();
  const recipient = await makeUser(db, { roles: ['admin'] });
  await makeUser(db, { roles: ['admin'], status: 'departed' });
  await testAgentDb().insert(qaAnswers).values(answer);
  const input = { questionId, note: '  虚构说明原文  ' };
  const own = callerFor(db, asker).qa;
  const keyed = callerFor(db, asker, randomUUID()).qa;
  const notices = () =>
    db
      .select()
      .from(notifications)
      .where(eq(notifications.objectId, questionId));
  await expect(review.share(input)).rejects.toMatchObject(inaccessible);
  await expect(
    own.share({ questionId, note: '字'.repeat(501) }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await Promise.all([keyed.share(input), keyed.share(input)]);
  const sent = await notices();
  expect(sent.map((n) => n.recipientId).sort()).toEqual(
    [admin.userId, recipient.userId].sort(),
  );
  expect(
    sent.every(
      (n) => n.title === '有一条新的问答反馈' && n.objectType === 'qa_share',
    ),
  ).toBe(true);
  expect(await review.shared({ questionId })).toMatchObject({
    note: '虚构说明原文',
    reviewed: false,
  });
  await review.markReviewed({ questionId });
  await own.share(input);
  expect((await review.shared({ questionId })).reviewed).toBe(true);
  expect(await notices()).toHaveLength(2);
  await callerFor(db, asker, randomUUID()).qa.share({ questionId, note: '  ' });
  expect(await review.shared({ questionId })).toMatchObject({
    note: null,
    reviewed: false,
  });
  const updated = await notices();
  expect(updated).toHaveLength(4);
  expect(new Set(updated.map((n) => n.dedupeKey)).size).toBe(2);
  expect(
    await db
      .select({ at: qaShares.reviewedAt, by: qaShares.reviewedBy })
      .from(qaShares)
      .where(eq(qaShares.questionId, questionId)),
  ).toEqual([{ at: null, by: null }]);
  await expect(review.unshare({ questionId })).rejects.toMatchObject(
    inaccessible,
  );
  await own.unshare({ questionId });
  await expect(review.shared({ questionId })).rejects.toMatchObject(
    inaccessible,
  );
  await expect(review.markReviewed({ questionId })).rejects.toMatchObject(
    inaccessible,
  );
  expect((await review.sharedList({})).items).toEqual([]);
  await own.share(input);
  expect(await notices()).toHaveLength(6);
  expect(await review.shared({ questionId })).toMatchObject({
    reviewed: false,
  });
  const audits = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, questionId));
  expect(audits.filter((a) => a.action === 'qa.share')).toHaveLength(3);
  expect(audits.find((a) => a.action === 'qa.unshare')).toMatchObject({
    before: { questionId, hasNote: false },
    after: null,
  });
  const persisted = JSON.stringify([
    audits,
    await notices(),
    await db.select().from(commandReceipts),
  ]);
  for (const text of ['虚构说明原文', '虚构问题原文', '虚构回答原文'])
    expect(persisted).not.toContain(text);
});

test('admins read shared items with citations checked against their own permission', async () => {
  const { db, asker, admin, questionId, question, answer, review } =
    await fixture();
  const own = callerFor(db, asker).qa;
  const scope = await makeProject(db, { rootOwnerId: admin.userId });
  const missing = randomUUID();
  await testAgentDb()
    .insert(qaAnswers)
    .values({
      ...answer,
      sourceIds: [scope.id, missing],
      segments: [
        { text: '可见引用', citations: [scope.id] },
        { text: '已删除的引用', citations: [missing] },
      ],
    });
  const privateId = randomUUID();
  await db
    .insert(qaQuestions)
    .values({ ...question, id: privateId, text: '同一对话的私密问题' });
  await own.share({ questionId });
  const detail = await review.shared({ questionId });
  expect(detail).toMatchObject({
    questionId,
    text: question.text,
  });
  expect(detail.answer.segments).toHaveLength(2);
  expect(detail.answer.segments[0]).toMatchObject({
    text: '可见引用',
    citations: [{ id: scope.id, title: scope.name }],
  });
  expect(detail.answer.segments[1]).toEqual({ hidden: true });
  expect(JSON.stringify(detail)).not.toContain('同一对话的私密问题');
  await expect(review.shared({ questionId: privateId })).rejects.toMatchObject(
    inaccessible,
  );
  const list = await review.sharedList({});
  expect(list.items.find((item) => item.questionId === questionId)).toEqual({
    questionId,
    askerName: '虚构成员',
    askedAt: expect.any(String),
    sharedAt: detail.sharedAt,
    reviewed: false,
  });
  await expect(own.sharedList({})).rejects.toMatchObject(inaccessible);
  await expect(own.shared({ questionId })).rejects.toMatchObject(inaccessible);
  await expect(own.markReviewed({ questionId })).rejects.toMatchObject(
    inaccessible,
  );
  const keyed = callerFor(db, admin, randomUUID()).qa;
  await keyed.markReviewed({ questionId });
  await db.delete(userRoles).where(eq(userRoles.userId, admin.userId));
  await expect(keyed.markReviewed({ questionId })).rejects.toMatchObject(
    inaccessible,
  );
  await expect(review.sharedList({})).rejects.toMatchObject(inaccessible);
  await expect(review.shared({ questionId })).rejects.toMatchObject(
    inaccessible,
  );
});

test('feedback requires admin rights on the request even after a member is promoted', async () => {
  const { db, asker, questionId, answer, review } = await fixture();
  await testAgentDb().insert(qaAnswers).values(answer);
  await callerFor(db, asker).qa.share({ questionId });

  const member = await makeUser(db, { mustChangePassword: false });
  const request = callerFor(db, member).qa;
  await db.insert(userRoles).values({ userId: member.userId, role: 'admin' });

  await expect(request.sharedList({})).rejects.toMatchObject(inaccessible);
  await expect(request.shared({ questionId })).rejects.toMatchObject(
    inaccessible,
  );
  await expect(request.markReviewed({ questionId })).rejects.toMatchObject(
    inaccessible,
  );
  expect((await review.shared({ questionId })).reviewed).toBe(false);
});

test('unanswered questions, failures and exhausted quotas cannot be shared', async () => {
  const { db, asker, questionId, answer, question } = await fixture();
  const own = callerFor(db, asker).qa;
  await expect(own.share({ questionId })).rejects.toMatchObject({
    cause: { code: 'INVALID_STATE' },
  });
  for (const kind of ['failed', 'quota_exhausted'] as const) {
    const id = randomUUID();
    await db.insert(qaQuestions).values({ ...question, id });
    await testAgentDb()
      .insert(qaAnswers)
      .values({ ...answer, questionId: id, kind });
    await expect(own.share({ questionId: id })).rejects.toMatchObject({
      cause: { code: 'INVALID_STATE' },
    });
    expect(
      await db.select().from(qaShares).where(eq(qaShares.questionId, id)),
    ).toHaveLength(0);
  }
});

test('feedback pages keep submission order and break timestamp ties by question ID', async () => {
  const { db, review, answer, question, asker } = await fixture();
  const ids = Array.from({ length: 51 }, () => randomUUID())
    .sort()
    .reverse();
  const latest = ids.pop();
  expect.assert(latest);
  ids.unshift(latest);
  await db.insert(qaQuestions).values(ids.map((id) => ({ ...question, id })));
  await testAgentDb()
    .insert(qaAnswers)
    .values(ids.map((questionId) => ({ ...answer, questionId })));
  await db.insert(qaShares).values(
    ids.map((questionId) => ({
      questionId,
      sharedAt: new Date(questionId === latest ? '2099-10-02' : '2099-10-01'),
    })),
  );
  const page = await review.sharedList({});
  expect(page.items.map((i) => i.questionId)).toEqual(ids.slice(0, 50));
  expect.assert(page.nextCursor);
  const lastItem = page.items.at(-1);
  expect.assert(lastItem);
  await callerFor(db, asker).qa.unshare({
    questionId: lastItem.questionId,
  });
  const next = await review.sharedList({ cursor: page.nextCursor });
  expect(next.items[0]?.questionId).toBe(ids[50]);
});
