import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';
import { createLlm } from '../../src/core/llm.js';
import { calendarExceptions } from '../../src/core/schema.js';
import { assets } from '../../src/modules/assets/schema.js';
import { weeklyPlanItems } from '../../src/modules/plans/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { products } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { appRouter } from '../../src/router.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeWorkItem } from '../helpers/factory.js';
import { FakeLlm } from '../helpers/fakeLlm.js';
import { fixture } from './fixture.js';

vi.mock('../../src/core/llm.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/core/llm.js')>()),
  createLlm: vi.fn(),
}));

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture(testDb());
});

test("completions come from the actor's own visible content only", async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-22T00:30:00+08:00'));
  try {
    const db = testDb();
    await db.insert(calendarExceptions).values({
      date: '2026-11-20',
      isWorkday: true,
    });
    const hiddenScope = await makeProject(db, {
      rootOwnerId: f.unrelatedRoot.userId,
    });
    const hidden = await makeWorkItem(db, {
      scopeId: hiddenScope.id,
      ownerId: f.unrelatedRoot.userId,
      title: '虚构不可见任务',
    });
    await db.insert(workRecords).values({
      ownerId: f.owner.userId,
      createdBy: f.owner.userId,
      updatedBy: f.owner.userId,
      workItemId: hidden.id,
      workDate: '2026-11-20',
      doneText: '虚构失去任务权限前的记录',
    });
    await f.api().record.create({
      workItemId: f.task.id,
      workDate: '2026-11-20',
      doneText: '虚构本人近期记录',
      progressText: '虚构本人进展',
      nextText: '虚构前一工作日下一步',
    });
    await f.api().record.create({
      workItemId: f.task.id,
      workDate: '2026-11-19',
      doneText: '虚构本人近期记录',
      nextText: '虚构较早的下一步',
    });
    await f.api(f.root).record.create({
      workItemId: f.task.id,
      workDate: '2026-11-20',
      doneText: '虚构他人的记录',
      nextText: '虚构他人的下一步',
    });
    const oldPlan = {
      ownerId: f.owner.userId,
      workItemId: f.task.id,
      weekStart: '2026-11-15',
    };
    await db.insert(weeklyPlanItems).values([
      ...(
        [
          [f.owner.userId, f.task.id, '2026-11-22', '虚构本周计划'],
          [f.owner.userId, hidden.id, '2026-11-22', '虚构另一任务计划'],
          [f.root.userId, f.task.id, '2026-11-22', '虚构无权查看的计划'],
        ] as const
      ).map(([ownerId, workItemId, weekStart, detail]) => ({
        ownerId,
        workItemId,
        weekStart,
        detail,
      })),
      { ...oldPlan, detail: '虚构上周未完成计划' },
      {
        ...oldPlan,
        detail: '虚构上周已完成计划',
        completed: true,
        completedAt: new Date('2026-11-19T09:00:00+08:00'),
      },
      {
        ...oldPlan,
        detail: '虚构上周已取消计划',
        cancelledAt: new Date('2026-11-19T09:00:00+08:00'),
      },
    ]);
    await db.insert(assets).values({
      name: '虚构共享资产',
      ownerId: f.root.userId,
      category: '虚构分类',
      purpose: '虚构用途',
      scenarios: '虚构场景',
    });
    const input = {
      workItemId: f.task.id,
      field: 'doneText',
      prefix: '虚构',
    } as const;
    const result = await f.api().record.completions(input);
    expect(result).toEqual(
      expect.arrayContaining([
        f.task.title,
        '虚构前一工作日下一步',
        '虚构本人近期记录',
        '虚构本周计划',
        '虚构上周未完成计划',
        '虚构产品',
        '虚构共享资产',
      ]),
    );
    expect(result).toHaveLength(7);
    expect(result).not.toContain('虚构上周已完成计划');
    expect(result).not.toContain('虚构上周已取消计划');
    expect(
      await f.api().record.completions({
        ...input,
        field: 'progressText',
        prefix: '虚构本人',
      }),
    ).toEqual(['虚构本人进展']);
    // 仅有版本引用权限的成员仍可补全被引用任务。
    expect(
      await f
        .api(f.refRoot)
        .record.completions({ ...input, prefix: f.task.title.slice(0, -1) }),
    ).toEqual([f.task.title]);
    for (const workItemId of [hidden.id, randomUUID()]) {
      await expect(
        f.api().record.completions({ ...input, workItemId }),
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: { code: 'INACCESSIBLE' },
      });
    }
    expect(
      await f.api(f.root).record.completions({ ...input, prefix: '虚构本人' }),
    ).toEqual([]);
    expect(
      await f.api().record.completions({ ...input, workItemId: null }),
    ).toEqual(expect.arrayContaining(['虚构产品', '虚构共享资产']));
    await db
      .insert(products)
      .values(
        Array.from({ length: 10 }, (_, i) => ({ name: `虚构%产品${i}` })),
      );
    const capped = await f
      .api()
      .record.completions({ ...input, workItemId: null, prefix: '虚构%' });
    expect(capped).toHaveLength(8);
    expect(new Set(capped).size).toBe(8);
    expect(capped.every((text) => text.startsWith('虚构%产品'))).toBe(true);
    await expect(
      f
        .api()
        .record.completions({ ...input, workItemId: null, prefix: '虚构_' }),
    ).resolves.toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

test('completions include day 30 of the Shanghai window and exclude day 31', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-11-22T00:30:00+08:00'));
  try {
    for (const [workDate, doneText] of [
      ['2026-11-22', '虚构边界当天'],
      ['2026-10-24', '虚构边界第30天'],
      ['2026-10-23', '虚构边界第31天'],
    ] as const) {
      await f
        .api()
        .record.create({ workItemId: f.task.id, workDate, doneText });
    }
    await expect(
      f.api().record.completions({
        workItemId: f.task.id,
        field: 'doneText',
        prefix: '虚构边界',
      }),
    ).resolves.toEqual(['虚构边界当天', '虚构边界第30天']);
  } finally {
    vi.useRealTimers();
  }
});

test('completions never call a model', async () => {
  const llm = new FakeLlm(() => new Error('补全不得调用模型'));
  vi.mocked(createLlm).mockReturnValue(llm);
  const input = {
    workItemId: f.task.id,
    field: 'nextText',
    prefix: f.task.title.slice(0, -1),
  } as const;
  await expect(f.api().record.completions(input)).resolves.toEqual([
    f.task.title,
  ]);
  expect(llm.calls).toEqual([]);
  await expect(
    appRouter
      .createCaller({ db: testDb(), actor: null })
      .record.completions(input),
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
});

test('related issues: same item, same parent, same scope; includes closed and OA-imported; only visible ones', async () => {
  const db = testDb();
  const parent = await makeWorkItem(db, {
    scopeId: f.scope.id,
    ownerId: f.root.userId,
    type: 'work_package',
  });
  await db
    .update(workItems)
    .set({ parentId: parent.id })
    .where(eq(workItems.id, f.task.id));
  const sibling = await makeWorkItem(db, {
    scopeId: f.scope.id,
    ownerId: f.root.userId,
    parentId: parent.id,
  });
  const handler = await f.api(f.root).auth.me();
  const direct = {
    id: randomUUID(),
    title: '虚构同一工作项问题',
    status: 'closed',
    closeResult: '虚构解决方案',
    source: 'oa',
  } as const;
  const upstream = {
    id: randomUUID(),
    title: '虚构上级工作项问题',
    status: 'in_progress',
    closeResult: null,
    source: null,
  } as const;
  const peer = {
    ...upstream,
    id: randomUUID(),
    title: '虚构同一上级下的问题',
  };
  const scoped = {
    ...upstream,
    id: randomUUID(),
    title: '虚构版本问题',
  };
  const unrelated = {
    ...upstream,
    id: randomUUID(),
    title: '虚构其他项目问题',
  };
  const risk = await f.api(f.root).risk.create({
    kind: 'risk',
    title: '虚构同版本风险',
    handlerId: f.root.userId,
    links: [{ scopeId: f.scope.id }],
  });
  await expect(f.api().risk.get({ id: risk.id })).resolves.toMatchObject({
    id: risk.id,
    kind: 'risk',
  });
  const related = [direct, upstream, peer, scoped];
  await db.insert(riskItems).values(
    [...related, unrelated].map((issue) => ({
      ...issue,
      kind: 'issue' as const,
      handlerId: f.root.userId,
    })),
  );
  await db.insert(riskItemLinks).values([
    { riskItemId: direct.id, workItemId: f.task.id },
    { riskItemId: direct.id, scopeId: f.scope.id },
    { riskItemId: upstream.id, workItemId: parent.id },
    { riskItemId: peer.id, workItemId: sibling.id },
    { riskItemId: scoped.id, scopeId: f.scope.id },
    { riskItemId: unrelated.id, scopeId: f.unrelated.id },
  ]);
  const { id } = await f.create();
  const withHandler = (issue: (typeof related)[number]) => ({
    ...issue,
    handlerName: handler.displayName,
  });
  const expected = related.map(withHandler);
  const result = await f.api().record.relatedIssues({ id });
  expect(result.map((issue) => issue.id)).not.toContain(risk.id);
  expect(result).toHaveLength(expected.length);
  expect(result).toEqual(expect.arrayContaining(expected));

  // 引用授权只开放该工作项。同版本、同上级的问题都不能因此出现。
  const referred = await f.api(f.refRoot).record.create(f.fields());
  await expect(
    f.api(f.refRoot).record.relatedIssues({ id: referred.id }),
  ).resolves.toEqual([withHandler(direct)]);
  const scopeOnly = await f.create({ workItemId: null, scopeId: f.scope.id });
  expect(await f.api().record.relatedIssues({ id: scopeOnly.id })).toEqual(
    expect.arrayContaining(expected),
  );
  const unlinked = await f.create({ workItemId: null });
  await expect(
    f.api().record.relatedIssues({ id: unlinked.id }),
  ).resolves.toEqual([]);
});

test('hints: blocked words with empty problem → register_problem; "完成" with unfinished editable item → update_status; day hours > 24 → hours_over_24', async () => {
  const row = await f.create({
    doneText: '虚构已完成接口验证',
    progressText: '虚构流程卡住，等待反馈',
    problemText: '  ',
    hours: 12,
  });
  await f.create({ workItemId: null, doneText: '虚构未关联工作', hours: 12 });
  await f.create({ workDate: '2026-11-02', hours: 10 });
  await f.api(f.root).record.create({ ...f.fields(), hours: 10 });
  const result = () => f.api().record.hints({ id: row.id });
  await expect(result()).resolves.toEqual([
    'register_problem',
    'update_status',
  ]);

  // 历史关联已失去访问权限的本人记录仍计入该业务日期。
  const db = testDb();
  const hiddenItem = await makeWorkItem(db, {
    scopeId: f.refProject.id,
    ownerId: f.refRoot.userId,
  });
  await db.insert(workRecords).values({
    ownerId: f.owner.userId,
    createdBy: f.owner.userId,
    updatedBy: f.owner.userId,
    workItemId: hiddenItem.id,
    workDate: row.workDate,
    doneText: '虚构历史记录',
    hours: 0.5,
  });
  await expect(result()).resolves.toEqual([
    'register_problem',
    'update_status',
    'hours_over_24',
  ]);
  await f.api().record.update({
    id: row.id,
    expectedVersion: row.version,
    problemText: '虚构问题已填写',
  });
  await f.api().workItem.setStatus({
    id: f.task.id,
    expectedVersion: f.task.version,
    status: 'done',
  });
  await expect(result()).resolves.toEqual(['hours_over_24']);
});

test('decimal day hours trigger a hint only when the sum exceeds 24', async () => {
  const first = await f.create({ doneText: '虚构接口走查', hours: 6.4 });
  await f.create({ doneText: '虚构数据核对', hours: 9.8 });
  const last = await f.create({ doneText: '虚构验收准备', hours: 7.8 });
  const result = () => f.api().record.hints({ id: first.id });
  await expect(result()).resolves.toEqual([]);
  await f.api().record.update({
    id: last.id,
    expectedVersion: last.version,
    hours: 7.8001,
  });
  await expect(result()).resolves.toEqual(['hours_over_24']);
});

test('negated completion phrases do not hide a separate report of completed work', async () => {
  const row = await f.create({
    doneText: '虚构回归尚未完成',
    progressText: '虚构联调还没搞定',
  });
  const result = () => f.api().record.hints({ id: row.id });
  await expect(result()).resolves.toEqual([]);
  await f.api().record.update({
    id: row.id,
    expectedVersion: row.version,
    doneText: '虚构回归尚未完成，已完成接口验证',
  });
  await expect(result()).resolves.toEqual(['update_status']);
});

test('no hint about items the actor cannot update', async () => {
  const row = await f.api(f.member).record.create(f.fields());
  await expect(f.api(f.member).record.hints({ id: row.id })).resolves.toEqual(
    [],
  );
  const cancelled = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    status: 'cancelled',
    cancelReason: '虚构工作已取消',
  });
  const own = await f.create({ workItemId: cancelled.id });
  await expect(f.api().record.hints({ id: own.id })).resolves.toEqual([]);
});

test('hints and related issues are not exposed to other viewers of the record', async () => {
  const { id, workDate } = await f.create({ doneText: '虚构工作阻塞' });
  for (const actor of [f.leader, f.admin]) {
    const { record } = f.api(actor);
    const day = await record.listDay({ ownerId: f.owner.userId, workDate });
    expect(day.items.map((row) => row.id)).toContain(id);
    for (const procedure of [record.relatedIssues, record.hints]) {
      for (const recordId of [id, randomUUID()]) {
        await expect(procedure({ id: recordId })).rejects.toMatchObject({
          code: 'FORBIDDEN',
          cause: { code: 'INACCESSIBLE' },
        });
      }
    }
  }
});
