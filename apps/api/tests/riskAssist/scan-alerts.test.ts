import { randomUUID } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { runAgentTask } from '../../src/core/agent/run.js';
import { agentRuns } from '../../src/core/agent/schema.js';
import { nextWorkday } from '../../src/core/calendar.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { alertRecipients } from '../../src/modules/alerts/recipients.js';
import { runAlertRules } from '../../src/modules/alerts/ruleJob.js';
import { alerts } from '../../src/modules/alerts/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import {
  type RiskCandidateContent,
  riskScanDef,
} from '../../src/modules/riskAssist/scan.js';
import {
  type ScanData,
  scanChanged,
} from '../../src/modules/riskAssist/scanInput.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

function first<T>(rows: T[]): T {
  if (rows[0] === undefined) throw new Error('缺少预期的虚构资料');
  return rows[0];
}
async function fixture() {
  const db = testDb();
  const day1 = await nextWorkday(db, '2026-12-05');
  const day2 = await nextWorkday(db, day1);
  const date = await nextWorkday(db, day2);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(`${date}T10:00:00+08:00`));
  const { userId } = await makeUser(db, { mustChangePassword: false });
  const scope = await makeProject(db, {
    rootOwnerId: userId,
    status: 'active',
  });
  const item = await makeWorkItem(db, { scopeId: scope.id, ownerId: userId });
  const records = await db
    .insert(workRecords)
    .values(
      [day1, day2].map((workDate) => ({
        ownerId: userId,
        createdBy: userId,
        updatedBy: userId,
        workDate,
        workItemId: item.id,
        doneText: '虚构设备停运',
      })),
    )
    .returning();
  const risk = first(
    await db
      .insert(riskItems)
      .values({ kind: 'risk', title: '虚构事项', handlerId: userId })
      .returning(),
  );
  await db
    .insert(riskItemLinks)
    .values({ riskItemId: risk.id, scopeId: scope.id });
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(
      inArray(appSettings.key, [
        'ai_enabled',
        'ai_feature_alerts',
        'ai_feature_risk_assist',
      ]),
    );
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
  return { db, scope, item, records, risk, userId, date };
}
let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

function candidate(
  d: ScanData,
  patch: Partial<RiskCandidateContent> = {},
): RiskCandidateContent {
  const target = first(d.items.length ? d.items : d.dueItems).id;
  return {
    kind: 'risk',
    title: '虚构模型正文',
    scenario: 'resource_unavailable',
    primaryTargetId: target,
    facts: [{ text: '虚构模型事实', citations: d.records.map((r) => r.id) }],
    impact: '虚构影响',
    suggestedLevel: 'L3',
    levelReason: '虚构理由',
    suggestedResponse: '核实设备',
    respondBy: '验收前',
    unknowns: '恢复时间待确认',
    affectedIds: [],
    targetIds: [target],
    ...patch,
  };
}
async function scan(
  output: (d: ScanData) => unknown[],
  duringGeneration?: () => Promise<void>,
  scopeId = f.scope.id,
) {
  const llm = new FakeLlm((messages) =>
    JSON.stringify({
      candidates: output(JSON.parse(messages[1]?.content.split('\n')[1] ?? '')),
    }),
  );
  if (duringGeneration) {
    const complete = llm.complete.bind(llm);
    vi.spyOn(llm, 'complete').mockImplementation(async (...args) => {
      await duringGeneration();
      return complete(...args);
    });
  }
  const params = { scopeId, date: f.date };
  const run = await runAgentTask(
    f.db,
    testAgentDb(),
    llm,
    riskScanDef(scopeId, f.date),
    { initiatorId: null, params },
  );
  return {
    run,
    input: () =>
      JSON.parse(llm.calls[0]?.[1]?.content.split('\n')[1] ?? '') as ScanData,
  };
}
async function alert(patch: Partial<typeof alerts.$inferInsert> = {}) {
  return first(
    await f.db
      .insert(alerts)
      .values({
        scopeId: f.scope.id,
        objectId: f.item.id,
        scenario: 'dependency_stalled',
        origin: 'rule',
        state: 'open',
        baseLevel: 'L2',
        level: 'L2',
        ...patch,
      })
      .returning(),
  );
}
const suggestions = () =>
  f.db
    .select()
    .from(agentSuggestions)
    .where(eq(agentSuggestions.subjectId, f.scope.id));
const scopeAlerts = () =>
  f.db.select().from(alerts).where(eq(alerts.scopeId, f.scope.id));
function falseAlarm(days: number) {
  return {
    state: 'false_alarm',
    falseAlarmBy: f.userId,
    falseAlarmLevel: 'L1',
    falseAlarmReason: '虚构误报原因',
    falseAlarmAt: new Date(Date.now() - days * 86_400_000),
  } as const;
}

test('scan input lists open and registered alerts and recent false alarms without any Id-suffixed fact keys', async () => {
  const target = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.userId,
  });
  const dismissed = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.userId,
  });
  await alert({
    objectId: target.id,
    ruleFacts: {
      keyNodeId: target.id,
      upstream: [
        { itemId: target.id, dependencyId: f.item.id, overdueWorkdays: 4 },
        { itemId: f.item.id, dependencyId: target.id, overdueWorkdays: 7 },
      ],
    },
  });
  await alert({
    scenario: 'acceptance_failed',
    state: 'registered',
    riskItemId: f.risk.id,
    content: { title: '旧解释' },
    ruleFacts: { revisionId: target.id },
  });
  await alert({ objectId: dismissed.id, ...falseAlarm(14) });
  await alert({ ...falseAlarm(15) });
  const { run, input } = await scan(() => []);
  expect(run.status).toBe('succeeded');
  const d = input();
  const alias = (title: string) => d.items.find((i) => i.title === title)?.id;
  expect(d.alerts).toHaveLength(2);
  expect(d.alerts).toEqual(
    expect.arrayContaining([
      {
        objectId: alias(target.title),
        scenario: 'dependency_stalled',
        stage: null,
        origin: 'rule',
        baseLevel: 'L2',
        level: 'L2',
        explained: false,
        facts: { stalledUpstreamCount: 2, maxOverdueWorkdays: 7 },
      },
      {
        objectId: alias(f.item.title),
        scenario: 'acceptance_failed',
        stage: null,
        origin: 'rule',
        baseLevel: 'L2',
        level: 'L2',
        explained: true,
        facts: {},
      },
    ]),
  );
  expect(d.falseAlarms).toEqual([
    {
      objectId: alias(dismissed.title),
      scenario: 'dependency_stalled',
      reason: '虚构误报原因',
    },
  ]);
});

test('a newly raised rule alert counts as a change for scanChanged', async () => {
  expect((await scan(() => [])).run.status).toBe('succeeded');
  const changed = () => scanChanged(f.db, f.scope.id, [], f.date);
  expect(await changed()).toBe(false);
  const row = await alert({ origin: 'model', scenario: 'root_decision' });
  expect(await changed()).toBe(false);
  await f.db
    .update(alerts)
    .set({
      origin: 'rule',
      scenario: 'dependency_stalled',
      raisedAt: sql`clock_timestamp()`,
    })
    .where(eq(alerts.id, row.id));
  expect(await changed()).toBe(true);
});

test('saving routes one suggestion to an explanation, one to a model alert and one to a candidate', async () => {
  const rule = await alert();
  const { run } = await scan((d) => [
    candidate(d, { scenario: 'dependency_stalled' }),
    candidate(d),
    candidate(d, { scenario: 'other' }),
  ]);
  expect(run.status).toBe('succeeded');
  const rows = await scopeAlerts();
  expect(rows).toHaveLength(2);
  const ids = f.records.map((r) => r.id);
  for (const row of rows) {
    expect(row.evidenceIds).toEqual(ids);
    expect([...row.aiSourceIds].sort()).toEqual(
      [f.item.id, f.risk.id, ...ids].sort(),
    );
    expect(row.runId).toBe(run.runId);
    expect(row.content).toMatchObject({
      scenario: row.scenario,
      primaryTargetId: f.item.id,
      respondBy: '验收前',
      suggestedLevel: 'L3',
      title: '虚构模型正文',
    });
  }
  expect(rows.find((r) => r.id === rule.id)).toMatchObject({
    level: 'L3',
    version: 2,
  });
  expect(rows.find((r) => r.origin === 'model')).toMatchObject({
    level: 'L2',
    baseLevel: 'L2',
    stage: null,
    state: 'open',
  });
  expect(await suggestions()).toMatchObject([
    { content: { scenario: 'other' }, evidenceIds: ids },
  ]);
});

test('an alert that was resolved before save falls back to a candidate', async () => {
  const row = await alert();
  const { run, input } = await scan(
    (d) => [candidate(d, { scenario: 'dependency_stalled' })],
    async () => {
      await f.db
        .update(alerts)
        .set({ state: 'resolved' })
        .where(eq(alerts.id, row.id));
    },
  );
  expect(run.status).toBe('succeeded');
  expect(input().alerts).toHaveLength(1);
  expect(await scopeAlerts()).toMatchObject([
    { state: 'resolved', content: null },
  ]);
  expect(await suggestions()).toMatchObject([
    { content: { scenario: 'dependency_stalled' } },
  ]);
});

test('an unknown primaryTargetId alias does not fail the run', async () => {
  const { run } = await scan((d) => [
    candidate(d, { primaryTargetId: 'r999' }),
  ]);
  expect(run.status).toBe('partial');
  expect(await suggestions()).toMatchObject([
    { content: { primaryTargetId: null } },
  ]);
});

test('alert audits and agent_runs carry no model text', async () => {
  const rule = await alert();
  const { run } = await scan((d) => [
    candidate(d),
    candidate(d, { scenario: rule.scenario }),
  ]);
  const events = await f.db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectType, 'alert'),
        eq(auditEvents.reason, run.runId),
      ),
    );
  expect(events.map((e) => e.action).sort()).toEqual([
    'alert.create',
    'alert.explain',
  ]);
  for (const event of events) {
    expect(event.after).toMatchObject({
      level: event.action === 'alert.create' ? 'L2' : 'L3',
      runId: run.runId,
      state: 'open',
    });
    for (const snapshot of [event.before, event.after]) {
      if (snapshot)
        expect(
          Object.keys(snapshot).every((key) =>
            [
              'id',
              'scopeId',
              'objectId',
              'scenario',
              'level',
              'state',
              'runId',
            ].includes(key),
          ),
        ).toBe(true);
    }
  }
  const stored = first(
    await f.db.select().from(agentRuns).where(eq(agentRuns.id, run.runId)),
  );
  expect(stored.promptVersion).toBe('risk-scan-v3');
  expect(JSON.stringify([events, stored])).not.toContain('虚构');
});

test('an uncleared closed registration suppresses even L3 and an old rule false alarm can reopen across scopes', async () => {
  const oldScope = await makeProject(f.db, { rootOwnerId: f.userId });
  await f.db
    .update(riskItems)
    .set({ status: 'closed', closeResult: '虚构事项已处理' })
    .where(eq(riskItems.id, f.risk.id));
  const closed = await alert({
    scopeId: oldScope.id,
    state: 'resolved',
    riskItemId: f.risk.id,
  });
  const dismissed = await alert({
    scopeId: oldScope.id,
    scenario: 'acceptance_failed',
    ...falseAlarm(20),
    falseAlarmLevel: 'L2',
  });
  const { run } = await scan((d) => [
    candidate(d, { scenario: closed.scenario }),
    candidate(d, { scenario: dismissed.scenario }),
  ]);
  expect(run.status).toBe('succeeded');
  expect(await suggestions()).toEqual([]);
  const rows = await f.db
    .select()
    .from(alerts)
    .where(inArray(alerts.id, [closed.id, dismissed.id]));
  expect(rows.find((r) => r.id === closed.id)).toEqual(closed);
  expect(rows.find((r) => r.id === dismissed.id)).toMatchObject({
    state: 'open',
    level: 'L3',
    runId: run.runId,
    falseAlarmAt: null,
    falseAlarmLevel: null,
    falseAlarmBy: null,
    falseAlarmReason: null,
  });
});

test('repeated soft signals in one save update the same alert and preserve its highest level', async () => {
  const { run } = await scan((d) => [
    candidate(d),
    candidate(d, { title: '第二份解释', suggestedLevel: 'L1' }),
  ]);
  expect(run.status).toBe('succeeded');
  expect(await scopeAlerts()).toMatchObject([
    { level: 'L2', version: 2, content: { title: '第二份解释' } },
  ]);
});

test('concurrent scans of a new model key both save into a single alert', async () => {
  let arrived = 0;
  let release!: () => void;
  const bothGenerated = new Promise<void>((resolve) => {
    release = resolve;
  });
  const concurrentScan = () =>
    scan(
      (d) => [candidate(d)],
      async () => {
        if (++arrived === 2) release();
        await bothGenerated;
      },
    );
  const results = await Promise.all([concurrentScan(), concurrentScan()]);
  expect(results.map((r) => r.run.status)).toEqual(['succeeded', 'succeeded']);
  expect(await scopeAlerts()).toMatchObject([
    { origin: 'model', version: 2, level: 'L2' },
  ]);
  expect(await suggestions()).toEqual([]);
});

test('a mixed scan waits before locking its scope while rules migrate the lower-ID model alert', async () => {
  const oldScope = await makeProject(f.db, { rootOwnerId: f.userId });
  const [modelId, ruleId] = [randomUUID(), randomUUID()].sort();
  const model = await alert({
    id: modelId,
    scopeId: oldScope.id,
    origin: 'model',
    scenario: 'root_decision',
  });
  const rule = await alert({
    id: ruleId,
    scenario: 'key_node_schedule',
    stage: 'overdue',
  });
  await f.db
    .update(workItems)
    .set({
      isExternalCommitment: true,
      plannedDue: first(f.records).workDate,
    })
    .where(eq(workItems.id, f.item.id));
  let rules: Promise<void> | undefined;
  let saving: ReturnType<typeof scan> | undefined;
  try {
    await f.db.transaction(async (tx) => {
      // 暂停持有后台任务锁的规则任务，确认扫描保存遇到的第一把锁。
      const lock = await tx.execute<{ pid: number }>(sql`
        select pg_backend_pid() as pid from scopes where id=${f.scope.id} for update`);
      const holder = first(lock.rows).pid;
      rules = runAlertRules(f.db, new Date());
      const rulesPid = await vi.waitUntil(
        async () => {
          const result = await f.db.execute<{
            pid: number;
          }>(sql`select pid from pg_stat_activity
          where datname=current_database() and ${holder}::int=any(pg_blocking_pids(pid))`);
          return result.rows[0]?.pid;
        },
        { timeout: 5000, interval: 20 },
      );
      saving = scan((d) =>
        [model, rule].map(({ scenario }) => candidate(d, { scenario })),
      );
      const waiter = await vi.waitUntil(
        async () => {
          const result = await testAgentDb().execute<{
            usename: string;
            wait_event: string;
            blockers: number[];
          }>(sql`
          select usename, wait_event, pg_blocking_pids(pid) as blockers from pg_stat_activity
          where datname=current_database() and usename=current_user and wait_event_type='Lock'`);
          return result.rows[0];
        },
        { timeout: 5000, interval: 20 },
      );
      expect(waiter).toMatchObject({
        usename: 'teamhub_agent',
        wait_event: 'advisory',
        blockers: [rulesPid],
      });
    });
  } finally {
    await Promise.all([rules, saving]);
  }
  const result = await saving;
  expect.assert(result);
  expect(result.run.status).toBe('succeeded');
  const saved = await scopeAlerts();
  expect(new Set(saved.map((a) => a.id))).toEqual(new Set([model.id, rule.id]));
  for (const row of saved)
    expect(row).toMatchObject({ state: 'open', runId: result.run.runId });
  expect(
    await f.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, model.id)),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        actorType: 'system',
        before: expect.objectContaining({ scopeId: oldScope.id }),
        after: expect.objectContaining({ scopeId: f.scope.id }),
      }),
    ]),
  );
});

test('a model false alarm suppresses through day 14 and permits a new alert after expiry', async () => {
  const dismissed = await alert({
    scenario: 'resource_unavailable',
    origin: 'model',
    ...falseAlarm(14),
    falseAlarmLevel: 'L2',
  });
  const expired = await alert({
    scenario: 'root_decision',
    origin: 'model',
    ...falseAlarm(15),
    falseAlarmLevel: 'L2',
  });
  const { run } = await scan((d) => [
    candidate(d),
    candidate(d, { scenario: 'root_decision' }),
  ]);
  expect(run.status).toBe('succeeded');
  const rows = await scopeAlerts();
  expect(rows).toHaveLength(3);
  expect(rows).toEqual(
    expect.arrayContaining([
      dismissed,
      expired,
      expect.objectContaining({
        scenario: 'root_decision',
        state: 'open',
        level: 'L2',
      }),
    ]),
  );
  expect(await suggestions()).toEqual([]);
});

test('the root can revoke the new model false alarm once the previous suppression expires', async () => {
  const old = await alert({
    scenario: 'resource_unavailable',
    origin: 'model',
    ...falseAlarm(14),
    falseAlarmLevel: 'L2',
  });
  vi.setSystemTime(Date.now() + 1);
  expect((await scan((d) => [candidate(d)])).run.status).toBe('succeeded');
  const next = first((await scopeAlerts()).filter((row) => row.id !== old.id));
  expect(next).toMatchObject({
    origin: 'model',
    state: 'open',
    objectId: old.objectId,
    scenario: old.scenario,
  });
  const api = callerFor(f.db, { userId: f.userId, roles: [] }).alert;
  const dismissed = await api.markFalseAlarm({
    id: next.id,
    expectedVersion: next.version,
    reason: '虚构核查结果',
  });
  await api.revokeFalseAlarm({
    id: next.id,
    expectedVersion: dismissed.version,
  });
  expect(await scopeAlerts()).toHaveLength(2);
  expect(await scopeAlerts()).toEqual(
    expect.arrayContaining([
      old,
      expect.objectContaining({
        id: next.id,
        state: 'open',
        falseAlarmAt: null,
        version: dismissed.version + 1,
      }),
    ]),
  );
});

test('a corroborated suggestion for a model alert retired during generation becomes a candidate', async () => {
  const scheduledDay = await nextWorkday(f.db, '2026-11-21');
  const scheduledAt = new Date(`${scheduledDay}T10:00:00+08:00`);
  const row = await alert({
    origin: 'model',
    scenario: 'resource_unavailable',
    updatedAt: new Date(scheduledAt.getTime() - 15 * 86_400_000),
  });
  const { run, input } = await scan(
    (d) => [candidate(d)],
    () => runAlertRules(f.db, scheduledAt),
  );
  expect(run.status).toBe('succeeded');
  expect(input().alerts).toMatchObject([{ scenario: row.scenario }]);
  const stored = first(
    await f.db.select().from(agentRuns).where(eq(agentRuns.id, run.runId)),
  );
  expect(scheduledAt.getTime()).toBeLessThan(stored.startedAt.getTime());
  expect(await scopeAlerts()).toMatchObject([
    { id: row.id, state: 'stale', updatedAt: scheduledAt, content: null },
  ]);
  expect(await suggestions()).toMatchObject([
    { content: { scenario: 'resource_unavailable' } },
  ]);
});

test('a target moved during generation can neither create nor update an alert in the old scope', async () => {
  const destination = await makeProject(f.db, {
    rootOwnerId: f.userId,
    status: 'active',
  });
  const existing = await alert({ origin: 'model', scenario: 'root_decision' });
  const { run } = await scan(
    (d) => [candidate(d), candidate(d, { scenario: existing.scenario })],
    async () => {
      await f.db
        .update(workItems)
        .set({ scopeId: destination.id })
        .where(eq(workItems.id, f.item.id));
    },
  );
  expect(run.status).toBe('succeeded');
  expect(
    await f.db.select().from(alerts).where(eq(alerts.objectId, f.item.id)),
  ).toEqual([existing]);
  const rows = await suggestions();
  expect(rows).toHaveLength(2);
  for (const row of rows)
    expect(row.content).toMatchObject({
      primaryTargetId: null,
      targetIds: [f.scope.id],
    });
});

test.each(['open', 'false_alarm'] as const)(
  'a moved model alert originally %s keeps its ID and follows the new root on save',
  async (state) => {
    const root = await makeUser(f.db);
    const destination = await makeProject(f.db, {
      rootOwnerId: root.userId,
      status: 'active',
    });
    const existing = await alert({
      scenario: 'resource_unavailable',
      origin: 'model',
      baseLevel: 'L1',
      level: 'L1',
      ...(state === 'false_alarm' && falseAlarm(1)),
    });
    await f.db
      .update(workItems)
      .set({ scopeId: destination.id })
      .where(eq(workItems.id, f.item.id));
    const { run } = await scan(
      (d) => [candidate(d)],
      undefined,
      destination.id,
    );
    expect(run.status).toBe('succeeded');
    const rows = await f.db
      .select()
      .from(alerts)
      .where(eq(alerts.objectId, f.item.id));
    expect(rows).toMatchObject([
      { id: existing.id, scopeId: destination.id, state: 'open', level: 'L2' },
    ]);
    const saved = first(rows);
    expect(await alertRecipients(f.db, saved, saved.level)).toEqual([
      { userId: root.userId, canReadObject: true },
    ]);
    expect(
      await f.db
        .select()
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.objectId, existing.id),
            eq(auditEvents.reason, run.runId),
          ),
        ),
    ).toMatchObject([
      {
        action: state === 'open' ? 'alert.explain' : 'alert.reopen',
        before: { id: existing.id, scopeId: f.scope.id },
        after: { id: existing.id, scopeId: destination.id },
      },
    ]);
  },
);

test('a false alarm marked during generation sends the seen suggestion to a candidate even at a higher level', async () => {
  const row = await alert({
    origin: 'model',
    scenario: 'resource_unavailable',
    baseLevel: 'L1',
    level: 'L1',
  });
  const { run, input } = await scan(
    (d) => [candidate(d)],
    async () => {
      await f.db.update(alerts).set(falseAlarm(0)).where(eq(alerts.id, row.id));
    },
  );
  expect(run.status).toBe('succeeded');
  expect(input().alerts).toMatchObject([{ scenario: row.scenario }]);
  expect(await scopeAlerts()).toMatchObject([
    { id: row.id, state: 'false_alarm', content: null },
  ]);
  expect(await suggestions()).toMatchObject([
    { content: { scenario: row.scenario } },
  ]);
});

test('moving one same-author same-day record to a rest day during generation does not corroborate the input', async () => {
  const { workDate } = first(f.records);
  const changedId = first(f.records.slice(1)).id;
  await f.db
    .update(workRecords)
    .set({ workDate })
    .where(eq(workRecords.id, changedId));
  const { run, input } = await scan(
    (d) => [candidate(d)],
    async () => {
      await f.db
        .update(workRecords)
        .set({ workDate: '2026-12-05' })
        .where(eq(workRecords.id, changedId));
    },
  );
  expect(run.status).toBe('succeeded');
  expect(input().records.map((r) => r.workDate)).toEqual([workDate, workDate]);
  expect(await scopeAlerts()).toEqual([]);
  expect(await suggestions()).toMatchObject([
    { content: { scenario: 'resource_unavailable' } },
  ]);
});

test('registration during generation keeps the risk link while saving the explanation', async () => {
  const row = await alert();
  const { run } = await scan(
    (d) => [candidate(d, { scenario: row.scenario })],
    async () => {
      await f.db
        .update(alerts)
        .set({ state: 'registered', riskItemId: f.risk.id })
        .where(eq(alerts.id, row.id));
    },
  );
  expect(run.status).toBe('succeeded');
  expect(await scopeAlerts()).toMatchObject([
    {
      id: row.id,
      state: 'registered',
      riskItemId: f.risk.id,
      level: 'L3',
      runId: run.runId,
    },
  ]);
  expect(await suggestions()).toEqual([]);
});

test('disabling alerts during generation keeps corroborated signals as candidates', async () => {
  const { run } = await scan(
    (d) => [candidate(d)],
    async () => {
      await f.db
        .update(appSettings)
        .set({ value: 'false' })
        .where(eq(appSettings.key, 'ai_feature_alerts'));
    },
  );
  expect(run.status).toBe('succeeded');
  expect(await scopeAlerts()).toEqual([]);
  expect(await suggestions()).toMatchObject([
    { content: { scenario: 'resource_unavailable' } },
  ]);
});

test('the scan explains the new overdue alert after a same-key registration closes', async () => {
  const node = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.userId,
    type: 'milestone',
    acceptanceOwnerId: f.userId,
    plannedDue: first(f.records).workDate,
  });
  const old = await alert({
    objectId: node.id,
    scenario: 'key_node_schedule',
    stage: 'due',
    level: 'L1',
    baseLevel: 'L1',
    state: 'registered',
    riskItemId: f.risk.id,
  });
  await f.db
    .update(riskItems)
    .set({ status: 'closed', closeResult: '已核实' })
    .where(eq(riskItems.id, f.risk.id));
  await runAlertRules(f.db, new Date());
  const rows = await scopeAlerts();
  expect(rows.find((r) => r.id === old.id)).toMatchObject({
    state: 'resolved',
    conditionClearedAt: null,
  });
  const fresh = first(rows.filter((r) => r.id !== old.id));
  expect(fresh).toMatchObject({
    state: 'open',
    stage: 'overdue',
    baseLevel: 'L2',
  });
  const { run } = await scan((d) => [
    candidate(d, {
      scenario: 'key_node_schedule',
      primaryTargetId: first(d.dueItems).id,
    }),
  ]);
  expect(run.status).toBe('succeeded');
  expect((await scopeAlerts()).find((r) => r.id === fresh.id)).toMatchObject({
    content: { title: '虚构模型正文' },
    runId: run.runId,
    level: 'L3',
  });
});

test('model facts reuse visible milestone counts and disclose overdue days only for local upstream work', async () => {
  const hidden = await makeProject(f.db, {
    rootOwnerId: f.userId,
    externalAiAllowed: false,
  });
  const node = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.userId,
    type: 'milestone',
    acceptanceOwnerId: f.userId,
    plannedDue: f.date,
  });
  await f.db.insert(riskItemLinks).values([
    { riskItemId: f.risk.id, scopeId: hidden.id },
    { riskItemId: f.risk.id, workItemId: node.id },
  ]);
  await f.db
    .update(riskItems)
    .set({ blocksClosure: true, judgedBy: f.userId, judgedAt: new Date() })
    .where(eq(riskItems.id, f.risk.id));
  await f.db
    .update(workItems)
    .set({ isExternalCommitment: true, plannedDue: f.date })
    .where(eq(workItems.id, f.item.id));
  const own = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.userId,
    plannedDue: await nextWorkday(f.db, '2026-12-02'),
  });
  const peer = await makeWorkItem(f.db, {
    scopeId: hidden.id,
    ownerId: f.userId,
    plannedDue: await nextWorkday(f.db, '2026-11-21'),
  });
  await f.db.insert(dependencies).values(
    [own, peer].map((i) => ({
      upstreamId: i.id,
      downstreamId: f.item.id,
      createdBy: f.userId,
    })),
  );
  await runAlertRules(f.db, new Date());
  const stored = await scopeAlerts();
  expect(
    stored.find((a) => a.objectId === node.id)?.ruleFacts.blockingRisks,
  ).toBe(1);
  expect(
    stored.find(
      (a) => a.objectId === f.item.id && a.scenario === 'key_node_schedule',
    )?.ruleFacts.unmetUpstream,
  ).toBe(2);
  const { run, input } = await scan(() => []);
  expect(run.status).toBe('succeeded');
  const data = input();
  const milestone = first(data.dueItems.filter((i) => i.type === 'milestone'));
  expect(milestone.milestone).toMatchObject({
    blockingRisks: 0,
    undecidedRisks: 0,
  });
  expect
    .soft(data.alerts.find((a) => a.objectId === milestone.id)?.facts)
    .toMatchObject({ ...milestone.milestone });
  expect
    .soft(
      data.alerts.find(
        (a) =>
          a.objectId !== milestone.id && a.scenario === 'key_node_schedule',
      )?.facts.unmetUpstream,
    )
    .toBe(1);
  expect
    .soft(data.alerts.find((a) => a.scenario === 'dependency_stalled')?.facts)
    .toEqual({ stalledUpstreamCount: 1, maxOverdueWorkdays: 3 });
  expect(JSON.stringify(data)).not.toContain(hidden.name);
  expect(JSON.stringify(data)).not.toContain(peer.title);
});

test.each([false, true])(
  'only scan-visible blockers in the commitment subtree contribute to openBlocker (outbound allowed: %s)',
  async (allowed) => {
    const other = await makeProject(f.db, {
      rootOwnerId: f.userId,
      externalAiAllowed: allowed,
    });
    const child = await makeWorkItem(f.db, {
      scopeId: f.scope.id,
      parentId: f.item.id,
      ownerId: f.userId,
    });
    await f.db
      .update(workItems)
      .set({ isExternalCommitment: true, plannedDue: f.date })
      .where(eq(workItems.id, f.item.id));
    await f.db
      .update(riskItems)
      .set({ blocksClosure: true, judgedBy: f.userId, judgedAt: new Date() })
      .where(eq(riskItems.id, f.risk.id));
    await f.db.insert(riskItemLinks).values([
      { riskItemId: f.risk.id, workItemId: child.id },
      { riskItemId: f.risk.id, scopeId: other.id },
    ]);
    const unrelated = first(
      await f.db
        .insert(riskItems)
        .values({
          kind: 'blocker',
          title: '虚构的其他阻断',
          handlerId: f.userId,
        })
        .returning(),
    );
    await f.db
      .insert(riskItemLinks)
      .values({ riskItemId: unrelated.id, scopeId: f.scope.id });
    await runAlertRules(f.db, new Date());
    expect(first(await scopeAlerts()).ruleFacts.openBlocker).toBe(true);
    const { run, input } = await scan(() => []);
    expect(run.status).toBe('succeeded');
    const data = input();
    expect(data.risks.some((r) => r.title === unrelated.title)).toBe(true);
    expect(data.risks.some((r) => r.title === f.risk.title)).toBe(allowed);
    expect(first(data.alerts).facts.openBlocker).toBe(allowed);
    expect(JSON.stringify(data)).not.toContain(other.name);
  },
);

test('the unmet condition count comes from the milestone in this scan', async () => {
  const milestone = await makeWorkItem(f.db, {
    scopeId: f.scope.id,
    ownerId: f.userId,
    type: 'milestone',
    acceptanceOwnerId: f.userId,
    plannedDue: f.date,
  });
  await alert({
    objectId: milestone.id,
    scenario: 'key_node_schedule',
    stage: 'due',
    ruleFacts: { unmetConditions: 2 },
  });
  const { input, run } = await scan(() => []);
  expect(run.status).toBe('succeeded');
  const data = input();
  expect(first(data.dueItems).milestone?.unmetConditions).toBe(0);
  expect(first(data.alerts).facts.unmetConditions).toBe(0);
});

test('a closed model registration allows revocation of a newer same-key model false alarm', async () => {
  const old = await alert({
    origin: 'model',
    scenario: 'resource_unavailable',
    state: 'registered',
    riskItemId: f.risk.id,
  });
  await f.db
    .update(riskItems)
    .set({ status: 'closed', closeResult: '已解决' })
    .where(eq(riskItems.id, f.risk.id));
  await runAlertRules(f.db, new Date());
  expect((await scopeAlerts()).find((r) => r.id === old.id)?.state).toBe(
    'resolved',
  );
  expect((await scan((d) => [candidate(d)])).run.status).toBe('succeeded');
  const fresh = first((await scopeAlerts()).filter((r) => r.id !== old.id));
  const api = callerFor(f.db, { userId: f.userId, roles: [] }).alert;
  const marked = await api.markFalseAlarm({
    id: fresh.id,
    expectedVersion: fresh.version,
    reason: '已核实',
  });
  await api.revokeFalseAlarm({ id: fresh.id, expectedVersion: marked.version });
  expect((await scopeAlerts()).find((r) => r.id === fresh.id)?.state).toBe(
    'open',
  );
});
