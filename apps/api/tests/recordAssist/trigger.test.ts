import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { runCommand } from '../../src/core/command.js';
import {
  appSettings,
  auditEvents,
  commandReceipts,
} from '../../src/core/schema.js';
import { attachments, importBatches } from '../../src/modules/files/schema.js';
import { recordAssists } from '../../src/modules/recordAssist/schema.js';
import { maybeEnqueueRecordAssist } from '../../src/modules/recordAssist/trigger.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { projectItemRefs, scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeWorkItem } from '../helpers/factory.js';
import { fixture } from '../records/fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'true');
  f = await fixture(testDb());
  await testDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(eq(appSettings.key, 'ai_enabled'));
});
afterEach(() => vi.unstubAllEnvs());

function jobs(recordId: string) {
  return testDb()
    .select()
    .from(agentJobs)
    .where(sql`${agentJobs.params}->>'recordId' = ${recordId}`)
    .orderBy(agentJobs.createdAt);
}

async function seedAssist(
  recordId: string,
  userId = f.owner.userId,
  { linkTarget = f.task.id, blockingWorkItem = f.task.id } = {},
) {
  const agent = testAgentDb();
  const id = randomUUID();
  const runId = randomUUID();
  await agent.insert(agentRuns).values({
    id: runId,
    initiatorId: userId,
    feature: 'record_assist',
    taskName: 'ai_record_assist',
    params: { recordId, recordVersion: 1 },
    promptVersion: 'fixture',
    status: 'succeeded',
  });
  const suggestions = {
    link: { workItem: linkTarget, reason: '虚构关联' },
    newTask: { parent: f.task.id, title: '虚构子任务', reason: '虚构理由' },
    blocker: {
      problemText: '虚构问题',
      reason: '虚构卡点',
      blockingWorkItem,
    },
  };
  await agent.insert(recordAssists).values({
    id,
    recordId,
    recordVersion: 1,
    userId,
    runId,
    suggestions,
    linkStatus: 'pending',
    newTaskStatus: 'pending',
    blockerStatus: 'pending',
    dependencyStatus: 'pending',
  });
  return id;
}

const inaccessible = { code: 'FORBIDDEN', cause: { code: 'INACCESSIBLE' } };
const stale = { code: 'CONFLICT', cause: { code: 'STALE_VERSION' } };

test('the author saving changed text enqueues ai_record_assist', async () => {
  const { id } = await f
    .api()
    .record.create({ ...f.fields(), workItemId: null });
  let version = 1;
  for (const field of [
    'doneText',
    'progressText',
    'outputText',
    'helpText',
    'nextText',
  ]) {
    await f
      .api()
      .record.update({ id, expectedVersion: version++, [field]: '虚构更新' });
  }
  const rows = await jobs(id);
  expect(rows.map((j) => j.params)).toEqual(
    [1, 2, 3, 4, 5, 6].map((recordVersion) => ({
      recordId: id,
      recordVersion,
    })),
  );
  for (const row of rows) {
    expect(row).toMatchObject({
      feature: 'record_assist',
      kind: 'ai_record_assist',
      initiatorId: f.owner.userId,
      status: 'queued',
    });
  }
  const [first] = rows;
  if (!first) throw new Error('缺少入队任务');
  expect(
    await testDb()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, first.id)),
  ).toMatchObject([{ action: 'agent.enqueue' }]);
});

test('get reports checking only for my queued or running jobs for the current record version', async () => {
  const { id } = await f.api().record.create(f.fields());
  const get = () => f.api().recordAssist.get({ recordId: id });
  const [job] = await jobs(id);
  if (!job) throw new Error('缺少虚构队列任务');
  expect(await get()).toEqual({
    recordVersion: 1,
    autoLink: true,
    checking: true,
    assist: null,
  });
  const setStatus = (status: typeof job.status) =>
    testAgentDb()
      .update(agentJobs)
      .set({ status })
      .where(eq(agentJobs.id, job.id));
  await setStatus('running');
  expect(await get()).toEqual({
    recordVersion: 1,
    autoLink: true,
    checking: true,
    assist: null,
  });
  for (const status of ['failed', 'done'] as const) {
    await setStatus(status);
    expect(await get()).toEqual({
      recordVersion: 1,
      autoLink: true,
      checking: false,
      assist: null,
    });
  }
  await f.api().record.update({ id, expectedVersion: 1, hours: 2 });
  await setStatus('queued');
  await testDb()
    .insert(agentJobs)
    .values([
      {
        feature: 'record_assist',
        kind: 'ai_record_assist',
        initiatorId: f.admin.userId,
        params: { recordId: id, recordVersion: 2 },
      },
      {
        feature: 'record_assist',
        kind: 'fictional_other_job',
        initiatorId: f.owner.userId,
        params: { recordId: id, recordVersion: 2 },
      },
    ]);
  expect(await get()).toEqual({
    recordVersion: 2,
    autoLink: true,
    checking: false,
    assist: null,
  });
  // 只剩别人的任务和其他类型的任务时，非正文保存也不能补排。
  await setStatus('done');
  await f.api().record.update({ id, expectedVersion: 2, hours: 3 });
  expect(await jobs(id)).toHaveLength(3);
});

test.each([
  ['ai_enabled', 'queued'],
  ['ai_feature_record_assist', 'running'],
] as const)(
  'disabling %s hides checking for an already %s job',
  async (key, status) => {
    const { id } = await f.api().record.create(f.fields());
    const [job] = await jobs(id);
    if (!job) throw new Error('缺少虚构队列任务');
    await testAgentDb()
      .update(agentJobs)
      .set({ status })
      .where(eq(agentJobs.id, job.id));
    const get = () => f.api().recordAssist.get({ recordId: id });
    expect(await get()).toMatchObject({ checking: true });
    const admin = f.api(f.admin).admin.aiSettings;
    const setting = (await admin.get()).find((row) => row.key === key);
    if (!setting) throw new Error(`缺少开关 ${key}`);
    const off = await admin.set({
      key,
      version: setting.version,
      value: 'false',
    });
    try {
      expect(await jobs(id)).toMatchObject([{ status }]);
      expect(await get()).toMatchObject({ checking: false });
      await seedAssist(id);
      expect(await get()).toMatchObject({
        checking: false,
        assist: { linkStatus: 'pending' },
      });
    } finally {
      await admin.set({ key, version: off.version, value: setting.value });
    }
  },
);

test.each(['queued', 'running'] as const)(
  'a %s job is requeued on a problem-only save without superseding existing suggestions',
  async (status) => {
    const { id } = await f.api().record.create(f.fields());
    const [job] = await jobs(id);
    if (!job) throw new Error('缺少虚构队列任务');
    await testAgentDb()
      .update(agentJobs)
      .set({ status })
      .where(eq(agentJobs.id, job.id));
    const assistId = await seedAssist(id);
    await f
      .api()
      .record.update({ id, expectedVersion: 1, problemText: '虚构问题' });
    expect(await f.api().recordAssist.get({ recordId: id })).toMatchObject({
      recordVersion: 2,
      checking: true,
      assist: { id: assistId, linkStatus: 'pending', version: 1 },
    });
  },
);

test('only link or problem changes after acceptance do not enqueue and do not supersede', async () => {
  const { id } = await f
    .api()
    .record.create({ ...f.fields(), workItemId: null });
  const assistId = await seedAssist(id);
  const [job] = await jobs(id);
  if (!job) throw new Error('缺少虚构队列任务');
  await testAgentDb()
    .update(agentJobs)
    .set({ status: 'done' })
    .where(eq(agentJobs.id, job.id));
  await f.api().recordAssist.respond({
    id: assistId,
    kind: 'link',
    response: 'accepted',
    expectedVersion: 1,
  });
  await f
    .api()
    .record.update({ id, expectedVersion: 1, workItemId: f.task.id });
  await f
    .api()
    .record.update({ id, expectedVersion: 2, problemText: '虚构确认的问题' });
  await f.api().record.update({
    id,
    expectedVersion: 3,
    doneText: f.fields().doneText,
    hours: 2,
  });
  expect(await jobs(id)).toHaveLength(1);
  const { checking, assist } = await f.api().recordAssist.get({ recordId: id });
  expect(checking).toBe(false);
  expect(assist).toMatchObject({
    id: assistId,
    version: 2,
    linkStatus: 'accepted',
    blockerStatus: 'pending',
  });
});

test.each([
  sql`link_status = 'accepted'`,
  sql`link_status = 'auto'`,
  sql`new_task_status = 'dismissed'`,
  sql`blocker_status = NULL`,
  sql`dependency_status = 'superseded'`,
  sql`responded_at = now()`,
])('agent cannot overwrite a suggestion response %#', async (assignment) => {
  const { id } = await f.api().record.create(f.fields());
  const assistId = await seedAssist(id);
  await expect(
    testAgentDb().execute(
      sql`update record_assists set ${assignment} where id = ${assistId}`,
    ),
  ).rejects.toMatchObject({ code: '42501' });
});

test('agent cannot insert a suggestion with a human response', async () => {
  const { id } = await f.api().record.create(f.fields());
  const assistId = await seedAssist(id);
  await expect(
    testAgentDb().execute(sql`
    insert into record_assists(record_id, record_version, user_id, run_id, suggestions, link_status)
    select record_id, 2, user_id, run_id, suggestions, 'accepted' from record_assists where id = ${assistId}`),
  ).rejects.toMatchObject({ code: '42501' });
});

test('saving a problem with changed text supersedes the old assist and queues the updated record', async () => {
  const { id } = await f.api().record.create(f.fields());
  const assistId = await seedAssist(id);
  await f.api().recordAssist.respond({
    id: assistId,
    kind: 'link',
    response: 'accepted',
    expectedVersion: 1,
  });
  const saved = await f.api().record.update({
    id,
    expectedVersion: 1,
    progressText: '虚构新进度',
    problemText: '虚构确认的问题',
  });
  expect(saved).toMatchObject({ riskItemId: expect.any(String) });
  expect(await jobs(id)).toHaveLength(2);
  expect(await f.api().recordAssist.get({ recordId: id })).toEqual({
    recordVersion: 2,
    autoLink: true,
    checking: true,
    assist: null,
  });
  expect(
    (
      await testDb().execute(sql`select version, link_status, new_task_status, blocker_status, dependency_status
    from record_assists where id = ${assistId}`)
    ).rows,
  ).toEqual([
    {
      version: 3,
      link_status: 'accepted',
      new_task_status: 'superseded',
      blocker_status: 'superseded',
      dependency_status: 'superseded',
    },
  ]);
  await expect(
    f.api().recordAssist.respond({
      id: assistId,
      kind: 'blocker',
      response: 'accepted',
      expectedVersion: 2,
    }),
  ).rejects.toMatchObject(stale);
});

test('OA imports, other authors and system writes do not enqueue', async () => {
  const [row] = await testDb()
    .insert(workRecords)
    .values({
      ...f.fields(),
      ownerId: f.owner.userId,
      createdBy: f.owner.userId,
      updatedBy: f.owner.userId,
      source: 'oa',
    })
    .returning();
  if (!row) throw new Error('缺少虚构日报');
  await f.api().record.update({
    id: row.id,
    expectedVersion: 1,
    doneText: '虚构导入修订',
  });
  expect(await jobs(row.id)).toHaveLength(0);
  const { id } = await f.api().record.create(f.fields());
  const saved = await f
    .api(f.admin)
    .record.update({ id, expectedVersion: 1, doneText: '虚构管理员代填' });
  await runCommand(
    testDb(),
    { name: 'fixture', actorType: 'system', actor: f.owner, input: {} },
    (c) => maybeEnqueueRecordAssist(c, null, saved),
  );
  expect(await jobs(id)).toHaveLength(1);
});

test('a record linked to an external-off scope does not enqueue', async () => {
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.scope.id));
  for (const target of [
    { workItemId: f.task.id },
    { scopeId: f.scope.id, workItemId: null },
  ]) {
    const { id } = await f.api().record.create({ ...f.fields(), ...target });
    await f
      .api()
      .record.update({ id, expectedVersion: 1, outputText: '虚构成果' });
    expect(await jobs(id)).toEqual([]);
  }
  const { id } = await f.api().record.create({
    ...f.fields(),
    scopeId: f.unrelated.id,
    workItemId: null,
  });
  expect(await jobs(id)).toHaveLength(1);
});

test('get hides each suggestion that references an unreadable item', async () => {
  const { id } = await f.api().record.create(f.fields());
  await seedAssist(id);
  const get = () => f.api().recordAssist.get({ recordId: id });
  expect((await get()).assist?.suggestions).toHaveProperty(
    'link.workItem',
    f.task.id,
  );
  const hidden = await makeWorkItem(testDb(), {
    scopeId: f.refProject.id,
    ownerId: f.refRoot.userId,
  });
  await testAgentDb().execute(sql`update record_assists set suggestions =
    jsonb_set(jsonb_set(suggestions, '{link,workItem}', to_jsonb(${hidden.id}::text)),
      '{blocker,blockingWorkItem}', to_jsonb(${hidden.id}::text)) where record_id = ${id}`);
  const { assist: view } = await get();
  expect(Object.keys(view?.suggestions ?? {})).toEqual(['newTask']);
  expect(view?.items.map((item) => item.id)).toEqual([f.task.id]);
  expect(view).toMatchObject({
    linkStatus: null,
    blockerStatus: null,
    dependencyStatus: null,
    newTaskStatus: 'pending',
  });
});

test('an exact project reference excludes its work item without excluding the entire release', async () => {
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.refProject.id));
  const linked = await f.api().record.create(f.fields());
  expect(await jobs(linked.id)).toEqual([]);
  const other = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
  });
  const allowed = await f
    .api()
    .record.create({ ...f.fields(), workItemId: other.id });
  expect(await jobs(allowed.id)).toHaveLength(1);
});

test('a registered issue keeps its external-off project in scope after the record is relinked or unlinked', async () => {
  const db = testDb();
  await db
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.unrelated.id));
  const row = await f.create({
    workItemId: null,
    scopeId: f.unrelated.id,
    problemText: '虚构待解决问题',
  });
  expect(row.riskItemId).toBeTruthy();
  expect(await jobs(row.id)).toEqual([]);
  const allowed = await makeProject(db, { rootOwnerId: f.owner.userId });
  let version = row.version;
  for (const scopeId of [allowed.id, null]) {
    const moved = await f
      .api()
      .record.update({ id: row.id, expectedVersion: version, scopeId });
    const saved = await f.api().record.update({
      id: row.id,
      expectedVersion: moved.version,
      doneText: `虚构进展 ${moved.version}`,
    });
    expect(saved).toMatchObject({ scopeId, riskItemId: row.riskItemId });
    expect(await jobs(row.id)).toEqual([]);
    version = saved.version;
  }
  await db
    .update(scopes)
    .set({ externalAiAllowed: true })
    .where(eq(scopes.id, f.unrelated.id));
  const saved = await f.api().record.update({
    id: row.id,
    expectedVersion: version,
    doneText: '虚构后续进展',
  });
  expect(await jobs(row.id)).toMatchObject([
    { params: { recordId: row.id, recordVersion: saved.version } },
  ]);
});

test.each(['external_disabled', 'real_data_locked'] as const)(
  'saving a record under %s succeeds without a job or enqueue audit',
  async (guard) => {
    const db = testDb();
    if (guard === 'external_disabled') {
      vi.stubEnv('AI_EXTERNAL_ENABLED', 'false');
    } else {
      vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
      // 只构造带非合成标记的批次元数据，附件和正文均为虚构。
      const attachmentId = randomUUID();
      await db.insert(attachments).values({
        id: attachmentId,
        storageKey: randomUUID(),
        filename: 'fixture.json',
        mime: 'application/json',
        size: 2,
        sha256: 'fictional-hash',
        uploadedBy: f.owner.userId,
      });
      await db.insert(importBatches).values({
        attachmentId,
        sourceFileSha256: randomUUID(),
        mappingSha256: randomUUID(),
        counts: {},
        perOwner: {},
        anomalies: [],
        rowStates: {},
        createdBy: f.owner.userId,
        isSynthetic: false,
      });
    }
    const row = await f.create({ workItemId: null });
    const saved = await f.api().record.update({
      id: row.id,
      expectedVersion: row.version,
      doneText: '虚构已保存进展',
    });
    expect(saved).toMatchObject({
      id: row.id,
      version: 2,
      doneText: '虚构已保存进展',
    });
    expect(await jobs(row.id)).toEqual([]);
    expect(
      await db
        .select({ id: auditEvents.id })
        .from(auditEvents)
        .where(
          and(
            eq(auditEvents.action, 'agent.enqueue'),
            eq(auditEvents.actorId, f.owner.userId),
          ),
        ),
    ).toEqual([]);
  },
);

test('nothing is enqueued when ai_enabled or ai_feature_record_assist is off', async () => {
  for (const key of ['ai_enabled', 'ai_feature_record_assist']) {
    const admin = f.api(f.admin).admin.aiSettings;
    const setting = (await admin.get()).find((s) => s.key === key);
    if (!setting) throw new Error(`缺少开关 ${key}`);
    expect(setting.value).toBe('true');
    const off = await admin.set({
      key,
      version: setting.version,
      value: 'false',
    });
    const { id } = await f.api().record.create(f.fields());
    expect(await jobs(id)).toEqual([]);
    expect(await f.api().recordAssist.get({ recordId: id })).toEqual({
      recordVersion: 1,
      autoLink: false,
      checking: false,
      assist: null,
    });
    await admin.set({ key, version: off.version, value: 'true' });
  }
});

test('get and respond are self-only; admin gets INACCESSIBLE', async () => {
  const { id } = await f.api().record.create(f.fields());
  expect((await f.api().recordAssist.get({ recordId: id })).assist).toBeNull();
  const assistId = await seedAssist(id);
  for (const actor of [f.admin, f.leader, f.outsider]) {
    const assist = f.api(actor).recordAssist;
    for (const recordId of [id, randomUUID()]) {
      await expect(assist.get({ recordId })).rejects.toMatchObject(
        inaccessible,
      );
    }
    for (const target of [assistId, randomUUID()]) {
      await expect(
        assist.respond({
          id: target,
          kind: 'newTask',
          response: 'dismissed',
          expectedVersion: 1,
        }),
      ).rejects.toMatchObject(inaccessible);
    }
  }
  expect(
    (await f.api().recordAssist.get({ recordId: id })).assist,
  ).toMatchObject({
    id: assistId,
    version: 1,
  });
});

test('get returns the link target’s readable ancestor titles in root-to-parent order', async () => {
  const db = testDb();
  const grandparent = await makeWorkItem(db, {
    scopeId: f.scope.id,
    ownerId: f.root.userId,
    title: '虚构上层工作包',
    type: 'work_package',
  });
  const parent = await makeWorkItem(db, {
    scopeId: f.scope.id,
    ownerId: f.root.userId,
    parentId: grandparent.id,
    title: '虚构直接工作包',
    type: 'work_package',
  });
  await db
    .update(workItems)
    .set({ parentId: parent.id })
    .where(eq(workItems.id, f.task.id));
  const input = { ...f.fields(), workItemId: null };
  const { id } = await f.api().record.create(input);
  await seedAssist(id);
  expect(await f.api().recordAssist.get({ recordId: id })).toMatchObject({
    autoLink: true,
    assist: { linkPath: [grandparent.title, parent.title] },
  });

  const ref = f.api(f.refRoot);
  const refRecord = await ref.record.create(input);
  await seedAssist(refRecord.id, f.refRoot.userId);
  const getRef = () => ref.recordAssist.get({ recordId: refRecord.id });
  expect(await getRef()).toMatchObject({
    assist: {
      linkPath: [],
      items: [{ id: f.task.id, title: f.task.title, scopeName: null }],
    },
  });
  await db.insert(projectItemRefs).values({
    projectId: f.refProject.id,
    workItemId: parent.id,
  });
  expect(await getRef()).toMatchObject({
    assist: { linkPath: [parent.title] },
  });
});

test.each([false, true])(
  'get hides a cancelled link (already associated: %s) and only keeps its dependency when the target matches',
  async (associated) => {
    const api = f.api();
    const { id } = await api.record.create({ ...f.fields(), workItemId: null });
    const assistId = await seedAssist(id);
    const get = () => api.recordAssist.get({ recordId: id });
    expect(await get()).toMatchObject({
      autoLink: true,
      assist: { linkStatus: 'pending' },
    });
    if (associated)
      await api.record.update({
        id,
        expectedVersion: 1,
        workItemId: f.task.id,
      });
    await api.workItem.cancel({
      id: f.task.id,
      expectedVersion: f.task.version,
      reason: '虚构目标已取消',
    });
    const after = await get();
    expect(after).toMatchObject({
      autoLink: false,
      assist: {
        linkStatus: null,
        newTaskStatus: 'pending',
        blockerStatus: 'pending',
        dependencyStatus: associated ? 'pending' : null,
        suggestions: {
          newTask: { parent: f.task.id },
          blocker: { blockingWorkItem: f.task.id },
        },
      },
    });
    expect(after.assist?.suggestions.link).toBeUndefined();
    expect(
      await testDb()
        .select({ linkStatus: recordAssists.linkStatus })
        .from(recordAssists)
        .where(eq(recordAssists.id, assistId)),
    ).toEqual([{ linkStatus: 'pending' }]);
  },
);

test.each([
  ['cancelled', 'pending'],
  ['cancelled', 'dismissed'],
  ['unreadable', 'pending'],
  ['unreadable', 'dismissed'],
] as const)(
  'get hides the dependency on a different %s link target (%s) and keeps the blocker',
  async (unavailable, linkStatus) => {
    const db = testDb();
    const api = f.api();
    const target = await makeWorkItem(db, {
      scopeId: f.scope.id,
      ownerId: f.owner.userId,
    });
    const upstream = await makeWorkItem(db, {
      scopeId: f.scope.id,
      ownerId: f.owner.userId,
    });
    const { id } = await api.record.create(f.fields());
    const assistId = await seedAssist(id, f.owner.userId, {
      linkTarget: target.id,
      blockingWorkItem: upstream.id,
    });
    if (linkStatus === 'dismissed')
      await api.recordAssist.respond({
        id: assistId,
        expectedVersion: 1,
        kind: 'link',
        response: 'dismissed',
      });
    const get = () => api.recordAssist.get({ recordId: id });
    expect(await get()).toMatchObject({
      assist: {
        linkStatus,
        blockerStatus: 'pending',
        dependencyStatus: 'pending',
        suggestions: { link: { workItem: target.id } },
      },
    });
    if (unavailable === 'cancelled') {
      await api.workItem.cancel({
        id: target.id,
        expectedVersion: target.version,
        reason: '虚构改挂目标已取消',
      });
    } else {
      await db
        .update(workItems)
        .set({ scopeId: f.refProject.id, ownerId: f.refRoot.userId })
        .where(eq(workItems.id, target.id));
    }
    const after = await get();
    expect(after).toMatchObject({
      recordVersion: 1,
      assist: {
        linkStatus: null,
        blockerStatus: 'pending',
        dependencyStatus: null,
        suggestions: { blocker: { problemText: '虚构问题' } },
      },
    });
    expect(after.assist?.suggestions.link).toBeUndefined();
    expect(
      await db
        .select({
          linkStatus: recordAssists.linkStatus,
          dependencyStatus: recordAssists.dependencyStatus,
        })
        .from(recordAssists)
        .where(eq(recordAssists.id, assistId)),
    ).toEqual([{ linkStatus, dependencyStatus: 'pending' }]);
  },
);

test('respond writes no audit event; totals returns team-wide counts to admins only', async () => {
  const totals = () => f.api(f.admin).recordAssist.totals();
  const before = await totals();
  const key = randomUUID();
  for (const actor of [f.owner, f.member]) {
    const api = f.api(actor, key);
    const { id } = await f.api(actor).record.create(f.fields());
    const assistId = await seedAssist(id, actor.userId);
    const audit = () =>
      testDb().select({ id: auditEvents.id }).from(auditEvents);
    const count = (await audit()).length;
    let version = 1;
    for (const kind of ['link', 'newTask', 'blocker', 'dependency'] as const) {
      await api.recordAssist.respond({
        id: assistId,
        kind,
        response: kind === 'blocker' ? 'dismissed' : 'accepted',
        expectedVersion: version++,
      });
    }
    expect(await audit()).toHaveLength(count);
    await expect(api.recordAssist.totals()).rejects.toMatchObject(inaccessible);
  }
  expect(
    await testDb()
      .select()
      .from(commandReceipts)
      .where(eq(commandReceipts.key, key)),
  ).toEqual([]);
  expect(await totals()).toEqual({
    accepted: before.accepted + 6,
    dismissed: before.dismissed + 2,
    autoLinked: before.autoLinked,
  });
});

test('respond requires expectedVersion', async () => {
  const { id } = await f.api().record.create(f.fields());
  const assistId = await seedAssist(id);
  const api = f.api(f.owner, randomUUID()).recordAssist;
  const response = {
    id: assistId,
    kind: 'link',
    response: 'dismissed',
  } as const;
  // @ts-expect-error 验证缺少版本的请求也会被服务端拒绝。
  await expect(api.respond(response)).rejects.toMatchObject({
    code: 'BAD_REQUEST',
    cause: { name: 'ZodError' },
  });
  const click = () => api.respond({ ...response, expectedVersion: 1 });
  const results = await Promise.allSettled([click(), click()]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.filter((r) => r.status === 'rejected')).toMatchObject([
    { reason: stale },
  ]);
  await expect(
    api.respond({ ...response, response: 'accepted', expectedVersion: 2 }),
  ).rejects.toMatchObject({ cause: { code: 'INVALID_STATE' } });
});
