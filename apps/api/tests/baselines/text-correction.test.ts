import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { runCommand } from '../../src/core/command.js';
import { BaselineDraft } from '../../src/modules/baselines/content.js';
import { diffDrafts } from '../../src/modules/baselines/diff.js';
import {
  currentBaseline,
  writeBaselineVersion,
} from '../../src/modules/baselines/service.js';
import {
  resolveDraft,
  syncBaseline,
} from '../../src/modules/baselines/sync.js';
import { lockScopes } from '../../src/modules/scopes/locks.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

function first<T>(rows: T[] | undefined): T {
  const row = rows?.[0];
  if (!row) throw new Error('缺少测试夹具的首行');
  return row;
}
async function setup({
  extraResource,
  secondCondition,
  deliverableTitle,
}: {
  extraResource?: 'same' | 'other';
  secondCondition?: boolean;
  deliverableTitle?: string;
} = {}) {
  const db = testDb();
  const owner = await makeUser(db, { mustChangePassword: false });
  const api = callerFor(db, owner);
  const scope = await makeProject(db, { rootOwnerId: owner.userId });
  const scopeId = scope.id;
  const m = await makeWorkItem(db, {
    scopeId,
    ownerId: owner.userId,
    type: 'milestone',
    plannedDue: '2027-01-01',
    acceptanceOwnerId: owner.userId,
  });
  const d = await makeWorkItem(db, {
    scopeId,
    ownerId: owner.userId,
    type: 'deliverable',
    ...(deliverableTitle !== undefined && { title: deliverableTitle }),
    status: 'done',
    doneAt: new Date(),
    parentId: m.id,
  });
  const condition = await api.condition.create({
    scopeId,
    workItemId: d.id,
    kind: 'deliverable',
    text: '初始条件',
  });
  if (secondCondition)
    await api.condition.create({
      scopeId,
      workItemId: d.id,
      kind: 'deliverable',
      text: '第二项条件',
    });
  const first = await api.baseline.confirm({
    scopeId,
    expectedVersion: 1,
    externalItemIds: [],
    resources: [
      { text: '占用设备', workItemId: m.id },
      ...(extraResource
        ? [
            {
              text: '借用场地',
              workItemId: extraResource === 'same' ? m.id : null,
            },
          ]
        : []),
    ],
    externalCommitments: [
      { text: '交付样件', customer: '虚构客户', dueDate: null },
    ],
  });
  const current = await api.baseline.current({ scopeId });
  const draft = BaselineDraft.parse(current?.content);
  const input = {
    scopeId,
    expectedBaselineVersionId: first.id,
    draft,
    reason: '更正用词',
  };
  return { db, owner, api, scopeId, m, d, condition, input, draft };
}
test('the root owner corrects wording with a reason and gets a text_correction version', async () => {
  const { api, db, scopeId, input, draft, d, condition } = await setup();
  draft.goal = '调整目标';
  const deliverable = first(first(draft.milestones).deliverables);
  deliverable.title = '修正标题';
  first(deliverable.conditions).text = '修正条件';
  first(draft.resources).text = '借用设备';
  delete draft.externalCommitments;
  await expect(
    api.baseline.correctText({ ...input, reason: ' ' }),
  ).rejects.toThrow();
  const v = await api.baseline.correctText(input);
  expect(await api.baseline.current({ scopeId })).toMatchObject({
    id: v.id,
    versionNo: 2,
    parentVersionId: input.expectedBaselineVersionId,
    kind: 'text_correction',
    reason: input.reason,
    content: { externalCommitments: [{ text: '交付样件' }] },
  });
  expect(await api.scope.get({ id: scopeId })).toMatchObject({
    goal: '调整目标',
  });
  expect(await api.workItem.get({ id: d.id })).toMatchObject({
    title: '修正标题',
    needsRecheck: false,
    status: 'done',
  });
  expect(
    (await api.condition.history({ id: condition.id })).versions,
  ).toMatchObject([
    { versionNo: 1, text: '初始条件' },
    { versionNo: 2, text: '修正条件' },
  ]);
  const audit = await db.execute(
    sql`select action,reason from audit_events where object_id in (${scopeId},${d.id}) and reason=${input.reason} order by action`,
  );
  expect(audit.rows).toEqual([
    { action: 'scope.update', reason: input.reason },
    { action: 'workItem.update', reason: input.reason },
  ]);
});
test('a correction that changes a date, a flag, the items or the number of conditions is rejected', async () => {
  const { api, input } = await setup();
  const edits: ((d: BaselineDraft) => void)[] = [
    (d) => {
      first(d.milestones).targetDate = '2028-01-01';
    },
    (d) => {
      first(d.milestones).isExternalCommitment = true;
    },
    (d) => {
      d.milestones = [];
    },
    (d) => {
      first(first(d.milestones).deliverables).conditions = [];
    },
    (d) => {
      first(first(first(d.milestones).deliverables).conditions).conditionId =
        randomUUID();
    },
    (d) => {
      first(d.resources).workItemId = null;
    },
    (d) => {
      first(d.externalCommitments).dueDate = '2027-01-02';
    },
    (d) => {
      d.deliverables.push(...first(d.milestones).deliverables);
      first(d.milestones).deliverables = [];
    },
  ];
  for (const edit of edits) {
    const draft = structuredClone(input.draft);
    edit(draft);
    await expect(
      api.baseline.correctText({ ...input, draft }),
    ).rejects.toMatchObject({
      cause: { code: 'VALIDATION', message: '文字修正只能改文字' },
    });
  }
});
test('a stale baseline version id is rejected', async () => {
  const { api, input } = await setup();
  await expect(
    api.baseline.correctText({
      ...input,
      expectedBaselineVersionId: randomUUID(),
    }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
});
test('only the root owner or an admin corrects', async () => {
  const { api, db, scopeId, input } = await setup();
  const member = await makeUser(db, { mustChangePassword: false });
  await api.scope.addMember({ scopeId, userId: member.userId });
  input.draft.goal = '新目标';
  await expect(
    callerFor(db, member).baseline.correctText(input),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  const admin = await makeUser(db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  expect(await callerFor(db, admin).baseline.correctText(input)).toMatchObject({
    versionNo: 2,
  });
});

test('正式变更同步新增和停用的条件，条件变化使已完成交付物待复核', async () => {
  const { api, db, scopeId, owner, input, d, m, condition } = await setup();
  const project = await makeProject(db, { rootOwnerId: owner.userId });
  const downstream = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: owner.userId,
  });
  await api.dependency.create({
    upstreamId: m.id,
    downstreamId: downstream.id,
    kind: 'completion',
  });
  first(first(input.draft.milestones).deliverables).conditions = [
    { text: '新条件' },
  ];
  first(input.draft.milestones).targetDate = '2027-03-01';
  input.draft.externalCommitments ??= [];
  input.draft.externalCommitments.push({
    text: '新承诺',
    customer: '虚构单位',
    dueDate: null,
  });
  const reason = '虚构变更单甲';
  const result = await runCommand(
    db,
    { actor: owner, name: 'fixture.apply', input },
    async (c) => {
      await lockScopes(c.tx, [scopeId]);
      const before = await currentBaseline(c.tx, scopeId);
      const after = await resolveDraft(
        c,
        'root_owner',
        scopeId,
        input.draft,
        before?.content ?? null,
        reason,
      );
      await syncBaseline(
        c,
        'root_owner',
        scopeId,
        before?.content ?? null,
        after,
        {
          reason,
          recheckDone: true,
        },
      );
      return after;
    },
  );
  expect(
    (
      await db.execute(
        sql`select object_id from notifications where kind='dependency_upstream_delayed' and object_id=${downstream.id}`,
      )
    ).rows,
  ).toHaveLength(1);
  expect(result.externalCommitments[1]?.id).toMatch(/^[\da-f-]{36}$/);
  expect(await api.workItem.get({ id: d.id })).toMatchObject({
    needsRecheck: true,
  });
  const rows = await api.condition.list({ workItemId: d.id });
  expect(rows.items).toMatchObject([
    { id: condition.id, active: false, deactivateReason: reason },
    { text: '新条件', active: true },
  ]);
  expect(result.milestones[0]?.deliverables[0]?.conditionVersionIds).toEqual([
    rows.items[1]?.versionId,
  ]);
});

test('新纳入的已完成交付物按实际条件变化复核，保留原条件不触发复核', async () => {
  const { api, db, owner, scopeId, draft } = await setup();
  const included = [];
  for (const keep of [true, false]) {
    const row = await makeWorkItem(db, {
      scopeId,
      ownerId: owner.userId,
      type: 'deliverable',
      status: 'done',
      doneAt: new Date(),
    });
    const condition = await api.condition.create({
      scopeId,
      workItemId: row.id,
      kind: 'deliverable',
      text: '原条件',
    });
    included.push({ id: row.id, keep });
    draft.deliverables.push({
      workItemId: row.id,
      title: row.title,
      isExternalCommitment: false,
      conditions: keep ? [{ conditionId: condition.id, text: '原条件' }] : [],
    });
  }
  await runCommand(
    db,
    { actor: owner, name: 'fixture.apply', input: draft },
    async (c) => {
      await lockScopes(c.tx, [scopeId]);
      const base = await currentBaseline(c.tx, scopeId);
      const before = base?.content ?? null;
      const reason = '纳入交付物';
      const after = await resolveDraft(
        c,
        'root_owner',
        scopeId,
        draft,
        before,
        reason,
      );
      await syncBaseline(c, 'root_owner', scopeId, before, after, {
        reason,
        recheckDone: true,
      });
    },
  );
  for (const { id, keep } of included)
    expect((await api.workItem.get({ id })).needsRecheck).toBe(!keep);
});

test('草稿按对象标识比较，区分文字、归属和纳入移出', async () => {
  const { draft, d, m } = await setup();
  const next = structuredClone(draft);
  const milestone = first(next.milestones);
  const row = first(milestone.deliverables);
  milestone.deliverables = [];
  next.deliverables.push(row);
  row.title = '新标题';
  first(row.conditions).text = '新条件文字';
  milestone.targetDate = '2027-03-01';
  milestone.isExternalCommitment = true;
  next.scopeText = '新范围';
  delete next.externalCommitments;
  expect(diffDrafts(draft, next)).toEqual({
    scopeFields: ['scopeText'],
    added: [],
    removed: [],
    changed: [
      { workItemId: m.id, fields: ['targetDate', 'isExternalCommitment'] },
      { workItemId: d.id, fields: ['title', 'conditions', 'grouping'] },
    ],
    resources: false,
    releaseConditions: false,
    externalCommitments: false,
    textOnly: false,
  });
  expect(diffDrafts(null, next).added).toEqual([m.id, d.id]);
  expect(diffDrafts(next, null).removed).toEqual([m.id, d.id]);
});

test('文字修正沿用工作项标题和范围文字的输入限制', async () => {
  const { api, input, draft } = await setup();
  const deliverable = first(first(draft.milestones).deliverables);
  for (const title of ['  ', '标题'.repeat(101)]) {
    deliverable.title = title;
    await expect(api.baseline.correctText(input)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  }
  deliverable.title = '有效标题';
  draft.goal = '字'.repeat(20001);
  await expect(api.baseline.correctText(input)).rejects.toMatchObject({
    code: 'BAD_REQUEST',
  });
});

test('文字修正按普通入口处理标题和范围文字，随后可单独保存工作项说明', async () => {
  const { api, input, scopeId, d, draft } = await setup();
  const milestone = first(draft.milestones);
  milestone.title = '  新节点  ';
  first(milestone.deliverables).title = '  样件  ';
  draft.goal = '  保留范围文字空格  ';
  await api.baseline.correctText(input);
  expect((await api.baseline.current({ scopeId }))?.content).toMatchObject({
    goal: draft.goal,
    milestones: [{ title: '新节点', deliverables: [{ title: '样件' }] }],
  });
  const row = await api.workItem.get({ id: d.id });
  expect(row.title).toBe('样件');
  expect(
    await api.workItem.update({
      id: d.id,
      expectedVersion: row.version,
      title: row.title,
      description: '仅更新说明',
    }),
  ).toMatchObject({ title: '样件', description: '仅更新说明' });
});
test.each(['原样', '仅标题首尾空格'])(
  '%s提交不推进基线版本',
  async (variant) => {
    const { api, input, scopeId, draft } = await setup();
    if (variant === '仅标题首尾空格') {
      const row = first(draft.milestones);
      row.title = `  ${row.title}  `;
    }
    await expect(api.baseline.correctText(input)).rejects.toMatchObject({
      cause: { code: 'VALIDATION', message: '没有改动' },
    });
    expect(await api.baseline.versions({ scopeId })).toMatchObject([
      { id: input.expectedBaselineVersionId, versionNo: 1 },
    ]);
  },
);
test.each(['same', 'other'] as const)(
  '只交换资源行顺序时拒绝文字修正（%s）',
  async (grouping) => {
    const { api, input, draft, scopeId } = await setup({
      extraResource: grouping,
    });
    const base = structuredClone(draft);
    draft.resources.reverse();
    await expect(api.baseline.correctText(input)).rejects.toMatchObject({
      cause: { code: 'VALIDATION', message: '文字修正只能改文字' },
    });
    expect(diffDrafts(base, draft)).toMatchObject({
      resources: true,
      textOnly: false,
    });
    expect(await api.baseline.current({ scopeId })).toMatchObject({
      id: input.expectedBaselineVersionId,
      versionNo: 1,
      content: { resources: base.resources },
    });
  },
);

test('实际改了目标也不能通过文字修正重排原有条件', async () => {
  const { api, scopeId, input, draft } = await setup({ secondCondition: true });
  draft.goal = '更新目标';
  first(first(draft.milestones).deliverables).conditions.reverse();
  await expect(api.baseline.correctText(input)).rejects.toMatchObject({
    cause: { code: 'VALIDATION', message: '文字修正只能改文字' },
  });
  expect((await api.baseline.current({ scopeId }))?.id).toBe(
    input.expectedBaselineVersionId,
  );
});

test('同一对象的两行资源文字可以逐行改写，沿用一个旧词不会被当作两行互换', async () => {
  const { api, input, scopeId, draft } = await setup({ extraResource: 'same' });
  const [equipment, venue] = draft.resources;
  if (!equipment || !venue) throw new Error('缺少资源行');
  equipment.text = venue.text;
  venue.text = '借用场地及工装';
  await api.baseline.correctText(input);
  expect((await api.baseline.current({ scopeId }))?.content.resources).toEqual(
    draft.resources,
  );
});

test.each([
  ['带首尾空格', '  样件  ', '样件'],
  ['纯空格', '   ', '   '],
  ['纯空格且草稿回传空串', '   ', ''],
])('只修正目标时保留%s的历史标题', async (_label, original, echo) => {
  const { api, scopeId, input, d } = await setup({
    deliverableTitle: original,
  });
  input.draft.goal = '修正后的目标';
  first(first(input.draft.milestones).deliverables).title = echo;
  const corrected = await api.baseline.correctText(input);
  const current = await api.baseline.current({ scopeId });
  expect(current).toMatchObject({
    id: corrected.id,
    parentVersionId: input.expectedBaselineVersionId,
    versionNo: 2,
    kind: 'text_correction',
    content: {
      goal: input.draft.goal,
      milestones: [{ deliverables: [{ workItemId: d.id, title: original }] }],
    },
  });
  expect(await api.scope.get({ id: scopeId })).toMatchObject({
    goal: input.draft.goal,
  });
  const item = await api.workItem.get({ id: d.id });
  expect(current?.content.milestones[0]?.deliverables[0]?.title).toBe(
    item.title,
  );
  expect(item).toMatchObject({
    title: original,
    status: 'done',
    needsRecheck: false,
    version: d.version,
  });
});

async function applyApprovedDraft({
  api,
  db,
  owner,
  scopeId,
  input,
}: Awaited<ReturnType<typeof setup>>) {
  const { draft, reason } = input;
  await runCommand(
    db,
    { actor: owner, name: 'fixture.apply', input },
    async (c) => {
      await lockScopes(c.tx, [scopeId]);
      const base = await currentBaseline(c.tx, scopeId);
      if (!base) throw new Error('缺少初始基线');
      const content = await resolveDraft(
        c,
        'root_owner',
        scopeId,
        draft,
        base.content,
        reason,
      );
      await syncBaseline(c, 'root_owner', scopeId, base.content, content, {
        reason,
        recheckDone: true,
      });
      return writeBaselineVersion(c, 'root_owner', {
        scopeId,
        content,
        kind: 'change',
        reason,
      });
    },
  );
  const current = await api.baseline.current({ scopeId });
  if (!current) throw new Error('缺少变更后的基线');
  return current.content;
}
test('正式变更只改目标时，已完成交付物保留历史标题和版本且无需复核', async () => {
  const original = '  样件  ';
  const fixture = await setup({ deliverableTitle: original });
  const { api, d, scopeId, draft } = fixture;
  draft.goal = '变更后的目标';
  const after = await applyApprovedDraft(fixture);
  const item = await api.workItem.get({ id: d.id });
  expect(item).toMatchObject({
    title: original,
    status: 'done',
    needsRecheck: false,
    version: d.version,
  });
  expect(first(first(after.milestones).deliverables).title).toBe(item.title);
  expect(await api.scope.get({ id: scopeId })).toMatchObject({
    goal: draft.goal,
  });
});

test.each([
  {
    label: '原文纳入',
    draftTitle: '  样件  ',
    approved: '  样件  ',
    external: false,
    recheck: false,
  },
  {
    label: '改名纳入',
    draftTitle: '样件 二',
    approved: '样件 二',
    external: false,
    recheck: true,
  },
  {
    label: '保留原文并改对外承诺标记',
    draftTitle: '样件',
    approved: '  样件  ',
    external: true,
    recheck: true,
  },
  {
    label: '改名并改对外承诺标记',
    draftTitle: '  样件 二  ',
    approved: '样件 二',
    external: true,
    recheck: true,
  },
])(
  '新纳入已完成交付物：$label',
  async ({ draftTitle, approved, external, recheck }) => {
    const fixture = await setup();
    const { db, scopeId, owner, api, draft } = fixture;
    const d = await makeWorkItem(db, {
      scopeId,
      ownerId: owner.userId,
      type: 'deliverable',
      title: '  样件  ',
      status: 'done',
      doneAt: new Date(),
    });
    draft.deliverables.push({
      workItemId: d.id,
      title: draftTitle,
      isExternalCommitment: external,
      conditions: [],
    });
    const snapshot = first((await applyApprovedDraft(fixture)).deliverables);
    const item = await api.workItem.get({ id: d.id });
    expect(snapshot.title).toBe(item.title);
    expect(snapshot).toMatchObject({
      title: approved,
      isExternalCommitment: external,
    });
    expect(item).toMatchObject({
      status: 'done',
      needsRecheck: recheck,
      isExternalCommitment: external,
    });
  },
);

test('工作项与旧基线仅首尾空格不一致时，按批准原文写回且不置复核', async () => {
  const fixture = await setup({ deliverableTitle: '  样件  ' });
  const { api, db, d, draft } = fixture;
  await db.execute(sql`update work_items set title='样件' where id=${d.id}`);
  draft.goal = '调整目标';
  const after = await applyApprovedDraft(fixture);
  const item = await api.workItem.get({ id: d.id });
  expect(first(first(after.milestones).deliverables).title).toBe(item.title);
  expect(item).toMatchObject({
    title: '  样件  ',
    needsRecheck: false,
    status: 'done',
  });
});

test('无旧基线时使用当前范围文字作为校验原值', async () => {
  const db = testDb();
  const owner = await makeUser(db, { mustChangePassword: false });
  const goal = '字'.repeat(20001);
  const scope = await makeProject(db, { rootOwnerId: owner.userId, goal });
  const draft: BaselineDraft = {
    goal,
    scopeText: '范围',
    acceptanceRequirements: '',
    milestones: [],
    deliverables: [],
    resources: [],
    releaseConditions: [],
  };
  const resolve = () =>
    runCommand(
      db,
      { actor: owner, name: 'fixture.resolve', input: draft },
      async (c) => {
        await lockScopes(c.tx, [scope.id]);
        return resolveDraft(c, 'root_owner', scope.id, draft, null, '纳入范围');
      },
    );
  expect((await resolve()).goal).toBe(goal);
  draft.goal += '新';
  await expect(resolve()).rejects.toMatchObject({ code: 'VALIDATION' });
});
