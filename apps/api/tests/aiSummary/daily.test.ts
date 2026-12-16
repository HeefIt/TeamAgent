import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { runAgentTask } from '../../src/core/agent/run.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import {
  appSettings,
  auditEvents,
  calendarExceptions,
  jobRuns,
} from '../../src/core/schema.js';
import { dailySummaryDef } from '../../src/modules/aiSummary/daily.js';
import {
  type Audience,
  agentSummaries,
} from '../../src/modules/aiSummary/schema.js';
import { isStale } from '../../src/modules/aiSummary/stale.js';
import { weeklySummaryDef } from '../../src/modules/aiSummary/weekly.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { rerun } from '../../src/modules/jobs/runner.js';
import { groups, users } from '../../src/modules/org/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopeMembers,
  scopes,
} from '../../src/modules/scopes/schema.js';
import * as structuredSummary from '../../src/modules/summary/service.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeWorkItem } from '../helpers/factory.js';
import { FakeLlm, fixtureAliases } from '../helpers/fakeLlm.js';
import { fixture } from '../records/fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
const date = '2026-11-01';
const okDaily = JSON.stringify({
  highlights: [],
  progress: [],
  blocked: [],
  stillOpen: [],
  decisionsNeeded: [],
});
const team: Audience = { type: 'team' };
const scope = (): Audience => ({ type: 'scope', id: f.scope.id });
const params = (audience: Audience = scope()) => ({
  kind: 'daily' as const,
  audience,
  date,
});
const ctx = (audience: Audience = scope()) => ({
  initiatorId: null,
  params: params(audience),
});
const view = (audience: Audience = scope(), version?: number) =>
  f.api(f.manager).aiSummary.get({ ...params(audience), version });
const run = (llm = new FakeLlm(() => okDaily), audience = scope()) =>
  runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    dailySummaryDef(audience, date),
    ctx(audience),
  );
const forbidden = (result: Promise<unknown>) =>
  expect(result).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });

test('only issued aliases survive alongside malformed entries and guessed source UUIDs', async () => {
  const row = await record();
  const llm = new FakeLlm((messages) => {
    const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
    return JSON.stringify({
      ...JSON.parse(okDaily),
      progress: [
        {
          text: '无效分组',
          title: '分组',
          scopeId: '',
          citations: [data.records[0].id],
        },
      ],
      highlights: [
        {
          why: '虚构原因',
          text: '有效',
          citations: [data.records[0].id, row.id, 'r999', '损坏'],
        },
        { text: '', citations: ['坏条目里的外来引用'] },
      ],
    });
  });
  const result = await run(llm);
  expect(result.status).toBe('partial');
  expect(JSON.stringify(llm.calls)).not.toContain(row.id);
  expect((await view()).content.highlights).toEqual([
    { why: '虚构原因', text: '有效', citations: [row.id] },
  ]);
  const [stored] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, result.runId));
  expect(stored?.droppedCitations).toEqual([row.id]);
  expect(stored?.reason).toContain('non_uuid=3');
  expect(stored?.reason).toContain('invalid_items=2');
});

test.each([
  ['missing section', { highlights: [] }, 'invalid_schema'],
  [
    'entirely malformed list',
    { ...JSON.parse(okDaily), highlights: [{}] },
    'invalid_schema (invalid_items=1)',
  ],
  [
    'non-list section',
    { ...JSON.parse(okDaily), blocked: {} },
    'invalid_schema',
  ],
] as const)(
  '%s fails without saving a summary',
  async (_case, response, storedReason) => {
    expect(
      await run(new FakeLlm(() => JSON.stringify(response))),
    ).toMatchObject({ status: 'failed', reason: 'invalid_schema' });
    expect(await testDb().select().from(agentSummaries)).toHaveLength(0);
    const [stored] = await testDb().select().from(agentRuns);
    expect(stored?.reason).toBe(storedReason);
  },
);

beforeEach(async () => {
  await ownerDb().execute(sql`truncate users, agent_runs cascade`);
  f = await fixture(testDb());
  await testDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(
      inArray(appSettings.key, ['ai_enabled', 'ai_feature_daily_summary']),
    );
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

async function record(patch: Partial<typeof workRecords.$inferInsert> = {}) {
  const [row] = await testDb()
    .insert(workRecords)
    .values({
      ownerId: f.owner.userId,
      createdBy: f.owner.userId,
      updatedBy: f.owner.userId,
      workDate: date,
      workItemId: f.task.id,
      doneText: '虚构完成内容',
      submittedAt: new Date('2026-11-01T18:00:00+08:00'),
      ...patch,
    })
    .returning();
  if (!row) throw new Error('未创建记录');
  return row;
}

test('summaries give a theme title when no scope name is visible instead of leaving it empty', async () => {
  await record({ doneText: '完成虚构测试台校验。' });
  const audience: Audience = { type: 'group', id: f.group.id };
  const dailyLlm = new FakeLlm(() => okDaily);
  const daily = await run(dailyLlm, audience);
  const weeklyLlm = new FakeLlm(() =>
    JSON.stringify({ ...JSON.parse(okDaily), nextWeek: [], planNotes: [] }),
  );
  const weekly = await runAgentTask(
    testDb(),
    testAgentDb(),
    weeklyLlm,
    weeklySummaryDef(audience, date),
    { initiatorId: null, params: { kind: 'weekly', audience, date } },
  );

  for (const [llm, runId, version] of [
    [dailyLlm, daily.runId, 'daily-v5'],
    [weeklyLlm, weekly.runId, 'weekly-v6'],
  ] as const) {
    const [stored] = await testDb()
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, runId));
    const instructions = llm.calls[0]?.[0]?.content;
    expect.soft(instructions, version).not.toContain('无名称时勿推断');
    expect
      .soft(instructions, version)
      .toContain('没有时 title 写这组的工作主题，不写也不推断项目名');
    expect.soft(instructions, version).toContain('title 不能为空');
    expect.soft(stored?.promptVersion, version).toBe(version);
  }
});

async function issue(
  created = '2026-10-22',
  patch: Partial<typeof riskItems.$inferInsert> = {},
) {
  const [row] = await testDb()
    .insert(riskItems)
    .values({
      title: '虚构旧问题',
      kind: 'issue',
      handlerId: f.owner.userId,
      createdAt: new Date(`${created}T00:00:00+08:00`),
      ...patch,
    })
    .returning();
  if (!row) throw new Error('未创建问题');
  await testDb()
    .insert(riskItemLinks)
    .values({ riskItemId: row.id, workItemId: f.task.id });
  return row;
}

test('a scope summary reads only records linked to that scope', async () => {
  const own = await record();
  const other = await record({
    workItemId: null,
    scopeId: f.unrelated.id,
    doneText: '其他项目正文',
  });
  const input = await dailySummaryDef(scope(), date).load(testDb(), ctx());
  expect(input.sourceIds).toEqual([own.id]);
  expect(JSON.stringify(input.data)).not.toContain(other.doneText);
  expect(JSON.stringify(input.data)).not.toMatch(
    /hours|submittedAt|createdBy|ownerId/,
  );
});

test('closing an older issue on a later day preserves historical text until source permission is lost', async () => {
  const risk = await issue();
  const historical = {
    text: '当时尚未标记解决',
    citations: [risk.id],
    openSince: '2026-10-22',
  };
  expect(
    (
      await run(
        new FakeLlm(() =>
          JSON.stringify({
            ...JSON.parse(okDaily),
            stillOpen: [{ ...historical, citations: ['r1'] }],
          }),
        ),
      )
    ).status,
  ).toBe('succeeded');
  await testDb()
    .update(riskItems)
    .set({
      status: 'closed',
      closeResult: '次日已解决',
      updatedAt: new Date(),
    })
    .where(eq(riskItems.id, risk.id));
  await testDb()
    .insert(auditEvents)
    .values({
      actorId: f.owner.userId,
      actorType: 'user',
      action: 'risk.close',
      objectType: 'risk_item',
      objectId: risk.id,
      before: { status: 'open' },
      after: { status: 'closed' },
      createdAt: new Date('2026-11-02T10:00:00+08:00'),
    });
  expect(
    (await dailySummaryDef(scope(), date).load(testDb(), ctx())).sourceIds,
  ).not.toContain(risk.id);
  for (const version of [undefined, 1]) {
    const result = await f.api(f.root).aiSummary.get({ ...params(), version });
    expect(result.content.stillOpen).toEqual([historical]);
    expect(result.citations).toEqual([
      { id: risk.id, href: `#/risks/${risk.id}` },
    ]);
    expect(result.stale).toBe(true);
  }
  // 真正撤销来源权限仍必须隐藏原文与链接。
  await testDb()
    .update(riskItemLinks)
    .set({ workItemId: null, scopeId: f.unrelated.id })
    .where(eq(riskItemLinks.riskItemId, risk.id));
  const denied = await f.api(f.root).aiSummary.get({ ...params(), version: 1 });
  expect(denied.content.stillOpen).toEqual([]);
  expect(denied.citations).toEqual([]);
});

test('an edit between reading the body and its max timestamp still marks the generated summary stale', async () => {
  const row = await record({
    doneText: '虚构更新前正文',
    updatedAt: new Date('2026-11-01T20:00:00+08:00'),
  });
  const original = structuredSummary.forScope;
  // 保留真实取数；在它返回正文后，用另一条数据库连接提交修改，
  // 然后才让 daily.load 继续查询 source_max_updated_at，不用 sleep 竞争时序。
  vi.spyOn(structuredSummary, 'forScope').mockImplementationOnce(
    async (...args) => {
      const result = await original(...args);
      await testDb()
        .update(workRecords)
        .set({
          doneText: '虚构并发更新后正文',
          updatedAt: new Date('2026-11-02T10:00:00+08:00'),
        })
        .where(eq(workRecords.id, row.id));
      return result;
    },
  );
  const llm = new FakeLlm(() =>
    JSON.stringify({
      ...JSON.parse(okDaily),
      highlights: [
        { why: '虚构原因', text: '依据更新前正文', citations: ['r1'] },
      ],
    }),
  );
  expect((await run(llm)).status).toBe('succeeded');
  expect(JSON.stringify(llm.calls)).toContain('虚构更新前正文');
  expect(JSON.stringify(llm.calls)).not.toContain('虚构并发更新后正文');
  expect((await view()).stale).toBe(true);
  const [saved] = await testDb().select().from(agentSummaries);
  expect(new Date(saved?.sourceMaxUpdatedAt ?? '').toISOString()).toBe(
    '2026-11-01T12:00:00.000Z',
  );
});

test('historical missing and late fields survive later submissions and are not replaced by live values', async () => {
  const late = await record({
    submittedAt: new Date('2026-11-02T09:00:00+08:00'),
  });
  expect((await run()).status).toBe('succeeded');
  await record({ ownerId: f.member.userId });
  const live = await f
    .api(f.root)
    .summary.forScope({ scopeId: f.scope.id, date });
  expect(live.missing.map((u) => u.userId)).not.toContain(f.member.userId);
  const historical = await f
    .api(f.root)
    .aiSummary.get({ ...params(), version: 1 });
  expect(historical.missing).toContainEqual({
    userId: f.member.userId,
    name: '虚构成员',
  });
  expect(historical.lateRecordIds).toEqual([late.id]);
  expect(historical.stale).toBe(true);
});

test('historical missing names are hidden when a person leaves the audience group', async () => {
  const audience: Audience = { type: 'group', id: f.group.id };
  expect((await run(undefined, audience)).status).toBe('succeeded');
  await record();
  expect(
    (await f.api(f.leader).aiSummary.get({ ...params(audience), version: 1 }))
      .missing,
  ).toEqual([{ userId: f.owner.userId, name: '虚构成员' }]);
  await testDb()
    .update(users)
    .set({ groupId: null })
    .where(eq(users.id, f.owner.userId));
  expect(
    (await f.api(f.leader).aiSummary.get({ ...params(audience), version: 1 }))
      .missing,
  ).toEqual([]);
});

test('records of a scope with external AI off never reach the model, even for the team summary', async () => {
  const secretRecordText = '绝不可外发的虚构正文';
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.unrelated.id));
  const risk = await issue(date, { title: secretRecordText });
  await testDb()
    .insert(riskItemLinks)
    .values({ riskItemId: risk.id, scopeId: f.unrelated.id });
  await record({
    workItemId: null,
    scopeId: f.unrelated.id,
    doneText: secretRecordText,
  });
  await record({ riskItemId: risk.id, doneText: secretRecordText });
  const llm = new FakeLlm((m) => {
    expect(JSON.stringify(m)).not.toContain(secretRecordText);
    expect(JSON.stringify(m)).not.toContain(f.unrelated.id);
    return okDaily;
  });
  expect((await run(llm, team)).status).toBe('succeeded');
  expect((await view(team)).excludedScopeCount).toBe(1);
  expect((await run(llm)).status).toBe('succeeded');
  const rootView = await f.api(f.root).aiSummary.get(params());
  expect(rootView.excludedScopeCount).toBe(1);
  expect(JSON.stringify(rootView)).not.toContain(f.unrelated.id);
  expect(JSON.stringify(rootView)).not.toContain(f.unrelated.name);
});

test('missing and late come from data, not from the model', async () => {
  const late = await record({
    submittedAt: new Date('2026-11-02T08:30:01+08:00'),
  });
  const onTime = await record({
    submittedAt: new Date('2026-11-02T08:30:00+08:00'),
  });
  const llm = new FakeLlm(() =>
    JSON.stringify({
      ...JSON.parse(okDaily),
      missing: [],
      lateRecordIds: [onTime.id],
    }),
  );
  expect((await run(llm)).status).toBe('succeeded');
  expect(await view()).toMatchObject({
    missing: expect.arrayContaining([
      { userId: f.member.userId, name: '虚构成员' },
    ]),
    lateRecordIds: [late.id],
  });
  expect((await view()).missing.map((u) => u.userId)).not.toContain(
    f.owner.userId,
  );
});

test('blocked keeps only items citing something from the day; items citing only older issues move to stillOpen', async () => {
  const old = await issue();
  const current = await issue(date);
  const row = await record();
  const alias = fixtureAliases([old.id, current.id, row.id]);
  const llm = new FakeLlm(() =>
    JSON.stringify({
      ...JSON.parse(okDaily),
      blocked: [
        { text: '旧问题尚未标记解决', citations: [alias(old.id)] },
        { text: '本期新问题', citations: [alias(current.id)] },
        { text: '本期有进展', citations: [alias(old.id), alias(row.id)] },
      ],
    }),
  );
  expect((await run(llm)).status).toBe('succeeded');
  const result = await view();
  expect(result.content.blocked.map((i) => i.text)).toEqual([
    '本期新问题',
    '本期有进展',
  ]);
  expect(result.content.stillOpen).toEqual([
    {
      text: '旧问题尚未标记解决',
      citations: [old.id],
      openSince: '2026-10-22',
    },
  ]);
});

test('stillOpen.openSince comes from the cited issues, not from the model', async () => {
  await issue();
  await issue('2026-10-28');
  const llm = new FakeLlm(() =>
    JSON.stringify({
      ...JSON.parse(okDaily),
      stillOpen: [
        {
          text: '尚未标记解决',
          citations: ['r1', 'r2'],
          openSince: '1900-01-01',
        },
      ],
    }),
  );
  expect((await run(llm)).status).toBe('succeeded');
  expect((await view()).content.stillOpen[0]?.openSince).toBe('2026-10-22');
});

test('a record added or edited after generation marks the summary stale', async () => {
  const row = await record();
  await run();
  const [saved] = await testDb().select().from(agentSummaries);
  if (!saved) throw new Error('未生成');
  expect(await isStale(testDb(), saved.id)).toBe(false);
  await testDb()
    .update(workRecords)
    .set({ doneText: '虚构修改', updatedAt: new Date(Date.now() + 1000) })
    .where(eq(workRecords.id, row.id));
  expect(await isStale(testDb(), saved.id)).toBe(true);
  await run();
  expect((await view()).stale).toBe(false);
  await record();
  expect((await view()).stale).toBe(true);
});

test('regenerate creates version 2 and keeps version 1 readable', async () => {
  await record();
  await run(
    new FakeLlm(() =>
      JSON.stringify({
        ...JSON.parse(okDaily),
        highlights: [{ why: '虚构原因', text: '第一版', citations: ['r1'] }],
      }),
    ),
  );
  const api = f.api(f.root, randomUUID());
  const queued = await api.aiSummary.regenerate(params());
  expect(await api.aiSummary.regenerate(params())).toEqual(queued);
  expect((await view()).version).toBe(1);
  await processAgentQueue(
    testDb(),
    testAgentDb(),
    new FakeLlm(() => okDaily),
    new Date(Date.now() + 1000),
  );
  expect((await view()).version).toBe(2);
  expect((await view(scope(), 1)).content.highlights?.[0]?.text).toBe('第一版');
  expect(
    (await f.api(f.root).aiSummary.versions(params())).map((v) => v.version),
  ).toEqual([2, 1]);
});

test('visibility follows FR-06: root owner, group lead, team manager; others INACCESSIBLE', async () => {
  const group: Audience = { type: 'group', id: f.group.id };
  await f.api(f.root).aiSummary.get(params());
  await f.api(f.leader).aiSummary.get(params(group));
  await f.api(f.manager).aiSummary.get(params(team));
  await f.api(f.admin).aiSummary.get(params());
  for (const api of [f.api(f.member), f.api(f.outsider)]) {
    await forbidden(api.aiSummary.get(params()));
    await forbidden(api.aiSummary.versions(params()));
    await forbidden(api.aiSummary.regenerate(params()));
  }
  await forbidden(f.api(f.root).aiSummary.get(params(team)));
  await forbidden(f.api(f.owner).aiSummary.get(params(group)));
  await forbidden(
    f.api(f.admin).aiSummary.get(params({ type: 'scope', id: randomUUID() })),
  );
});

test('when AI is off the panel state is paused and nothing is generated', async () => {
  await testDb()
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_enabled'));
  const llm = new FakeLlm(() => okDaily);
  expect((await run(llm)).status).toBe('skipped');
  expect(llm.calls).toHaveLength(0);
  expect((await view()).state).toBe('paused');
  expect(await testDb().select().from(agentSummaries)).toHaveLength(0);
  await expect(
    f.api(f.root).aiSummary.regenerate(params()),
  ).rejects.toMatchObject({ cause: { code: 'INVALID_STATE' } });
});

test('a failed run shows state failed and the structured summary is unaffected', async () => {
  const row = await record();
  expect((await view()).state).toBe('none');
  expect((await run(new FakeLlm(() => 'not json'))).status).toBe('failed');
  expect((await view()).state).toBe('failed');
  expect(
    (await f.api(f.root).summary.forScope({ scopeId: f.scope.id, date }))
      .records[0]?.items[0]?.id,
  ).toBe(row.id);
});

test('a failed daily dry run preserves the ready page for the same audience and date', async () => {
  expect((await run()).status).toBe('succeeded');
  const before = await view();
  expect(before.state).toBe('ready');
  const dry = await runAgentTask(
    testDb(),
    testAgentDb(),
    new FakeLlm(() => 'not json'),
    dailySummaryDef(scope(), date),
    { ...ctx(), dryRun: true },
  );
  expect(dry.status).toBe('failed');
  expect(await view()).toEqual(before);
});

test('each item links to records the viewer can open', async () => {
  const row = await record();
  const foreign = randomUUID();
  const llm = new FakeLlm(() =>
    JSON.stringify({
      ...JSON.parse(okDaily),
      highlights: [
        { why: '虚构原因', text: '有依据', citations: ['r1', foreign] },
        { why: '虚构原因', text: '无依据', citations: [foreign] },
      ],
    }),
  );
  expect((await run(llm)).status).toBe('partial');
  const result = await view();
  expect(result.content.highlights).toEqual([
    { why: '虚构原因', text: '有依据', citations: [row.id] },
  ]);
  expect(result.citations).toEqual([
    expect.objectContaining({
      id: row.id,
      href: `#/records/feedback/${f.owner.userId}/${date}/${row.id}`,
    }),
  ]);
  const [savedRun] = await testDb().select().from(agentRuns);
  expect(savedRun?.droppedCitations).toEqual([foreign]);
});

test('historical content cannot bypass current record visibility after a group move', async () => {
  await record({ workItemId: null });
  const group: Audience = { type: 'group', id: f.group.id };
  await run(
    new FakeLlm(() =>
      JSON.stringify({
        ...JSON.parse(okDaily),
        highlights: [{ why: '虚构原因', text: '原组资料', citations: ['r1'] }],
      }),
    ),
    group,
  );
  await testDb()
    .update(users)
    .set({ groupId: null })
    .where(eq(users.id, f.owner.userId));
  const result = await f.api(f.leader).aiSummary.get(params(group));
  expect(result.content.highlights).toEqual([
    { text: '依据来自一条你无权查看的记录', why: '', citations: [] },
  ]);
  expect(result.citations).toEqual([]);
  expect(result.stale).toBe(true);
});

test('scheduled summaries share the summary_ready deadline, enqueue once per audience/date and run through the worker queue', async () => {
  await record();
  const job = jobDefinitions.find((j) => j.name === 'ai_daily_summary');
  expect(job).toBeDefined();
  if (!job) return;
  const due = new Date('2026-11-02T08:30:00+08:00');
  expect(
    await job.dueRunKey(testDb(), new Date('2026-11-02T08:29:59+08:00')),
  ).toBeNull();
  expect(await job.dueRunKey(testDb(), due)).toBe('2026-11-02');
  await Promise.all([job.run(testDb(), due), job.run(testDb(), due)]);
  const jobs = await testDb()
    .select()
    .from(agentJobs)
    .where(eq(agentJobs.kind, 'ai_daily_summary'));
  expect(jobs.map((j) => j.params)).toEqual(
    expect.arrayContaining([
      params(scope()),
      params({ type: 'scope', id: f.refProject.id }),
      params({ type: 'group', id: f.group.id }),
      params(team),
    ]),
  );
  expect(jobs).toHaveLength(4);
  expect(jobs.every((j) => j.initiatorId === null)).toBe(true);
  expect(await testDb().select().from(agentRuns)).toHaveLength(0);
  const llm = new FakeLlm(() => okDaily);
  expect(
    await processAgentQueue(
      testDb(),
      testAgentDb(),
      llm,
      new Date(Date.now() + 1000),
    ),
  ).toBe(4);
  expect(await testDb().select().from(agentSummaries)).toHaveLength(4);
});

test('a queued request rechecks the initiator permissions at execution time', async () => {
  await f.api(f.root).aiSummary.regenerate(params());
  await testDb()
    .update(scopes)
    .set({ rootOwnerId: f.unrelatedRoot.userId })
    .where(eq(scopes.id, f.scope.id));
  const llm = new FakeLlm(() => okDaily);
  await processAgentQueue(
    testDb(),
    testAgentDb(),
    llm,
    new Date(Date.now() + 1000),
  );
  expect(llm.calls).toHaveLength(0);
  expect(await testDb().select().from(agentSummaries)).toHaveLength(0);
});

test('concurrent generations retain distinct versions, including the team audience', async () => {
  await Promise.all([run(undefined, team), run(undefined, team)]);
  const versions = await f.api(f.manager).aiSummary.versions(params(team));
  expect(versions.map((v) => v.version)).toEqual([2, 1]);
});

test('a leaderless group can still receive its scheduled audience summary', async () => {
  await record();
  await testDb()
    .update(groups)
    .set({ leaderId: null })
    .where(eq(groups.id, f.group.id));
  expect((await run(undefined, { type: 'group', id: f.group.id })).status).toBe(
    'succeeded',
  );
  expect(
    await testDb()
      .select()
      .from(agentSummaries)
      .where(
        and(
          eq(agentSummaries.audienceType, 'group'),
          eq(agentSummaries.audienceId, f.group.id),
        ),
      ),
  ).toHaveLength(1);
});

test('a disabled referencing project excludes the shared release record from every audience', async () => {
  const row = await record({ doneText: '虚构精确引用的敏感正文' });
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.refProject.id));
  for (const audience of [
    scope(),
    team,
    { type: 'group' as const, id: f.group.id },
  ]) {
    const input = await dailySummaryDef(audience, date).load(
      testDb(),
      ctx(audience),
    );
    expect(input.sourceIds).not.toContain(row.id);
    expect(input.excludedScopeCount).toBe(1);
    expect(JSON.stringify(input.data)).not.toContain(row.doneText);
  }
  // 已移动的工作项不再沿用旧项目的引用/外发限制。
  await testDb()
    .update(workItems)
    .set({ scopeId: f.unrelated.id })
    .where(eq(workItems.id, f.task.id));
  const moved = await dailySummaryDef(team, date).load(testDb(), ctx(team));
  expect(moved.sourceIds).toContain(row.id);
  expect(moved.excludedScopeCount).toBe(0);
});

test('issue input contains only issue fields and never the private source record body', async () => {
  const risk = await issue('2026-10-22', {
    title: '可见的虚构问题',
    status: 'deferred',
    deferredFrom: 'open',
    deferredUntil: '2026-12-01',
  });
  const source = await record({
    workDate: '2026-10-22',
    workItemId: null,
    ownerId: f.outsider.userId,
    riskItemId: risk.id,
    doneText: '不可见来源记录的成果正文',
    hours: 999,
  });
  const input = await dailySummaryDef(scope(), date).load(testDb(), ctx());
  expect(input.sourceIds).toContain(risk.id);
  expect(input.sourceIds).not.toContain(source.id);
  expect(input.data.issues.stillOpen).toEqual([
    expect.objectContaining({ id: risk.id, status: 'deferred' }),
  ]);
  expect(JSON.stringify(input.data)).not.toContain(source.doneText);
  expect(JSON.stringify(input.data)).not.toMatch(/sourceId|hours|createdBy/);
});

test('group inputs exclude other groups even when the leader owns another scope', async () => {
  await testDb()
    .update(scopes)
    .set({ rootOwnerId: f.leader.userId })
    .where(eq(scopes.id, f.unrelated.id));
  const own = await record();
  const outsider = await record({
    ownerId: f.outsider.userId,
    workItemId: null,
    scopeId: f.unrelated.id,
  });
  const audience: Audience = { type: 'group', id: f.group.id };
  const input = await dailySummaryDef(audience, date).load(
    testDb(),
    ctx(audience),
  );
  expect(input.sourceIds).toEqual([own.id]);
  expect(input.sourceIds).not.toContain(outsider.id);
});

test('failure and pause preserve the last good version and feature-off prevents scheduled enqueue', async () => {
  const row = await record();
  await run(
    new FakeLlm(() =>
      JSON.stringify({
        ...JSON.parse(okDaily),
        highlights: [{ why: '虚构原因', text: '成功版本', citations: ['r1'] }],
      }),
    ),
  );
  await run(new FakeLlm(() => 'bad json'));
  expect(await view()).toMatchObject({
    state: 'failed',
    version: 1,
    content: {
      highlights: [{ why: '虚构原因', text: '成功版本', citations: [row.id] }],
    },
  });
  expect((await view(scope(), 1)).state).toBe('ready');
  await testDb()
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_feature_daily_summary'));
  expect(await view()).toMatchObject({ state: 'paused', version: 1 });
  const job = jobDefinitions.find((j) => j.name === 'ai_daily_summary');
  if (!job) throw new Error('缺少定时任务');
  await job.run(testDb(), new Date('2026-11-02T08:30:00+08:00'));
  expect(await testDb().select().from(agentJobs)).toHaveLength(0);
  const llm = new FakeLlm(() => okDaily);
  expect((await run(llm)).status).toBe('skipped');
  expect(llm.calls).toHaveLength(0);
});

test('historical summaries remove a whole mixed-source conclusion after a source becomes inaccessible', async () => {
  await record();
  const moved = await record();
  await run(
    new FakeLlm(() =>
      JSON.stringify({
        ...JSON.parse(okDaily),
        highlights: [
          {
            why: '虚构原因',
            text: '同时透露两条记录',
            citations: ['r1', 'r2'],
          },
        ],
      }),
    ),
  );
  await testDb()
    .update(workRecords)
    .set({ workItemId: null, scopeId: f.unrelated.id })
    .where(eq(workRecords.id, moved.id));
  for (const version of [undefined, 1]) {
    const result = await f.api(f.root).aiSummary.get({ ...params(), version });
    expect(result.content.highlights).toEqual([
      { text: '依据来自一条你无权查看的记录', why: '', citations: [] },
    ]);
    expect(result.citations).toEqual([]);
    expect(result.stale).toBe(true);
  }
});

test('agent_summaries grants SELECT INSERT UPDATE but not DELETE to the agent role', async () => {
  await run();
  const [row] = await testAgentDb().select().from(agentSummaries);
  if (!row) throw new Error('未生成摘要');
  await testAgentDb()
    .update(agentSummaries)
    .set({ excludedScopeCount: 2 })
    .where(eq(agentSummaries.id, row.id));
  expect((await view()).excludedScopeCount).toBe(2);
  await expect(
    testAgentDb().execute(
      sql`delete from agent_summaries where id = ${row.id}::uuid`,
    ),
  ).rejects.toThrow(/permission denied/);
});

test('retrying a failed daily schedule preserves the original summary date and does not enqueue twice', async () => {
  await record();
  const [failed] = await testDb()
    .insert(jobRuns)
    .values({
      job: 'ai_daily_summary',
      runKey: '2026-11-02',
      status: 'failed',
      createdAt: new Date('2026-11-02T08:30:00+08:00'),
    })
    .returning();
  if (!failed) throw new Error('缺少失败定时任务');
  const input = { id: failed.id, expectedVersion: failed.version };
  const key = randomUUID();
  await expect(
    rerun(testDb(), f.admin, input, key, new Date('2026-11-06T09:00:00+08:00')),
  ).rejects.toMatchObject({ code: 'VALIDATION' });
  const now = new Date('2026-11-03T09:00:00+08:00');
  await rerun(testDb(), f.admin, input, key, now);
  await rerun(testDb(), f.admin, input, key, now);
  const queued = await testDb().select().from(agentJobs);
  expect(queued).toHaveLength(4);
  expect(
    queued.every((j) => j.params.date === date && j.initiatorId === null),
  ).toBe(true);
});

test('highlight limits count only supported entries and project progress combines records', async () => {
  const a = await record();
  const b = await record();
  const c = await record();
  const refs = fixtureAliases([a.id, b.id, c.id]);
  const highlight = {
    text: '虚构进展',
    why: '虚构交付依据',
    citations: [refs(a.id)],
  };
  const result = await run(
    new FakeLlm(() =>
      JSON.stringify({
        ...JSON.parse(okDaily),
        highlights: [
          { ...highlight, citations: [] },
          { ...highlight, citations: ['r999'] },
          ...Array.from({ length: 7 }, (_, i) => ({
            ...highlight,
            text: `进展${i}`,
          })),
        ],
        progress: [a, b, c].map((r, i) => ({
          title: '模型标题',
          scopeId: null,
          text: `阶段${i}`,
          citations: [refs(r.id)],
        })),
      }),
    ),
  );
  expect((await view()).content.highlights?.map((h) => h.text)).toEqual([
    '进展0',
    '进展1',
    '进展2',
    '进展3',
    '进展4',
  ]);
  expect((await view()).content.progress).toEqual([
    {
      title: f.scope.name,
      scopeId: f.scope.id,
      text: '阶段0；阶段1；阶段2',
      citations: [a.id, b.id, c.id],
    },
  ]);
  const [stored] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, result.runId));
  expect(stored?.reason).toContain('truncated_highlights=2');
});

test('importance signals follow scope visibility even for readable group records', async () => {
  const deliverable = await f.api(f.root).workItem.create({
    title: '虚构对外交付物',
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    type: 'deliverable',
    isExternalCommitment: true,
  });
  const risk = await issue(date, { level: 'L3' });
  await record({
    workItemId: deliverable.id,
    riskItemId: risk.id,
    submittedAt: new Date('2026-11-02T12:00:00+08:00'),
  });
  const data = (await dailySummaryDef(scope(), date).load(testDb(), ctx()))
    .data;
  expect(data.records[0]).toMatchObject({
    scopeName: f.scope.name,
    workItemTitle: deliverable.title,
    isExternalCommitment: true,
    riskLevels: ['L3'],
  });
  expect(data.attendance).toContainEqual({
    date,
    missingCount: 2,
    lateCount: 1,
  });
  const group: Audience = { type: 'group', id: f.group.id };
  const limited = (
    await dailySummaryDef(group, date).load(testDb(), ctx(group))
  ).data;
  expect(JSON.stringify(limited)).not.toContain(f.scope.name);
  expect(JSON.stringify(limited)).not.toContain(deliverable.title);
  await run(
    new FakeLlm((m) => {
      const data = JSON.parse(m[1]?.content.split('\n')[1] ?? '');
      return JSON.stringify({
        ...JSON.parse(okDaily),
        highlights: [
          {
            text: '阶段完成',
            why: `影响${f.scope.name}的交付`,
            citations: [data.records[0].id],
          },
        ],
        progress: [
          {
            title: '模型项目名',
            scopeId: null,
            text: '阶段完成',
            citations: [data.records[0].id],
          },
        ],
      });
    }),
    group,
  );
  const hidden = await f.api(f.leader).aiSummary.get(params(group));
  expect(hidden.content.progress).toMatchObject([
    {
      title: '',
      scopeId: null,
      text: '依据来自一条你无权查看的记录',
      citations: [],
    },
  ]);
  expect(JSON.stringify(hidden)).not.toContain(f.scope.name);
});

test('daily themes retain shared evidence and verbatim text and recover omitted records', async () => {
  const rows = await Promise.all([
    record({ doneText: '编写校验脚本。' }),
    record({ doneText: '完成校验。' }),
    record({ doneText: '连接台架。' }),
    record({ doneText: '记录接线结果。' }),
    record({ doneText: '整理操作手册。' }),
  ]);
  const ids = rows.map((r) => r.id);
  const ref = fixtureAliases(ids);
  const group = (title: string, text: string, citations: string[]) => ({
    title,
    scopeId: null,
    text,
    citations: citations.map(ref),
  });
  const result = await run(
    new FakeLlm(() =>
      JSON.stringify({
        ...JSON.parse(okDaily),
        progress: [
          group('校验', '编写脚本后完成校验。', ids.slice(0, 2)),
          group(
            '联调',
            '完成校验并连接台架，已记录接线结果。',
            ids.slice(1, 4),
          ),
        ],
      }),
    ),
  );
  expect(result.status).toBe('succeeded');
  expect((await view()).content.progress).toMatchObject([
    {
      title: `${f.scope.name} · 校验`,
      text: '编写脚本后完成校验。',
      citations: ids.slice(0, 2),
    },
    {
      title: `${f.scope.name} · 联调`,
      text: '完成校验并连接台架，已记录接线结果。',
      citations: ids.slice(1, 4),
    },
    {
      title: `${f.scope.name} · 其他`,
      text: '另有 1 条记录，见引用',
      citations: ids.slice(4),
    },
  ]);
  // 收回共享依据的权限后，两个依赖它的历史分组都必须隐藏。
  await testDb()
    .update(workRecords)
    .set({ workItemId: null, scopeId: f.unrelated.id })
    .where(eq(workRecords.id, rows[1].id));
  const old = await f.api(f.root).aiSummary.get({ ...params(), version: 1 });
  expect(old.content.progress?.slice(0, 2)).toEqual([
    {
      title: '',
      scopeId: null,
      text: '依据来自一条你无权查看的记录',
      citations: [],
    },
    {
      title: '',
      scopeId: null,
      text: '依据来自一条你无权查看的记录',
      citations: [],
    },
  ]);
});

test('daily theme cap keeps the largest groups and includes other in the cap', async () => {
  const ids = (
    await Promise.all(Array.from({ length: 8 }, () => record()))
  ).map((r) => r.id);
  const ref = fixtureAliases(ids);
  await run(
    new FakeLlm(() =>
      JSON.stringify({
        ...JSON.parse(okDaily),
        progress: [...ids.slice(0, 5).map((id) => [id]), ids.slice(5, 7)].map(
          (citations, i) => ({
            title: `主题${i}`,
            scopeId: null,
            text: '虚构成果',
            citations: citations.map(ref),
          }),
        ),
      }),
    ),
  );
  const groups = (await view()).content.progress ?? [];
  expect(groups).toHaveLength(5);
  expect(groups).toContainEqual(
    expect.objectContaining({
      title: `${f.scope.name} · 主题5`,
      citations: ids.slice(5, 7),
    }),
  );
  expect(groups.find((g) => g.title.endsWith(' · 其他'))?.text).toBe(
    '另有 3 条记录，见引用',
  );
  expect(groups.flatMap((g) => g.citations).sort()).toEqual([...ids].sort());
});

test('a small project with an omitted record keeps one group and its original summary', async () => {
  const [a, b] = await Promise.all([record(), record()]);
  const ref = fixtureAliases([a.id, b.id]);
  await run(
    new FakeLlm(() =>
      JSON.stringify({
        ...JSON.parse(okDaily),
        progress: [
          {
            title: '进展',
            scopeId: null,
            text: '已完成校验。',
            citations: [ref(a.id)],
          },
        ],
      }),
    ),
  );
  expect((await view()).content.progress).toMatchObject([
    {
      title: `${f.scope.name} · 其他`,
      text: '已完成校验。\n另有 1 条记录，见引用',
      citations: [a.id, b.id],
    },
  ]);
});

test('themes from readable group records omit the hidden project name', async () => {
  const group: Audience = { type: 'group', id: f.group.id };
  await Promise.all(
    Array.from({ length: 4 }, () =>
      record({ workItemId: null, scopeId: f.scope.id }),
    ),
  );
  const fake = new FakeLlm(() =>
    JSON.stringify({
      ...JSON.parse(okDaily),
      progress: [
        {
          title: '校验',
          scopeId: 'r1',
          text: '虚构校验',
          citations: ['r1', 'r2'],
        },
      ],
    }),
  );
  await run(fake, group);
  const data = JSON.parse(fake.calls[0]?.[1]?.content.split('\n')[1] ?? '');
  expect(data.scopeGroups).toEqual([
    { scopeId: 'r1', recordCount: 4, needsSplit: true },
  ]);
  expect(JSON.stringify(data)).not.toContain(f.scope.name);
  const result = await f.api(f.leader).aiSummary.get(params(group));
  expect(result.content.progress?.map((g) => g.title)).toEqual([
    '校验',
    '其他',
  ]);
  expect(JSON.stringify(result)).not.toContain(f.scope.name);
});

test.each([
  ['daily_highlight_limit', '5'],
  ['weekly_highlight_limit', '8'],
])(
  'highlight setting %s requires administrator and an integer from one through ten',
  async (key, value) => {
    const api = f.api(f.admin).admin.aiSettings;
    const setting = (await api.get()).find((s) => s.key === key);
    expect(setting?.value).toBe(value);
    if (!setting) throw new Error('缺少要点上限设置');
    const input = { key, value: '1', version: setting.version };
    await forbidden(f.api(f.manager).admin.aiSettings.set(input));
    for (const invalid of ['0', '11', '1.5'])
      await expect(api.set({ ...input, value: invalid })).rejects.toMatchObject(
        { cause: { code: 'VALIDATION' } },
      );
    const changed = await api.set(input);
    try {
      expect((await api.get()).find((s) => s.key === key)?.value).toBe('1');
    } finally {
      await api.set({ key, value, version: changed.version });
    }
  },
);

test('milestone proximity uses workdays and the milestone itself must be readable and sendable', async () => {
  const milestone = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    type: 'milestone',
    ownerId: f.root.userId,
    acceptanceOwnerId: f.root.userId,
    plannedDue: '2026-11-05',
  });
  await testDb()
    .update(workItems)
    .set({ parentId: milestone.id })
    .where(eq(workItems.id, f.task.id));
  await record();
  const signal = async (a = scope()) =>
    (await dailySummaryDef(a, date).load(testDb(), ctx(a))).data.records[0]
      ?.milestoneDueSoon;
  expect(await signal()).toBe(false);
  try {
    await testDb()
      .insert(calendarExceptions)
      .values({ date: '2026-11-03', isWorkday: false, reason: '虚构节假日' });
    expect(await signal()).toBe(true);
    expect(await signal({ type: 'scope', id: f.refProject.id })).toBeNull();
    await testDb()
      .insert(projectReleaseLinks)
      .values({ projectId: f.unrelated.id, releaseId: f.scope.id });
    await testDb()
      .insert(projectItemRefs)
      .values({ projectId: f.unrelated.id, workItemId: milestone.id });
    await testDb()
      .update(scopes)
      .set({ externalAiAllowed: false })
      .where(eq(scopes.id, f.unrelated.id));
    expect(await signal()).toBeNull();
    expect(
      (await dailySummaryDef(scope(), date).load(testDb(), ctx()))
        .excludedScopeCount,
    ).toBe(1);
  } finally {
    await testDb()
      .delete(calendarExceptions)
      .where(eq(calendarExceptions.date, '2026-11-03'));
  }
});

test.each([undefined, 1])(
  'unreadable work item replaces whole entries while the cited record remains readable (version %s)',
  async (version) => {
    const group: Audience = { type: 'group', id: f.group.id };
    await testDb()
      .insert(scopeMembers)
      .values({ scopeId: f.scope.id, userId: f.leader.userId });
    const r = await record();
    const fake = new FakeLlm(() =>
      JSON.stringify({
        ...JSON.parse(okDaily),
        highlights: [
          { text: '虚构进展', why: f.task.title, citations: ['r1'] },
        ],
        progress: [
          {
            title: '虚构标题',
            scopeId: 'r1',
            text: f.task.title,
            citations: ['r1'],
          },
        ],
      }),
    );
    await run(fake, group);
    await run(fake, group);
    const api = f.api(f.leader);
    expect(
      (await api.aiSummary.get({ ...params(group), version })).content
        .highlights?.[0]?.why,
    ).toBe(f.task.title);
    // 原项目仍可读，只移动工作项，排除仅按项目名或引用日报脱敏的实现。
    await testDb()
      .update(workItems)
      .set({ scopeId: f.unrelated.id })
      .where(eq(workItems.id, f.task.id));
    expect(
      (
        await api.summary.forGroup({ groupId: f.group.id, date })
      ).records.flatMap((o) => o.items.map((r) => r.id)),
    ).toContain(r.id);
    const result = await api.aiSummary.get({ ...params(group), version });
    expect(result.content.highlights).toEqual([
      { text: '依据来自一条你无权查看的记录', why: '', citations: [] },
    ]);
    expect(result.content.progress).toEqual([
      {
        text: '依据来自一条你无权查看的记录',
        scopeId: null,
        title: '',
        citations: [],
      },
    ]);
    expect(result.citations).toEqual([]);
    expect(JSON.stringify(result.content)).not.toContain(f.task.title);
  },
);

test('changing only the milestone date marks a generated summary stale even within the same window', async () => {
  const m = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    type: 'milestone',
    ownerId: f.owner.userId,
    acceptanceOwnerId: f.root.userId,
    plannedDue: '2026-11-02',
  });
  await testDb()
    .update(workItems)
    .set({ parentId: m.id })
    .where(eq(workItems.id, f.task.id));
  await record();
  await run();
  expect((await view()).stale).toBe(false);
  await testDb()
    .update(workItems)
    .set({ plannedDue: '2026-11-03' })
    .where(eq(workItems.id, m.id));
  expect((await view()).stale).toBe(true);
});

test.each(['done', 'cancelled'] as const)(
  'terminal milestone %s is not due soon',
  async (status) => {
    const m = await makeWorkItem(testDb(), {
      scopeId: f.scope.id,
      type: 'milestone',
      ownerId: f.owner.userId,
      acceptanceOwnerId: f.root.userId,
      plannedDue: date,
      status,
      cancelReason: status === 'cancelled' ? '虚构调整' : null,
    });
    await record({ workItemId: m.id });
    expect(
      (await dailySummaryDef(scope(), date).load(testDb(), ctx())).data
        .records[0]?.milestoneDueSoon,
    ).toBe(false);
  },
);

test('a directly referenced previously closed issue supplies its level without entering period issue lists', async () => {
  const risk = await issue('2026-10-01', {
    status: 'closed',
    level: 'L3',
    closeResult: '此前已处理',
  });
  await issue(date, { level: 'L2' });
  await record({ riskItemId: risk.id });
  const data = (await dailySummaryDef(scope(), date).load(testDb(), ctx()))
    .data;
  expect(data.records[0]?.riskLevels).toEqual(['L2', 'L3']);
  expect(
    Object.values(data.issues)
      .flat()
      .map((i) => i.id),
  ).not.toContain(risk.id);
});

test('cross-project and issue-only progress survive, empty groups count as partial', async () => {
  const a = await record();
  const b = await record({ workItemId: null, scopeId: f.unrelated.id });
  const risk = await issue(date, {
    status: 'closed',
    closeResult: '修复已确认',
  });
  const ref = fixtureAliases([a.id, b.id, risk.id]);
  const result = await run(
    new FakeLlm(() =>
      JSON.stringify({
        ...JSON.parse(okDaily),
        progress: [
          {
            title: '错误分组',
            text: '共同完成联调。首轮已通过。复核仍待决定。',
            scopeId: null,
            citations: [ref(a.id), ref(b.id)],
          },
          {
            title: '解决',
            text: '修复已确认',
            scopeId: null,
            citations: [ref(risk.id)],
          },
          { title: '空', text: '无依据', scopeId: null, citations: [] },
        ],
      }),
    ),
    team,
  );
  expect((await view(team)).content.progress).toEqual([
    {
      title: '跨项目',
      scopeId: null,
      text: '共同完成联调。首轮已通过。复核仍待决定。',
      citations: [a.id, b.id],
    },
    {
      title: '问题处理',
      scopeId: null,
      text: '修复已确认',
      citations: [risk.id],
    },
  ]);
  expect(result.status).toBe('partial');
  expect(result.reason).toContain('dropped_groups=1');
});

test('issue level from a work item remains protected after only issue access changes', async () => {
  const risk = await issue(date, { level: 'L3', handlerId: f.outsider.userId });
  const r = await record();
  const h = {
    text: '虚构风险信号',
    why: '有关联的三级问题',
    citations: [fixtureAliases([r.id, risk.id])(r.id)],
  };
  await run(
    new FakeLlm(() =>
      JSON.stringify({ ...JSON.parse(okDaily), highlights: [h] }),
    ),
  );
  expect(
    (await f.api(f.root).aiSummary.get(params())).content.highlights?.[0]?.text,
  ).toBe(h.text);
  await testDb()
    .update(riskItemLinks)
    .set({ workItemId: null, scopeId: f.unrelated.id })
    .where(eq(riskItemLinks.riskItemId, risk.id));
  const view = await f.api(f.root).aiSummary.get(params());
  expect(view.content.highlights?.[0]?.text).toBe(
    '依据来自一条你无权查看的记录',
  );
});

test('revoking project membership masks only entries using that project', async () => {
  const group: Audience = { type: 'group', id: f.group.id };
  const [member] = await testDb()
    .insert(scopeMembers)
    .values({ scopeId: f.scope.id, userId: f.leader.userId })
    .returning();
  if (!member) throw new Error('缺少成员');
  const project = await record();
  const independent = await record({ workItemId: null });
  const ref = fixtureAliases([project.id, independent.id]);
  await run(
    new FakeLlm(() =>
      JSON.stringify({
        ...JSON.parse(okDaily),
        highlights: [
          { text: '项目交付', why: f.task.title, citations: [ref(project.id)] },
          {
            text: '独立进展',
            why: '不依赖项目',
            citations: [ref(independent.id)],
          },
        ],
      }),
    ),
    group,
  );
  await testDb().delete(scopeMembers).where(eq(scopeMembers.id, member.id));
  const old = await f
    .api(f.leader)
    .aiSummary.get({ ...params(group), version: 1 });
  expect(old.content.highlights?.map((h) => h.text)).toEqual([
    '依据来自一条你无权查看的记录',
    '独立进展',
  ]);
  expect(old.citations.map((c) => c.id)).toEqual([independent.id]);
});
