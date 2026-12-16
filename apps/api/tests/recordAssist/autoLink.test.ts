import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { appSettings, auditEvents, jobRuns } from '../../src/core/schema.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { runDueJobs } from '../../src/modules/jobs/runner.js';
import { users } from '../../src/modules/org/schema.js';
import {
  autoLinkCandidates,
  autoLinkRecord,
} from '../../src/modules/recordAssist/autoLink.js';
import { recordAssists } from '../../src/modules/recordAssist/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeWorkItem } from '../helpers/factory.js';
import { fixture } from '../records/fixture.js';

const now = new Date('2026-11-08T08:15:00+08:00');
const yesterday = new Date('2026-11-07T23:59:00+08:00');
const switchKey = 'ai_feature_record_auto_link';
const rollout = new Date('2026-11-05T12:00:00+08:00');
const inaccessible = { cause: { code: 'INACCESSIBLE' } };
let f: Awaited<ReturnType<typeof fixture>>;

function setting(key: string, value: string) {
  return testDb()
    .update(appSettings)
    .set({ value })
    .where(eq(appSettings.key, key));
}
beforeEach(async () => {
  f = await fixture(testDb());
  await setting('ai_enabled', 'true');
  await testDb()
    .update(appSettings)
    .set({ value: 'true', updatedAt: rollout })
    .where(eq(appSettings.key, switchKey));
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

function job() {
  const definition = jobDefinitions.find((j) => j.name === 'record_auto_link');
  expect(definition).toBeDefined();
  if (!definition) throw new Error('缺少默认绑定任务');
  return definition;
}

async function suggestion(
  recordId: string,
  {
    userId = f.owner.userId,
    workItem = f.task.id,
    createdAt = yesterday,
    recordVersion = 1,
  } = {},
) {
  const runId = randomUUID();
  const assistId = randomUUID();
  const agent = testAgentDb();
  await agent.insert(agentRuns).values({
    id: runId,
    initiatorId: userId,
    feature: 'record_assist',
    taskName: 'ai_record_assist',
    params: { recordId, recordVersion },
    promptVersion: 'fixture',
    status: 'succeeded',
  });
  await agent.insert(recordAssists).values({
    id: assistId,
    recordId,
    userId,
    runId,
    recordVersion,
    createdAt,
    linkStatus: 'pending',
    suggestions: { link: { workItem, reason: '虚构理由' } },
  });
  return { recordId, assistId, runId };
}
async function unlinked(actor = f.owner) {
  return (await f.api(actor).record.create({ ...f.fields(), workItemId: null }))
    .id;
}
function audits(recordId: string) {
  return testDb()
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectId, recordId),
        eq(auditEvents.action, 'record.autoLink'),
      ),
    );
}
async function saved(id: string) {
  const [row] = await testDb()
    .select()
    .from(workRecords)
    .where(eq(workRecords.id, id));
  return row;
}

test.each([
  ['08:30', '08:15'],
  ['08:16', '08:15'],
  ['08:15', '08:00'],
  ['07:45', '07:30'],
  ['00:05', '00:00'],
  ['00:00', '00:00'],
])(
  '0026 preserves summary time %s and initializes auto-link time to %s',
  async (summary, expected) => {
    const migration = await readFile(
      new URL('../../migrations/0026_record_auto_link.sql', import.meta.url),
      'utf8',
    );
    await testDb().transaction(async (tx) => {
      await tx.execute(
        sql`create temporary table app_settings (key text primary key, value text not null) on commit drop`,
      );
      await tx.execute(
        sql`create temporary table record_assists (link_status text check (link_status in ('pending', 'accepted', 'dismissed', 'superseded'))) on commit drop`,
      );
      await tx.execute(
        sql`insert into app_settings values ('summary_time', ${summary})`,
      );
      for (const statement of migration.split('--> statement-breakpoint'))
        await tx.execute(sql.raw(statement));
      expect(
        (
          await tx.execute(
            sql`select key, value from app_settings order by key`,
          )
        ).rows,
      ).toEqual([
        { key: 'ai_feature_record_auto_link', value: 'true' },
        { key: 'record_auto_link_time', value: expected },
        { key: 'summary_time', value: summary },
      ]);
    });
  },
);

test('ordinary history returns auto-link audit only to the author, including cursor pagination', async () => {
  const c = await suggestion(await unlinked());
  await autoLinkRecord(testDb(), now, c);
  const [audit] = await audits(c.recordId);
  if (!audit) throw new Error('缺少绑定审计');
  expect(JSON.parse(audit.reason ?? 'null')).toEqual({
    recordAssistId: c.assistId,
    runId: c.runId,
  });
  const author = await f.api().record.history({ id: c.recordId });
  expect(author.items.map((e) => e.action)).toEqual([
    'record.create',
    'record.autoLink',
  ]);
  expect(author.items[1]?.id).toBe(audit.id);
  for (const actor of [f.leader, f.manager, f.admin]) {
    const history = f.api(actor).record.history;
    const page = await history({ id: c.recordId, limit: 1 });
    expect(page.items.map((e) => e.action)).toEqual(['record.create']);
    expect(page.nextCursor).toBeNull();
    await expect(
      history({ id: c.recordId, cursor: audit.id }),
    ).rejects.toMatchObject(inaccessible);
  }
  await f.api().record.update({ id: c.recordId, expectedVersion: 2, hours: 1 });
  const first = await f
    .api(f.leader)
    .record.history({ id: c.recordId, limit: 1 });
  if (!first.nextCursor) throw new Error('缺少正常历史游标');
  const next = await f
    .api(f.leader)
    .record.history({ id: c.recordId, limit: 1, cursor: first.nextCursor });
  expect(next.items.map((e) => e.action)).toEqual(['record.update']);
  expect(next.nextCursor).toBeNull();
});

async function blockedBy(pid: number) {
  return vi.waitFor(
    async () => {
      const {
        rows: [waiter],
      } = await testDb().execute<{
        pid: number;
      }>(sql`select pid from pg_stat_activity
      where datname = current_database() and wait_event_type = 'Lock' and ${pid}::int = any(pg_blocking_pids(pid))`);
      if (!waiter) throw new Error('尚未观察到事务等待');
      return waiter.pid;
    },
    { timeout: 3000 },
  );
}

test.each([
  ['membership', 'revoke'],
  ['membership', 'link'],
  ['reference', 'revoke'],
  ['reference', 'link'],
  ['collaborator', 'revoke'],
  ['owner', 'revoke'],
] as const)(
  'last %s grant serializes with auto-link when %s commits first',
  async (grant, first) => {
    const db = testDb();
    const admin = f.api(f.admin);
    const userId = f.outsider.userId;
    const scopeId = grant === 'reference' ? f.refProject.id : f.scope.id;
    const c = await suggestion(await unlinked(f.outsider), { userId });
    let revoke: () => Promise<unknown>;
    let gateTable: 'scope_members' | 'work_items';
    let gateId: string;
    if (grant === 'collaborator' || grant === 'owner') {
      const item = await admin.workItem.create({
        scopeId,
        type: 'task',
        title: '虚构同项目事项',
        ownerId: grant === 'owner' ? userId : f.root.userId,
        collaboratorIds: grant === 'collaborator' ? [userId] : [],
      });
      gateTable = 'work_items';
      gateId = item.id;
      revoke = () =>
        admin.workItem.update({
          id: item.id,
          expectedVersion: item.version,
          ...(grant === 'owner'
            ? { ownerId: f.root.userId }
            : { collaboratorIds: [] }),
        });
    } else {
      const member = await admin.scope.addMember({ scopeId, userId });
      gateTable = 'scope_members';
      gateId = member.id;
      revoke = () =>
        admin.scope.removeMember({
          scopeId,
          userId,
          id: member.id,
          expectedVersion: member.version,
        });
    }
    await f.api(f.outsider).workItem.get({ id: f.task.id });
    const link = () => autoLinkRecord(db, now, c);
    const gate = await db.$client.connect();
    const pending: Promise<unknown>[] = [];
    try {
      await gate.query('begin');
      const {
        rows: [holder],
      } = await gate.query<{ pid: number }>('select pg_backend_pid() as pid');
      if (!holder) throw new Error('未取得测试事务');
      const revoking = first === 'revoke';
      await gate.query(
        `select id from ${revoking ? gateTable : 'work_records'} where id = $1 for update`,
        [revoking ? gateId : c.recordId],
      );
      pending.push(revoking ? revoke() : link());
      const firstPid = await blockedBy(holder.pid);
      pending.push(revoking ? link() : revoke());
      await blockedBy(firstPid);
      await gate.query('commit');
      const results = await Promise.all(pending);
      expect(results[revoking ? 1 : 0]).toBe(revoking ? 'skipped' : 'linked');
      expect((await saved(c.recordId))?.workItemId).toBe(
        revoking ? null : f.task.id,
      );
      expect(await audits(c.recordId)).toHaveLength(revoking ? 0 : 1);
      await expect(
        f.api(f.outsider).workItem.get({ id: f.task.id }),
      ).rejects.toMatchObject(inaccessible);
    } finally {
      await gate.query('rollback');
      gate.release();
      await Promise.allSettled(pending);
    }
  },
);

test('an unlinked row with a pending link from before today is linked by the 08:15 run', async () => {
  const row = await f.create({
    workItemId: null,
    problemText: '虚构已登记问题',
  });
  if (!row.riskItemId) throw new Error('缺少问题');
  const issue = () =>
    f.api(f.refRoot).risk.get({ id: row.riskItemId as string });
  await expect(issue()).rejects.toMatchObject(inaccessible);
  const c = await suggestion(row.id);
  const db = testDb();
  expect(await job().dueRunKey(db, new Date(now.getTime() - 1))).toBeNull();
  expect(await job().dueRunKey(db, now)).toBe('2026-11-08');
  await job().run(db, now);
  await job().run(db, now);
  expect(await saved(row.id)).toMatchObject({
    workItemId: f.task.id,
    version: 2,
    updatedAt: now,
    doneText: row.doneText,
    riskItemId: row.riskItemId,
  });
  expect(await issue()).toMatchObject({ sourceRecordId: row.id });
  const events = await audits(row.id);
  expect(events).toHaveLength(1);
  expect(events[0]).toMatchObject({
    actorType: 'system',
    actorId: null,
    actingAs: null,
    objectType: 'work_record',
  });
  expect(events[0]?.before).toEqual({ workItemId: null, version: 1 });
  expect(events[0]?.after).toEqual({ workItemId: f.task.id, version: 2 });
  expect(JSON.parse(events[0]?.reason ?? 'null')).toEqual({
    recordAssistId: c.assistId,
    runId: c.runId,
  });
  expect(
    await db
      .select()
      .from(recordAssists)
      .where(eq(recordAssists.id, c.assistId)),
  ).toMatchObject([{ linkStatus: 'auto', version: 2, respondedAt: now }]);
  await expect(
    f
      .api()
      .record.update({ id: row.id, expectedVersion: 1, doneText: '虚构编辑' }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
});

test.each([
  ['2026-11-08', '2026-11-09'],
  ['schedule:2026-11-08', '2026-11-13'],
])(
  'job.rerun uses the original workday for %s when retried on %s',
  async (runKey, retryDate) => {
    const db = testDb();
    const original = await suggestion(await unlinked());
    const later = [];
    for (const time of ['00:00:00', '23:59:59']) {
      later.push(
        await suggestion(await unlinked(), {
          createdAt: new Date(`2026-11-08T${time}+08:00`),
        }),
      );
    }
    const [failed] = await db
      .insert(jobRuns)
      .values({
        job: 'record_auto_link',
        runKey,
        status: 'failed',
        createdAt: now,
        startedAt: now,
        finishedAt: now,
      })
      .returning();
    if (!failed) throw new Error('缺少失败批次');
    const retriedAt = new Date(`${retryDate}T00:01:00+08:00`);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(retriedAt);
      await f
        .api(f.admin)
        .job.rerun({ id: failed.id, expectedVersion: failed.version });
    } finally {
      vi.useRealTimers();
    }
    expect(
      await db.select().from(jobRuns).where(eq(jobRuns.id, failed.id)),
    ).toMatchObject([{ runKey, status: 'succeeded', finishedAt: retriedAt }]);
    expect(await saved(original.recordId)).toMatchObject({
      workItemId: f.task.id,
      updatedAt: retriedAt,
    });
    expect(
      await db
        .select()
        .from(recordAssists)
        .where(eq(recordAssists.id, original.assistId)),
    ).toMatchObject([{ linkStatus: 'auto', respondedAt: retriedAt }]);
    for (const c of later) {
      expect(await saved(c.recordId)).toMatchObject({
        workItemId: null,
        version: 1,
      });
      expect(await audits(c.recordId)).toEqual([]);
    }
    if (retryDate === '2026-11-09') {
      const dueAt = new Date('2026-11-09T08:15:00+08:00');
      expect(await job().dueRunKey(db, dueAt)).toBe(retryDate);
      await job().run(db, dueAt);
      for (const c of later)
        expect(await saved(c.recordId)).toMatchObject({
          workItemId: f.task.id,
          updatedAt: dueAt,
        });
    }
  },
);

test('pending suggestions before rollout stay manual, including after candidate selection', async () => {
  const db = testDb();
  const old = await suggestion(await unlinked(), {
    createdAt: new Date(rollout.getTime() - 1),
  });
  const first = await suggestion(await unlinked(), { createdAt: rollout });
  const candidates = await autoLinkCandidates(db, now);
  expect(candidates.map((c) => c.assistId)).not.toContain(old.assistId);
  expect(candidates.map((c) => c.assistId)).toContain(first.assistId);
  expect(await autoLinkRecord(db, now, old)).toBe('skipped');
  await job().run(db, now);
  expect((await saved(old.recordId))?.workItemId).toBeNull();
  expect((await saved(first.recordId))?.workItemId).toBe(f.task.id);
});

test('reopening the switch leaves intervening suggestions manual on the page and in the job', async () => {
  const db = testDb();
  const admin = f.api(f.admin).admin.aiSettings;
  const flag = (await admin.get()).find((row) => row.key === switchKey);
  if (!flag) throw new Error('缺少默认绑定开关');
  const reopened = new Date('2026-11-07T12:00:00+08:00');
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-11-06T12:00:00+08:00'));
    const off = await admin.set({
      key: switchKey,
      value: 'false',
      version: flag.version,
    });
    const during = await suggestion(await unlinked(), {
      createdAt: new Date(reopened.getTime() - 1),
    });
    vi.setSystemTime(reopened);
    await admin.set({ key: switchKey, value: 'true', version: off.version });
    const after = await suggestion(await unlinked());
    const view = (recordId: string) => f.api().recordAssist.get({ recordId });
    expect(await view(during.recordId)).toMatchObject({
      autoLink: false,
      assist: { linkStatus: 'pending' },
    });
    expect((await view(after.recordId)).autoLink).toBe(true);
    await job().run(db, now);
    expect((await saved(during.recordId))?.workItemId).toBeNull();
    expect((await saved(after.recordId))?.workItemId).toBe(f.task.id);
  } finally {
    vi.useRealTimers();
  }
});

test('a switch save that commits while the job waits for settings invalidates the selected suggestion', async () => {
  const db = testDb();
  const c = await suggestion(await unlinked());
  let pending: Promise<string> | undefined;
  await db.transaction(async (tx) => {
    await tx
      .update(appSettings)
      .set({ updatedAt: now })
      .where(eq(appSettings.key, switchKey));
    const {
      rows: [editor],
    } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    if (!editor) throw new Error('缺少设置事务');
    pending = autoLinkRecord(db, now, c);
    await blockedBy(editor.pid);
  });
  expect(await pending).toBe('skipped');
  expect((await saved(c.recordId))?.workItemId).toBeNull();
});

test('a suggestion created today is not linked until the next workday', async () => {
  const ids = [];
  for (const time of ['00:00', '07:50']) {
    const id = await unlinked();
    await suggestion(id, {
      createdAt: new Date(`2026-11-08T${time}:00+08:00`),
    });
    ids.push(id);
  }
  await job().run(testDb(), now);
  for (const id of ids)
    expect(await saved(id)).toMatchObject({ workItemId: null, version: 1 });
  await job().run(testDb(), new Date('2026-11-09T08:15:00+08:00'));
  for (const id of ids)
    expect(await saved(id)).toMatchObject({
      workItemId: f.task.id,
      version: 2,
    });
});

test('rows linked to a work item or to a scope, dismissed or superseded suggestions are skipped', async () => {
  const candidates = [];
  for (const patch of [
    { workItemId: f.task.id },
    { scopeId: f.scope.id },
    { scopeId: f.unrelated.id },
  ]) {
    const row = await f.create({ workItemId: null, ...patch });
    candidates.push(await suggestion(row.id));
  }
  for (const linkStatus of ['dismissed', 'superseded'] as const) {
    const c = await suggestion(await unlinked());
    await testDb()
      .update(recordAssists)
      .set({ linkStatus })
      .where(eq(recordAssists.id, c.assistId));
    candidates.push(c);
  }
  const old = await suggestion(await unlinked());
  await f
    .api()
    .record.update({ id: old.recordId, expectedVersion: 1, hours: 3 });
  const latest = await suggestion(old.recordId, {
    recordVersion: 2,
    createdAt: now,
  });
  candidates.push(old, latest);
  const batch = await autoLinkCandidates(testDb(), now);
  for (const c of candidates) {
    expect(batch.some((row) => row.recordId === c.recordId)).toBe(false);
    const before = await saved(c.recordId);
    expect(await autoLinkRecord(testDb(), now, c)).toBe('skipped');
    expect(await saved(c.recordId)).toEqual(before);
    expect(await audits(c.recordId)).toEqual([]);
  }
});

test('a cancelled item, an unreadable item or a departed author skips only that row', async () => {
  const cancelled = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
  });
  const hidden = await makeWorkItem(testDb(), {
    scopeId: f.refProject.id,
    ownerId: f.refRoot.userId,
  });
  const invalid = [
    await suggestion(await unlinked(), { workItem: cancelled.id }),
    await suggestion(await unlinked(), { workItem: hidden.id }),
    await suggestion(await unlinked(f.member), { userId: f.member.userId }),
  ];
  const valid = await suggestion(await unlinked());
  await testDb()
    .update(workItems)
    .set({ status: 'cancelled', cancelReason: '虚构取消原因' })
    .where(eq(workItems.id, cancelled.id));
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.member.userId));
  for (const c of invalid)
    expect(await autoLinkRecord(testDb(), now, c)).toBe('skipped');
  await job().run(testDb(), now);
  for (const c of invalid) {
    expect(await saved(c.recordId)).toMatchObject({
      workItemId: null,
      version: 1,
    });
    expect(await audits(c.recordId)).toEqual([]);
  }
  expect(await saved(valid.recordId)).toMatchObject({
    workItemId: f.task.id,
    version: 2,
  });
});

test('a member edit committed before the system locks the row wins; the system skips', async () => {
  const c = await suggestion(await unlinked());
  expect(await autoLinkCandidates(testDb(), now)).toContainEqual({
    recordId: c.recordId,
    assistId: c.assistId,
  });
  let pending: Promise<string> | undefined;
  await testDb().transaction(async (tx) => {
    await tx
      .update(workRecords)
      .set({ scopeId: f.unrelated.id, version: 2 })
      .where(eq(workRecords.id, c.recordId));
    const {
      rows: [editor],
    } = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    if (!editor) throw new Error('缺少编辑事务');
    pending = autoLinkRecord(testDb(), now, c);
    await vi.waitFor(
      async () => {
        const result = await testDb().execute(sql`select 1 from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock'
          and ${editor.pid}::int = any(pg_blocking_pids(pid))`);
        expect(result.rowCount).toBeGreaterThan(0);
      },
      { timeout: 5000 },
    );
  });
  expect(await pending).toBe('skipped');
  expect(await saved(c.recordId)).toMatchObject({
    scopeId: f.unrelated.id,
    workItemId: null,
    version: 2,
  });
  const body = await suggestion(await unlinked());
  await f.api().record.update({
    id: body.recordId,
    expectedVersion: 1,
    doneText: '虚构的新正文',
  });
  expect(await autoLinkRecord(testDb(), now, body)).toBe('skipped');
  expect(await audits(body.recordId)).toEqual([]);
});

test('nothing is linked when ai_enabled, record_assist or record_auto_link is off, or on a non-workday', async () => {
  const c = await suggestion(await unlinked());
  const db = testDb();
  const view = () => f.api().recordAssist.get({ recordId: c.recordId });
  expect((await view()).autoLink).toBe(true);
  for (const key of [
    'ai_enabled',
    'ai_feature_record_assist',
    'ai_feature_record_auto_link',
  ]) {
    await setting(key, 'false');
    try {
      expect((await view()).autoLink).toBe(false);
      await job().run(db, now);
      expect(await autoLinkRecord(db, now, c)).toBe('skipped');
    } finally {
      await setting(key, 'true');
    }
  }
  const friday = new Date('2026-11-13T08:15:00+08:00');
  expect(await job().dueRunKey(db, friday)).toBeNull();
  await job().run(db, friday);
  expect(await saved(c.recordId)).toMatchObject({
    workItemId: null,
    version: 1,
  });
  expect(await audits(c.recordId)).toEqual([]);
});

test('auto linking does not enqueue a new record assist run', async () => {
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  const c = await suggestion(await unlinked());
  const jobs = () =>
    testDb()
      .select()
      .from(agentJobs)
      .where(sql`${agentJobs.params}->>'recordId' = ${c.recordId}`);
  const before = await jobs();
  expect(before).toHaveLength(1);
  await job().run(testDb(), now);
  expect(await saved(c.recordId)).toMatchObject({ workItemId: f.task.id });
  expect(await jobs()).toEqual(before);
});

test('record_auto_link_time must be earlier than summary_time', async () => {
  const admin = f.api(f.admin).admin.aiSettings;
  const rows = await admin.get();
  for (const [key, value] of [
    ['record_auto_link_time', '08:40'],
    ['record_auto_link_time', '08:30'],
    ['summary_time', '08:15'],
  ] as const) {
    const row = rows.find((s) => s.key === key);
    expect(row).toBeDefined();
    await expect(
      admin.set({ key, value, version: row?.version ?? 1 }),
    ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  }
  const row = rows.find((s) => s.key === 'record_auto_link_time');
  const changed = await admin.set({
    key: 'record_auto_link_time',
    value: '08:20',
    version: row?.version ?? 1,
  });
  expect(await job().dueRunKey(testDb(), now)).toBeNull();
  await admin.set({
    key: changed.key,
    value: '08:15',
    version: changed.version,
  });
});

test('concurrent time changes through both admin routes preserve the strict ordering', async () => {
  const api = f.api(f.admin);
  const rows = await api.admin.aiSettings.get();
  const link = rows.find((s) => s.key === 'record_auto_link_time');
  const summary = rows.find((s) => s.key === 'summary_time');
  if (!link || !summary) throw new Error('缺少默认绑定或汇总设置');
  const results = await Promise.allSettled([
    api.admin.aiSettings.set({
      key: link.key,
      value: '08:25',
      version: link.version,
    }),
    api.org.setSetting({
      key: summary.key,
      value: '08:20',
      version: summary.version,
    }),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((r) => r.status === 'rejected')).toMatchObject([
    {
      reason: {
        message: expect.stringContaining('默认绑定时间必须早于日汇总时间'),
        cause: { code: 'VALIDATION' },
      },
    },
  ]);
  const saved = await api.admin.aiSettings.get();
  const times = [link, summary].map(
    (s) => saved.find((row) => row.key === s.key)?.value,
  );
  expect(times).toEqual(
    results[0]?.status === 'fulfilled'
      ? ['08:25', '08:30']
      : ['08:15', '08:20'],
  );
});

test('totals returns team-wide accepted, dismissed and autoLinked only; non-admins get INACCESSIBLE', async () => {
  const totals = () => f.api(f.admin).recordAssist.totals();
  const before = await totals();
  for (const actor of [f.owner, f.member]) {
    const c = await suggestion(await unlinked(actor), { userId: actor.userId });
    expect(await autoLinkRecord(testDb(), now, c)).toBe('linked');
  }
  expect(await totals()).toEqual({
    accepted: before.accepted,
    dismissed: before.dismissed,
    autoLinked: before.autoLinked + 2,
  });
  await expect(f.api(f.manager).recordAssist.totals()).rejects.toMatchObject(
    inaccessible,
  );
});

test('an unexpected assist write failure rolls back the link and the audit and the batch continues', async () => {
  const db = testDb();
  const pair = [
    await suggestion(await unlinked()),
    await suggestion(await unlinked()),
  ];
  const [bad, good] = (await autoLinkCandidates(db, now)).filter((row) =>
    pair.some((c) => c.assistId === row.assistId),
  );
  if (!bad || !good) throw new Error('缺少虚构候选');
  await db
    .update(recordAssists)
    .set({ version: 2147483647 })
    .where(eq(recordAssists.id, bad.assistId));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const run = async (date: string) => {
    await runDueJobs(db, new Date(`${date}T08:30:00+08:00`));
    return db
      .select()
      .from(jobRuns)
      .where(
        and(eq(jobRuns.job, 'record_auto_link'), eq(jobRuns.runKey, date)),
      );
  };
  expect(await run('2026-11-24')).toMatchObject([
    { status: 'succeeded', error: '1 行默认绑定失败' },
  ]);
  expect(log).toHaveBeenCalledTimes(1);
  expect(await saved(bad.recordId)).toMatchObject({
    workItemId: null,
    version: 1,
  });
  expect(await audits(bad.recordId)).toEqual([]);
  expect(await saved(good.recordId)).toMatchObject({
    workItemId: f.task.id,
    version: 2,
  });
  await db
    .update(recordAssists)
    .set({ version: 1 })
    .where(eq(recordAssists.id, bad.assistId));
  expect(await run('2026-11-25')).toMatchObject([
    { status: 'succeeded', error: null },
  ]);
  expect((await saved(bad.recordId))?.workItemId).toBe(f.task.id);
});
