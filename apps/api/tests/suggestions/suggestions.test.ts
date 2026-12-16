import { randomUUID } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';
import { runAgentCommand } from '../../src/core/agent/command.js';
import { agentRuns } from '../../src/core/agent/schema.js';
import { authorize } from '../../src/core/authz.js';
import { todayInShanghai } from '../../src/core/calendar.js';
import { runCommand } from '../../src/core/command.js';
import type { Db } from '../../src/core/db.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { intakeDrafts } from '../../src/modules/intake/schema.js';
import { groups, users } from '../../src/modules/org/schema.js';
import { directLeads } from '../../src/modules/org/service.js';
import { canSeeWholeDay } from '../../src/modules/records/visibility.js';
import {
  registerDeciderResolver,
  registerEvidenceAccess,
  registerSuggestionAcceptor,
} from '../../src/modules/suggestions/registry.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import {
  createSuggestion,
  decide as decideService,
  memberNote as memberNoteService,
  type NewSuggestion,
} from '../../src/modules/suggestions/service.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { fixture } from '../records/fixture.js';

let db: Db;
let f: Awaited<ReturnType<typeof fixture>>;
let evidenceId: string;
let acceptor = vi.fn(async () => {});

async function create(patch: Partial<NewSuggestion> = {}) {
  return runCommand(
    db,
    { name: 'test.suggestion', actor: f.owner, input: patch },
    (c) =>
      createSuggestion(c, {
        kind: 'capability_candidate',
        subjectType: 'user',
        subjectId: f.owner.userId,
        content: { name: '虚构能力', evidence: '虚构依据内容' },
        evidenceIds: [evidenceId],
        runId: null,
        proposedBy: f.owner.userId,
        ...patch,
      }),
  );
}

async function stored(id: string) {
  const [row] = await db
    .select()
    .from(agentSuggestions)
    .where(eq(agentSuggestions.id, id));
  if (!row) throw new Error('未找到虚构建议');
  return row;
}

async function inaccessible(p: Promise<unknown>) {
  await expect(p).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
}

beforeEach(async () => {
  db = testDb();
  f = await fixture(db);
  evidenceId = (await f.create()).id;
  // Task 7 才提供正式解析器；本测试验证框架确实每次读取当前组织关系。
  registerDeciderResolver('capability_candidate', (q, s) =>
    directLeads(q, s.subjectId),
  );
  registerEvidenceAccess('capability_candidate', async (q, actor, ids) => {
    if (ids.some((id) => id !== evidenceId)) return false;
    try {
      await authorize(q, actor, canSeeWholeDay(f.owner.userId));
      return true;
    } catch {
      return false;
    }
  });
  acceptor = vi.fn(async () => {});
  registerSuggestionAcceptor('capability_candidate', acceptor);
});

test('list and detail expose pause per suggestion feature without removing human actions', async () => {
  const capability = await create();
  const asset = await create({
    kind: 'asset_candidate',
    subjectType: 'asset_candidate',
  });
  const [run] = await testAgentDb()
    .insert(agentRuns)
    .values({
      feature: 'intake',
      taskName: 'ai_intake_draft',
      promptVersion: 'test',
      params: {},
      sourceIds: [f.owner.userId],
      status: 'succeeded',
    })
    .returning();
  if (!run) throw new Error('缺少虚构评估运行');
  const { id: assessmentId } = await f.api(f.admin).intake.create({
    title: '虚构承接',
    requirementsText: '虚构需求',
  });
  await db.insert(intakeDrafts).values({
    assessmentId,
    runId: run.id,
    version: 1,
    corrections: [],
    content: {
      breakdown: [],
      candidates: [],
      conclusion: 'insufficient',
      risks: [],
      gaps: [],
      conflicts: [],
      reusableAssets: [],
      adjustments: [],
    },
  });
  const intake = await create({
    kind: 'intake_adjustment',
    subjectType: 'intake_assessment',
    subjectId: assessmentId,
    runId: run.id,
    evidenceIds: [],
  });
  async function flag(key: string, value: boolean) {
    await db
      .update(appSettings)
      .set({ value: String(value) })
      .where(eq(appSettings.key, key));
  }
  async function expectPause(mining: boolean, adjustment: boolean) {
    const api = f.api(f.admin);
    expect((await api.suggestion.listForMe({})).items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: capability.id,
          aiPaused: mining,
          canDecide: true,
        }),
        expect.objectContaining({
          id: asset.id,
          aiPaused: mining,
          canDecide: true,
        }),
        expect.objectContaining({
          id: intake.id,
          aiPaused: adjustment,
          canDecide: true,
        }),
      ]),
    );
    expect(await f.api().suggestion.get(capability)).toMatchObject({
      aiPaused: mining,
      canMemberNote: true,
    });
    expect(await api.suggestion.get(intake)).toMatchObject({
      aiPaused: adjustment,
    });
  }
  await expectPause(true, true);
  await flag('ai_enabled', true);
  await flag('ai_feature_capability_mining', false);
  await expectPause(true, false);
  await flag('ai_feature_capability_mining', true);
  await flag('ai_feature_intake', false);
  await expectPause(false, true);
});

test('only a current decider who can read all evidence sees and decides a suggestion', async () => {
  const { id } = await create();
  expect((await f.api(f.leader).suggestion.listForMe({})).items).toEqual([
    expect.objectContaining({ id, canDecide: true }),
  ]);
  for (const actor of [f.outsider, f.root]) {
    expect((await f.api(actor).suggestion.listForMe({})).items).toEqual([]);
    await inaccessible(f.api(actor).suggestion.get({ id }));
    await inaccessible(
      f.api(actor).suggestion.decide({
        id,
        expectedVersion: 1,
        action: 'accept',
        reason: '',
      }),
    );
  }
  await inaccessible(f.api(f.admin).suggestion.get({ id: randomUUID() }));
  const hidden = await create({ evidenceIds: [evidenceId, randomUUID()] });
  await inaccessible(f.api(f.leader).suggestion.get(hidden));
  await inaccessible(
    f.api(f.leader).suggestion.decide({
      ...hidden,
      expectedVersion: 1,
      action: 'reject',
      reason: '不能读取全部依据',
    }),
  );
  expect((await f.api(f.admin).suggestion.get(hidden)).id).toBe(hidden.id);
  await f.api(f.admin).suggestion.decide({
    ...hidden,
    expectedVersion: 1,
    action: 'reject',
    reason: '管理员人工处理',
  });
  expect((await stored(hidden.id)).status).toBe('rejected');
});

test('accepting runs the acceptor in the same transaction; a failing acceptor rolls the decision back', async () => {
  const { id } = await create();
  registerSuggestionAcceptor('capability_candidate', async (c, s) => {
    await c.tx.insert(groups).values({ name: `虚构正式记录-${s.id}` });
    throw new Error('虚构采纳失败');
  });
  await expect(
    f.api(f.leader).suggestion.decide({
      id,
      expectedVersion: 1,
      action: 'accept',
      reason: '认可',
    }),
  ).rejects.toThrow('虚构采纳失败');
  expect((await stored(id)).status).toBe('pending');
  expect(
    await db
      .select()
      .from(groups)
      .where(eq(groups.name, `虚构正式记录-${id}`)),
  ).toEqual([]);
  expect(
    await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.objectId, id),
          eq(auditEvents.action, 'suggestion.decide'),
        ),
      ),
  ).toEqual([]);
  registerSuggestionAcceptor('capability_candidate', async (c, s) => {
    await c.tx.insert(groups).values({ name: `虚构正式记录-${s.id}` });
  });
  await f.api(f.leader).suggestion.decide({
    id,
    expectedVersion: 1,
    action: 'accept',
    reason: '认可',
  });
  expect((await stored(id)).status).toBe('accepted');
  expect(
    await db
      .select()
      .from(groups)
      .where(eq(groups.name, `虚构正式记录-${id}`)),
  ).toHaveLength(1);
});

test('AT-11: a rejected candidate never becomes a formal record and keeps the reason', async () => {
  const { id } = await create();
  await f.api(f.leader).suggestion.decide({
    id,
    expectedVersion: 1,
    action: 'reject',
    reason: '依据不足，不能建立正式记录',
  });
  expect(acceptor).not.toHaveBeenCalled();
  expect(await stored(id)).toMatchObject({
    status: 'rejected',
    reason: '依据不足，不能建立正式记录',
    decidedBy: f.leader.userId,
  });
  await expect(
    f.api(f.admin).suggestion.decide({
      id,
      expectedVersion: 2,
      action: 'accept',
      reason: '',
    }),
  ).rejects.toMatchObject({ cause: { code: 'INVALID_STATE' } });
  expect(acceptor).not.toHaveBeenCalled();
});

test('adjusted acceptance keeps both the original and the adjusted content', async () => {
  const { id } = await create();
  const adjusted = { name: '人工修正的虚构能力', status: 'practicing' };
  await f.api(f.leader).suggestion.decide({
    id,
    expectedVersion: 1,
    action: 'accept_adjusted',
    reason: '补充人工判断',
    adjusted,
  });
  expect(await stored(id)).toMatchObject({
    status: 'accepted_adjusted',
    content: { name: '虚构能力', evidence: '虚构依据内容' },
    adjustedContent: adjusted,
  });
  expect(acceptor).toHaveBeenCalledWith(
    expect.objectContaining({ tx: expect.anything(), actor: f.leader }),
    expect.objectContaining({ id }),
    adjusted,
  );
});

test('deferred suggestions come back to the list on defer_until', async () => {
  const { id } = await create();
  const tomorrow = new Date();
  tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  await f.api(f.leader).suggestion.decide({
    id,
    expectedVersion: 1,
    action: 'defer',
    reason: '等待补充',
    deferUntil: todayInShanghai(tomorrow),
  });
  expect((await f.api(f.leader).suggestion.listForMe({})).items).toEqual([]);
  expect((await f.api(f.leader).suggestion.get({ id })).status).toBe(
    'deferred',
  );
  // 只把合成数据的到期日推进至今天，不改变系统时钟。
  await db
    .update(agentSuggestions)
    .set({ deferUntil: todayInShanghai() })
    .where(eq(agentSuggestions.id, id));
  expect((await f.api(f.leader).suggestion.listForMe({})).items).toEqual([
    expect.objectContaining({ id }),
  ]);
  await f.api(f.leader).suggestion.decide({
    id,
    expectedVersion: 2,
    action: 'accept',
    reason: '',
  });
  expect((await stored(id)).deferUntil).toBeNull();
});

test('when the group lead changes, pending capability candidates move to the new lead', async () => {
  const { id } = await create();
  expect((await f.api(f.leader).suggestion.listForMe({})).items).toHaveLength(
    1,
  );
  await db
    .update(groups)
    .set({ leaderId: f.outsider.userId })
    .where(eq(groups.id, f.group.id));
  expect((await f.api(f.leader).suggestion.listForMe({})).items).toEqual([]);
  await inaccessible(f.api(f.leader).suggestion.get({ id }));
  await inaccessible(
    f.api(f.leader).suggestion.decide({
      id,
      expectedVersion: 1,
      action: 'accept',
      reason: '',
    }),
  );
  expect((await f.api(f.outsider).suggestion.listForMe({})).items).toEqual([
    expect.objectContaining({ id }),
  ]);
  // 成员离职后的历史候选保留，仍由当前负责人处理。
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.owner.userId));
  expect((await f.api(f.outsider).suggestion.listForMe({})).items).toHaveLength(
    1,
  );
  await f.api(f.outsider).suggestion.decide({
    id,
    expectedVersion: 1,
    action: 'accept',
    reason: '',
  });
});

test('the subject member can leave a confirm or correct note but cannot decide', async () => {
  const { id } = await create();
  expect((await f.api().suggestion.listForMe({})).items).toEqual([
    expect.objectContaining({ id, canDecide: false, canMemberNote: true }),
  ]);
  for (const kind of ['confirm', 'correct'] as const) {
    await f.api().suggestion.memberNote({
      id,
      expectedVersion: kind === 'confirm' ? 1 : 2,
      kind,
      text: '虚构本人意见',
    });
    expect(await stored(id)).toMatchObject({
      memberNote: '虚构本人意见',
      memberNoteKind: kind,
      status: 'pending',
    });
  }
  await inaccessible(
    f.api().suggestion.decide({
      id,
      expectedVersion: 3,
      action: 'accept',
      reason: '',
    }),
  );
  await inaccessible(
    f.api(f.leader).suggestion.memberNote({
      id,
      expectedVersion: 3,
      kind: 'confirm',
      text: '冒充本人',
    }),
  );
  // 管理员也不能冒充成员写“本人”意见。
  await inaccessible(
    f.api(f.admin).suggestion.memberNote({
      id,
      expectedVersion: 3,
      kind: 'confirm',
      text: '冒充本人',
    }),
  );
  const otherSubject = await create({
    subjectType: 'scope',
    subjectId: f.owner.userId,
  });
  await inaccessible(
    f.api().suggestion.memberNote({
      ...otherSubject,
      expectedVersion: 1,
      kind: 'confirm',
      text: '不是成员对象',
    }),
  );
});

test('the agent role can insert suggestions but cannot change their status', async () => {
  const agent = testAgentDb();
  const [run] = await agent
    .insert(agentRuns)
    .values({
      feature: 'capability_mining',
      taskName: '虚构建议测试',
      params: {},
      promptVersion: 'test',
      status: 'succeeded',
    })
    .returning();
  if (!run) throw new Error('未创建虚构运行');
  const { id } = await runAgentCommand(
    agent,
    { name: 'test', runId: run.id },
    (c) =>
      createSuggestion(c, {
        kind: 'capability_candidate',
        subjectType: 'user',
        subjectId: f.owner.userId,
        content: { name: '虚构代理候选' },
        evidenceIds: [evidenceId],
        runId: run.id,
        proposedBy: null,
      }),
  );
  expect((await stored(id)).status).toBe('pending');
  await expect(
    agent.execute(
      sql`update agent_suggestions set status = 'accepted' where id = ${id}`,
    ),
  ).rejects.toThrow(/permission denied/);
  await expect(
    agent.execute(sql`delete from agent_suggestions where id = ${id}`),
  ).rejects.toThrow(/permission denied/);
  expect(
    (
      await agent.execute(
        sql`select id from agent_suggestions where id = ${id}`,
      )
    ).rows,
  ).toHaveLength(1);
});

test('every decision is audited with before and after', async () => {
  for (const action of [
    'accept',
    'accept_adjusted',
    'reject',
    'defer',
  ] as const) {
    const { id } = await create();
    await f.api(f.leader).suggestion.decide({
      id,
      expectedVersion: 1,
      action,
      reason: '虚构处理原因',
      ...(action === 'accept_adjusted'
        ? { adjusted: { name: '虚构修正' } }
        : {}),
      ...(action === 'defer' ? { deferUntil: '2099-12-31' } : {}),
    });
    const logs = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.objectId, id),
          eq(auditEvents.action, 'suggestion.decide'),
        ),
      );
    expect(logs).toEqual([
      expect.objectContaining({
        actorId: f.leader.userId,
        actingAs: 'member',
        reason: '虚构处理原因',
        before: expect.objectContaining({ status: 'pending' }),
        after: expect.objectContaining({
          decidedBy: f.leader.userId,
          reason: '虚构处理原因',
        }),
      }),
    ]);
  }
});

test('unknown registrations fail closed and pagination filters before counting visible items', async () => {
  const hidden = await create({ kind: 'intake_adjustment' });
  await inaccessible(f.api(f.leader).suggestion.get(hidden));
  const ids = [
    (await create()).id,
    (await create()).id,
    (await create()).id,
  ].sort();
  for (const id of ids) {
    const page = await f.api(f.leader).suggestion.listForMe({
      limit: 1,
      cursor: ids.indexOf(id) ? ids[ids.indexOf(id) - 1] : undefined,
    });
    expect(page.items.map((s) => s.id)).toEqual([id]);
    expect(page.nextCursor).toBe(id === ids.at(-1) ? null : id);
  }
  await expect(
    f.api(f.admin).suggestion.decide({
      ...hidden,
      expectedVersion: 1,
      action: 'accept',
      reason: '',
    }),
  ).rejects.toMatchObject({ cause: { code: 'INVALID_STATE' } });
  expect((await stored(hidden.id)).status).toBe('pending');
});

test('decision validation applies to admins; idempotency and concurrent decisions never adopt twice', async () => {
  const { id } = await create();
  for (const input of [
    { action: 'reject' as const, reason: '   ' },
    { action: 'defer' as const, reason: '', deferUntil: '2000-01-01' },
    { action: 'defer' as const, reason: '' },
    { action: 'accept_adjusted' as const, reason: '' },
    { action: 'accept' as const, reason: '', adjusted: { name: '不应丢弃' } },
  ]) {
    await expect(
      f.api(f.admin).suggestion.decide({ id, expectedVersion: 1, ...input }),
    ).rejects.toThrow();
    expect((await stored(id)).status).toBe('pending');
  }
  const key = randomUUID();
  const input = {
    id,
    expectedVersion: 1,
    action: 'accept' as const,
    reason: '虚构幂等决定',
  };
  const [a, b] = await Promise.all([
    f.api(f.leader, key).suggestion.decide(input),
    f.api(f.leader, key).suggestion.decide(input),
  ]);
  expect(a).toEqual(b);
  expect(acceptor).toHaveBeenCalledTimes(1);
  await db
    .update(groups)
    .set({ leaderId: f.outsider.userId })
    .where(eq(groups.id, f.group.id));
  await inaccessible(f.api(f.leader, key).suggestion.decide(input));
  const second = await create();
  const results = await Promise.allSettled([
    f.api(f.outsider).suggestion.decide({
      ...second,
      expectedVersion: 1,
      action: 'accept',
      reason: '',
    }),
    f.api(f.outsider).suggestion.decide({
      ...second,
      expectedVersion: 1,
      action: 'accept',
      reason: '',
    }),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(acceptor).toHaveBeenCalledTimes(2);
});

test('stale page writes cannot overwrite member notes or a newer deferral', async () => {
  const { id } = await create();
  const shown = await f.api().suggestion.get({ id });
  await f.api().suggestion.memberNote({
    id,
    kind: 'confirm',
    text: '来自另一台设备',
    expectedVersion: shown.version,
  });
  await expect(
    f.api().suggestion.memberNote({
      id,
      kind: 'correct',
      text: '旧页面不能覆盖',
      expectedVersion: shown.version,
    }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  await expect(
    f.api(f.leader).suggestion.decide({
      id,
      action: 'accept',
      reason: '',
      expectedVersion: shown.version,
    }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  expect((await stored(id)).memberNote).toBe('来自另一台设备');
  expect(acceptor).not.toHaveBeenCalled();
  const second = await create();
  const pending = await f.api(f.leader).suggestion.get(second);
  await f.api(f.leader).suggestion.decide({
    ...second,
    action: 'defer',
    reason: '',
    deferUntil: '2099-11-01',
    expectedVersion: pending.version,
  });
  await expect(
    f.api(f.leader).suggestion.decide({
      ...second,
      action: 'defer',
      reason: '',
      deferUntil: '2099-12-01',
      expectedVersion: pending.version,
    }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  expect((await stored(second.id)).deferUntil).toBe('2099-11-01');
});

test.each(['API', 'service'] as const)(
  '%s rejects missing or invalid versions without overwriting newer notes or decisions',
  async (entry) => {
    const { id } = await create();
    await f.api().suggestion.memberNote({
      id,
      expectedVersion: 1,
      kind: 'confirm',
      text: '另一台设备保存的新意见',
    });
    await f.api(f.leader).suggestion.decide({
      id,
      expectedVersion: 2,
      action: 'defer',
      reason: '等待新依据',
      deferUntil: '2099-11-01',
    });
    const before = await stored(id);
    const auditBefore = await db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, id));
    const invalidVersions = [
      {},
      { expectedVersion: undefined },
      { expectedVersion: null },
      { expectedVersion: 0 },
      { expectedVersion: -1 },
      { expectedVersion: 1.5 },
      { expectedVersion: '3' },
      { expectedVersion: Number.NaN },
      { expectedVersion: Number.POSITIVE_INFINITY },
    ];
    for (const version of invalidVersions) {
      // 故意模拟未经类型检查的旧客户端/JavaScript 调用，验证运行时边界。
      const note = {
        id,
        kind: 'correct',
        text: '旧草稿试图覆盖',
        ...version,
      } as Parameters<typeof memberNoteService>[2];
      const decision = {
        id,
        action: 'defer',
        reason: '旧决定试图覆盖',
        deferUntil: '2099-12-01',
        ...version,
      } as Parameters<typeof decideService>[2];
      const error =
        entry === 'API'
          ? { code: 'BAD_REQUEST', cause: { name: 'ZodError' } }
          : { name: 'ZodError' };
      await expect(
        entry === 'API'
          ? f.api().suggestion.memberNote(note)
          : memberNoteService(db, f.owner, note),
      ).rejects.toMatchObject(error);
      await expect(
        entry === 'API'
          ? f.api(f.leader).suggestion.decide(decision)
          : decideService(db, f.leader, decision),
      ).rejects.toMatchObject(error);
      expect(await stored(id)).toEqual(before);
    }
    expect(
      await db.select().from(auditEvents).where(eq(auditEvents.objectId, id)),
    ).toEqual(auditBefore);
    expect(acceptor).not.toHaveBeenCalled();
  },
);

test('direct service calls reject stale versions and cannot bypass validation with an idempotency receipt', async () => {
  const { id } = await create();
  const noteKey = randomUUID();
  const note = {
    id,
    expectedVersion: 1,
    kind: 'confirm' as const,
    text: '已保存的本人意见',
  };
  await memberNoteService(db, f.owner, note, noteKey);
  const decisionKey = randomUUID();
  const decision = {
    id,
    expectedVersion: 2,
    action: 'defer' as const,
    reason: '已保存的暂缓',
    deferUntil: '2099-11-01',
  };
  await decideService(db, f.leader, decision, decisionKey);
  const before = await stored(id);
  await expect(memberNoteService(db, f.owner, note)).rejects.toMatchObject({
    code: 'STALE_VERSION',
  });
  await expect(decideService(db, f.leader, decision)).rejects.toMatchObject({
    code: 'STALE_VERSION',
  });
  // 正常重放仍然成功；缺少版本的请求必须先验证，不能走回执分支。
  expect(await memberNoteService(db, f.owner, note, noteKey)).toEqual({
    id,
    version: 2,
  });
  expect(await decideService(db, f.leader, decision, decisionKey)).toEqual({
    id,
    status: 'deferred',
  });
  const { expectedVersion: _noteVersion, ...missingNote } = note;
  const { expectedVersion: _decisionVersion, ...missingDecision } = decision;
  await expect(
    memberNoteService(
      db,
      f.owner,
      missingNote as Parameters<typeof memberNoteService>[2],
      noteKey,
    ),
  ).rejects.toMatchObject({ name: 'ZodError' });
  await expect(
    decideService(
      db,
      f.leader,
      missingDecision as Parameters<typeof decideService>[2],
      decisionKey,
    ),
  ).rejects.toMatchObject({ name: 'ZodError' });
  expect(await stored(id)).toEqual(before);
});

test('revoking evidence access hides derived content even from its subject and prevents note replay', async () => {
  const { id } = await create();
  const key = randomUUID();
  const input = {
    id,
    expectedVersion: 1,
    kind: 'confirm' as const,
    text: '本人原意见',
  };
  await f.api(f.owner, key).suggestion.memberNote(input);
  registerEvidenceAccess('capability_candidate', async () => false);
  for (const actor of [f.owner, f.leader]) {
    await inaccessible(f.api(actor).suggestion.get({ id }));
    expect((await f.api(actor).suggestion.listForMe({})).items).toEqual([]);
  }
  await inaccessible(f.api(f.owner, key).suggestion.memberNote(input));
  await inaccessible(
    f.api(f.leader).suggestion.decide({
      id,
      expectedVersion: 2,
      action: 'accept',
      reason: '',
    }),
  );
  expect((await f.api(f.admin).suggestion.get({ id })).id).toBe(id);
});

test('the agent cannot forge a pre-decided suggestion or a member note on insert', async () => {
  const agent = testAgentDb();
  await expect(
    agent.execute(sql`
    insert into agent_suggestions(kind, subject_type, subject_id, content, evidence_ids, status, decided_by)
    values ('capability_candidate', 'user', ${f.owner.userId}, '{}', '[]', 'accepted', ${f.leader.userId})
  `),
  ).rejects.toThrow(/suggestions must start pending/);
  await expect(
    agent.execute(sql`
    insert into agent_suggestions(kind, subject_type, subject_id, content, evidence_ids, member_note, member_note_kind)
    values ('capability_candidate', 'user', ${f.owner.userId}, '{}', '[]', '冒充本人', 'confirm')
  `),
  ).rejects.toThrow(/suggestions must start pending/);
});
