import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { asc, eq, inArray, sql } from 'drizzle-orm';
import { beforeAll, expect, test, vi } from 'vitest';
import { auditEvents, notifications } from '../../src/core/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import {
  cancel as cancelDependency,
  create,
} from '../../src/modules/dependencies/service.js';
import { importBatches } from '../../src/modules/files/schema.js';
import { loadMapping } from '../../src/modules/importer/mapping.js';
import { runImport } from '../../src/modules/importer/run.js';
import { users } from '../../src/modules/org/schema.js';
import { weeklyPlanItems } from '../../src/modules/plans/schema.js';
import {
  create as createWeeklyPlan,
  listWeek,
} from '../../src/modules/plans/service.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { create as createRecord } from '../../src/modules/records/service.js';
import { executePlan } from '../../src/modules/restructure/execute.js';
import {
  loadPlan,
  type RestructurePlan,
  resolvePlan,
} from '../../src/modules/restructure/plan.js';
import { get as getRisk } from '../../src/modules/risks/service.js';
import {
  products,
  projectItemRefs,
  scopeMembers,
  scopes,
} from '../../src/modules/scopes/schema.js';
import { addMember, updateScope } from '../../src/modules/scopes/service.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { moveItem, updateItem } from '../../src/modules/workitems/service.js';
import { ownerDb, testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const planFile = fixture('restructure-plan.json');
const workspaceTempPrefix = fileURLToPath(
  new URL('../../.restructure-test-', import.meta.url),
);
const runFile = promisify(execFile);
let admin: Awaited<ReturnType<typeof makeUser>>;
let reviewer: Awaited<ReturnType<typeof makeUser>>;
const adminName = '虚构重组管理员';
const reviewerName = '虚构重组验收负责人';

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error('缺少预期的合成测试数据');
  return value;
}

beforeAll(async () => {
  admin = await makeUser(testDb(), {
    loginName: 'synthetic-admin',
    displayName: adminName,
    roles: ['admin'],
  });
  reviewer = await makeUser(testDb(), { displayName: reviewerName });
  const temp = await mkdtemp(workspaceTempPrefix);
  vi.stubEnv('ATTACHMENTS_DIR', temp);
  try {
    await runImport(testDb(), {
      file: fixture('oa-sample.json'),
      mapping: await loadMapping(fixture('oa-mapping.yaml')),
      dryRun: false,
      actor: admin,
      synthetic: true,
    });
  } finally {
    vi.unstubAllEnvs();
    await rm(temp, { recursive: true });
  }
});

async function snapshot() {
  return Promise.all(
    [
      products,
      scopes,
      scopeMembers,
      workItems,
      dependencies,
      users,
      auditEvents,
    ].map((table) => ownerDb().select().from(table).orderBy(asc(table.id))),
  );
}

async function expectErrors(plan: RestructurePlan) {
  const before = await snapshot();
  const result = await resolvePlan(ownerDb(), plan);
  expect(await snapshot()).toEqual(before);
  if (!('errors' in result)) throw new Error('预期 dry-run 报错');
  return result.errors;
}

async function resolveSteps(plan: RestructurePlan) {
  const before = await snapshot();
  const result = await ownerDb().transaction((q) => resolvePlan(q, plan), {
    accessMode: 'read only',
  });
  expect(await snapshot()).toEqual(before);
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  return result.steps;
}

function runCli(file = planFile, actor = 'synthetic-admin', dryRun = true) {
  return runFile(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/cli/restructure.ts',
      '--plan',
      file,
      '--actor',
      actor,
      ...(dryRun ? ['--dry-run'] : []),
    ],
    {
      env: {
        ...process.env,
        DATABASE_URL: testDb().$client.options.connectionString,
      },
    },
  );
}

async function withPlanFile<T>(
  plan: unknown,
  action: (file: string) => Promise<T>,
) {
  const temp = await mkdtemp(workspaceTempPrefix);
  try {
    const file = join(temp, 'plan.json');
    await writeFile(file, JSON.stringify(plan));
    return await action(file);
  } finally {
    await rm(temp, { recursive: true });
  }
}

async function expectCliError(file: string, actor: string, diagnostic: RegExp) {
  const before = await snapshot();
  const result = await runCli(file, actor).then(
    () => {
      throw new Error('预期 CLI 以非零退出码结束');
    },
    (error: unknown) => error,
  );
  expect(result).toMatchObject({ code: 1, stdout: expect.any(String) });
  if (
    typeof result !== 'object' ||
    result === null ||
    !('stdout' in result) ||
    typeof result.stdout !== 'string'
  ) {
    throw new Error('CLI 未返回 JSON');
  }
  expect(JSON.parse(result.stdout)).toEqual({
    dryRun: true,
    steps: [],
    errors: expect.arrayContaining([expect.stringMatching(diagnostic)]),
  });
  expect(await snapshot()).toEqual(before);
}

function itemsOnly(plan: RestructurePlan, ...keys: string[]) {
  plan.items = plan.items.filter((item) => keys.includes(item.key));
  plan.dependencies = [];
  return plan;
}

test('a valid plan dry-runs into ordered steps without writing anything', async () => {
  const before = await snapshot();
  const result = await ownerDb().transaction(
    (q) => resolvePlan(q, loadPlan(planFile)),
    { accessMode: 'read only' },
  );
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  const steps = result.steps.map(({ kind, key }) => `${kind}:${key}`);
  const precedes = (first: string, second: string) => {
    expect(steps).toContain(first);
    expect(steps).toContain(second);
    expect(steps.indexOf(first)).toBeLessThan(steps.indexOf(second));
  };
  precedes('createProduct:product', 'createScope:release');
  precedes('createScope:release', 'activateScope:release');
  precedes('activateScope:release', 'addMember:release');
  precedes('renameScope:OA 历史归档', 'createItem:trash');
  precedes('createItem:delivery', 'moveItem:restore-leaf');
  precedes('moveItem:restore-leaf', 'setStatus:delivery');
  precedes('moveItem:restore-leaf', 'moveItem:archive-middle');
  precedes('createItem:trash', 'moveItem:archive-middle');
  precedes('moveItem:archive-middle', 'cancelItem:archive-middle');
  expect(result.steps.at(-1)?.kind).toBe('createDependency');
  expect(
    result.steps.find(
      (step) => step.kind === 'createItem' && step.key === 'delivery',
    ),
  ).toMatchObject({
    fields: { ownerId: admin.userId, acceptanceOwnerId: reviewer.userId },
  });

  const { stdout } = await runCli();
  expect(JSON.parse(stdout)).toMatchObject({
    dryRun: true,
    steps: result.steps.map(({ kind, key }) => ({ kind, key })),
    errors: [],
  });
  const [leaf] = await ownerDb()
    .select()
    .from(workItems)
    .where(eq(workItems.sourceId, 'task-leaf'));
  const importedLeaf = required(leaf);
  const [previousOwner] = await ownerDb()
    .select({ name: users.displayName })
    .from(users)
    .where(eq(users.id, importedLeaf.ownerId));
  expect(JSON.parse(stdout).steps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'moveItem',
        key: 'restore-leaf',
        itemId: importedLeaf.id,
        from: {
          scope: expect.objectContaining({ id: importedLeaf.scopeId }),
          parent: expect.objectContaining({ id: importedLeaf.parentId }),
        },
        to: {
          scope: expect.objectContaining({ key: 'release' }),
          parent: expect.objectContaining({ key: 'delivery' }),
        },
      }),
      expect.objectContaining({
        kind: 'createItem',
        key: 'delivery',
        acceptanceOwner: { id: reviewer.userId, name: reviewerName },
      }),
      expect.objectContaining({
        kind: 'updateItem',
        key: 'restore-leaf',
        itemId: importedLeaf.id,
        before: {
          title: '虚构三层任务',
          owner: {
            id: importedLeaf.ownerId,
            name: required(previousOwner).name,
          },
        },
        after: {
          title: '虚构迁入版本的三层任务',
          owner: { id: admin.userId, name: adminName },
        },
      }),
      expect.objectContaining({
        kind: 'cancelItem',
        key: 'archive-middle',
        status: 'cancelled',
        reason: 'OA 任务重组归档',
        position: {
          scope: expect.objectContaining({ id: importedLeaf.scopeId }),
          parent: expect.objectContaining({ key: 'trash' }),
        },
      }),
      expect.objectContaining({
        kind: 'setStatus',
        key: 'delivery',
        status: 'done',
        position: {
          scope: expect.objectContaining({ key: 'release' }),
          parent: null,
        },
      }),
      expect.objectContaining({
        kind: 'createDependency',
        upstream: expect.objectContaining({ id: importedLeaf.id }),
        downstream: expect.objectContaining({ key: 'delivery' }),
      }),
    ]),
  );
  expect(await snapshot()).toEqual(before);
});

test('unknown, duplicate or departed owner names are reported before any write', async () => {
  const plan = loadPlan(planFile);
  required(plan.scopes[0]).rootOwner = '虚构不存在';
  required(plan.items[0]).owner = '虚构甲';
  required(plan.items[1]).owner = '虚构离职成员';
  const errors = await expectErrors(plan);
  expect(errors).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/虚构不存在.*不存在/),
      expect.stringMatching(/虚构甲.*同名.*候选/),
      expect.stringMatching(/虚构离职成员.*离职/),
    ]),
  );
});

test('members listed on a new release are added after it is created and activated, each with an audit', async () => {
  const db = testDb();
  const secondName = '虚构版本协作者';
  const second = await makeUser(db, { displayName: secondName });
  const plan = projectPlan('虚构成员草稿项目');
  required(plan.scopes[0]).members = [reviewerName];
  plan.products.push({ key: 'product', name: '虚构成员产品' });
  plan.scopes.push({
    key: 'release',
    kind: 'release',
    name: '虚构成员版本',
    product: 'product',
    rootOwner: adminName,
    activate: true,
    members: [reviewerName, secondName],
  });
  const { stdout, stderr } = await runFormal(plan);
  const member = { id: reviewer.userId, name: reviewerName };
  const scope = { key: 'release', label: '虚构成员版本' };
  expect(JSON.parse(stdout)).toMatchObject({
    done: 7,
    skipped: 0,
    errors: [],
    steps: [
      { kind: 'createProduct' },
      { kind: 'createScope', key: 'project' },
      {
        kind: 'addMember',
        scope: { key: 'project', label: '虚构成员草稿项目' },
        member,
      },
      { kind: 'createScope', key: 'release' },
      { kind: 'activateScope', key: 'release' },
      { kind: 'addMember', scope, member, result: 'done' },
      {
        kind: 'addMember',
        scope,
        member: { id: second.userId, name: secondName },
        result: 'done',
      },
    ],
  });
  for (const name of [reviewerName, secondName]) {
    expect(stderr).toContain(`已完成 addMember:release → ${name}`);
  }
  const [release] = await db
    .select()
    .from(scopes)
    .where(eq(scopes.name, scope.label));
  const memberships = await db
    .select()
    .from(scopeMembers)
    .where(eq(scopeMembers.scopeId, required(release).id));
  expect(memberships.map((row) => row.userId).sort()).toEqual(
    [reviewer.userId, second.userId].sort(),
  );
  const audits = await db
    .select()
    .from(auditEvents)
    .where(
      inArray(
        auditEvents.objectId,
        memberships.map((row) => row.id),
      ),
    );
  expect(audits).toHaveLength(2);
  for (const { id, userId, scopeId } of memberships) {
    expect(audits).toContainEqual(
      expect.objectContaining({
        action: 'scope.addMember',
        actorId: admin.userId,
        objectId: id,
        after: expect.objectContaining({ scopeId, userId }),
      }),
    );
  }
});

test('a rerun skips members that already exist and writes no new audit', async () => {
  const plan = projectPlan('虚构重跑成员项目');
  required(plan.scopes[0]).members = [reviewerName];
  expect(JSON.parse((await runFormal(plan)).stdout)).toMatchObject({
    done: 2,
    skipped: 0,
  });
  const before = await snapshot();
  expect(JSON.parse((await runFormal(plan)).stdout)).toMatchObject({
    done: 0,
    skipped: 2,
    steps: [],
    errors: [],
  });
  expect(await snapshot()).toEqual(before);
});

test('unknown, ambiguous, departed, duplicate or root-owner members are reported before any write', async () => {
  const name = '虚构校验成员项目';
  const plan = projectPlan(name);
  const scope = required(plan.scopes[0]);
  scope.members = [
    ` ${reviewerName}`,
    '虚构甲',
    '虚构离职成员',
    reviewerName,
    reviewerName,
    adminName,
  ];
  const other = '虚构校验成员另一个项目';
  plan.scopes.push({
    ...scope,
    key: 'other',
    name: other,
    rootOwner: '虚构甲',
    members: ['虚构甲'],
  });
  const errors = await expectErrors(plan);
  function memberError(scopeName: string, memberName: string) {
    return required(
      errors.find(
        (error) =>
          error.includes(scopeName) && error.includes(`成员「${memberName}」`),
      ),
    );
  }
  expect(memberError(name, ` ${reviewerName}`)).toContain('不存在');
  expect(memberError(name, reviewerName)).toContain('重复');
  expect(memberError(name, adminName)).toContain('根负责人');
  expect(errors).toContainEqual(expect.stringMatching(/^负责人「虚构甲」同名/));
  for (const memberName of ['虚构甲', '虚构离职成员']) {
    const message = memberError(name, memberName);
    expect(message).toContain(memberName === '虚构甲' ? '同名' : '已离职');
    const candidates = await testDb()
      .select()
      .from(users)
      .where(eq(users.displayName, memberName));
    for (const { id, loginName } of candidates) {
      expect(message).toContain(`${loginName}（${id}）`);
    }
  }
  expect(memberError(other, '虚构甲')).toContain('同名');
});

test('existing members not listed in the plan are left alone', async () => {
  const db = testDb();
  const project = await makeProject(db, { rootOwnerId: admin.userId });
  const unlisted = await makeUser(db);
  const existing = await addMember(db, admin, {
    scopeId: project.id,
    userId: unlisted.userId,
  });
  const plan = projectPlan(project.name);
  required(plan.scopes[0]).members = [reviewerName];
  const { stdout } = await runFormal(plan);
  expect(JSON.parse(stdout)).toMatchObject({
    done: 1,
    skipped: 1,
    steps: [
      { kind: 'addMember', scope: { id: project.id, label: project.name } },
    ],
  });
  const rows = await db
    .select()
    .from(scopeMembers)
    .where(eq(scopeMembers.scopeId, project.id));
  expect(rows).toHaveLength(2);
  expect(rows).toContainEqual(existing);
});

test.each(['departed', 'ambiguous'] as const)(
  'execution skips a newly present member and stops at a now %s member',
  async (change) => {
    const db = testDb();
    const project = await makeProject(db, { rootOwnerId: admin.userId });
    const name = `虚构复核成员-${change}`;
    const target = await makeUser(db, { displayName: name });
    const plan = projectPlan(project.name);
    required(plan.scopes[0]).members = [reviewerName, name];
    plan.scopes.push({
      key: 'later',
      kind: 'project',
      name: `虚构后续项目-${change}`,
      rootOwner: adminName,
    });
    const resolved = await resolvePlan(db, plan);
    if ('errors' in resolved) throw new Error(resolved.errors.join('\n'));
    await addMember(db, admin, {
      scopeId: project.id,
      userId: reviewer.userId,
    });
    if (change === 'departed') {
      await db
        .update(users)
        .set({ status: 'departed' })
        .where(eq(users.id, target.userId));
    } else {
      await makeUser(db, { displayName: name });
    }
    const before = await snapshot();
    const progress = vi.spyOn(console, 'error');
    try {
      expect(await executePlan(db, admin, resolved)).toMatchObject({
        done: 0,
        skipped: 2,
        stepResults: ['skipped', 'failed'],
        failedAt: {
          stepNumber: 2,
          kind: 'addMember',
          step: `addMember:project → ${name}`,
          error: expect.stringContaining(name),
        },
      });
      expect(progress).toHaveBeenCalledWith(
        `已跳过 addMember:project → ${reviewerName}`,
      );
      expect(await snapshot()).toEqual(before);
    } finally {
      progress.mockRestore();
    }
  },
);

test('duplicate scope or item names at one location are rejected', async () => {
  const plan = loadPlan(planFile);
  plan.scopes.push({ ...required(plan.scopes[0]), key: 'duplicate-release' });
  plan.items.push({ ...required(plan.items[2]), key: 'duplicate-trash' });
  const errors = await expectErrors(plan);
  expect(errors).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/虚构版本.*重名.*release.*duplicate-release/),
      expect.stringMatching(/任务删除迁移.*重名.*trash.*duplicate-trash/),
    ]),
  );
});

test('an OA task id that was never imported is reported', async () => {
  const plan = loadPlan(planFile);
  required(plan.items[1]).oaTaskId = 'task-never-imported';
  expect(await expectErrors(plan)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/task-never-imported.*未导入/),
    ]),
  );
});

test('a container moved to the archive before its children are moved elsewhere is rejected', async () => {
  const plan = loadPlan(planFile);
  plan.items = plan.items.filter((item) => item.key !== 'restore-leaf');
  plan.dependencies = [];
  expect(await expectErrors(plan)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/archive-middle.*子项.*task-leaf/),
    ]),
  );
});

test('a dependency that would form a cycle is reported in dry-run', async () => {
  const plan = loadPlan(planFile);
  const middle = required(
    plan.items.find(({ key }) => key === 'archive-middle'),
  );
  middle.parent = undefined;
  middle.status = undefined;
  plan.dependencies.push({
    upstream: 'delivery',
    downstream: 'archive-middle',
  });
  const db = testDb();
  const imported = await db
    .select()
    .from(workItems)
    .where(
      inArray(workItems.sourceId, ['task-middle', 'task-left', 'task-leaf']),
    );
  const idOf = (sourceId: string) =>
    required(imported.find((item) => item.sourceId === sourceId)).id;
  // 经过未出现在执行表中的既有节点，连接两条拟新增的边。
  const first = await create(db, admin, {
    upstreamId: idOf('task-middle'),
    downstreamId: idOf('task-left'),
  });
  const second = await create(db, admin, {
    upstreamId: idOf('task-left'),
    downstreamId: idOf('task-leaf'),
  });
  expect(await expectErrors(plan)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/delivery.*archive-middle.*循环/),
    ]),
  );
  for (const dependency of [first, second]) {
    await cancelDependency(db, admin, {
      id: dependency.id,
      expectedVersion: dependency.version,
      reason: '清理虚构查环依赖',
    });
  }
});

test.each(['upstream', 'downstream'] as const)(
  'dry-run rejects a dependency with a %s that will be cancelled',
  async (end) => {
    const plan = loadPlan(planFile);
    required(plan.dependencies[0])[end] = 'archive-middle';
    expect(await expectErrors(plan)).toEqual([
      expect.stringMatching(/依赖.*archive-middle.*cancelled/),
    ]);
  },
);

test('dry-run rejects a dependency on an already-cancelled item with no requested status', async () => {
  const db = testDb();
  const project = await makeProject(db, { rootOwnerId: admin.userId });
  const cancelled = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: admin.userId,
    title: '虚构已取消任务',
    status: 'cancelled',
    cancelReason: '虚构取消原因',
  });
  const plan = projectPlan(project.name);
  plan.items = [
    {
      key: 'existing',
      scope: 'project',
      type: 'task',
      title: cancelled.title,
      owner: adminName,
    },
    {
      key: 'new',
      scope: 'project',
      type: 'task',
      title: '虚构新任务',
      owner: adminName,
    },
  ];
  plan.dependencies = [{ upstream: 'existing', downstream: 'new' }];
  expect(await expectErrors(plan)).toEqual([
    expect.stringMatching(/依赖.*existing.*cancelled/),
  ]);
});

test('ambiguous database matches list their candidates before any write', async () => {
  const db = testDb();
  const [firstProduct, secondProduct] = await db
    .insert(products)
    .values([{ name: '虚构同名产品' }, { name: '虚构同名产品' }])
    .returning();
  const first = await makeRelease(db, {
    name: '虚构同名版本',
    productId: firstProduct?.id,
    rootOwnerId: admin.userId,
  });
  const second = await makeRelease(db, {
    name: '虚构同名版本',
    productId: firstProduct?.id,
    rootOwnerId: admin.userId,
  });
  const project = await makeProject(db, {
    name: '虚构查重项目',
    rootOwnerId: admin.userId,
  });
  const itemA = await makeWorkItem(db, {
    scopeId: project.id,
    title: '虚构同名工作项',
    ownerId: admin.userId,
  });
  const itemB = await makeWorkItem(db, {
    scopeId: project.id,
    title: '虚构同名工作项',
    ownerId: admin.userId,
  });
  const errors = (
    await expectErrors({
      products: [{ key: 'product', name: '虚构同名产品' }],
      scopes: [
        {
          key: 'release',
          name: '虚构同名版本',
          kind: 'release',
          product: 'product',
          rootOwner: '虚构重组管理员',
        },
        {
          key: 'project',
          name: '虚构查重项目',
          kind: 'project',
          rootOwner: '虚构重组管理员',
        },
      ],
      renameScopes: [],
      items: [
        {
          key: 'duplicate',
          scope: 'project',
          type: 'task',
          title: '虚构同名工作项',
          owner: '虚构重组管理员',
        },
      ],
      dependencies: [],
    })
  ).join('\n');
  for (const id of [
    firstProduct?.id,
    secondProduct?.id,
    first.id,
    second.id,
    itemA.id,
    itemB.id,
  ]) {
    expect(errors).toContain(id);
  }
  // OA 来源匹配和创建路径上的同名冲突也应同时报告。
  await makeWorkItem(db, {
    scopeId: project.id,
    title: '虚构 OA 冲突',
    ownerId: admin.userId,
  });
  const [oa] = await db
    .select({ id: workItems.id })
    .from(workItems)
    .where(eq(workItems.sourceId, 'task-left'));
  expect(
    await expectErrors({
      products: [],
      scopes: [
        {
          key: 'project',
          name: '虚构查重项目',
          kind: 'project',
          rootOwner: '虚构重组管理员',
        },
      ],
      renameScopes: [],
      items: [
        {
          key: 'moved',
          scope: 'project',
          title: '虚构 OA 冲突',
          type: 'task',
          owner: '虚构重组管理员',
          oaTaskId: 'task-left',
        },
      ],
      dependencies: [],
    }),
  ).toEqual(expect.arrayContaining([expect.stringContaining(required(oa).id)]));
});

test('an active and a departed account sharing the exact name are ambiguous', async () => {
  const active = await makeUser(testDb(), { displayName: '虚构在离同名' });
  const departed = await makeUser(testDb(), {
    displayName: '虚构在离同名',
    status: 'departed',
  });
  const plan = loadPlan(planFile);
  required(plan.scopes[0]).rootOwner = '虚构在离同名';
  const match = required(
    (await expectErrors(plan)).find((error) => error.includes('虚构在离同名')),
  );
  expect(match).toContain(active.userId);
  expect(match).toContain(departed.userId);
});

test('a new row cannot adopt an OA item that shares its title and location', async () => {
  const project = await makeProject(testDb(), { rootOwnerId: admin.userId });
  const oa = await makeWorkItem(testDb(), {
    scopeId: project.id,
    ownerId: admin.userId,
    title: '虚构不能按名称认领的任务',
    source: 'oa',
    sourceId: 'synthetic-adoption',
  });
  const errors = await expectErrors({
    products: [],
    scopes: [
      {
        key: 'project',
        kind: 'project',
        name: project.name,
        rootOwner: adminName,
      },
    ],
    renameScopes: [],
    items: [
      {
        key: 'new',
        scope: 'project',
        title: oa.title,
        type: 'task',
        owner: adminName,
        status: 'cancelled',
      },
    ],
    dependencies: [],
  });
  expect(errors).toEqual(
    expect.arrayContaining([
      expect.stringMatching(
        /虚构不能按名称认领的任务.*重名.*synthetic-adoption/,
      ),
      expect.stringContaining(oa.id),
    ]),
  );
});

test('containers staying in place can exchange their children', async () => {
  const db = testDb();
  const project = await makeProject(db, { rootOwnerId: admin.userId });
  const base = { scopeId: project.id, ownerId: admin.userId, source: 'oa' };
  const left = await makeWorkItem(db, {
    ...base,
    type: 'work_package',
    sourceId: 'swap-left',
  });
  const right = await makeWorkItem(db, {
    ...base,
    type: 'work_package',
    sourceId: 'swap-right',
  });
  const leftChild = await makeWorkItem(db, {
    ...base,
    parentId: left.id,
    sourceId: 'swap-left-child',
  });
  const rightChild = await makeWorkItem(db, {
    ...base,
    parentId: right.id,
    sourceId: 'swap-right-child',
  });
  const steps = await resolveSteps({
    products: [],
    scopes: [
      {
        key: 'project',
        kind: 'project',
        name: project.name,
        rootOwner: adminName,
      },
    ],
    renameScopes: [],
    items: [
      {
        key: 'left',
        title: left.title,
        type: left.type,
        oaTaskId: 'swap-left',
      },
      {
        key: 'right',
        title: right.title,
        type: right.type,
        oaTaskId: 'swap-right',
      },
      {
        key: 'left-child',
        title: leftChild.title,
        type: leftChild.type,
        oaTaskId: 'swap-left-child',
        parent: 'right',
      },
      {
        key: 'right-child',
        title: rightChild.title,
        type: rightChild.type,
        oaTaskId: 'swap-right-child',
        parent: 'left',
      },
    ].map((item) => ({ ...item, scope: 'project', owner: adminName })),
    dependencies: [],
  });
  expect(steps).toHaveLength(2);
  expect(steps).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'moveItem',
        itemId: leftChild.id,
        parent: expect.objectContaining({ id: right.id }),
      }),
      expect.objectContaining({
        kind: 'moveItem',
        itemId: rightChild.id,
        parent: expect.objectContaining({ id: left.id }),
      }),
    ]),
  );
});

test.each([undefined, 'done'] as const)(
  'an archive row requires an explicit cancelled status (given %s)',
  async (status) => {
    const plan = itemsOnly(loadPlan(planFile), 'archive-middle', 'trash');
    const archived = required(plan.items[0]);
    archived.oaTaskId = 'task-leaf';
    archived.title = '虚构三层任务';
    archived.scope = 'release';
    archived.status = status;
    required(plan.items[1]).scope = 'release';
    expect(await expectErrors(plan)).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/archive-middle.*归档.*cancelled/),
      ]),
    );
  },
);

test.each([
  [undefined, 'OA 任务重组'],
  ['虚构普通取消原因', '虚构普通取消原因'],
] as const)(
  'ordinary cancellation allows a container to retain its children (reason %s)',
  async (cancelReason, reason) => {
    const plan = itemsOnly(loadPlan(planFile));
    plan.items = [
      {
        key: 'ordinary',
        scope: 'OA 历史归档',
        type: 'work_package',
        title: '虚构根任务',
        owner: adminName,
        status: 'cancelled',
        oaTaskId: 'task-root',
        cancelReason,
      },
    ];
    expect(
      await withPlanFile(plan, (file) => resolveSteps(loadPlan(file))),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'cancelItem',
          key: 'ordinary',
          reason,
        }),
      ]),
    );
  },
);

test('ordinary project renames are rejected by the CLI schema and by preflight', async () => {
  const project = await makeProject(testDb(), { rootOwnerId: admin.userId });
  const plan = itemsOnly(loadPlan(planFile));
  plan.renameScopes = [
    { existingName: project.name, newName: '虚构普通项目的新名称' },
  ];
  await withPlanFile(plan, (file) =>
    expectCliError(
      file,
      'synthetic-admin',
      /renameScopes\.0\.existingName.*默认项目/,
    ),
  );
  expect(await expectErrors(plan)).toEqual(
    expect.arrayContaining([expect.stringMatching(/只允许.*默认项目/)]),
  );
});

test('a reused active scope must have the root owner named in the plan', async () => {
  const departed = await makeUser(testDb(), {
    displayName: '虚构已离职根负责人',
    status: 'departed',
  });
  const project = await makeProject(testDb(), {
    rootOwnerId: departed.userId,
    status: 'active',
  });
  const plan = itemsOnly(loadPlan(planFile));
  plan.scopes = [
    {
      key: 'existing',
      kind: 'project',
      name: project.name,
      rootOwner: adminName,
      activate: true,
    },
  ];
  const mismatch = required(
    (await expectErrors(plan)).find((error) => error.includes('根负责人')),
  );
  for (const part of [
    project.name,
    departed.userId,
    admin.userId,
    '虚构已离职根负责人',
    adminName,
  ]) {
    expect(mismatch).toContain(part);
  }
});

test('new and converted milestones each require an explicit acceptance owner', async () => {
  const plan = itemsOnly(loadPlan(planFile), 'delivery', 'restore-leaf');
  const conversion = required(
    plan.items.find((item) => item.key === 'restore-leaf'),
  );
  const delivery = required(plan.items.find((item) => item.key === 'delivery'));
  conversion.type = 'milestone';
  delivery.acceptanceOwner = undefined;
  expect(await expectErrors(plan)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/delivery.*验收负责人/),
      expect.stringMatching(/restore-leaf.*验收负责人/),
    ]),
  );
  conversion.acceptanceOwner = reviewerName;
  delivery.acceptanceOwner = reviewerName;
  expect(await resolveSteps(plan)).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        kind: 'updateItem',
        key: 'restore-leaf',
        fields: expect.objectContaining({
          type: 'milestone',
          acceptanceOwnerId: reviewer.userId,
        }),
      }),
    ]),
  );
});

test('an existing milestone keeps its acceptance owner when its work owner changes', async () => {
  const db = testDb();
  const project = await makeProject(db, { rootOwnerId: admin.userId });
  const milestone = await makeWorkItem(db, {
    scopeId: project.id,
    type: 'milestone',
    ownerId: reviewer.userId,
    acceptanceOwnerId: reviewer.userId,
  });
  const plan: RestructurePlan = {
    products: [],
    scopes: [
      {
        key: 'project',
        kind: 'project',
        name: project.name,
        rootOwner: adminName,
      },
    ],
    renameScopes: [],
    items: [
      {
        key: 'milestone',
        scope: 'project',
        type: 'milestone',
        title: milestone.title,
        owner: adminName,
      },
    ],
    dependencies: [],
  };
  const steps = await resolveSteps(plan);
  expect(steps).toMatchObject([
    {
      kind: 'updateItem',
      itemId: milestone.id,
      fields: { ownerId: admin.userId },
    },
  ]);
  expect(steps[0]).not.toMatchObject({
    fields: { acceptanceOwnerId: expect.anything() },
  });
  required(plan.items[0]).acceptanceOwner = adminName;
  expect(await expectErrors(plan)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(
        /已有验收负责人.*虚构重组验收负责人.*虚构重组管理员.*不一致/,
      ),
    ]),
  );
});

test('a parent cycle and reversed item dates appear in the same report', async () => {
  const plan = itemsOnly(loadPlan(planFile), 'archive-middle', 'trash');
  required(plan.items.find((item) => item.key === 'trash')).parent =
    'archive-middle';
  const item = required(plan.items[0]);
  item.startDate = '2026-11-23';
  item.dueDate = '2026-11-22';
  expect(await expectErrors(plan)).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/父子关系.*循环/),
      expect.stringMatching(/archive-middle.*截止日期不能早于开始日期/),
    ]),
  );
});

test('CLI rejects impossible dates and a version status field from JSON', async () => {
  const plan = loadPlan(planFile);
  required(plan.items[0]).dueDate = '2026-02-30';
  await withPlanFile(plan, (file) =>
    expectCliError(file, 'synthetic-admin', /items\.0\.dueDate/),
  );
  await withPlanFile(
    {
      ...loadPlan(planFile),
      scopes: [{ ...required(plan.scopes[0]), status: 'published' }],
    },
    (file) => expectCliError(file, 'synthetic-admin', /scopes\.0.*status/),
  );
});

test('CLI rejects non-admin and departed actors with JSON and exit code 1', async () => {
  const departed = await makeUser(testDb(), {
    roles: ['admin'],
    status: 'departed',
  });
  await expectCliError(planFile, reviewer.userId, /操作者必须是管理员/);
  await expectCliError(planFile, departed.userId, /操作者.*离职/);
});

test('only the import batch default can be matched by the old or new project name', async () => {
  const [source] = await testDb()
    .select()
    .from(scopes)
    .where(eq(scopes.name, 'OA 迁入'));
  const original = required(source);
  const renamed = await updateScope(testDb(), admin, {
    id: original.id,
    expectedVersion: original.version,
    name: 'OA 历史归档',
  });
  try {
    const plan = itemsOnly(loadPlan(planFile), 'trash');
    plan.products = [];
    plan.scopes = [];
    expect(await resolveSteps(plan)).toMatchObject([
      { kind: 'createItem', key: 'trash', scope: { id: original.id } },
    ]);
    const unrelated = await makeProject(testDb(), {
      rootOwnerId: admin.userId,
    });
    const wrongTarget = itemsOnly(loadPlan(planFile));
    required(wrongTarget.renameScopes[0]).newName = unrelated.name;
    const namesake = await makeProject(testDb(), {
      name: original.name,
      rootOwnerId: admin.userId,
    });
    try {
      const wrongSource = {
        ...wrongTarget,
        renameScopes: [
          { existingName: original.name, newName: '虚构空闲的改名目标' },
        ],
      };
      expect(await expectErrors(wrongSource)).toEqual(
        expect.arrayContaining([expect.stringMatching(/导入批次.*默认项目/)]),
      );
      expect(await expectErrors(wrongTarget)).toEqual(
        expect.arrayContaining([expect.stringMatching(/导入批次.*默认项目/)]),
      );
    } finally {
      await updateScope(testDb(), admin, {
        id: namesake.id,
        expectedVersion: namesake.version,
        name: '虚构与默认项目重名的普通项目',
      });
    }
  } finally {
    await updateScope(testDb(), admin, {
      id: original.id,
      expectedVersion: renamed.version,
      name: original.name,
    });
  }
});

test('a pending rename stops if the import batch default changes after preflight', async () => {
  const db = testDb();
  const [row] = await db.select().from(importBatches);
  const batch = required(row);
  const plan = itemsOnly(loadPlan(planFile));
  plan.products = [];
  plan.scopes = [];
  const resolved = await db.transaction((q) => resolvePlan(q, plan), {
    accessMode: 'read only',
  });
  if ('errors' in resolved) throw new Error(resolved.errors.join('\n'));
  const other = await makeProject(db, { rootOwnerId: admin.userId });
  const setBatchDefault = (defaultScopeId: string | null) =>
    ownerDb()
      .update(importBatches)
      .set({ defaultScopeId })
      .where(eq(importBatches.id, batch.id));
  await setBatchDefault(other.id);
  const before = await snapshot();
  try {
    expect(await executePlan(db, admin, resolved)).toMatchObject({
      done: 0,
      failedAt: {
        step: 'renameScope:OA 历史归档',
        error: expect.stringMatching(/默认项目.*预检/),
      },
    });
    expect(await snapshot()).toEqual(before);
  } finally {
    await setBatchDefault(batch.defaultScopeId);
    // 旧执行器可能已经写入，恢复共享测试数据后再运行下一项。
    const [scope] = await db
      .select()
      .from(scopes)
      .where(eq(scopes.id, required(batch.defaultScopeId ?? undefined)));
    if (scope && scope.name !== 'OA 迁入') {
      await updateScope(db, admin, {
        id: scope.id,
        expectedVersion: scope.version,
        name: 'OA 迁入',
      });
    }
  }
});

test('CLI previews unlisted descendants carried by a cross-scope move', async () => {
  const imported = await testDb()
    .select()
    .from(workItems)
    .where(
      inArray(workItems.sourceId, [
        'task-root',
        'task-middle',
        'task-left',
        'task-left-child',
      ]),
    );
  const root = required(imported.find((row) => row.sourceId === 'task-root'));
  const middle = required(
    imported.find((row) => row.sourceId === 'task-middle'),
  );
  const sibling = required(
    imported.find((row) => row.sourceId === 'task-left'),
  );
  const grandchild = required(
    imported.find((row) => row.sourceId === 'task-left-child'),
  );
  const unlisted = await makeWorkItem(testDb(), {
    scopeId: root.scopeId,
    parentId: middle.id,
    ownerId: admin.userId,
    title: '虚构随显式父项迁移的未列入任务',
  });
  const plan = itemsOnly(loadPlan(planFile), 'delivery', 'restore-leaf');
  plan.items.push(
    {
      key: 'moving-root',
      scope: 'release',
      parent: 'delivery',
      type: root.type,
      title: root.title,
      owner: adminName,
      oaTaskId: 'task-root',
    },
    {
      key: 'listed-middle',
      scope: 'release',
      parent: 'moving-root',
      type: middle.type,
      title: '虚构迁移后中间父项',
      owner: adminName,
      oaTaskId: 'task-middle',
    },
  );
  const before = await snapshot();
  const { stdout } = await withPlanFile(plan, (file) => runCli(file));
  const { steps, errors } = JSON.parse(stdout);
  expect(errors).toEqual([]);
  const carriedItems = required(
    steps.find(
      (step: { kind: string; key: string }) =>
        step.kind === 'moveItem' && step.key === 'moving-root',
    ),
  ).carriedItems;
  expect(carriedItems).toHaveLength(3);
  expect(carriedItems).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        itemId: sibling.id,
        title: sibling.title,
        from: expect.objectContaining({
          scope: expect.objectContaining({ id: root.scopeId }),
        }),
        to: {
          scope: { key: 'release', label: '虚构版本' },
          parent: { id: root.id, label: root.title },
        },
      }),
      expect.objectContaining({
        itemId: grandchild.id,
        title: grandchild.title,
        to: {
          scope: { key: 'release', label: '虚构版本' },
          parent: { id: sibling.id, label: sibling.title },
        },
      }),
      expect.objectContaining({
        itemId: unlisted.id,
        title: unlisted.title,
        to: {
          scope: { key: 'release', label: '虚构版本' },
          parent: { id: middle.id, label: '虚构迁移后中间父项' },
        },
      }),
    ]),
  );
  expect(await snapshot()).toEqual(before);
  await moveItem(testDb(), admin, {
    id: unlisted.id,
    expectedVersion: unlisted.version,
    scopeId: root.scopeId,
    parentId: null,
  });
});

test('a state-only CLI step shows the existing scope and parent', async () => {
  const db = testDb();
  const project = await makeProject(db, {
    rootOwnerId: admin.userId,
    name: '虚构状态项目',
  });
  const parent = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: admin.userId,
    title: '虚构状态父项',
    type: 'work_package',
  });
  const item = await makeWorkItem(db, {
    scopeId: project.id,
    ownerId: admin.userId,
    title: '虚构状态子项',
    parentId: parent.id,
  });
  const plan: RestructurePlan = {
    products: [],
    scopes: [
      {
        key: 'project',
        kind: 'project',
        name: project.name,
        rootOwner: adminName,
      },
    ],
    renameScopes: [],
    items: [
      {
        key: 'parent',
        scope: 'project',
        title: parent.title,
        type: parent.type,
        owner: adminName,
      },
      {
        key: 'child',
        scope: 'project',
        parent: 'parent',
        title: item.title,
        type: item.type,
        owner: adminName,
        status: 'in_progress',
      },
    ],
    dependencies: [],
  };
  const before = await snapshot();
  const { stdout } = await withPlanFile(plan, (file) => runCli(file));
  expect(JSON.parse(stdout)).toMatchObject({
    dryRun: true,
    errors: [],
    steps: [
      {
        kind: 'setStatus',
        key: 'child',
        item: { id: item.id },
        status: 'in_progress',
        position: {
          scope: { id: project.id, label: project.name },
          parent: { id: parent.id, label: parent.title },
        },
      },
    ],
  });
  expect(await snapshot()).toEqual(before);
});

async function importedItem(sourceId: string) {
  const [row] = await testDb()
    .select()
    .from(workItems)
    .where(eq(workItems.sourceId, sourceId));
  return required(row);
}

function runFormal(plan: RestructurePlan) {
  return withPlanFile(plan, (file) => runCli(file, admin.userId, false));
}

function projectPlan(name: string): RestructurePlan {
  return {
    products: [],
    scopes: [{ key: 'project', kind: 'project', name, rootOwner: adminName }],
    renameScopes: [],
    items: [],
    dependencies: [],
  };
}

test('dry-run previews rechecks, removed project references and acceptance notices without writing', async () => {
  const db = testDb();
  const [product] = await db
    .insert(products)
    .values({ name: '虚构副作用产品' })
    .returning();
  const origin = await makeRelease(db, {
    productId: required(product).id,
    rootOwnerId: admin.userId,
  });
  const destination = await makeProject(db, { rootOwnerId: admin.userId });
  const oldParent = await makeWorkItem(db, {
    scopeId: origin.id,
    ownerId: admin.userId,
    status: 'done',
  });
  const moved = await makeWorkItem(db, {
    scopeId: origin.id,
    ownerId: admin.userId,
    parentId: oldParent.id,
    source: 'oa',
    sourceId: 'preview-effects',
    status: 'done',
  });
  const carried = await makeWorkItem(db, {
    scopeId: origin.id,
    ownerId: admin.userId,
    parentId: moved.id,
    status: 'done',
  });
  await makeWorkItem(db, {
    scopeId: origin.id,
    ownerId: admin.userId,
    parentId: moved.id,
  });
  const newParent = await makeWorkItem(db, {
    scopeId: destination.id,
    ownerId: admin.userId,
    status: 'done',
  });
  const otherProject = await makeProject(db, { rootOwnerId: admin.userId });
  await db.insert(projectItemRefs).values([
    { projectId: otherProject.id, workItemId: moved.id },
    { projectId: otherProject.id, workItemId: carried.id },
    { projectId: otherProject.id, workItemId: oldParent.id },
  ]);
  const plan = projectPlan(destination.name);
  plan.items = [
    {
      key: 'parent',
      scope: 'project',
      type: 'task',
      title: newParent.title,
      owner: adminName,
    },
    {
      key: 'move',
      scope: 'project',
      parent: 'parent',
      type: 'milestone',
      title: moved.title,
      owner: adminName,
      acceptanceOwner: reviewerName,
      oaTaskId: 'preview-effects',
      status: 'done',
    },
    {
      key: 'create',
      scope: 'project',
      parent: 'move',
      type: 'milestone',
      title: '虚构新增里程碑',
      owner: adminName,
      acceptanceOwner: reviewerName,
    },
  ];
  const before = await snapshot();
  const sideEffectRows = () =>
    Promise.all([
      db.select().from(projectItemRefs).orderBy(asc(projectItemRefs.id)),
      db.select().from(notifications).orderBy(asc(notifications.id)),
    ]);
  const beforeSideEffects = await sideEffectRows();
  const { stdout } = await withPlanFile(plan, (file) => runCli(file));
  const report = JSON.parse(stdout);
  const recheck = ({ id, title }: typeof moved) => ({ itemId: id, title });
  expect(report.errors).toEqual([]);
  expect(report.steps).toMatchObject([
    {
      kind: 'moveItem',
      sideEffects: {
        needsRecheck: expect.arrayContaining(
          [moved, carried, oldParent, newParent].map(recheck),
        ),
        projectItemRefsDeleted: 2,
      },
    },
    {
      kind: 'updateItem',
      sideEffects: {
        needsRecheck: [recheck(moved)],
        acceptanceOwnerNotification: {
          kind: 'acceptance_owner_changed',
          recipient: { id: reviewer.userId, name: reviewerName },
        },
      },
    },
    {
      kind: 'createItem',
      sideEffects: { needsRecheck: [recheck(moved), recheck(newParent)] },
    },
  ]);
  expect(report.steps[0].sideEffects.needsRecheck).toHaveLength(4);
  expect(
    report.steps[2].sideEffects.acceptanceOwnerNotification,
  ).toBeUndefined();
  expect(await snapshot()).toEqual(before);
  expect(await sideEffectRows()).toEqual(beforeSideEffects);
});

test('execution reports PostgreSQL constraint failures without exposing query data', async () => {
  const db = testDb();
  const project = await makeProject(db, { rootOwnerId: admin.userId });
  const plan = projectPlan(project.name);
  const description = '虚构诊断中不得出现的工作项正文';
  plan.products = [{ key: 'first', name: '虚构诊断先行产品' }];
  plan.items = [
    {
      key: 'blocked',
      scope: 'project',
      type: 'task',
      title: '虚构诊断约束任务',
      owner: adminName,
      description,
    },
  ];
  await ownerDb().execute(sql`
    alter table work_items add constraint restructure_test_title_check
    check (title <> '虚构诊断约束任务')
  `);
  try {
    const failure = await runFormal(plan).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 1,
      stdout: expect.any(String),
      stderr: expect.any(String),
    });
    const { stdout, stderr } = failure as { stdout: string; stderr: string };
    expect(JSON.parse(stdout)).toMatchObject({
      done: 1,
      failedAt: {
        stepNumber: 2,
        kind: 'createItem',
        step: 'createItem:blocked',
        sqlState: '23514',
        constraint: 'restructure_test_title_check',
      },
    });
    expect(stderr).toMatch(
      /2.*createItem.*23514.*restructure_test_title_check/,
    );
    expect(stdout + stderr).not.toContain(description);
    expect(stdout + stderr).not.toMatch(
      /Failed query|params:|Failing row contains/,
    );
  } finally {
    await ownerDb().execute(sql`
      alter table work_items drop constraint restructure_test_title_check
    `);
  }
});

test('a corrected rerun continues after the OA default project rename has committed', async () => {
  const db = testDb();
  const [batch] = await db
    .select({ defaultScopeId: importBatches.defaultScopeId })
    .from(importBatches);
  const scopeId = required(required(batch).defaultScopeId ?? undefined);
  const [row] = await db.select().from(scopes).where(eq(scopes.id, scopeId));
  const original = required(row);
  const plan = itemsOnly(loadPlan(planFile));
  plan.products = [];
  plan.scopes = [];
  const rename = required(plan.renameScopes[0]);
  rename.newName = '虚构续跑验证归档';
  plan.items = [
    {
      key: 'cancel',
      scope: rename.newName,
      type: 'task',
      title: '虚构改名后的续跑任务',
      owner: adminName,
      status: 'cancelled',
      cancelReason: '虚构不得出现在失败报告的取消正文\u0000',
    },
  ];
  try {
    const failure = await runFormal(plan).catch((error: unknown) => error);
    expect(failure).toMatchObject({ code: 1, stdout: expect.any(String) });
    const { stdout: failedReport } = failure as { stdout: string };
    expect(JSON.parse(failedReport)).toMatchObject({
      failedAt: {
        step: 'cancelItem:cancel',
        stepNumber: 3,
        kind: 'cancelItem',
        sqlState: '22021',
      },
      steps: [
        { kind: 'renameScope', scopeId, result: 'done' },
        { kind: 'createItem', result: 'done' },
        { kind: 'cancelItem', result: 'failed' },
      ],
    });
    expect(failedReport).not.toContain('虚构不得出现在失败报告的取消正文');
    const [renamed] = await db
      .select()
      .from(scopes)
      .where(eq(scopes.id, scopeId));
    expect(renamed).toMatchObject({
      name: rename.newName,
      version: original.version + 1,
    });
    required(plan.items[0]).cancelReason = '虚构修正后的取消理由';
    const { stdout } = await runFormal(plan);
    expect(JSON.parse(stdout)).toMatchObject({
      done: 1,
      skipped: 1,
      errors: [],
      steps: [{ kind: 'cancelItem', result: 'done' }],
    });
    expect(
      await db.select().from(scopes).where(eq(scopes.id, scopeId)),
    ).toEqual([renamed]);
    expect(
      await db
        .select()
        .from(workItems)
        .where(eq(workItems.title, required(plan.items[0]).title)),
    ).toMatchObject([{ scopeId, status: 'cancelled' }]);
  } finally {
    const [current] = await db
      .select()
      .from(scopes)
      .where(eq(scopes.id, scopeId));
    if (current && current.name !== original.name) {
      await updateScope(db, admin, {
        id: scopeId,
        expectedVersion: current.version,
        name: original.name,
      });
    }
  }
});

test('executing the sample plan builds the products, versions, projects, items and dependencies', async () => {
  const db = testDb();
  const leaf = await importedItem('task-leaf');
  const records = () =>
    db.select().from(workRecords).where(eq(workRecords.workItemId, leaf.id));
  const plans = () =>
    db
      .select()
      .from(weeklyPlanItems)
      .where(eq(weeklyPlanItems.workItemId, leaf.id));
  const beforeRecords = await records();
  const beforePlans = await plans();
  expect(beforeRecords.length).toBeGreaterThan(0);
  expect(beforePlans.length).toBeGreaterThan(0);
  const plan = loadPlan(planFile);
  plan.scopes.push(required(projectPlan('虚构独立项目').scopes[0]));
  const { stdout: preview } = await withPlanFile(plan, (file) => runCli(file));
  const auditRows = () => db.select().from(auditEvents);
  const before = await auditRows();
  const { stdout, stderr } = await runFormal(plan);
  expect(JSON.parse(stdout)).toMatchObject({
    dryRun: false,
    errors: [],
    steps: JSON.parse(preview).steps.map((step: object) => ({
      ...step,
      result: 'done',
    })),
  });
  expect(stderr).toContain('moveItem:restore-leaf');
  const [product] = await db
    .select()
    .from(products)
    .where(eq(products.name, '虚构产品'));
  const [release] = await db
    .select()
    .from(scopes)
    .where(eq(scopes.name, '虚构版本'));
  const [project] = await db
    .select()
    .from(scopes)
    .where(eq(scopes.name, '虚构独立项目'));
  expect(project).toMatchObject({ kind: 'project', status: 'draft' });
  expect(release).toMatchObject({
    kind: 'release',
    productId: required(product).id,
    status: 'active',
  });
  const [milestone] = await db
    .select()
    .from(workItems)
    .where(eq(workItems.title, '虚构交付里程碑'));
  expect(milestone).toMatchObject({
    scopeId: required(release).id,
    status: 'done',
    acceptanceOwnerId: reviewer.userId,
  });
  expect(await importedItem('task-leaf')).toMatchObject({
    id: leaf.id,
    title: '虚构迁入版本的三层任务',
    scopeId: required(release).id,
    parentId: required(milestone).id,
  });
  expect(
    await db
      .select()
      .from(dependencies)
      .where(eq(dependencies.upstreamId, leaf.id)),
  ).toMatchObject([{ downstreamId: required(milestone).id, state: 'unmet' }]);
  expect(await records()).toEqual(beforeRecords);
  expect(await plans()).toEqual(beforePlans);
  const audits = await auditRows();
  const beforeAudits = new Set(before.map(({ id }) => id));
  expect(
    audits
      .filter(({ id }) => !beforeAudits.has(id))
      .map(({ action, actorId, actingAs, before, after }) => {
        expect(actorId).toBe(admin.userId);
        expect(actingAs).toBe('admin');
        expect(before).not.toBeNull();
        expect(after).not.toBeNull();
        return action;
      })
      .sort(),
  ).toEqual(
    [
      'dependency.create',
      'product.create',
      'scope.activate',
      'scope.addMember',
      'scope.create',
      'scope.create',
      'scope.update',
      'workItem.cancel',
      'workItem.create',
      'workItem.create',
      'workItem.move',
      'workItem.move',
      'workItem.setStatus',
      'workItem.update',
      'workItem.update',
    ].sort(),
  );
});

test('archived items end up cancelled under 任务删除迁移 with their records intact', async () => {
  const db = testDb();
  const origin = await makeProject(db, { rootOwnerId: admin.userId });
  const archive = await makeProject(db, { rootOwnerId: admin.userId });
  const container = await makeWorkItem(db, {
    scopeId: origin.id,
    ownerId: admin.userId,
    type: 'work_package',
    status: 'done',
    doneAt: new Date('2026-05-09T00:00:00Z'),
    source: 'oa',
    sourceId: 'archive-container',
  });
  const child = await makeWorkItem(db, {
    scopeId: origin.id,
    ownerId: admin.userId,
    parentId: container.id,
    source: 'oa',
    sourceId: 'archive-child',
  });
  const { id: recordId } = await createRecord(db, admin, {
    workDate: '2026-05-09',
    workItemId: container.id,
    doneText: '虚构历史日报',
  });
  const plan = projectPlan(archive.name);
  plan.scopes.push({
    ...required(projectPlan(origin.name).scopes[0]),
    key: 'origin',
  });
  plan.items = [
    {
      key: 'container',
      scope: 'project',
      parent: 'trash',
      type: container.type,
      title: container.title,
      owner: adminName,
      oaTaskId: 'archive-container',
      status: 'cancelled',
    },
    {
      key: 'child',
      scope: 'origin',
      type: child.type,
      title: child.title,
      owner: adminName,
      oaTaskId: 'archive-child',
    },
    {
      key: 'trash',
      scope: 'project',
      type: 'work_package',
      title: '任务删除迁移',
      owner: adminName,
    },
  ];
  const { stdout } = await runFormal(plan);
  const moves = JSON.parse(stdout).steps.filter(
    (step: { kind: string }) => step.kind === 'moveItem',
  );
  expect(moves).toMatchObject([
    { key: 'child', result: 'done' },
    { key: 'container', result: 'done' },
  ]);
  const archived = await importedItem('archive-container');
  const [parent] = await db
    .select()
    .from(workItems)
    .where(eq(workItems.id, required(archived.parentId ?? undefined)));
  expect(parent).toMatchObject({ title: '任务删除迁移', scopeId: archive.id });
  expect(archived).toMatchObject({
    id: container.id,
    scopeId: archive.id,
    status: 'cancelled',
    cancelReason: 'OA 任务重组归档',
    // 子项先移动触发一次祖先复核，容器随后移动并取消。
    version: container.version + 3,
  });
  expect(await importedItem('archive-child')).toMatchObject({
    id: child.id,
    scopeId: origin.id,
    parentId: null,
  });
  expect(
    await db.select().from(workRecords).where(eq(workRecords.id, recordId)),
  ).toMatchObject([{ workItemId: container.id, doneText: '虚构历史日报' }]);
});

test('a failure stops the run and a corrected rerun continues without duplicating anything', async () => {
  const db = testDb();
  const origin = await makeProject(db, { rootOwnerId: admin.userId });
  const toArchive = await makeWorkItem(db, {
    scopeId: origin.id,
    ownerId: admin.userId,
    source: 'oa',
    sourceId: 'retry-archive',
  });
  const plan = projectPlan('虚构重跑目标项目');
  plan.products = [{ key: 'product', name: '虚构重跑产品' }];
  plan.scopes.push({
    key: 'release',
    kind: 'release',
    name: '虚构重跑版本',
    rootOwner: adminName,
    product: 'product',
  });
  plan.items = [
    {
      key: 'trash',
      scope: 'project',
      type: 'work_package',
      title: '任务删除迁移',
      owner: adminName,
    },
    {
      key: 'archive',
      scope: 'project',
      parent: 'trash',
      type: toArchive.type,
      title: toArchive.title,
      owner: adminName,
      status: 'cancelled',
      oaTaskId: 'retry-archive',
    },
    {
      key: 'release-parent',
      scope: 'release',
      type: 'work_package',
      title: '虚构重跑工作包',
      owner: adminName,
    },
    {
      key: 'release-task',
      scope: 'release',
      parent: 'release-parent',
      type: 'task',
      title: '虚构重跑依赖任务',
      owner: adminName,
    },
    {
      key: 'cancel',
      scope: 'release',
      parent: 'release-parent',
      type: 'task',
      title: '虚构取消失败任务',
      owner: adminName,
      status: 'cancelled',
      cancelReason: '无法写入数据库\u0000',
    },
  ];
  plan.dependencies = [
    { upstream: 'release-parent', downstream: 'release-task' },
  ];
  const { stdout: preview } = await withPlanFile(plan, (file) => runCli(file));
  expect(JSON.parse(preview)).toMatchObject({ errors: [] });
  const failure = await runFormal(plan).catch((error: unknown) => error);
  expect(failure).toMatchObject({ code: 1, stdout: expect.any(String) });
  const report = JSON.parse((failure as { stdout: string }).stdout);
  expect(report).toMatchObject({
    dryRun: false,
    failedAt: { step: 'cancelItem:cancel', error: expect.any(String) },
  });
  expect(report.steps.slice(-3)).toMatchObject([
    { kind: 'cancelItem', key: 'archive', result: 'done' },
    { kind: 'cancelItem', key: 'cancel', result: 'failed' },
    { kind: 'createDependency', result: 'pending' },
  ]);
  const archived = await importedItem('retry-archive');
  expect(archived.status).toBe('cancelled');
  const [releaseParent] = await db
    .select()
    .from(workItems)
    .where(eq(workItems.title, '虚构重跑工作包'));
  expect(
    await db
      .select()
      .from(dependencies)
      .where(eq(dependencies.upstreamId, required(releaseParent).id)),
  ).toEqual([]);
  required(plan.items.find(({ key }) => key === 'cancel')).cancelReason =
    '虚构修正后的取消理由';
  const { stdout } = await runFormal(plan);
  expect(JSON.parse(stdout)).toMatchObject({
    errors: [],
    done: 2,
    steps: [
      { kind: 'cancelItem', result: 'done' },
      { kind: 'createDependency', result: 'done' },
    ],
  });
  expect(await importedItem('retry-archive')).toEqual(archived);
  const after = await snapshot();
  const { stdout: replay } = await runFormal(plan);
  expect(JSON.parse(replay)).toMatchObject({ steps: [], errors: [], done: 0 });
  expect(await snapshot()).toEqual(after);
});

test('issues from records follow the moved item: new scope members can read them, removed readers cannot', async () => {
  const db = testDb();
  const oldMember = await makeUser(db);
  const newMember = await makeUser(db);
  const oldRoot = await makeUser(db, { displayName: '虚构旧范围根负责人' });
  const newRootName = '虚构新范围根负责人';
  const newRoot = await makeUser(db, { displayName: newRootName });
  const origin = await makeProject(db, { rootOwnerId: oldRoot.userId });
  const destination = await makeProject(db, { rootOwnerId: newRoot.userId });
  await addMember(db, admin, { scopeId: origin.id, userId: oldMember.userId });
  await addMember(db, admin, {
    scopeId: destination.id,
    userId: newMember.userId,
  });
  const item = await makeWorkItem(db, {
    scopeId: origin.id,
    ownerId: admin.userId,
    source: 'oa',
    sourceId: 'issue-item',
  });
  const { id } = await createRecord(db, admin, {
    workDate: '2026-05-09',
    workItemId: item.id,
    doneText: '虚构工作记录',
    problemText: '虚构待解决问题',
  });
  const [record] = await db
    .select()
    .from(workRecords)
    .where(eq(workRecords.id, id));
  const riskId = required(required(record).riskItemId ?? undefined);
  expect(await getRisk(db, oldMember, { id: riskId })).toMatchObject({
    id: riskId,
  });
  await expect(getRisk(db, newMember, { id: riskId })).rejects.toMatchObject({
    code: 'INACCESSIBLE',
  });
  const weeklyPlan = await createWeeklyPlan(db, admin, {
    weekStart: '2026-05-03',
    workItemId: item.id,
    detail: '虚构跨范围周计划',
  });
  const visiblePlan = async (actor: typeof oldRoot) =>
    (
      await listWeek(db, actor, {
        weekStart: weeklyPlan.weekStart,
        ownerId: weeklyPlan.ownerId,
      })
    ).items.find(({ id }) => id === weeklyPlan.id);
  expect(await visiblePlan(oldRoot)).toMatchObject({
    workItemId: item.id,
    scopeId: origin.id,
  });
  expect(await visiblePlan(newRoot)).toBeUndefined();
  const plan = projectPlan(destination.name);
  required(plan.scopes[0]).rootOwner = newRootName;
  plan.items = [
    {
      key: 'issue',
      scope: 'project',
      type: item.type,
      title: item.title,
      owner: adminName,
      oaTaskId: 'issue-item',
    },
  ];
  await runFormal(plan);
  expect(await getRisk(db, newMember, { id: riskId })).toMatchObject({
    id: riskId,
  });
  await expect(getRisk(db, oldMember, { id: riskId })).rejects.toMatchObject({
    code: 'INACCESSIBLE',
  });
  expect(await visiblePlan(newRoot)).toMatchObject({
    workItemId: item.id,
    scopeId: destination.id,
  });
  expect(await visiblePlan(oldRoot)).toBeUndefined();
});

async function dryRunOaImport() {
  const { stdout } = await runFile(
    process.execPath,
    [
      '--import',
      'tsx',
      'src/cli/import-oa.ts',
      '--file',
      fixture('oa-sample.json'),
      '--mapping',
      fixture('oa-mapping.yaml'),
      '--actor',
      admin.userId,
      '--dry-run',
      '--synthetic',
    ],
    {
      env: {
        ...process.env,
        DATABASE_URL: testDb().$client.options.connectionString,
      },
    },
  );
  return JSON.parse(stdout);
}

test('re-running import-oa dry-run after the restructure reports local_modified and moves nothing back', async () => {
  const oa = await importedItem('task-left-child');
  const plan = projectPlan('虚构重导目标项目');
  plan.items = [
    {
      key: 'move',
      scope: 'project',
      type: oa.type,
      title: '虚构重导已移动任务',
      owner: adminName,
      oaTaskId: 'task-left-child',
    },
  ];
  await runFormal(plan);
  const moved = await importedItem('task-left-child');
  expect(moved.scopeId).not.toBe(oa.scopeId);
  const before = await snapshot();
  expect(await dryRunOaImport()).toMatchObject({
    dryRun: true,
    anomalies: expect.arrayContaining([
      expect.objectContaining({
        kind: 'local_modified',
        ref: 'task-left-child',
      }),
    ]),
  });
  expect(await importedItem('task-left-child')).toEqual(moved);
  expect(await snapshot()).toEqual(before);
});

test('OA import dry-run preserves the ID and new location of a move-only task', async () => {
  const oaTaskId = 'task-left';
  const oa = await importedItem(oaTaskId);
  const destination = await makeProject(testDb(), {
    rootOwnerId: admin.userId,
  });
  const plan = projectPlan(destination.name);
  plan.items = [
    {
      key: 'move-only',
      scope: 'project',
      type: oa.type,
      title: oa.title,
      owner: adminName,
      oaTaskId,
    },
  ];
  const { stdout } = await runFormal(plan);
  expect(JSON.parse(stdout).steps).toMatchObject([
    { kind: 'moveItem', key: 'move-only', result: 'done' },
  ]);
  const moved = await importedItem(oaTaskId);
  expect(moved).toEqual({
    ...oa,
    scopeId: destination.id,
    parentId: null,
    version: oa.version + 1,
    updatedAt: expect.any(Date),
  });
  const before = await snapshot();
  expect(await dryRunOaImport()).toMatchObject({
    dryRun: true,
    anomalies: expect.arrayContaining([
      expect.objectContaining({ kind: 'local_modified', ref: oaTaskId }),
    ]),
  });
  expect(await importedItem(oaTaskId)).toEqual(moved);
  expect(await snapshot()).toEqual(before);
});

test.each(['version', 'subtree'] as const)(
  'execution stops when a planned move sees a changed %s',
  async (change) => {
    const db = testDb();
    const origin = await makeProject(db, { rootOwnerId: admin.userId });
    const destination = await makeProject(db, { rootOwnerId: admin.userId });
    const item = await makeWorkItem(db, {
      scopeId: origin.id,
      ownerId: admin.userId,
      type: 'work_package',
      source: 'oa',
      sourceId: `changed-${change}`,
    });
    const plan = projectPlan(destination.name);
    plan.products = [{ key: 'prepared', name: `虚构先行产品-${change}` }];
    plan.items = [
      {
        key: 'move',
        scope: 'project',
        type: item.type,
        title: item.title,
        owner: adminName,
        oaTaskId: `changed-${change}`,
        status: 'done',
      },
    ];
    const resolved = await db.transaction((q) => resolvePlan(q, plan), {
      accessMode: 'read only',
      isolationLevel: 'repeatable read',
    });
    if ('errors' in resolved) throw new Error(resolved.errors.join('\n'));
    if (change === 'version') {
      await updateItem(db, admin, {
        id: item.id,
        expectedVersion: item.version,
        description: '虚构并发修改',
      });
    } else {
      await makeWorkItem(db, {
        scopeId: origin.id,
        parentId: item.id,
        ownerId: admin.userId,
      });
    }
    expect(await executePlan(db, admin, resolved)).toMatchObject({
      done: 1,
      skipped: 1,
      failedAt: {
        step: 'moveItem:move',
        error: expect.stringContaining('预检'),
      },
    });
    expect(await importedItem(`changed-${change}`)).toMatchObject({
      scopeId: origin.id,
      status: item.status,
    });
  },
);
