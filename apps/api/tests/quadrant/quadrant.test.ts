import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { runAgentTask } from '../../src/core/agent/run.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import type { Actor } from '../../src/core/authz.js';
import { buildServer } from '../../src/core/http.js';
import {
  appSettings,
  auditEvents,
  notifications,
} from '../../src/core/schema.js';
import { sessions } from '../../src/modules/auth/schema.js';
import { SESSION_COOKIE, tokenHash } from '../../src/modules/auth/service.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { userUnavailability } from '../../src/modules/org/schema.js';
import { nextDayDef } from '../../src/modules/quadrant/nextDay.js';
import { quadrantSuggestions } from '../../src/modules/quadrant/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

const date = '2026-11-01';
let member: Actor;
let other: Actor;
let scopeId: string;
let taskId: string;
const api = (actor = member, key = randomUUID()) =>
  callerFor(testDb(), actor, key);
const board = () => api().quadrant.my({ date });
const suggestion = (workItemId = 'r1', prep = false) => ({
  workItemId,
  quadrant: 'urgent',
  reason: '虚构建议理由',
  order: 1,
  prep,
});

async function generate(
  llm = new FakeLlm(() => JSON.stringify({ items: [suggestion()] })),
) {
  const { jobId } = await api().quadrant.regenerate({ forDate: date });
  await processAgentQueue(testDb(), testAgentDb(), llm, new Date());
  const [job] = await testDb()
    .select()
    .from(agentJobs)
    .where(eq(agentJobs.id, jobId));
  expect(job?.status).toBe('done');
  return job?.runId as string;
}

beforeEach(async () => {
  await ownerDb().execute(sql`truncate users, agent_runs cascade`);
  const db = testDb();
  member = await makeUser(db, { mustChangePassword: false });
  other = await makeUser(db, { mustChangePassword: false });
  scopeId = (await makeProject(db, { rootOwnerId: member.userId })).id;
  taskId = (
    await makeWorkItem(db, {
      scopeId,
      ownerId: member.userId,
      plannedDue: '2026-11-03',
    })
  ).id;
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_next_day']));
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
});

afterEach(() => vi.unstubAllEnvs());

test('a malformed order discards only that suggestion and a valid alias saves the real task', async () => {
  const runId = await generate(
    new FakeLlm((messages) => {
      const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
      const good = suggestion(data.tasks[0].workItemId);
      return JSON.stringify({ items: [{ ...good, order: '1' }, good] });
    }),
  );
  const [run] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, runId));
  expect(run).toMatchObject({
    status: 'partial',
    reason: 'invalid_schema (invalid_items=1)',
  });
  expect((await board()).cells).toMatchObject([
    { workItemId: taskId, source: 'ai', order: 1 },
  ]);
});

test('a failed next-day dry run preserves ready advice for the same member and date', async () => {
  await generate();
  const before = await board();
  expect(before.state).toBe('ready');
  const params = { userId: member.userId, forDate: date };
  const dry = await runAgentTask(
    testDb(),
    testAgentDb(),
    new FakeLlm(() => 'not json'),
    nextDayDef(member.userId, date),
    { initiatorId: member.userId, params, dryRun: true },
  );
  expect(dry.status).toBe('failed');
  expect(await board()).toEqual(before);
});

test('AT-06: a task blocked by an unmet upstream gets no order and shows what it waits on', async () => {
  const upstream = await makeWorkItem(testDb(), {
    scopeId,
    ownerId: other.userId,
    title: '虚构前置任务',
  });
  await api().dependency.create({
    upstreamId: upstream.id,
    downstreamId: taskId,
  });
  await generate();
  expect((await board()).cells).toMatchObject([
    {
      workItemId: taskId,
      order: null,
      prep: false,
      waitingOn: [{ id: upstream.id, title: '虚构前置任务' }],
    },
  ]);
  await generate(
    new FakeLlm(() => JSON.stringify({ items: [suggestion('r1', true)] })),
  );
  expect((await board()).cells).toMatchObject([
    { workItemId: taskId, order: 1, prep: true },
  ]);
});

test('excluded upstream and downstream links stay out of model counts but still block saved recommendations', async () => {
  const db = testDb();
  const restricted = await makeProject(db, {
    rootOwnerId: member.userId,
    externalAiAllowed: false,
  });
  const upstream = await makeWorkItem(db, {
    scopeId: restricted.id,
    ownerId: other.userId,
    title: '虚构禁止外发的前置',
  });
  const downstream = await makeWorkItem(db, {
    scopeId: restricted.id,
    ownerId: other.userId,
    title: '虚构禁止外发的后续',
  });
  const publicDownstream = await makeWorkItem(db, {
    scopeId,
    ownerId: other.userId,
  });
  await api().dependency.create({
    upstreamId: upstream.id,
    downstreamId: taskId,
  });
  for (const item of [downstream, publicDownstream]) {
    await api().dependency.create({
      upstreamId: taskId,
      downstreamId: item.id,
    });
  }
  const llm = new FakeLlm(() => JSON.stringify({ items: [suggestion()] }));
  const runId = await generate(llm);
  const text =
    llm.calls[0]?.[1]?.content.split('\n').slice(1).join('\n') ?? '{}';
  expect(JSON.parse(text)).toMatchObject({
    tasks: [
      {
        workItemId: 'r1',
        unmetUpstreamCount: 0,
        waitingDownstreamCount: 1,
        unmetUpstreamIds: [],
        waitingDownstreamIds: [],
      },
    ],
  });
  for (const item of [upstream, downstream]) {
    expect(text).not.toContain(item.id);
    expect(text).not.toContain(item.title);
  }
  const [saved] = await db
    .select()
    .from(quadrantSuggestions)
    .where(eq(quadrantSuggestions.runId, runId));
  expect(saved?.items).toMatchObject([{ workItemId: taskId, order: null }]);
  expect(await board()).toMatchObject({
    excludedScopeCount: 1,
    cells: [
      { workItemId: taskId, order: null, waitingOn: [{ id: upstream.id }] },
    ],
  });
});

test('items not assigned to the member are dropped from AI output', async () => {
  const foreign = await makeWorkItem(testDb(), {
    scopeId,
    ownerId: other.userId,
    title: '其他人的虚构任务',
  });
  const restricted = await makeProject(testDb(), {
    rootOwnerId: member.userId,
    externalAiAllowed: false,
  });
  const excluded = await makeWorkItem(testDb(), {
    scopeId: restricted.id,
    ownerId: member.userId,
    title: '禁止外发的虚构任务',
  });
  const unreadableScope = await makeProject(testDb(), {
    rootOwnerId: other.userId,
  });
  const unreadable = await makeWorkItem(testDb(), {
    scopeId: unreadableScope.id,
    ownerId: other.userId,
    title: '无权读取的虚构任务',
  });
  const llm = new FakeLlm(() =>
    JSON.stringify({
      items: [
        suggestion(),
        suggestion(foreign.id),
        suggestion(excluded.id),
        suggestion(unreadable.id),
      ],
    }),
  );
  const runId = await generate(llm);
  expect((await board()).excludedScopeCount).toBe(1);
  const sent = JSON.stringify(llm.calls);
  expect(sent).not.toContain(taskId);
  expect(sent).toContain('r1');
  for (const item of [foreign, excluded, unreadable]) {
    expect(sent).not.toContain(item.id);
    expect(sent).not.toContain(item.title);
  }
  expect((await board()).cells).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ workItemId: taskId, source: 'ai', order: 1 }),
      expect.objectContaining({
        workItemId: excluded.id,
        source: 'none',
        order: null,
      }),
    ]),
  );
  expect((await board()).cells.map((item) => item.workItemId).sort()).toEqual(
    [taskId, excluded.id].sort(),
  );
  const [run] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, runId));
  expect(run?.droppedCitations.sort()).toEqual(
    [foreign.id, excluded.id, unreadable.id].sort(),
  );
});

test('AT-29: a member placement survives every later AI run', async () => {
  await api().quadrant.place({
    workItemId: taskId,
    quadrant: 'important',
    expectedVersion: 0,
  });
  await generate();
  await generate();
  expect((await board()).cells).toMatchObject([
    {
      workItemId: taskId,
      quadrant: 'important',
      source: 'member',
    },
  ]);
  const [privilege] = (
    await testAgentDb().execute<{ can_write: boolean }>(sql`
    select has_table_privilege(current_user, 'quadrant_placements', 'INSERT,UPDATE,DELETE') as can_write
  `)
  ).rows;
  expect(privilege?.can_write).toBe(false);
});

test('a due date change after placement shows the 建议调整 hint, without moving the task', async () => {
  await api().quadrant.place({
    workItemId: taskId,
    quadrant: 'neither',
    expectedVersion: 0,
  });
  await testDb()
    .update(workItems)
    .set({ plannedDue: null })
    .where(eq(workItems.id, taskId));
  expect((await board()).cells).toMatchObject([
    {
      quadrant: 'neither',
      source: 'member',
      due: null,
      hint: '建议调整',
    },
  ]);
});

test('no suggestion for members on leave or on rest days', async () => {
  await testDb().insert(userUnavailability).values({
    userId: other.userId,
    kind: 'leave',
    startDate: '2026-10-31',
    endDate: date,
  });
  await makeUser(testDb(), { status: 'departed' });
  const job = jobDefinitions.find((item) => item.name === 'ai_next_day');
  expect(job).toBeDefined();
  if (!job) throw new Error('缺少下一工作日定时任务');
  const rest = new Date('2026-11-06T08:00:00+08:00');
  const workday = new Date(`${date}T08:00:00+08:00`);
  expect(
    await job.dueRunKey(testDb(), new Date(`${date}T07:59:00+08:00`)),
  ).toBeNull();
  expect(await job.dueRunKey(testDb(), rest)).toBeNull();
  await job.run(testDb(), rest);
  expect(await testDb().select().from(agentJobs)).toEqual([]);
  expect(await job.dueRunKey(testDb(), workday)).toBe(date);
  await job.run(testDb(), workday);
  await job.run(testDb(), workday);
  expect(await testDb().select().from(agentJobs)).toMatchObject([
    {
      kind: 'ai_next_day',
      status: 'queued',
      initiatorId: null,
      params: { userId: member.userId, forDate: date },
    },
  ]);
  await expect(
    api(other).quadrant.regenerate({ forDate: date }),
  ).rejects.toMatchObject({
    cause: { code: 'INVALID_STATE' },
  });
});

test('today plan from the previous workday sits beside the board', async () => {
  const prior = await api().record.create({
    workDate: '2026-10-29',
    doneText: '虚构工作',
    nextText: '虚构工作日计划',
  });
  await api().record.create({
    workDate: '2026-10-30',
    doneText: '虚构补写工作',
    nextText: '虚构休息日计划',
  });
  expect((await board()).todayPlan).toMatchObject([
    {
      id: prior.id,
      text: '虚构工作日计划',
    },
  ]);
});

test('the model reads a later page of next steps even when the first page is empty', async () => {
  const db = testDb();
  const restricted = await makeProject(db, {
    rootOwnerId: member.userId,
    externalAiAllowed: false,
  });
  const laterPlan = '虚构后页承诺';
  const restrictedPlan = '虚构后页禁止外发的计划';
  await db.insert(workRecords).values(
    Array.from({ length: 52 }, (_, index) => ({
      id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
      ownerId: member.userId,
      createdBy: member.userId,
      updatedBy: member.userId,
      workDate: '2026-10-29',
      doneText: '虚构前一工作日记录',
      nextText: index === 50 ? laterPlan : index === 51 ? restrictedPlan : '',
      scopeId: index === 51 ? restricted.id : null,
    })),
  );
  expect((await board()).todayPlan).toEqual([]);
  const llm = new FakeLlm(() => JSON.stringify({ items: [suggestion()] }));
  await generate(llm);
  const text =
    llm.calls[0]?.[1]?.content.split('\n').slice(1).join('\n') ?? '{}';
  expect(JSON.parse(text)).toMatchObject({ previousPlan: [laterPlan] });
  expect(text).not.toContain(restrictedPlan);
});

test('rejecting is recorded and creates no negative flag anywhere', async () => {
  const runId = await generate();
  const before = await board();
  await api().quadrant.respond({
    forDate: date,
    response: 'rejected',
    expectedRunId: runId,
  });
  const [saved] = await testDb()
    .select()
    .from(quadrantSuggestions)
    .where(eq(quadrantSuggestions.runId, runId));
  expect(saved).toMatchObject({
    response: 'rejected',
    respondedAt: expect.any(Date),
  });
  expect((await board()).cells).toEqual(before.cells);
  expect(await testDb().select().from(notifications)).toEqual([]);
  expect(
    (await testDb().execute(sql`select 1 from quadrant_placements`)).rows,
  ).toEqual([]);
  expect(
    await testDb()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, 'quadrant.respond')),
  ).toMatchObject([{ actorId: member.userId }]);
});

test('a second page cannot replace the response for the same suggestion', async () => {
  const runId = await generate();
  const firstPage = api();
  const accept = {
    forDate: date,
    response: 'accepted',
    expectedRunId: runId,
  } as const;
  expect(await firstPage.quadrant.respond(accept)).toMatchObject({
    response: 'accepted',
  });
  expect(await firstPage.quadrant.respond(accept)).toMatchObject({
    response: 'accepted',
  });
  await expect(
    api().quadrant.respond({ ...accept, response: 'rejected' }),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
    message: '内容已被其他人修改，请刷新后重试',
    cause: { code: 'STALE_VERSION' },
  });
  expect(await board()).toMatchObject({ response: 'accepted' });
  expect(
    await testDb()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, 'quadrant.respond')),
  ).toHaveLength(1);
});

test('responding to hidden and missing suggestions returns the same inaccessible error', async () => {
  const runId = await generate();
  const db = testDb();
  const prior = api();
  const accept = {
    forDate: date,
    response: 'accepted',
    expectedRunId: runId,
  } as const;
  await prior.quadrant.respond(accept);
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, scopeId));
  expect((await board()).runId).toBeNull();
  const inaccessible = {
    code: 'FORBIDDEN',
    message: '无权访问或对象不存在',
    cause: { code: 'INACCESSIBLE' },
  };
  await expect(
    api().quadrant.respond({ ...accept, response: 'rejected' }),
  ).rejects.toMatchObject(inaccessible);
  await expect(prior.quadrant.respond(accept)).rejects.toMatchObject(
    inaccessible,
  );
  await expect(api(other).quadrant.respond(accept)).rejects.toMatchObject(
    inaccessible,
  );
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, 'quadrant.respond')),
  ).toHaveLength(1);
});

test.each(['original', 'latest'] as const)(
  'feedback retries use the original run when the %s suggestion becomes hidden',
  async (hidden) => {
    const runId = await generate();
    const key = randomUUID();
    const request = {
      forDate: date,
      response: 'accepted',
      expectedRunId: runId,
    } as const;
    expect(await api(member, key).quadrant.respond(request)).toEqual({
      runId,
      response: 'accepted',
    });
    const db = testDb();
    await db
      .update(workItems)
      .set({ status: 'done' })
      .where(eq(workItems.id, taskId));
    const newScope = await makeProject(db, { rootOwnerId: member.userId });
    const newTask = await makeWorkItem(db, {
      scopeId: newScope.id,
      ownerId: member.userId,
    });
    const latestRunId = await generate();
    expect((await board()).cells).toContainEqual(
      expect.objectContaining({ workItemId: newTask.id, source: 'ai' }),
    );
    expect((await board()).runId).toBe(latestRunId);
    await db
      .update(scopes)
      .set({ externalAiAllowed: false })
      .where(eq(scopes.id, hidden === 'original' ? scopeId : newScope.id));
    expect((await board()).runId).toBe(
      hidden === 'original' ? latestRunId : null,
    );

    const token = randomUUID();
    await db.insert(sessions).values({
      userId: member.userId,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + 600_000),
    });
    const server = buildServer(db);
    try {
      const missingVersion = await server.inject({
        method: 'POST',
        url: '/trpc/quadrant.respond',
        headers: {
          cookie: `${SESSION_COOKIE}=${token}`,
          'x-teamhub-csrf': '1',
          'Idempotency-Key': key,
        },
        payload: { forDate: date, response: 'accepted' },
      });
      expect(missingVersion.statusCode).toBe(400);
      expect(missingVersion.json().error.data.appCode).toBe('VALIDATION');
    } finally {
      await server.close();
    }

    const retry = api(member, key).quadrant.respond(request);
    if (hidden === 'original') {
      await expect(retry).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: { code: 'INACCESSIBLE' },
      });
    } else {
      await expect(retry).resolves.toEqual({ runId, response: 'accepted' });
      await expect(api().quadrant.respond(request)).rejects.toMatchObject({
        code: 'CONFLICT',
        cause: { code: 'STALE_VERSION' },
      });
    }
    const [latest] = await db
      .select()
      .from(quadrantSuggestions)
      .where(eq(quadrantSuggestions.runId, latestRunId));
    expect(latest?.response).toBeNull();
    expect(
      await db
        .select()
        .from(auditEvents)
        .where(eq(auditEvents.action, 'quadrant.respond')),
    ).toHaveLength(1);
  },
);

test('a replay rechecks visibility after acquiring its idempotency lock', async () => {
  const runId = await generate();
  const key = randomUUID();
  const request = {
    forDate: date,
    response: 'accepted',
    expectedRunId: runId,
  } as const;
  const respond = () => api(member, key).quadrant.respond(request);
  await respond();
  let pending: ReturnType<typeof respond> | undefined;
  await ownerDb().transaction(async (tx) => {
    const lockName = `quadrant.respond:${member.userId}${key}`;
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${lockName}))`);
    const [holder] = (
      await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`)
    ).rows;
    pending = respond();
    void pending.catch(() => undefined);
    await expect
      .poll(async () => {
        const waiting = await testDb().execute(sql`
        select 1 from pg_locks waiter join pg_locks holder
          on waiter.locktype = holder.locktype and waiter.database = holder.database
          and waiter.classid = holder.classid and waiter.objid = holder.objid
        where holder.pid = ${holder?.pid} and holder.granted
          and not waiter.granted and waiter.locktype = 'advisory'
      `);
        return waiting.rows.length;
      })
      .toBeGreaterThan(0);
    await tx
      .update(scopes)
      .set({ externalAiAllowed: false })
      .where(eq(scopes.id, scopeId));
  });
  if (!pending) throw new Error('未启动反馈重试');
  await expect(pending).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
});

test('with AI off the board still works for manual placement', async () => {
  await testDb()
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_enabled'));
  const session = api();
  const input = {
    workItemId: taskId,
    quadrant: 'important' as const,
    expectedVersion: 0,
  };
  const placed = await session.quadrant.place(input);
  expect(await session.quadrant.place(input)).toEqual(placed);
  expect(await board()).toMatchObject({
    state: 'paused',
    cells: [{ quadrant: 'important', source: 'member' }],
  });
  expect(
    await testDb()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.action, 'quadrant.place')),
  ).toHaveLength(1);
});

test('only the member places their own tasks', async () => {
  const admin = await makeUser(testDb(), {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  for (const actor of [other, admin])
    await expect(
      api(actor).quadrant.place({
        workItemId: taskId,
        quadrant: 'important',
        expectedVersion: 0,
      }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: { code: 'INACCESSIBLE' },
    });
});

test('a placement from a stale board cannot overwrite a newer placement', async () => {
  const input = {
    workItemId: taskId,
    quadrant: 'important' as const,
    expectedVersion: 0,
  };
  expect(await api().quadrant.place(input)).toMatchObject({ version: 1 });
  await expect(
    // @ts-expect-error A direct client can omit the required version on the wire.
    api().quadrant.place({ workItemId: taskId, quadrant: 'urgent' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await expect(
    api().quadrant.place({ ...input, quadrant: 'neither' }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  expect((await board()).cells).toMatchObject([
    { quadrant: 'important', source: 'member' },
  ]);
  expect(
    await api().quadrant.place({ ...input, expectedVersion: 1 }),
  ).toMatchObject({ version: 2 });
});

test('existing advice is hidden if a contextual source later becomes excluded', async () => {
  const db = testDb();
  const secondScope = await makeProject(db, { rootOwnerId: member.userId });
  const [risk] = await db
    .insert(riskItems)
    .values({
      title: '虚构跨项目风险',
      kind: 'risk',
      level: 'L2',
      handlerId: member.userId,
    })
    .returning();
  if (!risk) throw new Error('未创建测试风险');
  await db.insert(riskItemLinks).values([
    { riskItemId: risk.id, workItemId: taskId },
    { riskItemId: risk.id, scopeId: secondScope.id },
  ]);
  await api().quadrant.place({
    workItemId: taskId,
    quadrant: 'important',
    expectedVersion: 0,
  });
  await generate(
    new FakeLlm((messages) => {
      expect(JSON.stringify(messages)).toContain(risk.title);
      return JSON.stringify({
        items: [{ ...suggestion(), reason: risk.title }],
      });
    }),
  );
  expect((await board()).cells).toMatchObject([{ reason: risk.title }]);
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, secondScope.id));
  expect((await board()).cells).toMatchObject([
    {
      quadrant: 'important',
      source: 'member',
      reason: null,
      order: null,
    },
  ]);
});
