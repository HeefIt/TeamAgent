import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { processAgentQueue } from '../../src/core/agent/queue.js';
import { agentJobs, agentRuns } from '../../src/core/agent/schema.js';
import { todayInShanghai } from '../../src/core/calendar.js';
import { appSettings } from '../../src/core/schema.js';
import { assets } from '../../src/modules/assets/schema.js';
import {
  capabilities,
  capabilityEvidence,
} from '../../src/modules/capabilities/schema.js';
import { intakeDrafts } from '../../src/modules/intake/schema.js';
import {
  type IntakeInput,
  intakeSources,
} from '../../src/modules/intake/sources.js';
import { users } from '../../src/modules/org/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { scopeMembers, scopes } from '../../src/modules/scopes/schema.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm, fixtureResponse } from '../helpers/fakeLlm.js';
import { fixture } from '../records/fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let business: Awaited<ReturnType<typeof makeUser>>;
let assetId: string;
let capabilityId: string;
const fields = () => ({
  title: '虚构样机',
  requirementsText: '完成接口验收',
  customerText: '需要中文手册',
  deadline: todayInShanghai(),
});
const forbidden = (p: Promise<unknown>) =>
  expect(p).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
const candidate = (userId: string, evidenceIds: string[]) => ({
  userId,
  breakdownIndex: 0,
  reason: '有虚构联调经验',
  evidenceIds,
});
const output = () => ({
  breakdown: [
    { title: '接口联调', notes: '参照原型', referenceIds: [f.task.id] },
  ],
  candidates: [candidate(f.owner.userId, [capabilityId])],
  conflicts: [{ userId: f.owner.userId, text: `${f.scope.name}需要联调` }],
  reusableAssets: [{ assetId, how: 'direct', note: '可复用' }],
  conclusion: 'conditional',
  risks: [{ text: '交期较紧', citations: [f.task.id] }],
  gaps: [{ text: '待确认测试场地', citations: [] as string[] }],
  adjustments: [
    { text: '建议先完成样机联调', affectedUserIds: [f.owner.userId] },
  ],
});
const savedOutput = () => ({
  ...output(),
  candidates: [candidate(f.owner.userId, [capabilityId])],
});

beforeEach(async () => {
  await ownerDb().execute(sql`truncate users, agent_runs cascade`);
  f = await fixture(testDb());
  business = await makeUser(testDb(), {
    roles: ['business'],
    mustChangePassword: false,
  });
  await testDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(eq(appSettings.key, 'ai_enabled'));
  // 本套件的 FakeLlm 和队列计数只验证承接评估；虚构日报仅作为评估依据。
  await testDb()
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_feature_record_assist'));
  vi.stubEnv('AI_EXTERNAL_ENABLED', 'true');
  assetId = randomUUID();
  capabilityId = randomUUID();
  await testDb().insert(assets).values({
    id: assetId,
    name: '虚构测试台',
    category: '设备',
    purpose: '测试',
    scenarios: '联调',
    ownerId: f.owner.userId,
    status: 'reusable',
  });
  await testDb().insert(capabilities).values({
    id: capabilityId,
    userId: f.owner.userId,
    name: '虚构联调',
    scopeText: '接口',
    experienceText: '联调',
    independentScope: '接口',
    limitsText: '样机',
    status: 'independent',
    lastVerifiedAt: new Date(),
    confirmedAt: new Date(),
    confirmedBy: f.manager.userId,
  });
});
afterEach(() => vi.unstubAllEnvs());

test('historical hour references reach the model only with permission to the underlying records', async () => {
  await testDb()
    .update(scopes)
    .set({ isExternal: true })
    .where(eq(scopes.id, f.unrelated.id));
  const task = await makeWorkItem(testDb(), {
    scopeId: f.unrelated.id,
    ownerId: f.owner.userId,
  });
  const [record] = await testDb()
    .insert(workRecords)
    .values({
      workItemId: task.id,
      ownerId: f.owner.userId,
      createdBy: f.owner.userId,
      updatedBy: f.owner.userId,
      doneText: '虚构记录',
      workDate: todayInShanghai(),
      hours: 3.5,
    })
    .returning();
  if (!record) throw new Error('缺少测试记录');
  const manager = await generate();
  const managerData = JSON.parse(
    manager.llm.calls[0]?.[1]?.content.split('\n')[1] ?? '',
  );
  expect(managerData.history).toContainEqual(
    expect.objectContaining({
      historicalHours: 3.5,
      hourRecordIds: [expect.stringMatching(/^r\d+$/)],
    }),
  );
  expect(manager.llm.calls[0]?.[1]?.content).not.toContain(record.id);
  const viewer = await generate(output(), business);
  expect(viewer.llm.calls[0]?.[1]?.content).toContain(task.title);
  expect(viewer.llm.calls[0]?.[1]?.content).not.toContain(record.id);
  expect(viewer.llm.calls[0]?.[1]?.content).not.toContain('3.5');
});

test('a saved draft reflects an asset restriction introduced before viewing', async () => {
  const { id } = await generate();
  await testDb()
    .update(assets)
    .set({ status: 'restricted', restrictionsText: '仅限演示' })
    .where(eq(assets.id, assetId));
  const view = await f.api(f.manager).intake.get({ id });
  expect(readableDraft(view).content.reusableAssets[0]).toMatchObject({
    how: 'cannot',
    restrictions: '仅限演示',
    note: '可复用',
  });
});

function readableDraft(
  view: Awaited<ReturnType<ReturnType<typeof f.api>['intake']['get']>>,
) {
  if (!view.draft || view.draft.restricted) throw new Error('应当返回完整草稿');
  return view.draft;
}

async function generate(
  content: ReturnType<typeof output> | FakeLlm = output(),
  actor = f.manager,
  assessment: { deadline: string | null; requirementsText: string } = fields(),
) {
  const api = f.api(actor).intake;
  const { id } = await api.create({ ...fields(), ...assessment });
  const { jobId } = await api.requestDraft({ id });
  const sourceIds = [...(await intakeSources(testDb(), actor)).sourceIds];
  const llm =
    content instanceof FakeLlm
      ? content
      : new FakeLlm(() => fixtureResponse(content, sourceIds));
  expect(
    await processAgentQueue(
      testDb(),
      testAgentDb(),
      llm,
      new Date(Date.now() + 1000),
    ),
  ).toBe(1);
  const view = await api.get({ id });
  if (!view.draft || view.draft.restricted)
    throw new Error(
      `缺少草稿 ${JSON.stringify(await f.api(actor).agent.jobStatus({ jobId }))}`,
    );
  return { id, llm, draft: view.draft };
}

test('only team managers, business and admins create, list and view assessments', async () => {
  for (const actor of [business, f.manager, f.admin]) {
    const api = f.api(actor).intake;
    const { id } = await api.create(fields());
    expect((await api.list({})).items.map((a) => a.id)).toContain(id);
    expect((await api.get({ id })).assessment.title).toBe('虚构样机');
    for (const denied of [f.leader, f.member]) {
      const other = f.api(denied).intake;
      await forbidden(other.create(fields()));
      await forbidden(other.list({}));
      await forbidden(other.get({ id }));
      await forbidden(other.requestDraft({ id }));
    }
    await forbidden(api.get({ id: randomUUID() }));
  }
});

test('intake joins narrative arrays in the saved draft', async () => {
  const raw = output();
  const llm = new FakeLlm(() =>
    JSON.stringify({
      ...raw,
      conflicts: [],
      candidates: [],
      reusableAssets: [],
      adjustments: [],
      breakdown: [
        { title: ['原型'], notes: ['验证', '记录'], referenceIds: [] },
      ],
      risks: [{ text: ['样机', '交期'], citations: [] }],
    }),
  );
  const { draft } = await generate(llm);
  expect(draft.content.breakdown[0]).toMatchObject({
    title: '原型',
    notes: '验证；记录',
  });
  expect(draft.content.risks[0]?.text).toBe('样机；交期');
});
test('AT-05: a draft lists breakdown, candidates with reasons, conflicts, reusable assets, conclusion and gaps', async () => {
  const { id, draft, llm } = await generate();
  expect(draft.content).toMatchObject(savedOutput());
  expect(llm.calls).toHaveLength(1);
  await f.api(f.manager).intake.requestDraft({ id });
  await processAgentQueue(
    testDb(),
    testAgentDb(),
    new FakeLlm(() => JSON.stringify({ ...output(), conclusion: 'accept' })),
    new Date(Date.now() + 1000),
  );
  expect((await f.api(f.manager).intake.get({ id })).draft?.version).toBe(2);
  expect(
    readableDraft(await f.api(f.manager).intake.get({ id, version: 1 })).content
      .conclusion,
  ).toBe('conditional');
});
test('a business viewer sees occupied periods instead of project names they cannot read', async () => {
  const { draft, llm } = await generate(output(), business);
  expect(llm.calls[0]?.[1]?.content).not.toContain(f.scope.name);
  expect(draft.content.conflicts[0]?.text).toContain('某段时间被占用');
  expect(draft.content.breakdown[0]?.title).toBe('接口联调');
});
test('an inaccessible source suppresses every derived field in the complete response', async () => {
  const raw = output();
  raw.adjustments = raw.adjustments.map((a) => ({ ...a, text: f.scope.name }));
  raw.breakdown = raw.breakdown.map((b) => ({ ...b, notes: f.task.title }));
  const { id } = await generate(raw);
  const view = await f.api(business).intake.get({ id, version: 1 });
  expect(view.draft).toMatchObject({ version: 1, restricted: true });
  const response = JSON.stringify(view);
  for (const key of [
    'conclusion',
    'breakdown',
    'candidates',
    'conflicts',
    'adjustments',
    'affectedUserIds',
    'reusableAssets',
    'how',
    'note',
    'risks',
    'gaps',
    'corrections',
    'breakdownIndex',
    'reason',
    'evidenceIds',
  ])
    expect(response).not.toContain(`"${key}":`);
  for (const value of [
    f.owner.userId,
    capabilityId,
    f.scope.name,
    f.task.id,
    f.task.title,
    'conditional',
    '建议先完成样机联调',
    '待确认测试场地',
  ])
    expect(response).not.toContain(value);
  expect(response).toContain('无权查看');
  expect(response).toContain('生成');
});
test('an unrelated member leaving does not hide an old draft from the administrator', async () => {
  const { id } = await generate();
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.outsider.userId));
  const view = await f.api(f.admin).intake.get({ id, version: 1 });
  expect(readableDraft(view).content).toMatchObject(savedOutput());
});
test('historical reading uses current source permissions independently of the external switch and hours', async () => {
  const [record] = await testDb()
    .insert(workRecords)
    .values({
      workItemId: f.task.id,
      ownerId: f.owner.userId,
      createdBy: f.owner.userId,
      updatedBy: f.owner.userId,
      doneText: '虚构联调',
      workDate: todayInShanghai(),
      hours: 3,
    })
    .returning();
  if (!record) throw new Error('缺少测试记录');
  const { id } = await generate();
  await testDb()
    .update(workRecords)
    .set({ hours: null })
    .where(eq(workRecords.id, record.id));
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.scope.id));
  expect(
    readableDraft(await f.api(f.admin).intake.get({ id })).content,
  ).toMatchObject(savedOutput());
});
test('candidate evidence is independent of an AI claim of independent delivery', async () => {
  const raw = output();
  raw.candidates = [
    { ...candidate(f.owner.userId, []), reason: '曾独立交付' },
    { ...candidate(f.member.userId, [capabilityId]), reason: '曾独立交付' },
  ];
  const { draft } = await generate(raw);
  expect(draft.content.candidates).toHaveLength(2);
  for (const c of draft.content.candidates)
    expect(c).toMatchObject({ evidenceIds: [], confirmedEvidence: [] });
});
test('practicing evidence uses the cited member’s live status even if the AI claims independent delivery', async () => {
  const raw = output();
  raw.candidates = [
    { ...candidate(f.owner.userId, [capabilityId]), reason: '曾独立交付' },
  ];
  const { id } = await generate(raw);
  await testDb()
    .update(capabilities)
    .set({ status: 'practicing' })
    .where(eq(capabilities.id, capabilityId));
  const view = await f.api(f.manager).intake.get({ id });
  expect(readableDraft(view).content?.candidates[0]).toMatchObject({
    reason: '曾独立交付',
    confirmedEvidence: [{ name: '虚构联调', status: 'practicing' }],
  });
  await testDb()
    .insert(scopeMembers)
    .values({ scopeId: f.scope.id, userId: business.userId });
  const publicSummary = readableDraft(await f.api(business).intake.get({ id }));
  expect(publicSummary.content.candidates[0]).toMatchObject({
    evidenceIds: [],
    confirmedEvidence: [{ name: '虚构联调', status: 'practicing' }],
  });
  expect(JSON.stringify(publicSummary)).not.toContain(capabilityId);
});
test('clearing an official restriction updates the facts and preserves the AI note from generation', async () => {
  await testDb()
    .update(assets)
    .set({ restrictionsText: '仅限内测；禁止外发' })
    .where(eq(assets.id, assetId));
  const raw = output();
  const note = '完成校准后归档。禁止外发';
  raw.reusableAssets = [{ assetId, how: 'direct', note }];
  const { draft, id } = await generate(raw);
  expect(draft.content.reusableAssets[0]).toMatchObject({
    status: 'reusable',
    restrictions: '仅限内测；禁止外发',
    how: 'direct',
  });
  expect(draft.content.reusableAssets[0]?.note).toBe(note);
  await testDb()
    .update(assets)
    .set({ restrictionsText: '仅限内部演示' })
    .where(eq(assets.id, assetId));
  expect(
    readableDraft(await f.api(f.manager).intake.get({ id })).content
      ?.reusableAssets[0],
  ).toMatchObject({ status: 'reusable', restrictions: '仅限内部演示' });
  await testDb()
    .update(assets)
    .set({ restrictionsText: null })
    .where(eq(assets.id, assetId));
  const cleared = await f.api(f.manager).intake.get({ id });
  expect(readableDraft(cleared).content.reusableAssets[0]).toMatchObject({
    restrictions: null,
    note,
  });
});
test('a 20000-character restriction does not enter the bounded model note or prevent saving', async () => {
  const restriction = '内'.repeat(20_000);
  await testDb()
    .update(assets)
    .set({ restrictionsText: restriction, status: 'restricted' })
    .where(eq(assets.id, assetId));
  const sourceIds = [...(await intakeSources(testDb(), f.manager)).sourceIds];
  const llm = new FakeLlm((messages) => {
    const raw = output();
    raw.reusableAssets = [
      {
        assetId,
        how: 'direct',
        note: messages[0]?.content.includes('note 原样引用正式限制')
          ? restriction
          : '作为测试台使用',
      },
    ];
    return fixtureResponse(raw, sourceIds);
  });
  const { id, draft } = await generate(llm);
  expect(draft.content.reusableAssets[0]).toMatchObject({
    how: 'cannot',
    note: '作为测试台使用',
    restrictions: restriction,
  });
  expect(draft.corrections.length).toBeGreaterThan(0);
  const [stored] = await testDb()
    .select()
    .from(intakeDrafts)
    .where(eq(intakeDrafts.assessmentId, id));
  expect(JSON.stringify(stored)).not.toContain(restriction);
});
test('a read-only mode instruction is stored and returned verbatim even when how is corrected', async () => {
  const note = '以只读模式打开母版，再另存副本。';
  await testDb()
    .update(assets)
    .set({ restrictionsText: '只读', status: 'restricted' })
    .where(eq(assets.id, assetId));
  const raw = output();
  raw.reusableAssets = [{ assetId, how: 'direct', note }];
  const { id, draft } = await generate(raw);
  expect(draft.content.reusableAssets[0]).toMatchObject({
    note,
    how: 'cannot',
    restrictions: '只读',
  });
  expect(draft.corrections).toContain(
    '虚构测试台的复用方式已按资产库当前状态纠正。',
  );
  const [stored] = await testDb()
    .select()
    .from(intakeDrafts)
    .where(eq(intakeDrafts.assessmentId, id));
  expect(stored?.content.reusableAssets[0]?.note).toBe(note);
});
function echoCapability(withUnknown = false) {
  return new FakeLlm((messages) => {
    const data = JSON.parse(
      messages[1]?.content.split('\n').slice(1).join('\n') ?? '{}',
    ) as {
      people: {
        id: string;
        capabilities: {
          id?: string;
          name: string;
          description?: string;
          status?: string;
        }[];
      }[];
    };
    const person = data.people.find((p) =>
      p.capabilities.some((c) => c.name === '虚构联调'),
    );
    const cap = person?.capabilities.find((c) => c.name === '虚构联调');
    const ref = cap?.id ?? 'cap-missing';
    const raw = output();
    raw.breakdown = [{ title: '接口联调', notes: '', referenceIds: [] }];
    raw.conflicts = [];
    raw.reusableAssets = [];
    raw.risks = [];
    raw.adjustments = [];
    raw.candidates = [
      {
        ...candidate(
          person?.id ?? 'unknown',
          withUnknown ? [ref, 'cap-999', capabilityId] : [ref],
        ),
        reason: `建议依据 ${ref}`,
      },
    ];
    return JSON.stringify(raw);
  });
}
test('business initiator can cite another member’s confirmed search summary via a run-local alias', async () => {
  const hit = (await f.api(business).capability.search({ q: '虚构联调' }))[0];
  if (!hit) throw new Error('缺少反查结果');
  const { draft, llm, id } = await generate(echoCapability(), business);
  const input = llm.calls[0]?.[1]?.content ?? '';
  expect(input).toContain(JSON.stringify(hit.description));
  expect(input).not.toContain(capabilityId);
  expect(draft.content.candidates[0]).toMatchObject({
    reason: expect.stringMatching(/^建议依据 r\d+$/),
    evidenceIds: [],
    confirmedEvidence: [{ name: '虚构联调', status: 'independent' }],
  });
  const [stored] = await testDb()
    .select()
    .from(intakeDrafts)
    .where(eq(intakeDrafts.assessmentId, id));
  expect(stored?.content.candidates[0]?.evidenceIds).toEqual([capabilityId]);
});
test('a manager model echoing a capability citation cannot expose its UUID in business-visible prose', async () => {
  const { id, llm } = await generate(echoCapability());
  await testDb()
    .insert(scopeMembers)
    .values({ scopeId: f.scope.id, userId: business.userId });
  const view = await f.api(business).intake.get({ id });
  expect(readableDraft(view).content.candidates[0]?.reason).toMatch(
    /^建议依据 r\d+$/,
  );
  expect(JSON.stringify(llm.calls)).not.toContain(capabilityId);
  expect(JSON.stringify(view)).not.toContain(capabilityId);
});
test('unknown aliases and even a guessed real capability UUID are dropped as foreign citations', async () => {
  const { draft } = await generate(echoCapability(true));
  expect(draft.content.candidates[0]?.evidenceIds).toEqual([capabilityId]);
  const [run] = await testDb().select().from(agentRuns);
  expect(run?.droppedCitations).toEqual([capabilityId]);
  expect(JSON.stringify(run)).not.toContain('cap-999');
  expect(run?.sourceIds).toContain(capabilityId);
  expect(run?.sourceIds).not.toContain('cap-1');
});
test('a misplaced capability alias is removed from breakdown references without losing the draft', async () => {
  const foreign = randomUUID();
  const raw = output();
  raw.breakdown = [
    {
      title: '接口联调',
      notes: '参照原型',
      referenceIds: [f.task.id, capabilityId, foreign, f.task.title],
    },
  ];
  const { id, draft } = await generate(raw);
  expect(draft.content.breakdown).toEqual([
    { ...raw.breakdown[0], referenceIds: [f.task.id] },
  ]);
  expect(draft.content.candidates[0]?.evidenceIds).toEqual([capabilityId]);
  expect(draft.corrections).toContain('已移除非工作项的拆分参考。');
  const [saved] = await testDb()
    .select()
    .from(intakeDrafts)
    .where(eq(intakeDrafts.assessmentId, id));
  expect(saved?.content.breakdown[0]?.referenceIds).toEqual([f.task.id]);
  const [run] = await testDb().select().from(agentRuns);
  expect(run?.droppedCitations).toContain(foreign);
  expect(JSON.stringify(run)).not.toContain(f.task.title);
});
test('unissued aliases are counted without storing their text', async () => {
  const raw = output();
  const invalid = ['cap-ProjectOrchid', 'cap-999'];
  raw.breakdown = [
    {
      title: '接口联调',
      notes: '参照原型',
      referenceIds: [f.task.id, ...invalid],
    },
  ];
  raw.candidates = [candidate(f.owner.userId, [capabilityId, ...invalid])];
  raw.risks = [{ text: '交期较紧', citations: [f.task.id, ...invalid] }];
  raw.gaps = [{ text: '待核实', citations: [capabilityId, ...invalid] }];
  const { id, draft } = await generate(raw);
  expect(draft.content.breakdown[0]?.referenceIds).toEqual([f.task.id]);
  expect(draft.content.candidates[0]?.evidenceIds).toEqual([capabilityId]);
  expect(draft.content.risks[0]?.citations).toEqual([f.task.id]);
  expect(draft.content.gaps[0]?.citations).toEqual([capabilityId]);
  expect(draft.corrections).toContain('已移除不属于本次输入的引用或候选。');
  const [saved] = await testDb()
    .select()
    .from(intakeDrafts)
    .where(eq(intakeDrafts.assessmentId, id));
  const [run] = await testDb().select().from(agentRuns);
  expect(run).toMatchObject({
    status: 'partial',
    droppedCitations: [],
    reason: 'dropped_citations (non_uuid=2)',
  });
  for (const value of invalid) {
    expect(JSON.stringify(saved)).not.toContain(value);
    expect(JSON.stringify(run)).not.toContain(value);
  }
});
test('public asset facts survive private provenance while externally excluded assets stay out of model input', async () => {
  function modelAssetNames(llm: FakeLlm) {
    const input: IntakeInput = JSON.parse(
      llm.calls[0]?.[1]?.content.split('\n')[1] ?? '',
    );
    return input.assets.map((asset) => asset.name);
  }
  await testDb()
    .update(assets)
    .set({ sourceScopeId: f.scope.id, sourceWorkItemId: f.task.id })
    .where(eq(assets.id, assetId));
  const privateSource = await generate(output(), business);
  expect(modelAssetNames(privateSource.llm)).toContain('虚构测试台');
  expect(privateSource.llm.calls[0]?.[1]?.content).not.toContain(assetId);
  expect(JSON.stringify(privateSource.draft)).not.toContain(f.scope.id);
  expect(JSON.stringify(privateSource.draft)).not.toContain(f.task.id);
  expect(privateSource.draft.content.reusableAssets[0]).toMatchObject({
    assetId,
    name: '虚构测试台',
    status: 'reusable',
    sourceScope: null,
  });
  const managerView = await f
    .api(f.manager)
    .intake.get({ id: privateSource.id });
  expect(
    readableDraft(managerView).content?.reusableAssets[0]?.sourceScope,
  ).toEqual({
    id: f.scope.id,
    name: f.scope.name,
  });
  // 版本本身仍允许外发，但该工作项同时归属于关闭外发的引用项目。
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.refProject.id));
  const blocked = await generate(output(), business);
  for (const value of [assetId, '虚构测试台', f.refProject.id])
    expect(blocked.llm.calls[0]?.[1]?.content).not.toContain(value);
  expect(blocked.draft.content.reusableAssets).toEqual([]);
  expect(blocked.draft.excludedAssets).toEqual([
    expect.objectContaining({
      id: assetId,
      name: '虚构测试台',
      status: 'reusable',
      sourceScope: null,
    }),
  ]);
  // 独立来源项目的外发开关同样生效，不依赖来源工作项。
  await testDb()
    .update(assets)
    .set({ sourceScopeId: f.refProject.id, sourceWorkItemId: null })
    .where(eq(assets.id, assetId));
  const direct = await generate(output(), business);
  expect(modelAssetNames(direct.llm)).not.toContain('虚构测试台');
  expect(direct.draft.excludedAssets.map((a) => a.id)).toContain(assetId);
});
test('each known missing input is merged with model gaps without duplicates', async () => {
  const raw = {
    ...output(),
    breakdown: [],
    gaps: [
      { text: '待确认场地', citations: [] },
      { text: '缺少任务拆分', citations: [] },
    ],
  };
  const { draft } = await generate(raw, f.manager, {
    deadline: null,
    requirementsText: '',
  });
  expect(draft.content.conclusion).toBe('insufficient');
  expect(draft.content.gaps.map((g) => g.text).sort()).toEqual(
    ['待确认场地', '缺少任务拆分', '缺少交付截止日期', '缺少需求正文'].sort(),
  );
});
test('an asset supported by a record or work item in an excluded project stays catalog-only', async () => {
  const record = await f.create();
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false })
    .where(eq(scopes.id, f.refProject.id));
  for (const evidenceId of [record.id, f.task.id]) {
    await testDb()
      .update(assets)
      .set({ evidenceIds: [evidenceId] })
      .where(eq(assets.id, assetId));
    const { draft, llm } = await generate(output(), business);
    for (const secret of [assetId, '虚构测试台', evidenceId])
      expect(llm.calls[0]?.[1]?.content).not.toContain(secret);
    expect(draft.excludedAssets.map((a) => a.id)).toContain(assetId);
  }
});
test.each(['work_item', 'work_record'] as const)(
  'closing a project withdraws its confirmed %s capability from intake',
  async (sourceKind) => {
    const db = testDb();
    const name = '虚构能力专名';
    const description = '虚构保密接口经验';
    await db
      .update(capabilities)
      .set({ name, experienceText: description })
      .where(eq(capabilities.id, capabilityId));
    const sourceId =
      sourceKind === 'work_record' ? (await f.create()).id : f.task.id;
    await db
      .insert(capabilityEvidence)
      .values({ capabilityId, sourceKind, sourceId });
    const before = await generate();
    expect(before.llm.calls[0]?.[1]?.content).toContain(description);
    await db
      .update(scopes)
      .set({ externalAiAllowed: false })
      .where(eq(scopes.id, f.refProject.id));
    for (const actor of [f.manager, business]) {
      const { llm, draft } = await generate(output(), actor);
      const prompt = JSON.stringify(llm.calls[0]);
      expect(prompt).not.toContain(name);
      expect(prompt).not.toContain(description);
      expect(draft.excludedScopeCount).toBe(1);
      if (actor === f.manager)
        expect(draft.excludedCapabilities).toEqual([name]);
      else {
        expect(draft.excludedCapabilities).toEqual([null]);
        expect(JSON.stringify(draft)).not.toContain(f.refProject.name);
      }
    }
  },
);

test('the model input never exceeds what the initiator can read', async () => {
  const item = await makeWorkItem(testDb(), {
    scopeId: f.unrelated.id,
    ownerId: f.owner.userId,
  });
  await testDb()
    .update(scopes)
    .set({ externalAiAllowed: false, isExternal: true })
    .where(eq(scopes.id, f.unrelated.id));
  const { llm } = await generate(output(), business);
  const input = llm.calls[0]?.[1]?.content;
  for (const secret of [
    item.id,
    item.title,
    f.unrelated.id,
    f.task.id,
    f.task.title,
    f.scope.id,
    f.scope.name,
    capabilityId,
  ])
    expect(input).not.toContain(secret);
  expect(input).toContain('occupied');
  expect(input).toContain('虚构联调');
});
test('an asset the model calls direct but is restricted or deprecated is corrected and the correction recorded', async () => {
  for (const status of [
    'restricted',
    'deprecated',
    'pending_verification',
  ] as const) {
    await testDb()
      .update(assets)
      .set({ status, restrictionsText: '虚构限制' })
      .where(eq(assets.id, assetId));
    const { draft } = await generate();
    expect(draft.content.reusableAssets[0]?.how).toBe(
      status === 'pending_verification' ? 'pending' : 'cannot',
    );
    expect(draft.corrections.length).toBeGreaterThan(0);
  }
});
test('a candidate citing an unconfirmed capability loses that evidence', async () => {
  const unconfirmed = randomUUID();
  const raw = output();
  raw.candidates = [
    candidate(f.owner.userId, [capabilityId, unconfirmed, assetId]),
  ];
  const { draft } = await generate(raw);
  expect(draft.content.candidates[0]?.evidenceIds).toEqual([capabilityId]);
  expect(draft.corrections.length).toBeGreaterThan(0);
  expect(
    (await testDb().select().from(agentRuns))[0]?.droppedCitations,
  ).toContain(unconfirmed);
});
test('departed members never appear as candidates', async () => {
  const raw = output();
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.member.userId));
  raw.candidates.push(candidate(f.member.userId, []));
  const { draft, id } = await generate(raw);
  expect(draft.content.candidates.map((c) => c.userId)).toEqual([
    f.owner.userId,
  ]);
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.owner.userId));
  expect(
    readableDraft(await f.api(f.manager).intake.get({ id })).content.candidates,
  ).toEqual([]);
});
test('candidates are returned sorted by name, without scores', async () => {
  await testDb()
    .update(users)
    .set({ displayName: '白工' })
    .where(eq(users.id, f.member.userId));
  await testDb()
    .update(users)
    .set({ displayName: '张工' })
    .where(eq(users.id, f.owner.userId));
  const raw = output();
  raw.candidates.push(
    Object.assign(candidate(f.member.userId, []), { score: 99, rank: 1 }),
  );
  const { draft } = await generate(raw);
  expect(draft.content.candidates.map((c) => c.userId)).toEqual([
    f.member.userId,
    f.owner.userId,
  ]);
  expect(JSON.stringify(draft.content)).not.toMatch(/"score"|"rank"/);
});
test('only team managers and admins record the decision; the agent role cannot', async () => {
  const { id } = await f.api(business).intake.create(fields());
  const cmd = {
    id,
    expectedVersion: 1,
    decision: 'conditional' as const,
    note: '补充样机',
  };
  for (const denied of [business, f.leader, f.member])
    await forbidden(f.api(denied).intake.recordDecision(cmd));
  await f.api(f.manager).intake.recordDecision(cmd);
  await expect(f.api(f.admin).intake.recordDecision(cmd)).rejects.toMatchObject(
    { cause: { code: 'STALE_VERSION' } },
  );
  await f
    .api(f.admin)
    .intake.recordDecision({ ...cmd, expectedVersion: 2, decision: 'accept' });
  expect((await f.api(business).intake.get({ id })).assessment).toMatchObject({
    version: 3,
    decision: 'accept',
    decidedBy: f.admin.userId,
  });
  await expect(
    testAgentDb().execute(
      sql`update intake_assessments set decision='decline' where id=${id}`,
    ),
  ).rejects.toThrow(/permission denied/i);
});
test('accepting an adjustment only records it; no work item changes', async () => {
  await generate();
  const [s] = await testDb().select().from(agentSuggestions);
  if (!s) throw new Error('缺少调整建议');
  expect(s.kind).toBe('intake_adjustment');
  const cmd = {
    id: s.id,
    expectedVersion: 1,
    reason: '已讨论',
    action: 'accept' as const,
  };
  await forbidden(f.api(business).suggestion.decide(cmd));
  const before = await testDb().select().from(workItems);
  expect(await f.api(f.manager).suggestion.decide(cmd)).toMatchObject({
    status: 'accepted',
  });
  expect(await testDb().select().from(workItems)).toEqual(before);
});
test('an unresolved draft source also closes the adjustment detail, inbox and decision', async () => {
  const { id } = await generate();
  const [suggestion] = await testDb()
    .select()
    .from(agentSuggestions)
    .where(eq(agentSuggestions.subjectId, id));
  if (!suggestion?.runId) throw new Error('缺少草稿建议');
  await ownerDb()
    .update(agentRuns)
    .set({ sourceIds: [randomUUID()] })
    .where(eq(agentRuns.id, suggestion.runId));
  for (const viewer of [f.manager, f.admin]) {
    const api = f.api(viewer);
    expect((await api.intake.get({ id })).draft).toMatchObject({
      restricted: true,
    });
    expect((await api.suggestion.listForMe({})).items).toEqual([]);
    await forbidden(api.suggestion.get({ id: suggestion.id }));
    await forbidden(
      api.suggestion.decide({
        id: suggestion.id,
        expectedVersion: 1,
        action: 'accept',
        reason: '确认',
      }),
    );
  }
  await ownerDb()
    .update(agentSuggestions)
    .set({ subjectType: 'user', subjectId: business.userId, runId: null })
    .where(eq(agentSuggestions.id, suggestion.id));
  for (const viewer of [f.admin, business]) {
    const api = f.api(viewer);
    await forbidden(api.suggestion.get({ id: suggestion.id }));
    expect((await api.suggestion.listForMe({})).items).toEqual([]);
  }
});
test('insufficient data yields conclusion insufficient with gaps listed', async () => {
  const raw = {
    ...output(),
    breakdown: [],
    candidates: [],
    reusableAssets: [],
    gaps: [],
    conclusion: 'accept',
  };
  const { draft } = await generate(raw);
  expect(draft.content.conclusion).toBe('insufficient');
  expect(draft.content.gaps.length).toBeGreaterThan(0);
});
test('the intake panel stays pending while its linked run has not finished', async () => {
  const { intake } = f.api(f.manager);
  const { id } = await intake.create(fields());
  const { jobId } = await intake.requestDraft({ id });
  const runId = randomUUID();
  await ownerDb()
    .insert(agentRuns)
    .values({
      id: runId,
      feature: 'intake',
      taskName: 'ai_intake_draft',
      promptVersion: 'test-only',
      params: { assessmentId: id },
      status: 'failed',
      reason: 'interrupted',
    });
  await ownerDb()
    .update(agentJobs)
    .set({ runId, status: 'failed' })
    .where(eq(agentJobs.id, jobId));

  expect((await intake.get({ id })).state).toBe('pending');

  await ownerDb()
    .update(agentRuns)
    .set({ finishedAt: new Date() })
    .where(eq(agentRuns.id, runId));
  expect((await intake.get({ id })).state).toBe('failed');
});

test('loss of an uncited input during generation discards the entire draft and adjustments', async () => {
  const { intake } = f.api(f.manager);
  const { id } = await intake.create(fields());
  await intake.requestDraft({ id });
  const llm = new FakeLlm(() =>
    JSON.stringify({ ...output(), breakdown: [], risks: [] }),
  );
  const complete = llm.complete.bind(llm);
  vi.spyOn(llm, 'complete').mockImplementation(async (...args) => {
    const result = await complete(...args);
    await testDb()
      .update(scopes)
      .set({ externalAiAllowed: false })
      .where(eq(scopes.id, f.refProject.id));
    return result;
  });
  await processAgentQueue(
    testDb(),
    testAgentDb(),
    llm,
    new Date(Date.now() + 1000),
  );
  expect((await testDb().select().from(agentRuns))[0]).toMatchObject({
    status: 'failed',
    reason: '生成期间来源权限变化',
  });
  expect((await intake.get({ id })).draft).toBeNull();
  expect(await testDb().select().from(agentSuggestions)).toHaveLength(0);
});
