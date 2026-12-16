import { eq, inArray, sql } from 'drizzle-orm';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { agentRuns } from '../../src/core/agent/schema.js';
import { appSettings } from '../../src/core/schema.js';
import { assets } from '../../src/modules/assets/schema.js';
import {
  capabilities,
  capabilityEvidence,
} from '../../src/modules/capabilities/schema.js';
import { processQaSlot } from '../../src/modules/qa/lane.js';
import { QA_PROMPT_VERSION } from '../../src/modules/qa/prompt.js';
import {
  qaSkills,
  selectQuestionSkill,
} from '../../src/modules/qa/skills/registry.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';

const flags = {
  'risk-clues': 'AI_QA_RISK_CLUES_SKILL_ENABLED',
  'capability-lookup': 'AI_QA_CAPABILITY_LOOKUP_SKILL_ENABLED',
  'asset-lookup': 'AI_QA_ASSET_LOOKUP_SKILL_ENABLED',
};
const env = {
  AI_QA_PI_ENABLED: 'true',
  AI_EXTERNAL_ENABLED: 'true',
  AI_REAL_DATA_ALLOWED: 'false',
  ...Object.fromEntries(Object.values(flags).map((flag) => [flag, 'true'])),
};
const tool = (id: string, name: string, args: object) => ({
  id,
  name,
  arguments: JSON.stringify(args),
});
const knowledge = (action: string, args: object) =>
  tool(action, 'knowledge', { action, ...args });
function results(llm: FakeLlm, round = 1) {
  const request = llm.chatCalls[round];
  expect.assert(request);
  return Object.fromEntries(
    request.messages.flatMap((m) =>
      m.role === 'tool' ? [[m.toolCallId, JSON.parse(m.content)]] : [],
    ),
  );
}
const answer = (...segments: { text: string; citations: string[] }[]) => ({
  content: JSON.stringify({
    kind: segments.length ? 'answer' : 'cannot_determine',
    segments,
    unknowns: [],
  }),
});
async function run(
  questionId: string,
  skillId: string,
  script: NonNullable<ConstructorParameters<typeof FakeLlm>[1]>,
) {
  const llm = new FakeLlm(() => new Error('不应调用 complete'), script);
  expect(
    await processQaSlot(
      testDb(),
      testAgentDb(),
      llm,
      new Date(Date.now() + 1000),
      undefined,
      env,
    ),
  ).toBe(1);
  const [row] = await ownerDb()
    .select()
    .from(agentRuns)
    .where(sql`${agentRuns.params}->>'questionId' = ${questionId}`);
  expect(row).toMatchObject({
    status: 'succeeded',
    promptVersion: `${QA_PROMPT_VERSION}+${skillId}-v1`,
  });
  return { llm, sourceIds: row?.sourceIds };
}

beforeEach(async () => {
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  vi.stubEnv('AI_QA_WEEKLY_MEETING_SKILL_ENABLED', 'false');
  vi.stubEnv('AI_QA_PROJECT_PROGRESS_SKILL_ENABLED', 'false');
  await ownerDb()
    .update(appSettings)
    .set({ value: 'true' })
    .where(inArray(appSettings.key, ['ai_enabled', 'ai_feature_qa']));
});
afterEach(() => vi.unstubAllEnvs());

test('each lookup can be independently disabled and both inputs pin the same version', async () => {
  const { qa } = callerFor(
    testDb(),
    await makeUser(testDb(), { mustChangePassword: false }),
  );
  expect((await qa.skills()).items.map((s) => s.id)).toEqual(
    Object.keys(flags),
  );
  for (const [id, flag] of Object.entries(flags)) {
    const cmd = `/skill ${id} 查询`;
    expect(selectQuestionSkill(cmd, env)).toEqual(
      selectQuestionSkill('查询', env, id),
    );
    expect(() => selectQuestionSkill(`/skill ${id}`, env)).toThrow(
      '请在技能名称后填写问题',
    );
    vi.stubEnv(flag, undefined);
    expect((await qa.skills()).items.map((s) => s.id)).toEqual(
      Object.keys(flags).filter((key) => key !== id),
    );
    for (const input of [{ text: cmd }, { text: '查询', skillId: id }])
      await expect(qa.ask(input)).rejects.toMatchObject({
        cause: { code: 'VALIDATION' },
      });
    vi.stubEnv(flag, 'true');
  }
  expect(qaSkills.catalog({ AI_QA_PI_ENABLED: 'true' })).toEqual([]);
  expect(await qa.conversations()).toMatchObject({ items: [] });
});

test.each([true, false])(
  'risk clues respect project export (%s), cite reports separately and do not create risks',
  async (externalAiAllowed) => {
    const db = testDb();
    const actor = await makeUser(db, { mustChangePassword: false });
    const project = await makeProject(db, {
      rootOwnerId: actor.userId,
      externalAiAllowed,
    });
    const { qa } = callerFor(db, actor);
    const [record] = await db
      .insert(workRecords)
      .values({
        ownerId: actor.userId,
        scopeId: project.id,
        createdBy: actor.userId,
        updatedBy: actor.userId,
        workDate: '2026-12-07',
        doneText: '虚构夹具缺口',
      })
      .returning();
    const [risk] = await db
      .insert(riskItems)
      .values({ kind: 'issue', handlerId: actor.userId, title: '虚构接口变动' })
      .returning();
    expect.assert(record && risk);
    await db
      .insert(riskItemLinks)
      .values({ scopeId: project.id, riskItemId: risk.id });
    const before = await db.select().from(riskItems);
    const { questionId, conversationId } = await qa.ask({
      text: '/skill risk-clues 汇总 2026-12-06 至 2026-12-12 的阻碍',
      hintScopeId: project.id,
    });
    const { llm, sourceIds } = await run(
      questionId,
      'risk-clues',
      (messages) => {
        const out = messages.filter((m) => m.role === 'tool');
        if (!out.length)
          return {
            toolCalls: [
              tool('records', 'records', {
                action: 'list',
                scopeId: 'r1',
                dateFrom: '2026-12-06',
                dateTo: '2026-12-12',
              }),
              tool('risks', 'risks', { action: 'list', scopeId: 'r1' }),
              tool('write', 'risks', { action: 'create', title: '不应创建' }),
            ],
          };
        if (!externalAiAllowed) return answer();
        const [a, b] = out.map((m) => JSON.parse(m.content));
        return answer(
          { text: '待核实线索：夹具缺口', citations: [a.rows[0].id] },
          { text: '已登记事项：接口变动', citations: [b.rows[0].id] },
        );
      },
    );
    expect(llm.chatCalls[0]?.tools.map((t) => t.name).sort()).toEqual([
      'records',
      'risks',
      'scope',
    ]);
    expect(results(llm).write).toEqual({ error: '参数无效' });
    expect(await db.select().from(riskItems)).toEqual(before);
    if (!externalAiAllowed) {
      expect(sourceIds).toEqual([]);
      expect(results(llm).records.rows).toEqual([]);
      expect(results(llm).risks.rows).toEqual([]);
      expect(JSON.stringify(llm.chatCalls)).not.toContain(risk.title);
      expect(JSON.stringify(llm.chatCalls)).not.toContain('虚构夹具缺口');
      return;
    }
    expect(
      (await qa.conversation({ id: conversationId })).questions[0]?.answer
        ?.segments,
    ).toMatchObject([
      { citations: [{ type: 'record', id: record.id }] },
      { citations: [{ type: 'risk', id: risk.id }] },
    ]);
  },
);

async function knowledgeFixture(keyword: string) {
  const db = testDb();
  const actor = await makeUser(db, {
    roles: ['team_manager'],
    mustChangePassword: false,
  });
  const member = await makeUser(db, { mustChangePassword: false });
  const project = await makeProject(db, { rootOwnerId: actor.userId });
  const [cap] = await db
    .insert(capabilities)
    .values({
      userId: member.userId,
      name: `虚构${keyword}能力`,
      scopeText: '样机调试',
      experienceText: '调试',
      independentScope: '调试',
      limitsText: '仅样机',
      status: 'independent',
      lastVerifiedAt: new Date(),
      confirmedAt: new Date(),
      confirmedBy: actor.userId,
    })
    .returning();
  const [asset] = await db
    .insert(assets)
    .values({
      name: `虚构${keyword}检查单`,
      category: '方案',
      purpose: '调试',
      scenarios: '样机',
      ownerId: actor.userId,
      sourceScopeId: project.id,
      restrictionsText: '仅限虚构室内场景',
    })
    .returning();
  expect.assert(cap && asset);
  return { qa: callerFor(db, actor).qa, actor, cap, asset };
}

test.each(['capability-lookup', 'asset-lookup'])(
  '%s limits both model schema and execution, and returns a readable citation',
  async (skillId) => {
    const { qa, cap, asset } = await knowledgeFixture(skillId);
    const isCap = skillId === 'capability-lookup';
    const target = isCap ? cap : asset;
    const { questionId, conversationId } = await qa.ask({
      text: `查找${target.name}`,
      skillId,
    });
    const { llm, sourceIds } = await run(questionId, skillId, (messages) => {
      const rows = messages.filter((m) => m.role === 'tool');
      if (!rows.length)
        return {
          toolCalls: [
            knowledge('search', { q: cap.name }),
            knowledge('list', { q: asset.name }),
            knowledge('forUser', { userId: 'r1' }),
            knowledge('forGroup', { groupId: 'r1' }),
            ...(isCap ? [knowledge('get', { id: 'r1' })] : []),
          ],
        };
      const source = JSON.parse(rows[isCap ? 0 : 1]?.content ?? '').rows[0];
      if (!isCap && rows.length === 4)
        return { toolCalls: [knowledge('get', { id: source.id })] };
      return answer({ text: target.name, citations: [source.id] });
    });
    const specs = llm.chatCalls[0]?.tools;
    expect(specs?.map((t) => t.name)).toEqual(['knowledge']);
    const allowed = isCap ? ['search'] : ['list', 'get'];
    const forbidden = isCap
      ? ['list', 'get', 'forUser', 'forGroup']
      : ['search', 'forUser', 'forGroup'];
    for (const name of allowed)
      expect(JSON.stringify(specs?.[0]?.parameters)).toContain(`"${name}"`);
    for (const name of forbidden) {
      expect(JSON.stringify(specs?.[0]?.parameters)).not.toContain(`"${name}"`);
      expect(results(llm)[name]).toEqual({ error: '参数无效' });
    }
    if (!isCap)
      expect(results(llm, 2).get.rows[0].restrictionsText).toBe(
        asset.restrictionsText,
      );
    expect(sourceIds).toEqual([target.id]);
    expect(
      (await qa.conversation({ id: conversationId })).questions[0]?.answer
        ?.segments,
    ).toMatchObject([
      { citations: [{ id: target.id, type: isCap ? 'capability' : 'asset' }] },
    ]);
  },
);

test('unreadable profile, excluded capability evidence and excluded asset are not sent or cited', async () => {
  const db = testDb();
  const { qa, actor, cap, asset } = await knowledgeFixture('蓝松');
  const limited = callerFor(
    db,
    await makeUser(db, { roles: ['business'], mustChangePassword: false }),
  ).qa;
  async function emptyLookup(
    caller: typeof qa,
    skillId: string,
    action: string,
  ) {
    const { questionId } = await caller.ask({ skillId, text: '查询蓝松' });
    const { llm, sourceIds } = await run(questionId, skillId, (messages) =>
      messages.some((m) => m.role === 'tool')
        ? answer()
        : { toolCalls: [knowledge(action, { q: '蓝松' })] },
    );
    expect(results(llm)[action].rows).toEqual([]);
    expect(sourceIds).toEqual([]);
    expect(JSON.stringify(llm.chatCalls)).not.toContain(asset.name);
    expect(JSON.stringify(llm.chatCalls)).not.toContain(cap.name);
  }
  await emptyLookup(limited, 'capability-lookup', 'search');
  const closed = await makeProject(db, {
    rootOwnerId: actor.userId,
    externalAiAllowed: false,
  });
  const item = await makeWorkItem(db, {
    scopeId: closed.id,
    ownerId: actor.userId,
  });
  await db.insert(capabilityEvidence).values({
    capabilityId: cap.id,
    sourceKind: 'work_item',
    sourceId: item.id,
  });
  await db
    .update(assets)
    .set({ sourceScopeId: closed.id })
    .where(eq(assets.id, asset.id));
  await emptyLookup(qa, 'capability-lookup', 'search');
  await emptyLookup(qa, 'asset-lookup', 'list');
});
