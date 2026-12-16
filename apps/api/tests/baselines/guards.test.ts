import { expect, test } from 'vitest';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

async function setup() {
  const db = testDb();
  const owner = await makeUser(db, { mustChangePassword: false });
  const api = callerFor(db, owner);
  const scope = await makeRelease(db, {
    rootOwnerId: owner.userId,
    isExternal: true,
  });
  const scopeId = scope.id;
  const item = (
    type: 'milestone' | 'task' | 'work_package' | 'deliverable',
    parentId: string | null = null,
  ) =>
    makeWorkItem(db, {
      scopeId,
      type,
      parentId,
      ownerId: owner.userId,
      ...(type === 'milestone' && {
        plannedDue: '2027-02-01',
        acceptanceOwnerId: owner.userId,
      }),
    });
  const confirm = (expectedVersion = 1) =>
    api.baseline.confirm({
      scopeId,
      expectedVersion,
      resources: [],
      externalItemIds: [],
      externalCommitments: [],
    });
  return { db, owner, api, scopeId, item, confirm };
}
const controlled = (p: Promise<unknown>) =>
  expect(p).rejects.toMatchObject({ cause: { code: 'BASELINE_CONTROLLED' } });

test('goal, scope text and acceptance requirements are controlled once a baseline exists', async () => {
  const { api, scopeId: id, confirm } = await setup();
  await api.scope.update({
    id,
    expectedVersion: 1,
    goal: '目标',
    scopeText: '范围',
    acceptanceRequirements: '要求',
  });
  await confirm(2);
  for (const field of ['goal', 'scopeText', 'acceptanceRequirements'])
    await controlled(
      api.scope.update({ id, expectedVersion: 3, [field]: '修订' }),
    );
  expect(
    await api.scope.update({
      id,
      expectedVersion: 3,
      goal: '目标',
      name: '新名称',
      priority: 2,
      plannedEnd: '2027-04-01',
      customerText: '虚构客户',
    }),
  ).toMatchObject({
    name: '新名称',
    priority: 2,
    plannedEnd: '2027-04-01',
    customerText: '虚构客户',
  });
});
test('BASELINE_CONTROLLED is a CONFLICT with the Chinese message', async () => {
  const { api, scopeId: id, confirm } = await setup();
  await confirm();
  await expect(
    api.scope.update({ id, expectedVersion: 2, goal: '调整' }),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
    message: '这是正式基线内容，请通过变更申请修改',
    cause: { code: 'BASELINE_CONTROLLED' },
  });
});
test('baseline milestone title, date, external flag and type are controlled; owner, description, status, start and collaborators are not', async () => {
  const { db, item, confirm, api } = await setup();
  const m = await item('milestone');
  const d = await item('deliverable');
  await confirm();
  const v = { id: m.id, expectedVersion: 1 };
  for (const patch of [
    { title: '修订' },
    { plannedDue: '2027-03-01' },
    { isExternalCommitment: true },
    { type: 'task' as const, acceptanceOwnerId: null },
  ])
    await controlled(api.workItem.update({ ...v, ...patch }));
  const user = await makeUser(db);
  const changed = await api.workItem.update({
    ...v,
    ownerId: user.userId,
    description: '说明',
    plannedStart: '2027-01-01',
    collaboratorIds: [user.userId],
  });
  expect(changed.collaborators[0]?.userId).toBe(user.userId);
  expect(
    (
      await api.workItem.setStatus({
        id: m.id,
        expectedVersion: changed.version,
        status: 'in_progress',
      })
    ).status,
  ).toBe('in_progress');
  expect(
    (
      await api.workItem.update({
        id: d.id,
        expectedVersion: 1,
        plannedDue: '2027-03-01',
      })
    ).plannedDue,
  ).toBe('2027-03-01');
});
test('tasks and items outside the baseline stay creatable, editable and cancellable in a baselined scope', async () => {
  const { api, item, confirm, scopeId, owner } = await setup();
  const t = await item('task');
  await confirm();
  const d = await api.workItem.create({
    scopeId,
    ownerId: owner.userId,
    type: 'deliverable',
    title: '额外样件',
  });
  for (const { id } of [t, d]) {
    const changed = await api.workItem.update({
      id,
      expectedVersion: 1,
      title: '修改',
    });
    expect(
      (
        await api.workItem.cancel({
          id,
          expectedVersion: changed.version,
          reason: '取消',
        })
      ).status,
    ).toBe('cancelled');
  }
});
test('baseline milestones and deliverables cannot be cancelled directly', async () => {
  const { item, api, confirm } = await setup();
  const rows = [await item('milestone'), await item('deliverable')];
  await confirm();
  for (const { id } of rows)
    await controlled(
      api.workItem.cancel({ id, expectedVersion: 1, reason: '取消' }),
    );
});
test('moving a subtree with a baseline item to another scope is controlled; a subtree without one moves freely', async () => {
  const { db, item, scopeId, owner, api, confirm } = await setup();
  const other = await makeProject(db, { rootOwnerId: owner.userId });
  const pkg = await item('work_package');
  await item('deliverable', pkg.id);
  const t = await item('task');
  await confirm();
  const move = { expectedVersion: 1, scopeId: other.id, parentId: null };
  await controlled(api.workItem.move({ ...move, id: pkg.id }));
  const out = await api.workItem.move({ ...move, id: t.id });
  expect(
    (
      await api.workItem.move({
        id: t.id,
        scopeId,
        parentId: null,
        expectedVersion: out.version,
      })
    ).scopeId,
  ).toBe(scopeId);
});
test('reparenting inside the scope is controlled only when a baseline deliverable would change its milestone', async () => {
  const { item, api, owner, scopeId, confirm } = await setup();
  const m = await item('milestone');
  const other = await item('milestone');
  const p = await item('work_package', m.id);
  const p2 = await item('work_package', m.id);
  await item('deliverable', p.id);
  await confirm();
  const v = { id: p.id, expectedVersion: 1 };
  await controlled(api.workItem.move({ ...v, scopeId, parentId: other.id }));
  await controlled(api.workItem.update({ ...v, parentId: null }));
  await controlled(
    api.workItem.update({
      ...v,
      type: 'milestone',
      acceptanceOwnerId: owner.userId,
      reason: '调整',
    }),
  );
  expect((await api.workItem.update({ ...v, parentId: p2.id })).parentId).toBe(
    p2.id,
  );
});
test('conditions of baseline items and release conditions of a baselined release are controlled', async () => {
  const { item, api, scopeId, confirm } = await setup();
  const m = await item('milestone');
  const d = await item('deliverable');
  const targets = [
    { kind: 'release', workItemId: null },
    { kind: 'milestone_required', workItemId: m.id },
    { kind: 'deliverable', workItemId: d.id },
  ] as const;
  const rows = [];
  for (const target of targets)
    rows.push(await api.condition.create({ scopeId, ...target, text: '合格' }));
  await confirm();
  for (const target of targets)
    await controlled(
      api.condition.create({ scopeId, ...target, text: '新增' }),
    );
  for (const { id } of rows) {
    await controlled(
      api.condition.revise({ id, expectedVersion: 1, text: '修订' }),
    );
    await controlled(
      api.condition.deactivate({ id, expectedVersion: 1, reason: '停用' }),
    );
  }
  const outside = await item('deliverable');
  const c = await api.condition.create({
    scopeId,
    kind: 'deliverable',
    workItemId: outside.id,
    text: '额外',
  });
  await api.condition.revise({ id: c.id, expectedVersion: 1, text: '调整' });
  expect(
    (
      await api.condition.deactivate({
        id: c.id,
        expectedVersion: 2,
        reason: '停用',
      })
    ).active,
  ).toBe(false);
});
test('the rules bind the admin too', async () => {
  const { scopeId: id, db, confirm } = await setup();
  await confirm();
  const admin = await makeUser(db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  await controlled(
    callerFor(db, admin).scope.update({ id, expectedVersion: 2, goal: '调整' }),
  );
});
test('item reads report inBaseline', async () => {
  const { api, item, scopeId, confirm, db, owner } = await setup();
  const included = await item('deliverable');
  const outside = await item('task');
  await confirm();
  for (const [id, flag] of [
    [included.id, true],
    [outside.id, false],
  ] as const) {
    expect(await api.workItem.get({ id })).toMatchObject({ inBaseline: flag });
    for (const list of [
      await api.workItem.tree({ scopeId }),
      await api.scope.items({ id: scopeId }),
    ])
      expect(list.find((row) => row.id === id)).toMatchObject({
        inBaseline: flag,
      });
  }
  const project = await makeProject(db, { rootOwnerId: owner.userId });
  await api.scope.linkRelease({ projectId: project.id, releaseId: scopeId });
  await api.scope.addItemRef({
    projectId: project.id,
    workItemId: included.id,
  });
  expect(await api.scope.items({ id: project.id })).toMatchObject([
    { id: included.id, inBaseline: true, referenced: true },
  ]);
});

test('已结束的范围仍拒绝工作项和范围的直接写入', async () => {
  const { api, scopeId, item, owner, db, confirm } = await setup();
  const t = await item('task');
  await confirm();
  await api.scope.cancel({ id: scopeId, expectedVersion: 2, reason: '终止' });
  const other = await makeProject(db, { rootOwnerId: owner.userId });
  const incoming = await makeWorkItem(db, {
    scopeId: other.id,
    ownerId: owner.userId,
  });
  const versioned = { id: t.id, expectedVersion: 1 };
  for (const run of [
    () => api.scope.update({ id: scopeId, expectedVersion: 3, name: '修订' }),
    () =>
      api.workItem.create({
        scopeId,
        ownerId: owner.userId,
        type: 'task',
        title: '额外任务',
      }),
    () => api.workItem.update({ ...versioned, title: '修改任务' }),
    () => api.workItem.cancel({ ...versioned, reason: '移除' }),
    () =>
      api.workItem.move({ ...versioned, scopeId: other.id, parentId: null }),
    () =>
      api.workItem.move({
        id: incoming.id,
        expectedVersion: 1,
        scopeId,
        parentId: null,
      }),
  ])
    await expect(run()).rejects.toMatchObject({
      cause: { code: 'INVALID_STATE' },
    });
});

test('守卫比较历史标题的规范化值，真正改名仍然受控', async () => {
  const { api, db, scopeId, owner, confirm } = await setup();
  const d = await makeWorkItem(db, {
    scopeId,
    ownerId: owner.userId,
    type: 'deliverable',
    title: '  历史样件  ',
  });
  await confirm();
  const result = await api.workItem.update({
    id: d.id,
    expectedVersion: d.version,
    title: d.title,
    description: '只改说明',
  });
  expect(result.description).toBe('只改说明');
  await controlled(
    api.workItem.update({
      id: d.id,
      expectedVersion: result.version,
      title: '另一个名称',
    }),
  );
});
