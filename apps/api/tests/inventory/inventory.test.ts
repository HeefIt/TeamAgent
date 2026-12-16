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
import { assets } from '../../src/modules/assets/schema.js';
import {
  capabilities,
  capabilityEvidence,
} from '../../src/modules/capabilities/schema.js';
import { capabilityEvidenceLinks } from '../../src/modules/capabilities/service.js';
import { assetMiningDef } from '../../src/modules/inventory/assetMining.js';
import { capabilityMiningDef } from '../../src/modules/inventory/capabilityMining.js';
import { jobDefinitions } from '../../src/modules/jobs/definitions.js';
import { rerun } from '../../src/modules/jobs/runner.js';
import { groups, users } from '../../src/modules/org/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { scopeMembers, scopes } from '../../src/modules/scopes/schema.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeUser, makeWorkItem } from '../helpers/factory.js';
import {
  FakeLlm,
  fixtureAliases,
  fixtureResponse,
} from '../helpers/fakeLlm.js';
import { fixture } from '../records/fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
const context = { initiatorId: null, params: {} };
const candidate = (evidenceIds: string[], name = '虚构模块开发') => ({
  name,
  domain: '',
  scope: '虚构设备模块',
  experience: '完成了虚构模块',
  independentScope: '本人完成实现；联调由两人协作',
  limits: '未验证量产表现',
  lastEvidenceDate: '2026-11-01',
  evidenceIds,
});
const assetCandidate = (evidenceIds: string[], name = '虚构复用模块') => ({
  name,
  category: '代码模块',
  purpose: '复用设备接入逻辑',
  scenarios: '下一个项目接入同类设备',
  sourceScopeId: null,
  sourceWorkItemId: null,
  evidenceIds,
});
const mine = async (candidates: unknown[], userId = f.owner.userId) => {
  const { sourceIds } = await capabilityMiningDef(userId, null).load(
    testDb(),
    context,
  );
  return runAgentTask(
    testDb(),
    testAgentDb(),
    new FakeLlm(() => fixtureResponse({ candidates }, sourceIds)),
    capabilityMiningDef(userId, null),
    { ...context, params: { userId, since: null } },
  );
};
const mineAssets = async (candidates: unknown[]) => {
  const { sourceIds } = await assetMiningDef(f.scope.id, null).load(
    testDb(),
    context,
  );
  return runAgentTask(
    testDb(),
    testAgentDb(),
    new FakeLlm(() => fixtureResponse({ candidates }, sourceIds)),
    assetMiningDef(f.scope.id, null),
    context,
  );
};
async function record(patch: Partial<typeof workRecords.$inferInsert> = {}) {
  const [row] = await testDb()
    .insert(workRecords)
    .values({
      ownerId: f.owner.userId,
      createdBy: f.owner.userId,
      updatedBy: f.owner.userId,
      workDate: '2026-11-01',
      workItemId: f.task.id,
      doneText: '虚构已完成模块',
      ...patch,
    })
    .returning();
  if (!row) throw new Error('缺少记录');
  return row;
}
const suggestions = () => testDb().select().from(agentSuggestions);
const drain = (llm: FakeLlm) =>
  processAgentQueue(testDb(), testAgentDb(), llm, new Date(Date.now() + 1000));
const queueCaps = (names: string[]) =>
  drain(
    new FakeLlm((messages) => {
      const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
      const row = data.records[0];
      return JSON.stringify({
        candidates:
          messages[0]?.content.includes('independentScope') && row
            ? names.map((name) => candidate([row.id], name))
            : [],
      });
    }),
  );
const forbidden = (p: Promise<unknown>) =>
  expect(p).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });

beforeEach(async () => {
  await ownerDb().execute(
    sql`truncate users, agent_runs, calendar_exceptions cascade`,
  );
  f = await fixture(testDb());
  await testDb().insert(scopeMembers).values({
    scopeId: f.scope.id,
    userId: f.leader.userId,
  });
  await testDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(
      inArray(appSettings.key, ['ai_enabled', 'ai_feature_capability_mining']),
    );
  await testDb()
    .update(appSettings)
    .set({ value: '' })
    .where(
      inArray(appSettings.key, ['inventory_owner_id', 'inventory_deadline']),
    );
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  vi.stubEnv('AI_REAL_DATA_ALLOWED', 'false');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

test('capability mining tells the model that planned items are not experience and name is required', async () => {
  await record({ doneText: '完成虚构模块；计划下周校验测试台。' });
  const llm = new FakeLlm(() => '{"candidates":[]}');
  const result = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    capabilityMiningDef(f.owner.userId, null),
    context,
  );
  const [stored] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, result.runId));
  const instructions = llm.calls[0]?.[0]?.content;
  expect.soft(instructions).toContain('以后的安排');
  expect.soft(instructions).toContain('不算经验');
  expect.soft(instructions).toContain('name 必须填写');
  expect.soft(stored?.promptVersion).toBe('capability-mining-v5');
});

test('asset mining tells the model that planned items are not existing results', async () => {
  await record({ doneText: '计划下周编写虚构校验脚本。' });
  const llm = new FakeLlm(() => '{"candidates":[]}');
  const result = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    assetMiningDef(f.scope.id, null),
    context,
  );
  const [stored] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, result.runId));
  const instructions = llm.calls[0]?.[0]?.content;
  expect.soft(instructions).toContain('以后的安排不算已有成果');
  expect.soft(stored?.promptVersion).toBe('asset-mining-v4');
});

test('AT-28: start queues mining for every active member and scope', async () => {
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.outsider.userId));
  const api = f.api(f.admin, randomUUID());
  const first = await api.inventory.start();
  expect(await api.inventory.start()).toEqual(first);
  const jobs = await testDb().select().from(agentJobs);
  expect(jobs).toHaveLength(11);
  expect(jobs.filter((j) => j.kind === 'ai_capability_mining')).toHaveLength(8);
  expect(
    jobs
      .filter((j) => j.kind === 'ai_asset_mining')
      .map((j) => j.params.scopeId)
      .sort(),
  ).toEqual([f.scope.id, f.unrelated.id, f.refProject.id].sort());
  expect(jobs.every((j) => j.params.since === null)).toBe(true);
  expect(jobs.some((j) => j.params.userId === f.outsider.userId)).toBe(false);
  expect(await testDb().select().from(agentRuns)).toHaveLength(0);
  const llm = new FakeLlm(() => '{"candidates":[]}');
  expect(
    await processAgentQueue(
      testDb(),
      testAgentDb(),
      llm,
      new Date(Date.now() + 1000),
    ),
  ).toBe(11);
  expect(
    (await testDb().select().from(agentJobs)).every((j) => j.status === 'done'),
  ).toBe(true);
  await forbidden(f.api(f.manager).inventory.start());
  await forbidden(f.api(f.owner).inventory.start());
});

test("capability candidates use only the member's own records and items as evidence", async () => {
  const own = await record();
  const other = await record({ ownerId: f.member.userId });
  const item = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.member.userId,
  });
  const input = await capabilityMiningDef(f.owner.userId, null).load(
    testDb(),
    context,
  );
  expect(input.sourceIds.sort()).toEqual([own.id, f.task.id].sort());
  expect(input.sourceIds).not.toContain(other.id);
  expect(input.sourceIds).not.toContain(item.id);
  expect(
    (
      await mine([
        candidate([own.id, other.id]),
        candidate([item.id], '无合法依据'),
      ])
    ).status,
  ).toBe('partial');
  expect(await suggestions()).toEqual([
    expect.objectContaining({ evidenceIds: [own.id] }),
  ]);
});

test('capability candidates carry no status; a status in the model output is dropped', async () => {
  const r = await record();
  expect(
    (
      await mine([
        { ...candidate([r.id]), status: 'independent', extra: '丢弃' },
      ])
    ).status,
  ).toBe('succeeded');
  expect((await suggestions())[0]?.content).toEqual(candidate([r.id]));
});

test('evidence the reviewer cannot read is dropped before the candidate is saved', async () => {
  const r = await record();
  const secret = '虚构仅本人可见正文-蓝鹭';
  await testDb()
    .update(workItems)
    .set({ description: secret })
    .where(eq(workItems.id, f.task.id));
  await testDb()
    .delete(scopeMembers)
    .where(
      and(
        eq(scopeMembers.scopeId, f.scope.id),
        eq(scopeMembers.userId, f.leader.userId),
      ),
    );
  const llm = new FakeLlm((messages) =>
    JSON.stringify({
      candidates: [
        {
          ...candidate(['r1']),
          experience: JSON.stringify(messages).includes(secret)
            ? secret
            : '公开经验',
        },
      ],
    }),
  );
  const result = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    capabilityMiningDef(f.owner.userId, null),
    context,
  );
  expect(result.status).toBe('succeeded');
  expect(JSON.stringify(llm.calls)).not.toContain(secret);
  expect(JSON.stringify(llm.calls)).not.toContain(f.task.id);
  const [run] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, result.runId));
  expect(run?.sourceIds).toEqual([r.id]);
  const [s] = await suggestions();
  expect(s?.evidenceIds).toEqual([r.id]);
  expect(s?.content).toEqual({ ...candidate([r.id]), experience: '公开经验' });
  expect(await suggestions()).toHaveLength(1);
  if (!s) throw new Error('缺少候选');
  const visible = await f.api(f.leader).suggestion.get({ id: s.id });
  expect(visible.canDecide).toBe(true);
  expect(JSON.stringify(visible)).not.toContain(secret);
});

test.each([
  ['capability', true],
  ['asset', true],
  ['capability', false],
  ['asset', false],
] as const)(
  '%s discards all candidates after access narrows, including when B is uncited (B cited: %s)',
  async (kind, citeB) => {
    const secret = `虚构权限变更前的唯一正文-${kind}`;
    const isCap = kind === 'capability';
    const stable = await record();
    const changing = await makeWorkItem(testDb(), {
      scopeId: f.scope.id,
      ownerId: f.owner.userId,
      description: secret,
    });
    const llm = new FakeLlm((messages) => {
      const prompt = JSON.stringify(messages);
      expect(prompt).toContain(secret);
      expect(prompt).not.toContain(stable.id);
      expect(prompt).not.toContain(changing.id);
      const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
      const stableRef = data.records[0].id;
      const changingRef = data.items.find(
        (i: { description: string }) => i.description === secret,
      ).id;
      const make = isCap ? candidate : assetCandidate;
      const evidence = citeB ? [stableRef, changingRef] : [stableRef];
      return JSON.stringify({
        candidates: [
          make([stableRef], '公开候选'),
          isCap
            ? { ...candidate(evidence), experience: secret }
            : { ...assetCandidate(evidence), purpose: secret },
        ],
      });
    });
    const complete = llm.complete.bind(llm);
    vi.spyOn(llm, 'complete').mockImplementation(async (...args) => {
      const result = await complete(...args);
      if (isCap)
        await testDb()
          .update(groups)
          .set({ leaderId: f.outsider.userId })
          .where(eq(groups.id, f.group.id));
      else
        await testDb().transaction(async (tx) => {
          // 新负责人可读原项目中的 A；B 已移交到其无权访问的项目。
          await tx
            .update(scopes)
            .set({ rootOwnerId: f.outsider.userId })
            .where(eq(scopes.id, f.scope.id));
          await tx
            .update(workItems)
            .set({ scopeId: f.unrelated.id })
            .where(eq(workItems.id, changing.id));
        });
      return result;
    });
    const result = isCap
      ? await runAgentTask(
          testDb(),
          testAgentDb(),
          llm,
          capabilityMiningDef(f.owner.userId, null),
          context,
        )
      : await runAgentTask(
          testDb(),
          testAgentDb(),
          llm,
          assetMiningDef(f.scope.id, null),
          context,
        );
    const readable = await capabilityEvidenceLinks(testDb(), f.outsider, [
      stable.id,
      changing.id,
    ]);
    expect([...readable.keys()]).toEqual([stable.id]);
    const visible = await f.api(f.outsider).suggestion.listForMe({});
    expect.soft(JSON.stringify(visible)).not.toContain(secret);
    expect.soft(visible.items).toHaveLength(0);
    expect.soft(await suggestions()).toHaveLength(0);
    const terminal = { status: 'failed', reason: '生成期间来源权限变化' };
    expect.soft(result).toMatchObject(terminal);
    const [run] = await testDb()
      .select()
      .from(agentRuns)
      .where(eq(agentRuns.id, result.runId));
    expect(run).toMatchObject(terminal);
    const nextLlm = new FakeLlm((messages) => {
      const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
      expect(data.records[0].done).toBe(stable.doneText);
      expect(JSON.stringify(messages)).not.toContain(secret);
      return JSON.stringify({
        candidates: [
          (isCap ? candidate : assetCandidate)(
            [data.records[0].id],
            '重新生成',
          ),
        ],
      });
    });
    const next = isCap
      ? await runAgentTask(
          testDb(),
          testAgentDb(),
          nextLlm,
          capabilityMiningDef(f.owner.userId, null),
          context,
        )
      : await runAgentTask(
          testDb(),
          testAgentDb(),
          nextLlm,
          assetMiningDef(f.scope.id, null),
          context,
        );
    expect(next.status).toBe('succeeded');
    expect(
      (await f.api(f.outsider).suggestion.listForMe({})).items.map(
        (s) => s.content,
      ),
    ).toEqual([expect.objectContaining({ name: '重新生成' })]);
  },
);

test('first inventory assigns the ungrouped team manager’s capability candidate to the admin', async () => {
  await record({ ownerId: f.manager.userId, workItemId: null });
  await f.api(f.admin).inventory.start();
  await queueCaps(['虚构总裁能力']);
  const [suggestion] = await suggestions();
  expect(suggestion?.subjectId).toBe(f.manager.userId);
  if (!suggestion) throw new Error('缺少总裁的能力候选');
  const input = { id: suggestion.id };
  expect((await f.api(f.manager).suggestion.get(input)).canDecide).toBe(false);
  expect((await f.api(f.admin).suggestion.get(input)).canDecide).toBe(true);
  const progress = await f.api(f.admin).inventory.progress();
  expect(progress.reviewers.filter((r) => r.pending > 0)).toMatchObject([
    { userId: f.admin.userId, pending: 1 },
  ]);
});

test('no reviewer skips both mining tasks before calling the model and identifies the skipped targets', async () => {
  // 唯一在职管理员自己的候选没有其他管理员可以兜底。
  await record({ ownerId: f.admin.userId });
  await testDb()
    .update(groups)
    .set({ leaderId: null })
    .where(eq(groups.id, f.group.id));
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(
      inArray(users.id, [
        f.root.userId,
        f.manager.userId,
        f.unrelatedRoot.userId,
      ]),
    );
  const llm = new FakeLlm(() => '{"candidates":[]}');
  const cap = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    capabilityMiningDef(f.admin.userId, null),
    context,
  );
  const asset = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    assetMiningDef(f.scope.id, null),
    context,
  );
  for (const run of [cap, asset])
    expect(run).toMatchObject({ status: 'skipped', reason: 'no_reviewer' });
  expect(llm.calls).toHaveLength(0);
  await f.api(f.admin).inventory.start();
  await drain(llm);
  const progress = await f.api(f.admin).inventory.progress();
  expect(progress.noReviewer).toEqual(
    expect.arrayContaining([
      { kind: 'member', id: f.admin.userId, name: '虚构成员' },
      { kind: 'release', id: f.scope.id, name: f.scope.name },
      { kind: 'project', id: f.unrelated.id, name: f.unrelated.name },
    ]),
  );
  expect(await suggestions()).toHaveLength(0);
});

async function bulkRecords(count = 151) {
  await testDb()
    .update(workItems)
    .set({ updatedAt: new Date('2026-11-01T00:00:00Z') })
    .where(eq(workItems.id, f.task.id));
  return testDb()
    .insert(workRecords)
    .values(
      Array.from({ length: count }, (_, i) => ({
        workDate: i < 150 ? '2026-10-01' : '2026-10-02',
        doneText: '虚构验证结果',
        ownerId: f.owner.userId,
        createdBy: f.owner.userId,
        updatedBy: f.owner.userId,
        workItemId: f.task.id,
      })),
    )
    .returning({ id: workRecords.id });
}

test('consolidation merges synonyms using only declared candidates and their evidence', async () => {
  const records = await bulkRecords();
  const alias = fixtureAliases([...records.map((r) => r.id), f.task.id]);
  const unissued = randomUUID();
  const refs: string[] = [];
  const llm = new FakeLlm((messages) => {
    const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
    if (data.records) {
      refs.push(data.records[0].id);
      return JSON.stringify({
        candidates: [
          candidate(
            [data.records[0].id],
            refs.length === 1 ? '设备联调' : '设备联合调试',
          ),
        ],
      });
    }
    const merged = candidate(['r999'], '设备调试');
    return JSON.stringify({
      candidates: [
        { ...merged, sourceCandidateIds: ['c1', 'c99'] },
        { ...merged, sourceCandidateIds: [unissued], name: ' ' },
        merged,
        { ...merged, sourceCandidateIds: ['c1', 'c2'] },
        { ...merged, sourceCandidateIds: ['c1'], name: '复制已有候选' },
      ],
    });
  });
  const complete = llm.complete.bind(llm);
  const calls = vi
    .spyOn(llm, 'complete')
    .mockImplementation(async (...args) => ({
      ...(await complete(...args)),
      usage: { inputTokens: 7, outputTokens: 3 },
    }));
  const outcome = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    capabilityMiningDef(f.owner.userId, null),
    context,
  );
  expect(calls.mock.calls.map(([, options]) => options.timeoutMs)).toEqual([
    180000, 180000, 180000,
  ]);
  const prompt = llm.calls[2]?.[1]?.content ?? '';
  expect(prompt).not.toContain('虚构验证结果');
  expect(prompt).not.toContain(f.task.id);
  expect(JSON.parse(prompt.split('\n')[1] ?? '')).toMatchObject({
    candidates: [
      { id: 'c1', evidenceIds: [refs[0]] },
      { id: 'c2', evidenceIds: [refs[1]] },
    ],
  });
  expect(outcome.status).toBe('partial');
  expect(await suggestions()).toMatchObject([
    {
      content: { name: '设备调试', lastEvidenceDate: '2026-10-02' },
      evidenceIds: refs.map(
        (ref) => records.find((r) => alias(r.id) === ref)?.id,
      ),
    },
  ]);
  const [run] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, outcome.runId));
  expect(run).toMatchObject({
    inputTokens: 21,
    outputTokens: 9,
    droppedCitations: [unissued],
    reason: 'dropped_citations (invalid_items=4) (non_uuid=1)',
  });
});

test('renamed candidates with the same normalized name pool evidence before the limit', async () => {
  await bulkRecords(149);
  const early = await record({
    workDate: '2026-09-30',
    doneText: '虚构工具验证',
  });
  const late = await record({
    workDate: '2026-10-02',
    doneText: '虚构工具验证',
  });
  const others = Array.from({ length: 8 }, (_, i) => `虚构能力${i + 1}`);
  const renamed = new Map([
    ['工具甲', 'Tool'],
    ['工具乙', 't ool'],
  ]);
  const llm = new FakeLlm((messages) => {
    const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
    if (data.candidates) {
      return JSON.stringify({
        candidates: data.candidates.map((c: { id: string; name: string }) => ({
          ...candidate([], renamed.get(c.name) ?? c.name),
          sourceCandidateIds: [c.id],
        })),
      });
    }
    const tool = data.records.find(
      (r: { done: string }) => r.done === '虚构工具验证',
    );
    const names =
      tool.date === early.workDate ? [...others, '工具甲'] : ['工具乙'];
    return JSON.stringify({
      candidates: names.map((name) => candidate([tool.id], name)),
    });
  });
  const outcome = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    capabilityMiningDef(f.owner.userId, null),
    context,
  );
  const saved = await suggestions();
  expect(outcome).toMatchObject({
    status: 'succeeded',
    reason: 'candidate_limit (truncated_candidates=1)',
  });
  expect(saved).toHaveLength(8);
  expect(saved).toContainEqual(
    expect.objectContaining({
      evidenceIds: [early.id, late.id],
      content: expect.objectContaining({
        name: 'Tool',
        lastEvidenceDate: late.workDate,
        evidenceIds: [early.id, late.id],
      }),
    }),
  );
  for (const name of others.slice(0, 7))
    expect(saved.map((s) => s.content)).toContainEqual(
      expect.objectContaining({ name }),
    );
});

test('consolidated assets retain every distinct direct source work item', async () => {
  const records = await bulkRecords();
  const earlyItem = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    updatedAt: new Date('2026-09-30T00:00:00Z'),
  });
  const llm = new FakeLlm((messages) => {
    const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
    if (data.candidates)
      return JSON.stringify({
        candidates: [
          {
            ...assetCandidate([], '虚构工具'),
            sourceCandidateIds: ['c1', 'c2'],
          },
        ],
      });
    const item = data.items[0];
    const evidence = data.records.map((r: { id: string }) => r.id);
    return JSON.stringify({
      candidates: [
        {
          ...assetCandidate(evidence, `虚构工具-${item.id}`),
          sourceWorkItemId: item.id,
        },
      ],
    });
  });
  const outcome = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    assetMiningDef(f.scope.id, null),
    context,
  );
  expect(outcome.status).toBe('succeeded');
  const saved = await suggestions();
  expect(saved).toMatchObject([
    {
      content: {
        name: '虚构工具',
        sourceWorkItemId: earlyItem.id,
        evidenceIds: saved[0]?.evidenceIds,
      },
    },
  ]);
  const expected = [...records.map((r) => r.id), f.task.id].sort();
  expect(saved[0]?.evidenceIds.slice().sort()).toEqual(expected);
});

test('consolidation truncates assets by distinct evidence count and records the excess', async () => {
  await bulkRecords();
  const llm = new FakeLlm((messages) => {
    const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
    if (data.candidates)
      return JSON.stringify({
        candidates: data.candidates.map((c: { id: string; name: string }) => ({
          ...assetCandidate([], c.name),
          sourceCandidateIds: [c.id],
        })),
      });
    const ids = [...data.records, ...data.items].map((r) => r.id);
    return JSON.stringify({
      candidates:
        ids.length === 150
          ? Array.from({ length: 20 }, (_, i) =>
              assetCandidate([ids[0]], `普通资产${i}`),
            )
          : [assetCandidate(ids, '多依据资产')],
    });
  });
  const outcome = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    assetMiningDef(f.scope.id, null),
    context,
  );
  expect(llm.calls).toHaveLength(3);
  const saved = await suggestions();
  expect(saved).toHaveLength(20);
  expect(saved).toContainEqual(
    expect.objectContaining({
      content: expect.objectContaining({ name: '多依据资产' }),
    }),
  );
  const [run] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, outcome.runId));
  expect(run?.reason).toContain('truncated_candidates=1');
});

test('consolidation failure leaves no batch candidates', async () => {
  await bulkRecords();
  const llm = new FakeLlm((messages) => {
    const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
    if (data.candidates) return '无效 JSON';
    return JSON.stringify({
      candidates: [
        candidate([data.records[0].id], `候选${data.records.length}`),
      ],
    });
  });
  const outcome = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    capabilityMiningDef(f.owner.userId, null),
    context,
  );
  expect(outcome).toMatchObject({ status: 'failed', reason: 'invalid_json' });
  expect(await suggestions()).toHaveLength(0);
});

test('one batch skips consolidation and still caps member candidates at eight', async () => {
  await record();
  const llm = new FakeLlm((messages) => {
    const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
    return JSON.stringify({
      candidates: Array.from({ length: 9 }, (_, i) =>
        candidate([data.records[0].id], `能力${i}`),
      ),
    });
  });
  const outcome = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    capabilityMiningDef(f.owner.userId, null),
    context,
  );
  expect(llm.calls).toHaveLength(1);
  expect(outcome.reason).toContain('truncated_candidates=1');
  expect(await suggestions()).toHaveLength(8);
});

test('revocation after the last batch prevents the consolidation disclosure', async () => {
  await bulkRecords();
  const llm = new FakeLlm((messages) => {
    const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
    return JSON.stringify({
      candidates: [
        candidate([data.records[0].id], `候选${data.records.length}`),
      ],
    });
  });
  const complete = llm.complete.bind(llm);
  vi.spyOn(llm, 'complete').mockImplementation(async (...args) => {
    const result = await complete(...args);
    if (llm.calls.length === 2)
      await testDb()
        .update(scopes)
        .set({ externalAiAllowed: false })
        .where(eq(scopes.id, f.scope.id));
    return result;
  });
  const outcome = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    capabilityMiningDef(f.owner.userId, null),
    { ...context, dryRun: true },
  );
  expect(outcome).toMatchObject({
    status: 'failed',
    reason: '生成期间来源权限变化',
  });
  expect(llm.calls).toHaveLength(2);
});

test('empty names in a later batch preserve earlier candidates and count discarded rows', async () => {
  const records = await bulkRecords();
  const seen: string[] = [];
  const llm = new FakeLlm((messages) => {
    const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
    const ids = data.records.map((r: { id: string }) => r.id);
    const first = seen.length === 0;
    seen.push(...ids);
    return JSON.stringify({
      candidates: first
        ? [candidate(ids)]
        : [candidate(ids, ''), candidate(ids, ' ')],
    });
  });
  const outcome = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    capabilityMiningDef(f.owner.userId, null),
    context,
  );
  expect(outcome).toMatchObject({
    status: 'partial',
    reason: 'invalid_schema (invalid_items=2)',
  });
  expect(new Set(seen).size).toBe(151);
  expect(seen).not.toContain(records[0]?.id);
  const [saved] = await suggestions();
  expect(saved?.evidenceIds.sort()).toEqual(
    records
      .slice(0, 150)
      .map((r) => r.id)
      .sort(),
  );
});

test('capability mining distinguishes a genuinely empty list from candidates that validation cannot retain', async () => {
  const row = await record();
  expect((await mine([])).status).toBe('succeeded');
  const noEvidence = candidate([], '没有依据的候选');
  for (const candidates of [
    [noEvidence],
    [candidate([row.id], ''), noEvidence],
  ]) {
    expect
      .soft(await mine(candidates))
      .toMatchObject({ status: 'failed', reason: 'invalid_schema' });
  }
  expect(await suggestions()).toHaveLength(0);
});

test('whitespace-only name fragments cannot create a candidate while normal fragments keep their order', async () => {
  const row = await record();
  const base = candidate([row.id]);
  const outcome = await mine([
    { ...base, name: [' ', ''] },
    { ...base, name: ['设备', '联调'], limits: [' ', ''] },
  ]);
  expect(outcome).toMatchObject({
    status: 'partial',
    reason: 'invalid_schema (invalid_items=1)',
  });
  expect(await suggestions()).toMatchObject([
    { evidenceIds: [row.id], content: { name: '设备；联调', limits: '' } },
  ]);
});

test('asset text arrays are joined before validation and mixed arrays discard only that candidate', async () => {
  const row = await record();
  const llm = new FakeLlm((messages) => {
    const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
    const base = {
      ...assetCandidate([data.records[0].id]),
      sourceScopeId: null,
    };
    return JSON.stringify({
      candidates: [
        { ...base, scenarios: ['验收', '复核'], purpose: ['复用'] },
        { ...base, scenarios: ['验收', 1] },
      ],
    });
  });
  const outcome = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    assetMiningDef(f.scope.id, null),
    context,
  );
  expect(outcome).toMatchObject({
    status: 'partial',
    reason: 'invalid_schema (invalid_items=1)',
  });
  expect(await suggestions()).toMatchObject([
    {
      evidenceIds: [row.id],
      content: { scenarios: '验收；复核', purpose: '复用' },
    },
  ]);
});

test('capability text arrays keep their order and preserve the evidence date', async () => {
  const row = await record();
  const outcome = await mine([
    {
      ...candidate([row.id]),
      name: ['设备联调'],
      domain: ['控制'],
      scope: ['原型', '样机'],
      experience: ['安装', '联调'],
    },
  ]);
  expect(outcome.status).toBe('succeeded');
  expect(await suggestions()).toMatchObject([
    {
      evidenceIds: [row.id],
      content: {
        name: '设备联调',
        domain: '控制',
        scope: '原型；样机',
        experience: '安装；联调',
        lastEvidenceDate: row.workDate,
      },
    },
  ]);
});

test.each(['capability', 'asset'] as const)(
  '%s batches chronological sources, merging normalized names and evidence',
  async (kind) => {
    const rows = await bulkRecords();
    const alias = fixtureAliases([...rows.map((r) => r.id), f.task.id]);
    const make = kind === 'asset' ? assetCandidate : candidate;
    const seen: string[][] = [];
    const llm = new FakeLlm((messages) => {
      const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '') as {
        records: { id: string }[];
        items: { id: string }[];
      };
      const ids = [...data.records, ...data.items].map((r) => r.id);
      seen.push(ids);
      return JSON.stringify({
        candidates: [
          {
            ...make(
              ids.slice(0, 1),
              seen.length === 1 ? '虚构 Tool' : '虚构tool',
            ),
            ...(kind === 'asset' && seen.length === 2
              ? { sourceWorkItemId: alias(f.task.id) }
              : {}),
          },
          ...(seen.length === 1
            ? [make([alias(f.task.id)], '引用了后一批的工作项')]
            : []),
        ],
      });
    });
    const call = vi.spyOn(llm, 'complete');
    const result =
      kind === 'asset'
        ? await runAgentTask(
            testDb(),
            testAgentDb(),
            llm,
            assetMiningDef(f.scope.id, null),
            context,
          )
        : await runAgentTask(
            testDb(),
            testAgentDb(),
            llm,
            capabilityMiningDef(f.owner.userId, null),
            context,
          );
    expect(result).toMatchObject({
      status: 'partial',
      reason: 'dropped_citations',
    });
    expect(seen.map((b) => b.length)).toEqual([150, 2]);
    expect((seen[0] ?? []).slice().sort()).toEqual(
      rows
        .slice(0, 150)
        .map((r) => alias(r.id))
        .sort(),
    );
    expect(seen.flat().sort()).toEqual(
      [...rows.map((r) => alias(r.id)), alias(f.task.id)].sort(),
    );
    expect(call.mock.calls.map(([, o]) => o.timeoutMs)).toEqual([
      180_000, 180_000,
    ]);
    const realIds = rows.map((r) => r.id);
    const expected = seen.map((ids) =>
      realIds.find((id) => alias(id) === ids[0]),
    );
    expect(await suggestions()).toEqual([
      expect.objectContaining({
        evidenceIds: expected,
        content: expect.objectContaining(
          kind === 'asset'
            ? { sourceWorkItemId: f.task.id }
            : { lastEvidenceDate: '2026-10-02' },
        ),
      }),
    ]);
  },
);

test.each(['capability', 'asset'] as const)(
  '%s retains all 1001 evidence IDs through reviewer acceptance',
  async (kind) => {
    const rows = await bulkRecords(1001);
    const llm = new FakeLlm((messages) => {
      const input = JSON.parse(messages[1]?.content.split('\n')[1] ?? '') as {
        records: { id: string }[];
      };
      return JSON.stringify({
        candidates: [
          (kind === 'asset' ? assetCandidate : candidate)(
            input.records.map((r) => r.id),
          ),
        ],
      });
    });
    const result =
      kind === 'asset'
        ? await runAgentTask(
            testDb(),
            testAgentDb(),
            llm,
            assetMiningDef(f.scope.id, null),
            context,
          )
        : await runAgentTask(
            testDb(),
            testAgentDb(),
            llm,
            capabilityMiningDef(f.owner.userId, null),
            context,
          );
    expect(result.status).toBe('succeeded');
    const [suggestion] = await suggestions();
    if (!suggestion) throw new Error('缺少待审候选');
    const expected = rows.map((r) => r.id).sort();
    expect(suggestion.evidenceIds.sort()).toEqual(expected);
    const isAsset = kind === 'asset';
    await f.api(isAsset ? f.root : f.leader).suggestion.decide({
      id: suggestion.id,
      expectedVersion: suggestion.version,
      action: 'accept_adjusted',
      reason: '虚构审核通过',
      adjusted: {
        status: isAsset ? 'reusable' : 'practicing',
        confidentialityChecked: true,
      },
    });
    if (isAsset) {
      const [formal] = await testDb()
        .select()
        .from(assets)
        .where(eq(assets.sourceScopeId, f.scope.id));
      expect(formal?.evidenceIds.sort()).toEqual(expected);
    } else {
      const evidence = await testDb()
        .select({ id: capabilityEvidence.sourceId })
        .from(capabilities)
        .innerJoin(
          capabilityEvidence,
          eq(capabilityEvidence.capabilityId, capabilities.id),
        )
        .where(eq(capabilities.userId, f.owner.userId));
      expect(evidence.map((r) => r.id).sort()).toEqual(expected);
    }
  },
);

test('a long active mining run survives a concurrent recovery poll between batches', async () => {
  await bulkRecords();
  await testDb()
    .insert(agentJobs)
    .values({
      feature: 'capability_mining',
      kind: 'ai_capability_mining',
      params: { userId: f.owner.userId, since: null },
    });
  const llm = new FakeLlm(() => '{"candidates":[]}');
  const complete = llm.complete.bind(llm);
  vi.spyOn(llm, 'complete').mockImplementation(async (...args) => {
    if (llm.calls.length === 1) {
      await testDb()
        .update(agentRuns)
        .set({ startedAt: new Date(Date.now() - 660_000) });
      await processAgentQueue(
        testDb(),
        testAgentDb(),
        llm,
        new Date(),
        AbortSignal.abort(),
      );
    }
    return complete(...args);
  });
  await drain(llm);
  expect(llm.calls).toHaveLength(2);
  expect((await testDb().select().from(agentRuns))[0]?.status).toBe(
    'succeeded',
  );
});

test.each(['capability', 'asset'] as const)(
  '%s sends the refreshed body for the same source ID after the first batch',
  async (kind) => {
    await bulkRecords(150);
    const isAsset = kind === 'asset';
    const target = await record({
      workItemId: null,
      scopeId: isAsset ? f.scope.id : f.unrelated.id,
      workDate: '2026-10-02',
      doneText: '虚构旧正文',
    });
    const fake = new FakeLlm((messages) => {
      const data = JSON.parse(messages[1]?.content.split('\n')[1] ?? '');
      const row = data.records.find(
        (r: { done: string }) => r.done === '虚构脱敏正文',
      );
      return JSON.stringify({
        candidates: row
          ? [(isAsset ? assetCandidate : candidate)([row.id])]
          : [],
      });
    });
    const complete = fake.complete.bind(fake);
    vi.spyOn(fake, 'complete').mockImplementation(async (...args) => {
      const result = await complete(...args);
      if (fake.calls.length === 1)
        await testDb().transaction(async (tx) => {
          await tx
            .update(workRecords)
            .set({
              scopeId: f.scope.id,
              doneText: '虚构脱敏正文',
              workDate: '2026-10-03',
            })
            .where(eq(workRecords.id, target.id));
          await tx
            .update(scopes)
            .set({ externalAiAllowed: false })
            .where(eq(scopes.id, f.unrelated.id));
        });
      return result;
    });
    const ctx = { ...context, dryRun: true };
    const outcome = isAsset
      ? await runAgentTask(
          testDb(),
          testAgentDb(),
          fake,
          assetMiningDef(f.scope.id, null),
          ctx,
        )
      : await runAgentTask(
          testDb(),
          testAgentDb(),
          fake,
          capabilityMiningDef(f.owner.userId, null),
          ctx,
        );
    expect(outcome.status).toBe('succeeded');
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[0]?.[1]?.content).not.toContain(target.id);
    expect(fake.calls[1]?.[1]?.content).not.toContain(target.id);
    expect(fake.calls[1]?.[1]?.content).toContain('虚构脱敏正文');
    expect(JSON.stringify(fake.calls)).not.toContain('虚构旧正文');
    if (!isAsset)
      expect(outcome.output).toMatchObject({
        candidates: [{ lastEvidenceDate: '2026-10-03' }],
      });
  },
);

test('revoking external access after the first batch prevents the next disclosure and any save', async () => {
  const rows = await bulkRecords();
  const llm = new FakeLlm((messages) =>
    JSON.stringify({
      candidates: [
        candidate([
          JSON.parse(messages[1]?.content.split('\n')[1] ?? '').records[0].id,
        ]),
      ],
    }),
  );
  const complete = llm.complete.bind(llm);
  vi.spyOn(llm, 'complete').mockImplementation(async (...args) => {
    const result = await complete(...args);
    await testDb()
      .update(scopes)
      .set({ externalAiAllowed: false })
      .where(eq(scopes.id, f.scope.id));
    return result;
  });
  const result = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    capabilityMiningDef(f.owner.userId, null),
    context,
  );
  expect(result.status).toBe('failed');
  expect(llm.calls).toHaveLength(1);
  expect(JSON.stringify(llm.calls)).not.toContain(rows[150]?.id);
  expect(await suggestions()).toEqual([]);
});

test('a later batch failure rolls back all candidates and preserves the weekly watermark', async () => {
  await bulkRecords();
  let calls = 0;
  const llm = new FakeLlm((messages) =>
    ++calls === 1
      ? JSON.stringify({
          candidates: [
            candidate([
              JSON.parse(messages[1]?.content.split('\n')[1] ?? '').records[0]
                .id,
            ]),
          ],
        })
      : 'bad json',
  );
  const result = await runAgentTask(
    testDb(),
    testAgentDb(),
    llm,
    capabilityMiningDef(f.owner.userId, null),
    { ...context, params: { userId: f.owner.userId, since: null } },
  );
  expect(result).toMatchObject({ status: 'failed', reason: 'invalid_json' });
  expect(await suggestions()).toHaveLength(0);
  const weekly = jobDefinitions.find((j) => j.name === 'ai_mining');
  if (!weekly) throw new Error('缺少周挖掘任务');
  await weekly.run(testDb(), new Date('2026-11-08T09:00:00+08:00'));
  expect(
    (await testDb().select().from(agentJobs)).find(
      (j) => j.params.userId === f.owner.userId,
    )?.params.since,
  ).toBeNull();
});

test('evidence dates use Shanghai doneAt or updatedAt and the newest surviving citation through adoption', async () => {
  await testDb()
    .update(workItems)
    .set({
      doneAt: new Date('2026-11-02T16:10:00Z'),
      updatedAt: new Date('2026-11-10T00:00:00Z'),
    })
    .where(eq(workItems.id, f.task.id));
  const updated = await makeWorkItem(testDb(), {
    ownerId: f.owner.userId,
    scopeId: f.scope.id,
    updatedAt: new Date('2026-11-03T16:10:00Z'),
  });
  const r = await record({ workDate: '2026-11-05' });
  const input = await capabilityMiningDef(f.owner.userId, null).load(
    testDb(),
    context,
  );
  expect(input.data.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ id: f.task.id, date: '2026-11-03' }),
      expect.objectContaining({ id: updated.id, date: '2026-11-04' }),
    ]),
  );
  const result = await mine([
    { ...candidate([f.task.id], '仅完成项'), lastEvidenceDate: '2099-01-01' },
    { ...candidate([updated.id], '仅更新项'), lastEvidenceDate: undefined },
    {
      ...candidate([f.task.id, r.id, randomUUID()], '混合依据'),
      lastEvidenceDate: '模型猜测',
    },
  ]);
  expect(result.status).toBe('partial');
  const rows = await suggestions();
  expect(rows.map((s) => s.content)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        name: '仅完成项',
        lastEvidenceDate: '2026-11-03',
      }),
      expect.objectContaining({
        name: '仅更新项',
        lastEvidenceDate: '2026-11-04',
      }),
      expect.objectContaining({
        name: '混合依据',
        lastEvidenceDate: '2026-11-05',
      }),
    ]),
  );
  const row = rows.find(
    (s) => s.evidenceIds.length === 1 && s.evidenceIds[0] === f.task.id,
  );
  if (!row) throw new Error('缺少仅工作项候选');
  await f.api(f.leader).suggestion.decide({
    id: row.id,
    expectedVersion: 1,
    action: 'accept_adjusted',
    reason: '',
    adjusted: { status: 'practicing', confidentialityChecked: true },
  });
  expect(
    (
      await testDb().select().from(capabilities)
    )[0]?.lastVerifiedAt.toISOString(),
  ).toBe('2026-11-02T16:00:00.000Z');
});

test('a successful dry run after a new record cannot advance the formal weekly watermark', async () => {
  const saved = await mine([]);
  expect(saved.status).toBe('succeeded');
  const [formal] = await testDb()
    .select()
    .from(agentRuns)
    .where(eq(agentRuns.id, saved.runId));
  if (!formal) throw new Error('缺少正式运行');
  const row = await record();
  const trial = await runAgentTask(
    testDb(),
    testAgentDb(),
    new FakeLlm((m) =>
      JSON.stringify({
        candidates: [
          candidate([
            JSON.parse(m[1]?.content.split('\n')[1] ?? '').records[0].id,
          ]),
        ],
      }),
    ),
    capabilityMiningDef(f.owner.userId, null),
    {
      ...context,
      params: { userId: f.owner.userId, since: null },
      dryRun: true,
    },
  );
  expect(trial.status).toBe('succeeded');
  expect(await suggestions()).toHaveLength(0);
  const job = jobDefinitions.find((j) => j.name === 'ai_mining');
  if (!job) throw new Error('缺少周任务');
  await job.run(testDb(), new Date('2026-11-08T09:00:00+08:00'));
  const queued = (await testDb().select().from(agentJobs)).find(
    (j) => j.params.userId === f.owner.userId,
  );
  expect(queued?.params.since).toBe(formal.startedAt.toISOString());
  expect(
    (
      await capabilityMiningDef(
        f.owner.userId,
        String(queued?.params.since),
      ).load(testDb(), context)
    ).sourceIds,
  ).toContain(row.id);
});

test('inventory settings validate owner and deadline, enforce versions, and audit both changes', async () => {
  const settings = f.api(f.admin).admin.aiSettings;
  const rows = await settings.get();
  const owner = rows.find((s) => s.key === 'inventory_owner_id');
  const deadline = rows.find((s) => s.key === 'inventory_deadline');
  expect(owner).toBeDefined();
  expect(deadline).toBeDefined();
  if (!owner || !deadline) throw new Error('缺少配置');
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.outsider.userId));
  for (const value of [f.outsider.userId, randomUUID(), '', '错误值'])
    await expect(
      settings.set({ key: owner.key, version: owner.version, value }),
    ).rejects.toThrow();
  for (const value of ['2026-02-29', '2026-1-01', '2026-13-01'])
    await expect(
      settings.set({ key: deadline.key, version: deadline.version, value }),
    ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  const assign = {
    key: owner.key,
    version: owner.version,
    value: f.owner.userId,
  };
  await forbidden(f.api(f.manager).admin.aiSettings.set(assign));
  await settings.set(assign);
  await expect(settings.set(assign)).rejects.toMatchObject({
    cause: { code: 'STALE_VERSION' },
  });
  const date = await settings.set({
    key: deadline.key,
    version: deadline.version,
    value: '2028-02-29',
  });
  expect((await f.api(f.manager).inventory.progress()).deadline).toBe(
    '2028-02-29',
  );
  await settings.set({ key: deadline.key, version: date.version, value: '' });
  expect((await f.api(f.manager).inventory.progress()).deadline).toBeNull();
  const events = await testDb()
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.action, 'admin.aiSettings.set'));
  expect(events).toHaveLength(3);
  expect(events).toContainEqual(
    expect.objectContaining({
      actorId: f.admin.userId,
      objectId: owner.id,
      before: expect.objectContaining({ value: '' }),
      after: expect.objectContaining({ value: f.owner.userId }),
    }),
  );
});

test('a second run does not duplicate a pending or confirmed candidate with the same name', async () => {
  const r = await record();
  await mine([candidate([r.id], 'Module A')]);
  await mine([candidate([r.id], ' m O d U l E a ')]);
  expect(await suggestions()).toHaveLength(1);
  await testDb().insert(capabilities).values({
    userId: f.owner.userId,
    name: '正式 Module',
    domainId: null,
    scopeText: '',
    experienceText: '',
    independentScope: '',
    limitsText: '',
    status: 'practicing',
    lastVerifiedAt: new Date(),
    confirmedBy: f.leader.userId,
    confirmedAt: new Date(),
  });
  await mine([candidate([r.id], '正 式module')]);
  expect(await suggestions()).toHaveLength(1);
  const results = await Promise.all([
    mine([candidate([r.id], '并发候选')]),
    mine([candidate([r.id], '并 发 候 选')]),
  ]);
  expect(results.map((r) => r.status)).toEqual(['succeeded', 'succeeded']);
  expect(await suggestions()).toHaveLength(2);
});

test('candidates are visible to their reviewers and subject member only', async () => {
  const r = await record();
  await mine([candidate([r.id])]);
  const [s] = await suggestions();
  if (!s) throw new Error('缺少候选');
  for (const actor of [f.owner, f.leader]) {
    expect((await f.api(actor).suggestion.get({ id: s.id })).id).toBe(s.id);
  }
  for (const actor of [f.member, f.outsider, f.root, f.manager])
    await forbidden(f.api(actor).suggestion.get({ id: s.id }));
});

test('records of scopes with external AI off are not used', async () => {
  const blocked = await record();
  const free = await record({ workItemId: null, doneText: '虚构无项目记录' });
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.refProject.id));
  for (const def of [
    capabilityMiningDef(f.owner.userId, null),
    assetMiningDef(f.scope.id, null),
  ]) {
    const input = await def.load(testDb(), context);
    expect(input.sourceIds).not.toContain(blocked.id);
    expect(input.sourceIds).not.toContain(f.task.id);
    expect(input.excludedScopeCount).toBe(1);
    expect(JSON.stringify(input.data)).not.toContain(blocked.doneText);
    expect(JSON.stringify(input.data)).not.toContain(f.refProject.id);
  }
  const cap = await capabilityMiningDef(f.owner.userId, null).load(
    testDb(),
    context,
  );
  expect(cap.sourceIds).toContain(free.id);
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.scope.id));
  expect(
    (await assetMiningDef(f.scope.id, null).load(testDb(), context)).sourceIds,
  ).toEqual([]);
});

test('progress counts pending per reviewer and notes per member', async () => {
  expect((await f.api(f.manager).inventory.progress()).startedAt).toBeNull();
  await f.api(f.admin).inventory.start();
  const setting = (await f.api(f.admin).admin.aiSettings.get()).find(
    (s) => s.key === 'inventory_deadline',
  );
  if (!setting) throw new Error('缺少盘点截止配置');
  await f.api(f.admin).admin.aiSettings.set({
    key: setting.key,
    version: setting.version,
    value: '2026-12-01',
  });
  await record();
  await queueCaps(['候选一', '候选二']);
  const [s] = await suggestions();
  if (!s) throw new Error('缺少候选');
  await f.api(f.owner).suggestion.memberNote({
    id: s.id,
    expectedVersion: 1,
    kind: 'confirm',
    text: '虚构本人确认',
  });
  const progress = await f.api(f.manager).inventory.progress();
  expect(progress.startedAt).not.toBeNull();
  expect(progress.deadline).toBe('2026-12-01');
  expect(progress.reviewers).toContainEqual({
    userId: f.leader.userId,
    name: '虚构成员',
    pending: 2,
  });
  expect(progress.members).toContainEqual({
    userId: f.owner.userId,
    name: '虚构成员',
    candidates: 2,
    noted: 1,
  });
  await forbidden(f.api(f.leader).inventory.progress());
  await forbidden(f.api(f.owner).inventory.progress());
});

test('nothing runs when AI or capability_mining is off', async () => {
  const job = jobDefinitions.find((j) => j.name === 'ai_mining');
  expect(job).toBeDefined();
  for (const key of ['ai_enabled', 'ai_feature_capability_mining']) {
    await testDb()
      .update(appSettings)
      .set({ value: 'false' })
      .where(eq(appSettings.key, key));
    await expect(f.api(f.admin).inventory.start()).rejects.toMatchObject({
      cause: { code: 'INVALID_STATE' },
    });
    await job?.run(testDb(), new Date('2026-11-01T09:00:00+08:00'));
    for (const execute of [
      (llm: FakeLlm) =>
        runAgentTask(
          testDb(),
          testAgentDb(),
          llm,
          capabilityMiningDef(f.owner.userId, null),
          context,
        ),
      (llm: FakeLlm) =>
        runAgentTask(
          testDb(),
          testAgentDb(),
          llm,
          assetMiningDef(f.scope.id, null),
          context,
        ),
    ]) {
      const llm = new FakeLlm(() => '{"candidates":[]}');
      expect((await execute(llm)).status).toBe('skipped');
      expect(llm.calls).toHaveLength(0);
    }
    expect(await testDb().select().from(agentJobs)).toHaveLength(0);
    await testDb()
      .update(appSettings)
      .set({ value: 'true' })
      .where(eq(appSettings.key, key));
  }
});

test('asset mining keeps departed records, discards empty evidence and deduplicates pending and formal assets', async () => {
  const r = await record({ ownerId: f.outsider.userId });
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.outsider.userId));
  expect(
    (await assetMiningDef(f.scope.id, null).load(testDb(), context)).sourceIds,
  ).toContain(r.id);
  expect(
    (await mineAssets([assetCandidate([r.id]), assetCandidate([], '空依据')]))
      .status,
  ).toBe('succeeded');
  await mineAssets([assetCandidate([r.id], '虚 构 复 用 模 块')]);
  await testDb()
    .insert(assets)
    .values({
      ...assetCandidate([r.id], 'Formal Asset'),
      sourceScopeId: f.scope.id,
      ownerId: f.root.userId,
    });
  await mineAssets([assetCandidate([r.id], 'formalasset')]);
  expect(await suggestions()).toHaveLength(1);
  expect((await suggestions())[0]?.content).not.toHaveProperty('locationText');
});

test('save rechecks current reviewers after a group change while the model runs', async () => {
  const r = await record({ workItemId: null });
  const newLeader = await makeUser(testDb(), { mustChangePassword: false });
  await testDb()
    .insert(scopeMembers)
    .values({ scopeId: f.scope.id, userId: newLeader.userId });
  const llm = new FakeLlm(() =>
    JSON.stringify({
      candidates: [candidate([fixtureAliases([r.id, f.task.id])(r.id)])],
    }),
  );
  const complete = llm.complete.bind(llm);
  vi.spyOn(llm, 'complete').mockImplementation(async (...args) => {
    await testDb()
      .update(groups)
      .set({ leaderId: newLeader.userId })
      .where(eq(groups.id, f.group.id));
    return complete(...args);
  });
  expect(
    (
      await runAgentTask(
        testDb(),
        testAgentDb(),
        llm,
        capabilityMiningDef(f.owner.userId, null),
        context,
      )
    ).status,
  ).toBe('succeeded');
  const [s] = await suggestions();
  if (!s) throw new Error('缺少候选');
  expect((await f.api(newLeader).suggestion.get({ id: s.id })).canDecide).toBe(
    true,
  );
  await forbidden(f.api(f.leader).suggestion.get({ id: s.id }));
});

test('weekly mining follows the first calendar workday, enqueues once and advances since only after successful model execution', async () => {
  const job = jobDefinitions.find((j) => j.name === 'ai_mining');
  expect(job).toBeDefined();
  if (!job) throw new Error('缺少挖掘任务');
  await testDb()
    .insert(calendarExceptions)
    .values({ date: '2026-11-01', isWorkday: false, reason: '虚构休息日' });
  expect(
    await job.dueRunKey(testDb(), new Date('2026-11-01T10:00:00+08:00')),
  ).toBeNull();
  expect(
    await job.dueRunKey(testDb(), new Date('2026-11-02T08:59:59+08:00')),
  ).toBeNull();
  const due = new Date('2026-11-02T09:00:00+08:00');
  expect(await job.dueRunKey(testDb(), due)).toBe('2026-11-01');
  expect(
    await job.dueRunKey(testDb(), new Date('2026-11-03T09:00:00+08:00')),
  ).toBeNull();
  await Promise.all([job.run(testDb(), due), job.run(testDb(), due)]);
  expect(await testDb().select().from(agentJobs)).toHaveLength(12);
  expect(await testDb().select().from(agentRuns)).toHaveLength(0);
  await mine([]);
  const [success] = await testDb().select().from(agentRuns);
  if (!success) throw new Error('缺少运行');
  await testDb()
    .update(agentRuns)
    .set({
      startedAt: new Date('2026-11-02T01:00:00Z'),
      finishedAt: new Date('2026-11-02T01:01:00Z'),
    })
    .where(eq(agentRuns.id, success.id));
  await job.run(testDb(), new Date('2026-11-08T09:00:00+08:00'));
  const queued = await testDb()
    .select()
    .from(agentJobs)
    .where(eq(agentJobs.kind, 'ai_capability_mining'));
  expect(
    queued
      .filter((j) => j.params.userId === f.owner.userId)
      .map((j) => j.params.since),
  ).toEqual(expect.arrayContaining([null, '2026-11-02T01:00:00.000Z']));
});

test('incremental mining uses update time so backfilled records are not lost', async () => {
  const old = await record({ updatedAt: new Date('2026-10-30T00:00:00Z') });
  const backfill = await record({
    workDate: '2026-10-01',
    updatedAt: new Date('2026-11-02T00:00:00Z'),
  });
  await testDb()
    .update(workItems)
    .set({ updatedAt: new Date('2026-10-30T00:00:00Z') })
    .where(eq(workItems.id, f.task.id));
  const input = await capabilityMiningDef(
    f.owner.userId,
    '2026-11-01T00:00:00.000Z',
  ).load(testDb(), context);
  expect(input.sourceIds).toEqual([backfill.id]);
  expect(input.sourceIds).not.toContain(old.id);
});

test('retrying a failed mining schedule on another day retains the original week and queues only once', async () => {
  const [failed] = await testDb()
    .insert(jobRuns)
    .values({
      job: 'ai_mining',
      runKey: '2026-11-01',
      status: 'failed',
      createdAt: new Date('2026-11-01T09:00:00+08:00'),
    })
    .returning();
  if (!failed) throw new Error('缺少任务');
  const key = randomUUID();
  const input = { id: failed.id, expectedVersion: failed.version };
  await rerun(
    testDb(),
    f.admin,
    input,
    key,
    new Date('2026-11-02T10:00:00+08:00'),
  );
  await rerun(
    testDb(),
    f.admin,
    input,
    key,
    new Date('2026-11-02T10:00:00+08:00'),
  );
  const jobs = await testDb().select().from(agentJobs);
  expect(jobs).toHaveLength(12);
  expect(jobs.every((j) => j.params.week === '2026-11-01')).toBe(true);
});

test('asset candidates keep only input-bound sources readable by the current reviewer', async () => {
  const row = await record();
  const foreign = await record({ workItemId: null, scopeId: f.unrelated.id });
  expect(
    (
      await mineAssets([
        assetCandidate([row.id, foreign.id]),
        {
          ...assetCandidate([row.id], '跨项目来源'),
          sourceScopeId: f.unrelated.id,
        },
        assetCandidate([foreign.id], '没有合法依据'),
      ])
    ).status,
  ).toBe('partial');
  const [s] = await suggestions();
  expect(await suggestions()).toHaveLength(1);
  expect(s?.evidenceIds).toEqual([row.id]);
  if (!s) throw new Error('缺少候选');
  expect((await f.api(f.root).suggestion.get({ id: s.id })).canDecide).toBe(
    true,
  );
  await forbidden(f.api(f.owner).suggestion.get({ id: s.id }));
  const llm = new FakeLlm(() =>
    JSON.stringify({ candidates: [assetCandidate([row.id], '权限改变')] }),
  );
  const complete = llm.complete.bind(llm);
  vi.spyOn(llm, 'complete').mockImplementation(async (...args) => {
    await testDb()
      .update(workRecords)
      .set({ workItemId: null })
      .where(eq(workRecords.id, row.id));
    return complete(...args);
  });
  expect(
    (
      await runAgentTask(
        testDb(),
        testAgentDb(),
        llm,
        assetMiningDef(f.scope.id, null),
        context,
      )
    ).status,
  ).toBe('failed');
  expect(await suggestions()).toHaveLength(1);
});

test('all fallback reviewers can decide and progress follows current reviewers, notes and product totals', async () => {
  const second = await makeUser(testDb(), {
    roles: ['team_manager'],
    mustChangePassword: false,
    displayName: '阿明',
  });
  await testDb()
    .update(groups)
    .set({ leaderId: null })
    .where(eq(groups.id, f.group.id));
  const r = await record();
  await f.api(f.admin).inventory.start();
  await queueCaps(['盘点候选']);
  const [s] = await suggestions();
  if (!s) throw new Error('缺少候选');
  for (const actor of [f.manager, second])
    expect((await f.api(actor).suggestion.get({ id: s.id })).canDecide).toBe(
      true,
    );
  await testDb()
    .insert(assets)
    .values({
      ...assetCandidate([r.id]),
      ownerId: f.root.userId,
      productId: f.scope.productId,
    });
  const progress = await f.api(f.manager).inventory.progress();
  expect(
    progress.reviewers
      .filter((r) => r.pending === 1)
      .map((r) => r.userId)
      .sort(),
  ).toEqual([second.userId, f.manager.userId].sort());
  expect(progress.reviewers[0]?.name).toBe('阿明');
  expect(progress.members[0]?.name).toBe('阿明');
  expect(progress.products).toContainEqual({
    productId: f.scope.productId,
    name: '虚构产品',
    confirmedAssets: 1,
  });
});

test('failed and partial runs do not advance the incremental watermark', async () => {
  const row = await record();
  await runAgentTask(
    testDb(),
    testAgentDb(),
    new FakeLlm(() => 'not json'),
    capabilityMiningDef(f.owner.userId, null),
    { ...context, params: { userId: f.owner.userId, since: null } },
  );
  await mine([candidate([row.id, randomUUID()])]);
  const job = jobDefinitions.find((j) => j.name === 'ai_mining');
  if (!job) throw new Error('缺少任务');
  await job.run(testDb(), new Date('2026-11-01T09:00:00+08:00'));
  expect(
    (await testDb().select().from(agentJobs)).every(
      (j) => j.params.since === null,
    ),
  ).toBe(true);
});

test('a skipped run is not displayed as generated and pause preserves existing progress', async () => {
  await f.api(f.admin).inventory.start();
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'false');
  await drain(new FakeLlm(() => '{"candidates":[]}'));
  const skipped = await f.api(f.manager).inventory.progress();
  expect(skipped.jobs.skipped).toBe(12);
  expect(skipped.state).toBe('none');
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  await f.api(f.admin).inventory.start();
  await record();
  await queueCaps(['盘点候选']);
  expect((await f.api(f.manager).inventory.progress()).state).toBe('ready');
  await testDb()
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_enabled'));
  const progress = await f.api(f.manager).inventory.progress();
  expect(progress.state).toBe('paused');
  expect(
    progress.members.find((m) => m.userId === f.owner.userId)?.candidates,
  ).toBe(1);
});

test('inventory counts an unfinished run as running even when its job is marked terminal', async () => {
  const { queued } = await f.api(f.admin).inventory.start();
  const progress = () => f.api(f.manager).inventory.progress();
  const [job] = await testDb()
    .select()
    .from(agentJobs)
    .where(eq(agentJobs.kind, 'ai_capability_mining'))
    .limit(1);
  if (!job) throw new Error('缺少盘点任务');
  const runId = randomUUID();
  await ownerDb().insert(agentRuns).values({
    id: runId,
    feature: job.feature,
    taskName: job.kind,
    promptVersion: 'test-only',
    params: job.params,
    status: 'failed',
    reason: 'interrupted',
  });
  for (const status of ['done', 'failed'] as const) {
    await ownerDb()
      .update(agentJobs)
      .set({ runId, status })
      .where(eq(agentJobs.id, job.id));
    expect(await progress()).toMatchObject({
      state: 'pending',
      jobs: { queued: queued - 1, running: 1, failed: 0 },
    });
  }

  await ownerDb()
    .update(agentRuns)
    .set({ finishedAt: new Date() })
    .where(eq(agentRuns.id, runId));
  expect(await progress()).toMatchObject({
    state: 'failed',
    jobs: { running: 0, failed: 1 },
  });
});

test('progress isolates the latest manual batch and keeps its early failure visible after later successes', async () => {
  const admin = f.api(f.admin);
  const progress = () => f.api(f.manager).inventory.progress();
  const job = jobDefinitions.find((j) => j.name === 'ai_mining');
  if (!job) throw new Error('缺少周任务');
  await record();
  await job.run(testDb(), new Date('2026-11-01T09:00:00+08:00'));
  await queueCaps(['周挖掘候选']);
  const first = await admin.inventory.start();
  const queued = await progress();
  expect(queued.jobs).toMatchObject({
    queued: first.queued,
    running: 0,
    failed: 0,
    succeeded: 0,
  });
  expect(queued.state).not.toBe('ready');
  expect(
    queued.members.find((m) => m.userId === f.owner.userId)?.candidates,
  ).toBe(0);
  const llm = new FakeLlm(() => '{"candidates":[]}');
  const complete = llm.complete.bind(llm);
  let firstCall = true;
  let running: unknown;
  vi.spyOn(llm, 'complete').mockImplementation(async (...args) => {
    if (firstCall) {
      firstCall = false;
      running = (await progress()).jobs;
      return { ...(await complete(...args)), text: '错误输出' };
    }
    return complete(...args);
  });
  await drain(llm);
  expect(running).toMatchObject({
    queued: 11,
    running: 1,
    succeeded: 0,
    failed: 0,
  });
  expect(await progress()).toMatchObject({
    state: 'failed',
    jobs: { queued: 0, running: 0, succeeded: 11, failed: 1 },
  });
  await admin.inventory.start();
  const next = await progress();
  expect(next.startedAt).not.toBe(queued.startedAt);
  expect(next.jobs).toMatchObject({
    queued: 12,
    running: 0,
    succeeded: 0,
    failed: 0,
  });
});
