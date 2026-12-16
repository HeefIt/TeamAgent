import { randomUUID } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { runAgentTask } from '../../src/core/agent/run.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import * as calendar from '../../src/core/calendar.js';
import {
  appSettings,
  calendarExceptions,
  jobRuns,
} from '../../src/core/schema.js';
import { dailySummaryDef } from '../../src/modules/aiSummary/daily.js';
import {
  type Audience,
  agentSummaries,
} from '../../src/modules/aiSummary/schema.js';
import { weeklySummaryDef } from '../../src/modules/aiSummary/weekly.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { rerun } from '../../src/modules/jobs/runner.js';
import { users } from '../../src/modules/org/schema.js';
import { weeklyPlanItems } from '../../src/modules/plans/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm, fixtureResponse } from '../helpers/fakeLlm.js';
import { fixture } from '../records/fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
const date = '2026-11-08';
const empty = {
  highlights: [],
  progress: [],
  blocked: [],
  stillOpen: [],
  nextWeek: [],
  decisionsNeeded: [],
  planNotes: [],
};
const scope = (): Audience => ({ type: 'scope', id: f.scope.id });
const params = (audience = scope()) => ({
  kind: 'weekly' as const,
  audience,
  date,
});
const ctx = (audience = scope()) => ({
  initiatorId: null,
  params: params(audience),
});
function job() {
  const result = jobDefinitions.find((j) => j.name === 'ai_weekly_summary');
  expect(result, '周汇总定时任务必须注册').toBeDefined();
  if (!result) throw new Error('未注册周汇总任务');
  return result;
}
async function def(audience = scope()) {
  return weeklySummaryDef(audience, date);
}
async function run(output: object = empty, audience = scope()) {
  const { sourceIds } = await (await def(audience)).load(
    testDb(),
    ctx(audience),
  );
  return runAgentTask(
    testDb(),
    testAgentDb(),
    new FakeLlm(() => fixtureResponse(output, sourceIds)),
    await def(audience),
    ctx(audience),
  );
}
const view = (audience = scope(), version?: number) =>
  f.api(f.manager).aiSummary.get({ ...params(audience), version });

beforeEach(async () => {
  await ownerDb().execute(
    sql`truncate users, agent_runs, calendar_exceptions cascade`,
  );
  f = await fixture(testDb());
  await testDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(
      inArray(appSettings.key, [
        'ai_enabled',
        'ai_feature_daily_summary',
        'ai_feature_weekly_summary',
      ]),
    );
  await testDb()
    .update(appSettings)
    .set({ value: '17:00' })
    .where(eq(appSettings.key, 'weekly_summary_time'));
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
});
afterEach(() => vi.unstubAllEnvs());

test('a failed weekly dry run preserves the ready page for the same audience and week', async () => {
  expect((await run()).status).toBe('succeeded');
  const before = await view();
  expect(before.state).toBe('ready');
  const dry = await runAgentTask(
    testDb(),
    testAgentDb(),
    new FakeLlm(() => 'not json'),
    await def(),
    { ...ctx(), dryRun: true },
  );
  expect(dry.status).toBe('failed');
  expect(await view()).toEqual(before);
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
      doneText: '虚构本周完成',
      nextText: '虚构下一步计划',
      submittedAt: new Date('2026-11-08T18:00:00+08:00'),
      ...patch,
    })
    .returning();
  if (!row) throw new Error('未创建记录');
  return row;
}
async function issue(
  created: string,
  scopeId = f.scope.id,
  handlerId = f.owner.userId,
) {
  const [row] = await testDb()
    .insert(riskItems)
    .values({
      title: '虚构风险',
      kind: 'issue',
      handlerId,
      createdAt: new Date(`${created}T00:00:00+08:00`),
    })
    .returning();
  if (!row) throw new Error('未创建风险');
  await testDb().insert(riskItemLinks).values({ riskItemId: row.id, scopeId });
  return row;
}
async function plan(patch: Partial<typeof weeklyPlanItems.$inferInsert> = {}) {
  const [row] = await testDb()
    .insert(weeklyPlanItems)
    .values({
      ownerId: f.owner.userId,
      weekStart: date,
      workItemId: f.task.id,
      detail: '虚构周计划',
      ...patch,
    })
    .returning();
  if (!row) throw new Error('未创建计划');
  return row;
}

test('weekly summaries use the longer timeout and read plan permissions sequentially', async () => {
  await plan();
  await plan({ ownerId: f.member.userId });
  await plan({ ownerId: f.outsider.userId });
  const llm = new FakeLlm(() => JSON.stringify(empty));
  const call = vi.spyOn(llm, 'complete');
  const warnings = vi.spyOn(process, 'emitWarning');
  try {
    const result = await runAgentTask(
      testDb(),
      testAgentDb(),
      llm,
      await def({ type: 'team' }),
      ctx({ type: 'team' }),
    );
    expect(result.status).toBe('succeeded');
    expect(
      warnings.mock.calls.map((args) => String(args[0])).join(' '),
    ).not.toContain('already executing a query');
    expect(call.mock.calls[0]?.[1].timeoutMs).toBe(180_000);
  } finally {
    warnings.mockRestore();
  }
});

test('generated on Thursday 17:00 in a normal pilot week, not on Friday', async () => {
  const scheduled = job();
  expect(await calendar.lastWorkdayOfWeek(testDb(), date)).toBe('2026-11-12');
  expect(
    await scheduled.dueRunKey(testDb(), new Date('2026-11-12T16:59:59+08:00')),
  ).toBeNull();
  expect(
    await scheduled.dueRunKey(testDb(), new Date('2026-11-12T17:00:00+08:00')),
  ).toBe(date);
  expect(
    await scheduled.dueRunKey(testDb(), new Date('2026-11-13T17:00:00+08:00')),
  ).toBeNull();
  await record({ workDate: '2026-11-10' });
  await scheduled.run(testDb(), new Date('2026-11-12T17:00:00+08:00'));
  await scheduled.run(testDb(), new Date('2026-11-12T17:01:00+08:00'));
  const queued = await testDb().select().from(agentJobs);
  expect(queued).toHaveLength(4);
  expect(
    queued.every(
      (j) =>
        j.kind === 'ai_weekly_summary' &&
        j.params.date === date &&
        j.initiatorId === null,
    ),
  ).toBe(true);
  expect(await testDb().select().from(agentRuns)).toHaveLength(0);
  await processAgentQueue(
    testDb(),
    testAgentDb(),
    new FakeLlm(() => JSON.stringify(empty)),
    new Date(Date.now() + 1000),
  );
  expect(await testDb().select().from(agentSummaries)).toHaveLength(4);
});

test('moves to Wednesday when Thursday is a holiday', async () => {
  await testDb()
    .insert(calendarExceptions)
    .values({ date: '2026-11-12', isWorkday: false, reason: '虚构节假日' });
  expect(
    await job().dueRunKey(testDb(), new Date('2026-11-11T17:00:00+08:00')),
  ).toBe(date);
  expect(await calendar.lastWorkdayOfWeek(testDb(), date)).toBe('2026-11-11');
  expect(
    await job().dueRunKey(testDb(), new Date('2026-11-12T17:00:00+08:00')),
  ).toBeNull();
});

test('a week with no workdays produces nothing', async () => {
  await testDb()
    .insert(calendarExceptions)
    .values(
      Array.from({ length: 7 }, (_, i) => ({
        date: `2026-11-${String(8 + i).padStart(2, '0')}`,
        isWorkday: false,
        reason: '虚构全周休息',
      })),
    );
  const scheduled = job();
  expect(await calendar.lastWorkdayOfWeek(testDb(), date)).toBeNull();
  for (let i = 8; i <= 14; i++) {
    const now = new Date(
      `2026-11-${String(i).padStart(2, '0')}T17:00:00+08:00`,
    );
    expect(await scheduled.dueRunKey(testDb(), now)).toBeNull();
    await scheduled.run(testDb(), now);
  }
  expect(await testDb().select().from(agentJobs)).toEqual([]);
});

test('a makeup Saturday and the configured time determine the due instant', async () => {
  await testDb()
    .insert(calendarExceptions)
    .values({ date: '2026-11-14', isWorkday: true, reason: '虚构调休' });
  await testDb()
    .update(appSettings)
    .set({ value: '18:20' })
    .where(eq(appSettings.key, 'weekly_summary_time'));
  expect(
    await job().dueRunKey(testDb(), new Date('2026-11-12T18:20:00+08:00')),
  ).toBeNull();
  expect(await calendar.lastWorkdayOfWeek(testDb(), date)).toBe('2026-11-14');
  expect(
    await job().dueRunKey(testDb(), new Date('2026-11-14T10:19:59Z')),
  ).toBeNull();
  expect(
    await job().dueRunKey(testDb(), new Date('2026-11-14T10:20:00Z')),
  ).toBe(date);
});

test('planChecks reflect weekly_plan_items.completed, whatever the model says', async () => {
  const open = await plan();
  const done = await plan({
    completed: true,
    completedAt: new Date(),
    detail: '虚构已完成计划',
  });
  const cancelled = await plan({
    cancelledAt: new Date(),
    detail: '虚构已取消计划',
  });
  const previous = await plan({
    weekStart: '2026-11-01',
    detail: '虚构历史待办',
  });
  const next = await plan({ weekStart: '2026-11-15', detail: '虚构下周计划' });
  const rec = await record();
  const input = await (await def()).load(testDb(), ctx());
  expect(input.sourceIds).toEqual(
    expect.arrayContaining([open.id, done.id, next.id, rec.id]),
  );
  expect(input.sourceIds).not.toEqual(expect.arrayContaining([cancelled.id]));
  expect(input.sourceIds).toContain(previous.id);
  expect(JSON.stringify(input.data)).toContain('虚构下一步计划');
  const invented = randomUUID();
  expect(
    (
      await run({
        ...empty,
        planChecks: [{ planItemId: open.id, completed: true }],
        planNotes: [
          { planItemId: open.id, note: '虚构叙述' },
          { planItemId: invented, note: '非法依据' },
        ],
        nextWeek: [{ text: '虚构下周安排', citations: [next.id] }],
      })
    ).status,
  ).toBe('partial');
  const result = await view();
  expect(result.planChecks).toEqual(
    expect.arrayContaining([
      {
        planItemId: open.id,
        ownerId: f.owner.userId,
        title: open.detail,
        completed: false,
      },
      {
        planItemId: done.id,
        ownerId: f.owner.userId,
        title: done.detail,
        completed: true,
      },
    ]),
  );
  expect(result.planChecks).toHaveLength(3);
  expect('planNotes' in result.content && result.content.planNotes).toEqual([
    { planItemId: open.id, note: '虚构叙述' },
  ]);
  expect('nextWeek' in result.content && result.content.nextWeek).toHaveLength(
    1,
  );
  expect(result.citations).toContainEqual({
    id: next.id,
    href: '#/weekly?date=2026-11-15',
  });
});

test('the weekly summary splits blocked and stillOpen the same way, with the week as the period', async () => {
  const old = await issue('2026-10-22');
  const current = await issue('2026-11-09');
  const rec = await record({ workDate: '2026-11-14' });
  await record({ workDate: '2026-11-07', doneText: '周外记录' });
  await testDb()
    .update(riskItems)
    .set({
      status: 'deferred',
      deferredUntil: '2026-12-01',
      deferredFrom: 'open',
    })
    .where(eq(riskItems.id, old.id));
  const input = await (await def()).load(testDb(), ctx());
  expect(input.data.issues.stillOpen.map((r) => r.id)).toContain(old.id);
  expect(input.data.issues.opened.map((r) => r.id)).toContain(current.id);
  expect(JSON.stringify(input.data)).not.toContain('周外记录');
  const items = [
    { text: '旧问题尚未标记解决', citations: [old.id] },
    { text: '本周新增问题', citations: [current.id] },
    { text: '本周记录的新卡点', citations: [rec.id] },
  ];
  expect(
    (
      await run({
        ...empty,
        blocked: items,
        stillOpen: [{ ...items[0], openSince: '1900-01-01' }],
      })
    ).status,
  ).toBe('succeeded');
  const result = await view();
  expect(result.periodStart).toBe(date);
  expect(result.periodEnd).toBe('2026-11-14');
  expect(result.content.blocked).toEqual(items.slice(1));
  expect(
    result.content.stillOpen.every((i) => i.openSince === '2026-10-22'),
  ).toBe(true);
});

test('weekly visibility equals daily visibility', async () => {
  await record();
  await record({ workItemId: null, scopeId: f.unrelated.id });
  for (const audience of [
    scope(),
    { type: 'group' as const, id: f.group.id },
    { type: 'team' as const },
  ]) {
    const daily = await dailySummaryDef(audience, date).load(
      testDb(),
      ctx(audience),
    );
    // 真实运行已经加载周快照；核对它保存的输入 ID，避免再加载同一份快照。
    const outcome = await run(empty, audience);
    const [weekly] = await testDb()
      .select({ sourceIds: agentRuns.sourceIds })
      .from(agentRuns)
      .where(eq(agentRuns.id, outcome.runId));
    if (!weekly) throw new Error('未找到周汇总运行记录');
    expect(weekly.sourceIds).toEqual(daily.sourceIds);
    expect(outcome.status).toBe('succeeded');
    // 权限读取互不依赖，由现有连接池限制并发。
    await Promise.all(
      [f.root, f.leader, f.owner, f.outsider, f.manager, f.admin].map(
        async (actor) => {
          const api = f.api(actor).aiSummary;
          const [dailyAccess, weeklyAccess] = await Promise.all([
            api.get({ kind: 'daily', audience, date }).then(
              () => true,
              () => false,
            ),
            api.get(params(audience)).then(
              () => true,
              () => false,
            ),
          ]);
          expect(weeklyAccess).toBe(dailyAccess);
        },
      ),
    );
  }
});

test('risks outside the audience or in external-off scopes never enter the weekly input', async () => {
  const own = await issue('2026-11-09');
  const outside = await makeProject(testDb(), { rootOwnerId: f.root.userId });
  const other = await issue('2026-11-09', outside.id, f.leader.userId);
  const blocked = await issue('2026-11-09');
  await record({ riskItemId: own.id });
  await record({ riskItemId: blocked.id });
  await testDb()
    .insert(riskItemLinks)
    .values({ riskItemId: blocked.id, scopeId: f.unrelated.id });
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.unrelated.id));
  // other 对项目负责人（根负责人）和组长（处理人）都可读，
  // 但不属于本项目/本组；不能仅靠底层阅读权限代替受众范围。
  for (const audience of [
    scope(),
    { type: 'group' as const, id: f.group.id },
  ]) {
    const input = await (await def(audience)).load(testDb(), ctx(audience));
    expect(input.sourceIds).toContain(own.id);
    expect(input.sourceIds).not.toContain(other.id);
    expect(input.sourceIds).not.toContain(blocked.id);
    expect(input.excludedScopeCount).toBe(1);
  }
  const team: Audience = { type: 'team' };
  const input = await (await def(team)).load(testDb(), ctx(team));
  expect(input.sourceIds).toContain(other.id);
  expect(input.sourceIds).not.toContain(blocked.id);
});

test('plans exclude other audiences, external-off scopes and current exact references, across pages', async () => {
  const [otherItem] = await testDb()
    .insert(workItems)
    .values({
      scopeId: f.unrelated.id,
      title: '虚构其他工作项',
      type: 'task',
      ownerId: f.owner.userId,
    })
    .returning();
  if (!otherItem) throw new Error('未创建工作项');
  const other = await plan({
    workItemId: otherItem.id,
    detail: '不可外发计划',
  });
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.unrelated.id));
  const foreign = await plan({
    ownerId: f.outsider.userId,
    workItemId: null,
    detail: '非受众计划',
  });
  await testDb()
    .insert(weeklyPlanItems)
    .values(
      Array.from({ length: 101 }, (_, i) => ({
        ownerId: f.owner.userId,
        workItemId: f.task.id,
        weekStart: date,
        detail: `虚构计划 ${i}`,
      })),
    );
  for (const audience of [
    scope(),
    { type: 'group' as const, id: f.group.id },
  ]) {
    const input = await (await def(audience)).load(testDb(), ctx(audience));
    expect(input.sourceIds).toHaveLength(101);
    expect(input.sourceIds).not.toContain(other.id);
    expect(input.sourceIds).not.toContain(foreign.id);
  }
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.refProject.id));
  expect((await (await def()).load(testDb(), ctx())).sourceIds).toEqual([]);
});

test('weekly versions preserve checks, detect changes and hide revoked plan evidence', async () => {
  const p = await plan();
  expect(
    (
      await run({
        ...empty,
        planNotes: [{ planItemId: p.id, note: '虚构进展' }],
      })
    ).status,
  ).toBe('succeeded');
  expect((await view()).stale).toBe(false);
  await f.api(f.owner).plan.complete({ id: p.id, expectedVersion: 1 });
  const old = await view();
  expect(old.stale).toBe(true);
  expect(old.planChecks?.[0]?.completed).toBe(false);
  expect((await run()).status).toBe('succeeded');
  expect((await view()).version).toBe(2);
  expect((await view()).planChecks?.[0]?.completed).toBe(true);
  expect((await view(scope(), 1)).planChecks?.[0]?.completed).toBe(false);
  expect(await f.api(f.root).aiSummary.versions(params())).toHaveLength(2);
  await testDb()
    .update(weeklyPlanItems)
    .set({ workItemId: null, ownerId: f.outsider.userId })
    .where(eq(weeklyPlanItems.id, p.id));
  const hidden = await f.api(f.root).aiSummary.get({ ...params(), version: 1 });
  expect(hidden.planChecks).toEqual([]);
  expect('planNotes' in hidden.content && hidden.content.planNotes).toEqual([]);
});

test('weekly regeneration only queues, respects pause and rechecks the initiator', async () => {
  const audience: Audience = { type: 'group', id: f.group.id };
  await record();
  const queued = await f.api(f.leader).aiSummary.regenerate(params(audience));
  expect(await testDb().select().from(agentRuns)).toHaveLength(0);
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.leader.userId));
  const llm = new FakeLlm(() => JSON.stringify(empty));
  await processAgentQueue(
    testDb(),
    testAgentDb(),
    llm,
    new Date(Date.now() + 1000),
  );
  expect(llm.calls).toHaveLength(0);
  const [failed] = await testDb()
    .select()
    .from(agentJobs)
    .where(eq(agentJobs.id, queued.jobId));
  expect(failed?.status).toBe('failed');
  expect((await view(audience)).state).toBe('failed');
  await testDb()
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_feature_weekly_summary'));
  await expect(
    f.api(f.manager).aiSummary.regenerate(params()),
  ).rejects.toMatchObject({ cause: { code: 'INVALID_STATE' } });
  expect((await view()).state).toBe('paused');
});

test('retrying a failed weekly schedule retains its original week and is idempotent', async () => {
  await record();
  const [failed] = await testDb()
    .insert(jobRuns)
    .values({
      job: 'ai_weekly_summary',
      runKey: date,
      status: 'failed',
      createdAt: new Date('2026-11-12T17:00:00+08:00'),
    })
    .returning();
  if (!failed) throw new Error('未创建失败任务');
  const input = { id: failed.id, expectedVersion: failed.version };
  const key = randomUUID();
  const now = new Date('2026-11-19T17:00:00+08:00');
  await rerun(testDb(), f.admin, input, key, now);
  await rerun(testDb(), f.admin, input, key, now);
  const queued = await testDb().select().from(agentJobs);
  expect(queued).toHaveLength(4);
  expect(queued.every((j) => j.params.date === date)).toBe(true);
});

test('weekly generation uses the configured weekly highlight limit', async () => {
  const r = await record();
  const settings = f.api(f.admin).admin.aiSettings;
  const row = (await settings.get()).find(
    (s) => s.key === 'weekly_highlight_limit',
  );
  if (!row) throw new Error('缺少周上限');
  const changed = await settings.set({
    key: row.key,
    version: row.version,
    value: '1',
  });
  try {
    const result = await run({
      ...empty,
      highlights: ['周内交付', '后续进展'].map((text) => ({
        text,
        why: '虚构影响',
        citations: [r.id],
      })),
    });
    expect(result.reason).toContain('truncated_highlights=1');
    expect((await view()).content.highlights?.map((h) => h.text)).toEqual([
      '周内交付',
    ]);
  } finally {
    await settings.set({
      key: row.key,
      version: changed.version,
      value: row.value,
    });
  }
});

test('weekly plan badges freeze facts without editing the saved highlight or group text', async () => {
  const p = await plan({ detail: '样机交付' });
  const done = await plan({
    detail: '台架验收',
    completed: true,
    completedAt: new Date(),
  });
  const texts = [
    '样机交付计划已完成 100%。',
    '台架验收已完成而样机交付尚未完成。',
  ];
  const highlights = texts.map((text, i) => ({
    text,
    why: '  原因：完成了首轮校验，仍需复核。  ',
    citations: i ? [done.id, p.id] : [p.id],
  }));
  const progress = [
    {
      title: '校验',
      scopeId: null,
      text: '  已完成 100%。等待复核。保留此句。  ',
      citations: [p.id, done.id],
    },
  ];
  expect((await run({ ...empty, highlights, progress })).status).toBe(
    'succeeded',
  );
  await f.api(f.owner).plan.complete({ id: p.id, expectedVersion: 1 });
  const [saved] = await testDb().select().from(agentSummaries);
  const no = { planItemId: p.id, title: p.detail, completed: false };
  const yes = { planItemId: done.id, title: done.detail, completed: true };
  for (const content of [saved?.content, (await view(scope(), 1)).content]) {
    expect(content?.highlights).toMatchObject([
      { ...highlights[0], planStatuses: [no] },
      { ...highlights[1], planStatuses: [yes, no] },
    ]);
    expect(content?.progress).toMatchObject([
      {
        text: progress[0]?.text,
        citations: [p.id, done.id],
        planStatuses: [no, yes],
      },
    ]);
  }
});

test('progress uses ownership of all cited records, plans and issues', async () => {
  const team: Audience = { type: 'team' };
  const r = await record();
  const another = await record();
  const a = await plan();
  const task = await makeWorkItem(testDb(), {
    scopeId: f.unrelated.id,
    ownerId: f.owner.userId,
  });
  const b = await plan({ workItemId: task.id, detail: '乙项目周计划' });
  const risk = await issue(date, f.unrelated.id);
  const groups = [
    [r.id, b.id],
    [a.id, b.id],
    [a.id, risk.id],
    [another.id, risk.id],
  ].map((citations, i) => ({
    title: '甲项目',
    scopeId: null,
    text: `跨项目原文 ${i}。`,
    citations,
  }));
  expect((await run({ ...empty, progress: groups }, team)).status).toBe(
    'succeeded',
  );
  expect((await view(team)).content.progress).toMatchObject(
    groups.map((g) => ({ ...g, title: '跨项目' })),
  );
  expect((await view(team)).stale).toBe(false);
  // 只移动乙计划的关联工作项；日报、计划、问题本身都没有更新。
  await testDb()
    .update(workItems)
    .set({ scopeId: f.scope.id })
    .where(eq(workItems.id, task.id));
  expect((await view(team)).stale).toBe(true);
});

test.each([6, 7])(
  'weekly detail splits only above six period records (%i)',
  async (count) => {
    const records = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        record({ workDate: i % 2 ? date : '2026-11-09' }),
      ),
    );
    const data = (await (await def()).load(testDb(), ctx())).data;
    expect(data).toMatchObject({
      scopeGroups: [{ recordCount: count, needsSplit: count > 6 }],
    });
    await run({
      ...empty,
      progress: ['样机', '台架'].map((title, i) => ({
        title,
        scopeId: null,
        text: '虚构测试',
        citations: records.filter((_, j) => j % 2 === i).map((r) => r.id),
      })),
    });
    expect((await view()).content.progress?.map((g) => g.title)).toEqual(
      count === 6
        ? [f.scope.name]
        : [`${f.scope.name} · 样机`, `${f.scope.name} · 台架`],
    );
  },
);

test('a group with an unscoped record uses the sole known issue scope, without trusting the model title', async () => {
  const team: Audience = { type: 'team' };
  const r = await record({ workItemId: null });
  const risk = await issue(date, f.unrelated.id);
  await run(
    {
      ...empty,
      progress: [
        {
          title: '模型误填的项目',
          scopeId: null,
          text: '根据问题和记录核对。',
          citations: [r.id, risk.id],
        },
      ],
    },
    team,
  );
  const [saved] = await testDb().select().from(agentSummaries);
  expect(saved?.content.progress?.[0]).toMatchObject({
    scopeId: f.unrelated.id,
    title: f.unrelated.name,
  });
});
