import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { requestHash, runCommand } from '../../src/core/command.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

async function fixture(release = false) {
  const db = testDb();
  const root = await makeUser(db, { mustChangePassword: false });
  const scope = await (release ? makeRelease : makeProject)(db, {
    rootOwnerId: root.userId,
    goal: '制作样件',
    scopeText: '外壳',
    acceptanceRequirements: '尺寸合格',
    isExternal: true,
  });
  const api = (actor = root, key?: string) => callerFor(db, actor, key);
  const target = { scopeId: scope.id };
  const input = {
    ...target,
    expectedVersion: scope.version,
    externalItemIds: [],
    externalCommitments: [],
    resources: [],
  };
  const item = (
    type: 'deliverable' | 'work_package' | 'milestone',
    parentId: string | null = null,
    extra: Partial<Parameters<typeof makeWorkItem>[1]> = {},
  ) =>
    makeWorkItem(db, {
      ...target,
      ownerId: root.userId,
      type,
      parentId,
      ...(type === 'milestone' && {
        acceptanceOwnerId: root.userId,
        plannedDue: '2027-01-12',
      }),
      ...extra,
    });
  return { db, scope, root, api, target, input, item };
}

const fails = (request: Promise<unknown>, code: string) =>
  expect(request).rejects.toMatchObject({ cause: { code } });

test('the root owner confirms the initial baseline of a draft project and it becomes active', async () => {
  const { db, api, scope, target, input } = await fixture();
  expect(await api().baseline.current(target)).toBeNull();
  await fails(
    api().baseline.confirm({ ...input, expectedVersion: 7 }),
    'STALE_VERSION',
  );
  const caller = api(undefined, randomUUID());
  const first = await caller.baseline.confirm(input);
  expect(await caller.baseline.confirm(input)).toEqual(first);
  expect(await api().scope.get({ id: scope.id })).toMatchObject({
    currentBaselineVersionId: first.id,
    status: 'active',
    version: scope.version + 1,
  });
  const {
    rows: [row],
  } = await db.execute(
    sql`select * from baseline_versions where scope_id = ${scope.id}`,
  );
  expect(row).toMatchObject({
    id: first.id,
    version_no: 1,
    parent_version_id: null,
    kind: 'initial',
    content: {
      schema: 1,
      goal: '制作样件',
      scopeText: '外壳',
      acceptanceRequirements: '尺寸合格',
      releaseConditionVersionIds: [],
    },
  });
  expect(row?.content_hash).toBe(requestHash(row?.content));
  const audit = await db.execute(
    sql`select before, after from audit_events where object_type='baseline_version' and object_id=${first.id}`,
  );
  expect(audit.rows).toHaveLength(1);
  expect(audit.rows[0]?.after).toMatchObject({
    versionNo: 1,
    kind: 'initial',
    contentHash: row?.content_hash,
  });
  expect(JSON.stringify(audit.rows)).not.toContain('制作样件');
});

test('an active scope without a baseline can confirm one; a scope with a baseline cannot confirm again', async () => {
  const { api, scope, input, target } = await fixture();
  const active = await api().scope.activate({
    id: scope.id,
    expectedVersion: scope.version,
  });
  const confirmed = await api().baseline.confirm({
    ...input,
    expectedVersion: active.version,
  });
  await fails(
    api().baseline.confirm({ ...input, expectedVersion: active.version + 1 }),
    'INVALID_STATE',
  );
  expect(await api().baseline.versions(target)).toMatchObject([
    { id: confirmed.id, versionNo: 1 },
  ]);
});

test('the baseline holds every non-cancelled milestone and deliverable with current titles, dates and condition versions', async () => {
  const {
    api,
    db,
    scope,
    root: actor,
    item,
    target,
    input,
  } = await fixture(true);
  const outer = await item('milestone');
  const inner = await item('milestone', outer.id);
  const pkg = await item('work_package', inner.id);
  const nested = await item('deliverable', pkg.id);
  const root = await item('deliverable', (await item('work_package')).id);
  await item('deliverable', inner.id, {
    status: 'cancelled',
    cancelReason: '取消样件',
  });
  await item('milestone', null, {
    status: 'cancelled',
    cancelReason: '取消节点',
    plannedDue: null,
  });
  const conditions = api().condition;
  const required = await conditions.create({
    ...target,
    kind: 'milestone_required',
    workItemId: inner.id,
    text: '齐套',
  });
  const d = await conditions.create({
    ...target,
    kind: 'deliverable',
    workItemId: nested.id,
    text: '初检',
  });
  const revised = await conditions.revise({
    id: d.id,
    expectedVersion: d.version,
    text: '复检',
  });
  const release = await conditions.create({
    ...target,
    kind: 'release',
    workItemId: null,
    text: '可发布',
  });
  const inactive = await conditions.create({
    ...target,
    kind: 'release',
    workItemId: null,
    text: '已废止',
  });
  await conditions.deactivate({
    id: inactive.id,
    expectedVersion: inactive.version,
    reason: '撤销',
  });
  await api().baseline.confirm(input);
  const { currentBaseline, writeBaselineVersion } = await import(
    '../../src/modules/baselines/service.js'
  );
  const { baselineItemIds, draftFromContent } = await import(
    '../../src/modules/baselines/content.js'
  );
  const saved = await currentBaseline(db, scope.id);
  if (!saved) throw new Error('未找到基线');
  const content = saved.content;
  expect(baselineItemIds(content)).toEqual({
    milestones: new Set([outer.id, inner.id]),
    deliverables: new Set([nested.id, root.id]),
  });
  expect(content.deliverables).toMatchObject([
    { workItemId: root.id, title: root.title },
  ]);
  expect(
    content.milestones.find((m) => m.workItemId === outer.id)?.deliverables,
  ).toEqual([]);
  expect(
    content.milestones.find((m) => m.workItemId === inner.id),
  ).toMatchObject({
    title: inner.title,
    targetDate: '2027-01-12',
    requiredConditionVersionIds: [required.currentVersionId],
    deliverables: [
      {
        workItemId: nested.id,
        title: nested.title,
        conditionVersionIds: [revised.currentVersionId],
      },
    ],
  });
  expect(content.releaseConditionVersionIds).toEqual([
    release.currentVersionId,
  ]);
  expect((await draftFromContent(db, content)).releaseConditions).toEqual([
    { conditionId: release.id, text: '可发布' },
  ]);
  // 用现有的两条条件版本构造下一版基线，历史读取必须始终按快照里的版本 ID。
  const next = structuredClone(content);
  const nestedDraft = next.milestones.find((m) => m.workItemId === inner.id)
    ?.deliverables[0];
  if (!nestedDraft) throw new Error('未找到样件');
  nestedDraft.conditionVersionIds = [d.currentVersionId];
  const second = await runCommand(
    db,
    { name: 'fixture.baseline', actor, input: target },
    (c) =>
      writeBaselineVersion(c, 'root_owner', {
        ...target,
        kind: 'change',
        content: next,
        reason: '恢复初检',
      }),
  );
  expect(second.versionNo).toBe(2);
  const current = await api().baseline.current(target);
  expect(current).toMatchObject({
    id: second.id,
    parentVersionId: saved.id,
    kind: 'change',
  });
  expect(
    current?.content.milestones.find((m) => m.workItemId === inner.id)
      ?.deliverables[0]?.conditions,
  ).toEqual([
    {
      conditionId: d.id,
      versionId: d.currentVersionId,
      versionNo: 1,
      text: '初检',
    },
  ]);
  const view = await api().baseline.version({ versionId: saved.id });
  expect(
    view.content.milestones.find((m) => m.workItemId === inner.id)
      ?.deliverables[0]?.conditions,
  ).toEqual([
    {
      conditionId: d.id,
      versionId: revised.currentVersionId,
      versionNo: 2,
      text: '复检',
    },
  ]);
});

test.each([true, false])(
  '取消最近的里程碑后不能把交付物归到外层或根级（有外层：%s）',
  async (withOuter) => {
    const { api, item, target, input } = await fixture();
    const outer = withOuter ? await item('milestone') : null;
    const inner = await item('milestone', outer?.id ?? null);
    const pkg = await item('work_package', inner.id);
    const d = await item('deliverable', pkg.id, { title: '虚构样件D' });
    await api().workItem.cancel({
      id: inner.id,
      expectedVersion: inner.version,
      reason: '取消里程碑B',
    });
    await expect(api().baseline.confirm(input)).rejects.toMatchObject({
      cause: {
        code: 'VALIDATION',
        message: `交付物「${d.title}」所属的里程碑已取消，请先调整它的归属或取消它`,
      },
    });
    expect(await api().baseline.versions(target)).toEqual([]);
    expect(await api().baseline.current(target)).toBeNull();
  },
);

test('a milestone without a planned date blocks confirmation', async () => {
  const { api, input, target, item } = await fixture();
  await item('milestone', null, { plannedDue: null });
  await fails(api().baseline.confirm(input), 'VALIDATION');
  expect(await api().baseline.current(target)).toBeNull();
});

test('external flags and commitments are recorded and synced to work items', async () => {
  const { db, api, input, target, item } = await fixture();
  const m = await item('milestone');
  const d = await item('deliverable', m.id, { isExternalCommitment: true });
  const task = await item('work_package');
  const foreign = await (await fixture()).item('deliverable');
  const cancelled = await item('deliverable', null, {
    status: 'cancelled',
    cancelReason: '终止',
  });
  for (const id of [task.id, foreign.id, cancelled.id])
    await fails(
      api().baseline.confirm({ ...input, externalItemIds: [id] }),
      'VALIDATION',
    );
  const commitment = { text: '提供样件', dueDate: null, customer: '虚构客户' };
  const resources = [{ text: '借用工装', workItemId: task.id }];
  await api().baseline.confirm({
    ...input,
    scopeId: target.scopeId.toUpperCase(),
    resources,
    externalItemIds: [m.id.toUpperCase()],
    externalCommitments: [commitment],
  });
  expect((await api().baseline.current(target))?.content).toMatchObject({
    milestones: [
      {
        isExternalCommitment: true,
        deliverables: [{ isExternalCommitment: false }],
      },
    ],
    externalCommitments: [{ ...commitment, id: expect.any(String) }],
    resources,
  });
  for (const [row, flag] of [
    [m, true],
    [d, false],
  ] as const) {
    expect(await api().workItem.get({ id: row.id })).toMatchObject({
      isExternalCommitment: flag,
      version: row.version + 1,
    });
    const audit = await db.execute(
      sql`select before, after from audit_events where object_id=${row.id} and action='workItem.update'`,
    );
    expect(audit.rows).toMatchObject([
      {
        before: { isExternalCommitment: !flag },
        after: { isExternalCommitment: flag },
      },
    ]);
  }
});

test('only the root owner or an admin confirms', async () => {
  const { db, api, input, target } = await fixture();
  const member = await makeUser(db, { mustChangePassword: false });
  await api().scope.addMember({ ...target, userId: member.userId });
  await fails(api(member).baseline.confirm(input), 'INACCESSIBLE');
  const admin = await makeUser(db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  const first = await api(admin).baseline.confirm(input);
  const audit = await db.execute(
    sql`select acting_as from audit_events where object_id=${first.id}`,
  );
  expect(audit.rows).toEqual([{ acting_as: 'admin' }]);
  const departed = await makeUser(db, { status: 'departed' });
  const draft = await makeProject(db, { rootOwnerId: departed.userId });
  await fails(
    api(admin).baseline.confirm({ ...input, scopeId: draft.id }),
    'INVALID_OWNER',
  );
});

test('readers without business access never see external commitments', async () => {
  const { db, api, target, input } = await fixture();
  const member = await makeUser(db, { mustChangePassword: false });
  const outsider = await makeUser(db, { mustChangePassword: false });
  await api().scope.addMember({ ...target, userId: member.userId });
  const commitment = {
    text: '约定交付时间',
    dueDate: '2027-05-05',
    customer: '虚构客户甲',
  };
  const { id: versionId } = await api().baseline.confirm({
    ...input,
    externalCommitments: [commitment],
  });
  const reader = api(member).baseline;
  for (const result of [
    await reader.current(target),
    await reader.version({ versionId }),
    await reader.versions(target),
  ]) {
    expect(JSON.stringify(result)).not.toContain('externalCommitments');
    expect(JSON.stringify(result)).not.toContain(commitment.customer);
  }
  const stranger = api(outsider).baseline;
  for (const request of [
    () => stranger.current(target),
    () => stranger.versions(target),
    () => stranger.version({ versionId }),
    () => stranger.version({ versionId: randomUUID() }),
  ])
    await fails(request(), 'INACCESSIBLE');
  for (const role of ['business', 'team_manager'] as const) {
    const privileged = api(
      await makeUser(db, { roles: [role], mustChangePassword: false }),
    ).baseline;
    for (const result of [
      await privileged.current(target),
      await privileged.version({ versionId }),
    ])
      expect(result?.content.externalCommitments).toMatchObject([commitment]);
  }
});

test('closed or cancelled scopes cannot confirm a baseline', async () => {
  const { db, api, root, input } = await fixture();
  for (const status of ['closed', 'cancelled'] as const) {
    const scope = await makeProject(db, {
      rootOwnerId: root.userId,
      status,
      cancelReason: status === 'cancelled' ? '终止' : null,
    });
    await fails(
      api().baseline.confirm({ ...input, scopeId: scope.id }),
      'INVALID_STATE',
    );
  }
});

test('baseline versions are append-only for teamhub_app', async () => {
  const { db, api, input } = await fixture();
  const { id } = await api().baseline.confirm(input);
  for (const statement of [
    sql`update baseline_versions set reason='改写' where id=${id}`,
    sql`delete from baseline_versions where id=${id}`,
  ])
    await expect(db.execute(statement)).rejects.toThrow(/permission denied/);
});
