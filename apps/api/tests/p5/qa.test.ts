import { readdir, rm } from 'node:fs/promises';
import { eq, sql } from 'drizzle-orm';
import { afterEach, expect, test } from 'vitest';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import {
  appSettings,
  auditEvents,
  commandReceipts,
  notifications,
} from '../../src/core/schema.js';
import { purgeExpiredQa } from '../../src/modules/qa/retention.js';
import {
  qaAnswers,
  qaConversations,
  qaQuestions,
  qaShares,
  qaSteps,
} from '../../src/modules/qa/schema.js';
import { scopeMembers } from '../../src/modules/scopes/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import {
  actions,
  freshKey,
  listenModel,
  pollOptions,
  prepare,
  setting,
  startWorker,
  state,
  writeEvidence,
} from './harness.js';

const workers: Awaited<ReturnType<typeof startWorker>>[] = [];
let modelServer: Awaited<ReturnType<typeof listenModel>> | undefined;
async function setup(qaPi = true) {
  await prepare('qa');
  const model = await listenModel();
  modelServer = model;
  async function start(pi = qaPi) {
    const worker = await startWorker(model.url, { qaPi: pi });
    workers.push(worker);
    return worker;
  }
  return { model, start };
}
afterEach(async (ctx) => {
  for (const worker of workers.splice(0)) {
    await worker.kill();
    if (ctx.task.result?.state === 'fail' && worker.logs())
      console.error(worker.logs());
    await rm(worker.home, { recursive: true, force: true });
  }
  await modelServer?.close();
  modelServer = undefined;
});

const member = () => makeUser(testDb(), { mustChangePassword: false });
const answer = (text: string, citations: string[] = []) =>
  JSON.stringify({
    kind: 'answer',
    segments: [{ text, citations }],
    unknowns: [],
  });
const calendar = { action: 'listRange', from: '2026-11-01', to: '2026-11-01' };
async function jobOf(questionId: string) {
  const [row] = await testDb()
    .select({ id: qaQuestions.jobId })
    .from(qaQuestions)
    .where(eq(qaQuestions.id, questionId));
  if (!row?.id) throw new Error('QA question has no job');
  return row.id;
}
async function terminal(
  jobId: string,
  job: string,
  run: string,
  reason: string | null,
  timeout = pollOptions.timeout,
) {
  await expect
    .poll(() => state(jobId), { ...pollOptions, timeout })
    .toMatchObject({ job, run, reason, finishedAt: expect.any(Date) });
  const row = await state(jobId);
  if (!row.runId) throw new Error('QA run missing');
  expect(await actions(jobId)).toEqual(['agent.enqueue', 'agent.job.claim']);
  expect(await actions(row.runId)).toEqual([
    'agent.run.finish',
    'agent.run.start',
  ]);
  return { jobId, ...row, runId: row.runId };
}
async function failedAnswer(questionId: string) {
  expect(
    await testDb()
      .select()
      .from(qaAnswers)
      .where(eq(qaAnswers.questionId, questionId)),
  ).toMatchObject([{ kind: 'failed', segments: [], unknowns: [] }]);
}

test('a real PI Worker handles a database tool exception and a silent SSE timeout without retry or answer body', async () => {
  const { model, start } = await setup();
  const ask1 = callerFor(testDb(), await member()).qa;
  const ask2 = callerFor(testDb(), await member()).qa;
  const stalled = await ask1.ask({ text: '虚构P5超时正文' });
  await start();
  const silent = await model.next(0);
  expect(silent.body.stream).toBe(true);
  silent.hold();
  const failing = await ask2.ask({ text: '虚构P5工具故障正文' });
  const call = await model.next(1);
  expect(call.body.stream).toBe(true);
  try {
    // 权限只在这一个一次性库里改变；让已注册工具从真实查询抛错，而不是发送未知工具。
    await ownerDb().execute(sql`revoke select on work_items from teamhub_app`);
    await expect(
      testDb().execute(sql`select id from work_items limit 1`),
    ).rejects.toThrow(/permission denied/);
    call.tool('search', { keyword: '虚构P5工具异常参数' });
    const result = await terminal(
      await jobOf(failing.questionId),
      'failed',
      'failed',
      'tool_failed',
    );
    expect(result).toMatchObject({ inputTokens: 11, outputTokens: 3 });
    const steps = await testDb()
      .select({ tool: qaSteps.tool, resultCount: qaSteps.resultCount })
      .from(qaSteps)
      .where(eq(qaSteps.runId, result.runId));
    expect(steps).toEqual([{ tool: 'search', resultCount: 0 }]);
    await failedAnswer(failing.questionId);
    await writeEvidence('qa-tool-error', {
      requestsForQuestion: 1,
      result,
      steps,
      successfulAnswers: 0,
    });
  } finally {
    await ownerDb().execute(sql`grant select on work_items to teamhub_app`);
  }
  const timedOut = await terminal(
    await jobOf(stalled.questionId),
    'failed',
    'failed',
    'model_timeout',
    67_000,
  );
  await expect.poll(silent.disconnected, pollOptions).toBe(true);
  await failedAnswer(stalled.questionId);
  expect(timedOut).toMatchObject({ inputTokens: 0, outputTokens: 0 });
  expect(model.requests).toHaveLength(2);
  expect(model.errors).toEqual([]);
  expect(workers[0]?.logs()).not.toMatch(/permission denied|虚构P5/);
  await writeEvidence('qa-timeout', {
    requestsForQuestion: 1,
    result: timedOut,
    disconnected: silent.disconnected(),
    successfulAnswers: 0,
  });
}, 100_000);

test.each(['feature', 'project', 'legacy-retry'] as const)(
  'a running QA Worker stops new requests after %s is closed',
  async (change) => {
    const { model, start } = await setup(change !== 'legacy-retry');
    const actor = await member();
    const project = await makeProject(testDb(), { rootOwnerId: actor.userId });
    const qa = callerFor(testDb(), actor).qa;
    const asked = await qa.ask({
      text: '虚构P5在途外发关闭',
      hintScopeId: project.id,
    });
    const jobId = await jobOf(asked.questionId);
    await start();
    const pending = await model.next(0);
    expect(await state(jobId)).toMatchObject({
      job: 'running',
      finishedAt: null,
    });
    if (change === 'project') {
      const projectApi = callerFor(testDb(), actor, freshKey());
      await projectApi.scope.setExternalAi({
        scopeId: project.id,
        allowed: false,
      });
      expect(await actions(project.id)).toContain('scope.setExternalAi');
    } else if (change === 'legacy-retry')
      await setting('ai_test_database', 'false');
    else {
      const admin = await makeUser(testDb(), {
        roles: ['admin'],
        mustChangePassword: false,
        totpSecret: 'TESTONLY',
      });
      const [feature] = await testDb()
        .select()
        .from(appSettings)
        .where(eq(appSettings.key, 'ai_feature_qa'));
      if (!feature) throw new Error('fixture feature setting missing');
      await callerFor(testDb(), admin, freshKey()).admin.aiSettings.set({
        key: feature.key,
        value: 'false',
        version: feature.version,
      });
      expect(await actions(feature.id)).toContain('admin.aiSettings.set');
    }
    if (change === 'legacy-retry') pending.rejectJsonFormat();
    else pending.tool('calendar', calendar);
    const result = await terminal(
      jobId,
      'done',
      'skipped',
      change === 'project'
        ? 'source_access_changed'
        : change === 'legacy-retry'
          ? 'real_data_locked'
          : 'ai_disabled',
    );
    await failedAnswer(asked.questionId);
    expect(model.requests).toHaveLength(1);
    await writeEvidence(`qa-egress-${change}`, {
      requests: model.requests.length,
      result,
      successfulAnswers: 0,
    });
  },
);

test.each([true, false])(
  'QA history is hidden on re-read and an in-flight follow-up cannot resend it after membership removal (PI=%s)',
  async (pi) => {
    const { model, start } = await setup(pi);
    const db = testDb();
    const actor = await member();
    const owner = await member();
    const project = await makeProject(db, { rootOwnerId: owner.userId });
    await db
      .insert(scopeMembers)
      .values({ userId: actor.userId, scopeId: project.id });
    const item = await makeWorkItem(db, {
      scopeId: project.id,
      ownerId: owner.userId,
      title: '虚构P5撤权来源',
    });
    const privateAnswer = '虚构P5撤权历史回答';
    const qa = callerFor(db, actor).qa;
    const asked = await qa.ask({ text: '虚构P5撤权历史首问' });
    await start();
    (await model.next(0)).tool('search', { keyword: item.title });
    const final = await model.next(1);
    const content = final.body.messages.find(
      ({ role }) => role === 'tool',
    )?.content;
    expect(typeof content).toBe('string');
    const [source] = JSON.parse(String(content)).rows;
    expect(source.title).toBe(item.title);
    final.reply(answer(privateAnswer, [source.id]));
    await terminal(await jobOf(asked.questionId), 'done', 'succeeded', null);
    const read = () => qa.conversation({ id: asked.conversationId });
    expect((await read()).questions[0]?.answer?.segments[0]).toMatchObject({
      text: privateAnswer,
    });
    const follow = await qa.ask({
      text: '虚构P5撤权追问',
      conversationId: asked.conversationId,
    });
    const held = await model.next(2);
    expect(JSON.stringify(held.body)).toContain(privateAnswer);
    await db.delete(scopeMembers).where(eq(scopeMembers.scopeId, project.id));
    const hidden = await read();
    expect(hidden.questions[0]?.answer?.segments).toEqual([{ hidden: true }]);
    expect(JSON.stringify(hidden)).not.toContain(privateAnswer);
    held.tool('calendar', calendar);
    const result = await terminal(
      await jobOf(follow.questionId),
      'done',
      'skipped',
      'source_access_changed',
    );
    await failedAnswer(follow.questionId);
    expect(model.requests).toHaveLength(3);
    await writeEvidence(`qa-revoke-${pi ? 'pi' : 'legacy'}`, {
      requests: model.requests.length,
      followUpRequests: 1,
      result,
      historyHiddenOnRead: true,
    });
  },
);

test.each(['next-turn', 'late-final'] as const)(
  'retention removes completed PI question, answer and shared note without resurrecting it (%s)',
  async (afterPurge) => {
    const { model, start } = await setup();
    const actor = await member();
    const db = testDb();
    const qa = callerFor(db, actor).qa;
    const markers = [
      '虚构P5留存首问',
      '虚构P5留存答案',
      '虚构P5留存反馈',
      '虚构P5供应商字段',
    ];
    const [question, body, note, upstreamModel] = markers as [
      string,
      string,
      string,
      string,
    ];
    const asked = await qa.ask({ text: question });
    const worker = await start();
    (await model.next(0)).reply(answer(body), upstreamModel);
    const first = await terminal(
      await jobOf(asked.questionId),
      'done',
      'succeeded',
      null,
    );
    await callerFor(db, actor, freshKey()).qa.share({
      questionId: asked.questionId,
      note,
    });
    expect(
      await db
        .select()
        .from(qaShares)
        .where(eq(qaShares.questionId, asked.questionId)),
    ).toMatchObject([{ note }]);
    const follow = await qa.ask({
      text: '虚构P5保留中的追问',
      conversationId: asked.conversationId,
    });
    const held = await model.next(1);
    for (const text of [question, body])
      expect(JSON.stringify(held.body)).toContain(text);
    await ownerDb()
      .update(qaQuestions)
      .set({ askedAt: new Date(Date.now() - 31 * 86400_000) })
      .where(eq(qaQuestions.id, asked.questionId));
    const purged = await purgeExpiredQa(db, new Date());
    expect(purged).toEqual({ questions: 1, conversations: 0 });
    if (afterPurge === 'next-turn') held.tool('calendar', calendar);
    else held.reply(answer(body));
    const followState = await terminal(
      await jobOf(follow.questionId),
      'done',
      'skipped',
      'source_access_changed',
    );
    expect(model.requests).toHaveLength(2);
    expect(
      await db
        .select()
        .from(qaQuestions)
        .where(eq(qaQuestions.id, asked.questionId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(qaAnswers)
        .where(eq(qaAnswers.questionId, asked.questionId)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(qaShares)
        .where(eq(qaShares.questionId, asked.questionId)),
    ).toEqual([]);
    const history = await qa.conversation({ id: asked.conversationId });
    expect(history.title).toBe('虚构P5保留中的追问');
    expect(history.questions.map(({ id }) => id)).toEqual([follow.questionId]);
    expect(await worker.kill()).toEqual({ code: null, signal: 'SIGKILL' });
    const rebuilt = await start();
    const next = await qa.ask({
      text: '虚构P5清除后的新追问',
      conversationId: asked.conversationId,
    });
    const wire = await model.next(2);
    wire.reply(answer('虚构P5清除后答复'));
    await terminal(await jobOf(next.questionId), 'done', 'succeeded', null);
    await rebuilt.kill();
    const files = (
      await Promise.all(
        [worker, rebuilt].map(({ home }) => readdir(home, { recursive: true })),
      )
    ).flat();
    const retained = await Promise.all([
      ownerDb().select().from(agentRuns),
      ownerDb().select().from(agentJobs),
      ownerDb().select().from(auditEvents),
      ownerDb().select().from(qaSteps),
      ownerDb().select().from(commandReceipts),
      ownerDb().select().from(notifications),
      ownerDb().select().from(qaConversations),
    ]);
    expect(retained[0].find(({ id }) => id === first.runId)?.model).toBe(
      'p5-fictional',
    );
    for (const text of markers) {
      expect(
        JSON.stringify({ retained, history, body: wire.body }),
      ).not.toContain(text);
      expect(worker.logs() + rebuilt.logs()).not.toContain(text);
    }
    expect(files).toEqual([]);
    expect(
      model.requests.every(
        ({ body }) =>
          body.stream &&
          body.store !== true &&
          !Object.keys(body).some((key) => /session|cache/i.test(key)),
      ),
    ).toBe(true);
    expect(model.errors).toEqual([]);
    await failedAnswer(follow.questionId);
    await writeEvidence(`qa-retention-${afterPurge}`, {
      first,
      followState,
      purged,
      requests: model.requests.length,
      workerPids: [worker.pid, rebuilt.pid],
      bufferedResends: 0,
      markersInNextRequestOrRetainedRowsOrLogs: 0,
      files,
    });
  },
  60_000,
);

test('retention can purge queued and in-flight questions without orphaning a running job or saving the late answer', async () => {
  const { model, start } = await setup();
  const db = testDb();
  const first = await callerFor(db, await member()).qa.ask({
    text: '虚构P5已过期排队问题',
  });
  const queued = await jobOf(first.questionId);
  const age = (id: string) =>
    ownerDb()
      .update(qaQuestions)
      .set({ askedAt: new Date(Date.now() - 31 * 86400_000) })
      .where(eq(qaQuestions.id, id));
  await age(first.questionId);
  expect(await purgeExpiredQa(db, new Date())).toEqual({
    questions: 1,
    conversations: 1,
  });
  const second = await callerFor(db, await member()).qa.ask({
    text: '虚构P5已过期在途问题',
  });
  const running = await jobOf(second.questionId);
  await start();
  const pending = await model.next(0);
  expect(await state(running)).toMatchObject({
    job: 'running',
    finishedAt: null,
  });
  const queuedResult = await terminal(
    queued,
    'failed',
    'failed',
    'question_expired',
  );
  await age(second.questionId);
  expect(await purgeExpiredQa(db, new Date())).toEqual({
    questions: 1,
    conversations: 1,
  });
  pending.reply(answer('虚构P5过期后迟到的回答'));
  const runningResult = await terminal(
    running,
    'failed',
    'failed',
    'question_expired',
  );
  for (const id of [first.questionId, second.questionId]) {
    expect(
      await db.select().from(qaAnswers).where(eq(qaAnswers.questionId, id)),
    ).toEqual([]);
  }
  expect(model.requests).toHaveLength(1);
  expect(workers[0]?.logs()).not.toContain('问答任务状态保存失败');
  await writeEvidence('qa-retention-active', {
    queuedResult,
    runningResult,
    requests: model.requests.length,
    answerWrites: 0,
  });
});
