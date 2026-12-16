import { randomUUID } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { runAgentTask } from '../../src/core/agent/run.js';
import { agentRuns } from '../../src/core/agent/schema.js';
import { appSettings } from '../../src/core/schema.js';
import { users } from '../../src/modules/org/schema.js';
import {
  type RecordRelinkInput,
  recordRelinkDef,
} from '../../src/modules/recordAssist/relink.js';
import { recordAssists } from '../../src/modules/recordAssist/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeRelease, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';
import { fixture } from '../records/fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture(testDb());
});

async function oa(patch: Record<string, unknown> = {}) {
  const record = await f.create(patch);
  await ownerDb()
    .update(workRecords)
    .set({ source: 'oa', sourceId: `rep-${randomUUID()}` })
    .where(eq(workRecords.id, record.id));
  return record;
}

function model(
  reply: (data: NonNullable<RecordRelinkInput>) => unknown = () => ({}),
) {
  return new FakeLlm((messages) => {
    const message = messages.find((m) => m.role === 'user');
    if (!message) throw new Error('缺少模型输入');
    return JSON.stringify(
      reply(JSON.parse(message.content.split('\n').slice(1).join('\n'))),
    );
  });
}

function run(
  recordId: string,
  llm: FakeLlm,
  {
    initiatorId = f.admin.userId,
    recordVersion = 1,
    candidateLimit,
    dryRun = true,
  }: {
    initiatorId?: string;
    recordVersion?: number;
    candidateLimit?: number;
    dryRun?: boolean;
  } = {},
) {
  return runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    recordRelinkDef(recordId, recordVersion, candidateLimit),
    { initiatorId, params: { recordId, recordVersion }, dryRun },
    { AI_EXTERNAL_ENABLED: 'true', AI_REAL_DATA_ALLOWED: 'true' },
  );
}

function assists(recordId: string) {
  return testDb()
    .select()
    .from(recordAssists)
    .where(eq(recordAssists.recordId, recordId));
}

test('an OA record gets a link to a done task in another release with dates sent to the model', async () => {
  const release = await makeRelease(testDb(), {
    rootOwnerId: f.outsider.userId,
  });
  const parent = await makeWorkItem(testDb(), {
    scopeId: release.id,
    ownerId: f.outsider.userId,
  });
  const target = await makeWorkItem(testDb(), {
    scopeId: release.id,
    ownerId: f.outsider.userId,
    title: '核验齿轮啮合',
    parentId: parent.id,
    status: 'done',
    plannedStart: '2024-04-01',
    plannedDue: '2024-04-06',
    doneAt: new Date('2024-04-04T16:30:00Z'),
  });
  const record = await oa({ doneText: target.title, workDate: '2024-04-03' });
  const llm = model(({ record: sent, candidates }) => {
    expect(sent).toMatchObject({
      workDate: record.workDate,
      doneText: target.title,
      currentWorkItem: {
        id: expect.stringMatching(/^r\d+$/),
        title: f.task.title,
        path: [],
        scopeName: f.scope.name,
      },
    });
    expect(candidates).toEqual([
      {
        id: expect.stringMatching(/^r\d+$/),
        title: target.title,
        path: [parent.title],
        scopeName: release.name,
        status: 'done',
        plannedStart: '2024-04-01',
        plannedDue: '2024-04-06',
        doneDate: '2024-04-05',
      },
    ]);
    return { link: { workItem: candidates[0]?.id, reason: '齿轮验收' } };
  });
  expect(await run(record.id, llm, { candidateLimit: 1 })).toMatchObject({
    status: 'succeeded',
    output: { link: { workItem: target.id, reason: '齿轮验收' } },
  });
  expect(await assists(record.id)).toEqual([]);
});

test('a non-OA record, a changed version or a non-admin initiator is skipped without calling the model', async () => {
  const record = await oa();
  const llm = model();
  const unavailable = { status: 'skipped', reason: 'record_unavailable' };
  expect(await run((await f.create()).id, llm)).toMatchObject(unavailable);
  expect(await run(randomUUID(), llm)).toMatchObject(unavailable);
  expect(await run(record.id, llm, { recordVersion: 2 })).toMatchObject({
    status: 'skipped',
    reason: 'record_changed',
  });
  expect(
    await run(record.id, llm, { initiatorId: f.owner.userId }),
  ).toMatchObject(unavailable);
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.admin.userId));
  expect(await run(record.id, llm)).toMatchObject(unavailable);
  expect(llm.calls).toHaveLength(0);
});

test("a departed author's record still runs", async () => {
  const record = await oa();
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.owner.userId));
  const llm = model();
  expect(await run(record.id, llm)).toMatchObject({
    status: 'succeeded',
    output: {},
  });
  expect(llm.calls).toHaveLength(1);
});

test('cancelled items and items in scopes with external AI disabled are never sent to the model', async () => {
  const record = await oa({ workItemId: null });
  const project = await makeProject(testDb(), {
    rootOwnerId: f.owner.userId,
    externalAiAllowed: false,
  });
  const release = await makeRelease(testDb(), {
    rootOwnerId: f.owner.userId,
    externalAiAllowed: false,
  });
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.refProject.id));
  const blocked = [project, release, f.refProject, f.task];
  for (const scope of [project, release]) {
    blocked.push(
      await makeWorkItem(testDb(), {
        scopeId: scope.id,
        ownerId: f.owner.userId,
      }),
    );
  }
  const cancelled = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    status: 'cancelled',
    cancelReason: '虚构取消',
  });
  const child = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    parentId: f.task.id,
    ownerId: f.owner.userId,
  });
  const llm = model();
  expect(await run(record.id, llm)).toMatchObject({ status: 'succeeded' });
  const sent = llm.calls[0]?.[1]?.content;
  expect(sent).toContain(child.title);
  for (const value of [...blocked, cancelled]) {
    expect(sent).not.toContain(value.id);
    expect(sent).not.toContain('title' in value ? value.title : value.name);
  }
});

test('a record associated with an external-disabled scope is skipped', async () => {
  const record = await oa({ problemText: '虚构夹具待验收' });
  expect(record.riskItemId).toBeTruthy();
  // 已登记问题仍关联原工作项，日报本身已解除关联。
  await ownerDb()
    .update(workRecords)
    .set({ workItemId: null })
    .where(eq(workRecords.id, record.id));
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.refProject.id));
  const llm = model();
  for (const id of [record.id, (await oa()).id]) {
    expect(await run(id, llm)).toMatchObject({
      status: 'skipped',
      reason: 'record_unavailable',
    });
  }
  expect(llm.calls).toHaveLength(0);
});

test('suggesting the current link yields an empty output', async () => {
  const record = await oa();
  const llm = model(({ record }) => ({
    link: { workItem: record.currentWorkItem?.id, reason: '已经挂对' },
  }));
  const result = await run(record.id, llm);
  expect(result.status).toBe('succeeded');
  expect(result.output).toStrictEqual({});
});

test('newTask and blocker keys are discarded and only link is kept', async () => {
  const record = await oa({ workItemId: null, doneText: f.task.title });
  const llm = model(({ candidates }) => ({
    link: { workItem: candidates[0]?.id, reason: '对应日报' },
    newTask: {
      title: '虚构建议',
      parent: candidates[0]?.id,
      reason: '虚构理由',
    },
    blocker: { problemText: '虚构问题', reason: '虚构理由' },
  }));
  const result = await run(record.id, llm);
  expect(result).toMatchObject({
    status: 'partial',
    reason: 'invalid_schema (invalid_items=2)',
  });
  expect(result.output).toStrictEqual({
    link: { workItem: f.task.id, reason: '对应日报' },
  });
});

test('a valid link survives while unissued references in a discarded suggestion are audited', async () => {
  const record = await oa({ workItemId: null, doneText: f.task.title });
  const unissuedId = randomUUID();
  const llm = model(({ candidates }) => ({
    link: { workItem: candidates[0]?.id, reason: '对应日报' },
    extra: {
      workItemId: unissuedId,
      nested: [
        { target: 'r9876' },
        ['r9876', candidates[0]?.id, '正文提到 r7654'],
      ],
    },
  }));
  const result = await run(record.id, llm, { candidateLimit: 1 });
  expect(result.output).toStrictEqual({
    link: { workItem: f.task.id, reason: '对应日报' },
  });
  const [audit] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, result.runId));
  expect(audit).toMatchObject({
    status: 'partial',
    droppedCitations: [unissuedId],
    reason: 'dropped_citations (invalid_items=1) (non_uuid=1)',
  });
});

test('with equal keyword overlap the task whose dates are closer to the work date ranks first', async () => {
  const record = await oa({ doneText: '蓝图装订', workDate: '2024-03-12' });
  for (const dates of [
    { plannedStart: '2024-03-01', plannedDue: '2024-03-11' },
    { plannedDue: '2024-03-13' },
    { plannedStart: '2024-03-13' },
    {},
  ]) {
    await makeWorkItem(testDb(), {
      scopeId: f.scope.id,
      ownerId: f.owner.userId,
      title: '蓝图装订',
      ...dates,
    });
  }
  const near = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    title: '蓝图装订',
    plannedStart: '2024-03-01',
    plannedDue: '2024-03-10',
    doneAt: new Date('2024-03-13T16:10:00Z'),
    status: 'done',
    updatedAt: new Date('2024-03-12'),
  });
  const llm = model(({ candidates }) => {
    expect(candidates).toHaveLength(1);
    return { link: { workItem: candidates[0]?.id, reason: '同期装订' } };
  });
  expect(await run(record.id, llm, { candidateLimit: 1 })).toMatchObject({
    status: 'succeeded',
    output: { link: { workItem: near.id } },
  });
});

test('candidates default to 40 and are capped at 80', async () => {
  const record = await oa();
  await testDb()
    .insert(workItems)
    .values(
      Array.from({ length: 81 }, (_, i) => ({
        type: 'task' as const,
        title: `虚构工单${i}`,
        ownerId: f.owner.userId,
        scopeId: f.scope.id,
      })),
    );
  for (const [limit, expected] of [
    [undefined, 40],
    [100, 80],
  ] as const) {
    const llm = model(({ candidates }) => {
      expect(candidates).toHaveLength(expected);
      return {};
    });
    expect(await run(record.id, llm, { candidateLimit: limit })).toMatchObject({
      status: 'succeeded',
    });
  }
});

test('a non-dry run fails at save and leaves no record_assists row', async () => {
  const record = await oa();
  await testDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(
      inArray(appSettings.key, ['ai_enabled', 'ai_feature_record_assist']),
    );
  const llm = model();
  expect(await run(record.id, llm, { dryRun: false })).toMatchObject({
    status: 'failed',
    reason: 'save_failed',
  });
  expect(llm.calls).toHaveLength(1);
  expect(await assists(record.id)).toEqual([]);
});
