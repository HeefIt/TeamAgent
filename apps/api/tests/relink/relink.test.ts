import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { beforeAll, expect, test, vi } from 'vitest';
import { agentJobs } from '../../src/core/agent/schema.js';
import type { Actor } from '../../src/core/authz.js';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { loadMapping } from '../../src/modules/importer/mapping.js';
import { runImport } from '../../src/modules/importer/run.js';
import { users } from '../../src/modules/org/schema.js';
import { markDeparted, updateRoles } from '../../src/modules/org/service.js';
import { workRecords } from '../../src/modules/records/schema.js';
import * as records from '../../src/modules/records/service.js';
import { executeRelink } from '../../src/modules/relink/execute.js';
import {
  loadRelinkPlan,
  type RelinkPlan,
  resolveRelinkPlan,
} from '../../src/modules/relink/plan.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import { products } from '../../src/modules/scopes/schema.js';
import { cancelItem } from '../../src/modules/workitems/service.js';
import { ownerDb, testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

const fixture = (name: string) =>
  fileURLToPath(new URL(`../fixtures/${name}`, import.meta.url));
const tempPrefix = fileURLToPath(
  new URL('../../.relink-test-', import.meta.url),
);
const runFile = promisify(execFile);
let admin: Actor;
let rootOwner: Actor;
let project: Awaited<ReturnType<typeof makeProject>>;
let targetId: string;
const projectName = '虚构同名结构';
const target = {
  scope: { kind: 'project' as const, name: projectName },
  path: ['虚构顶层', '虚构目标'],
};
type Link = RelinkPlan['links'][number];
function link(
  oaReportId: string,
  expected: Link['expected'] = { oaTaskId: 'task-leaf' },
  changes: Partial<Link> = {},
): Link {
  return {
    oaReportId,
    expectedVersion: 1,
    expected,
    target,
    ...changes,
  };
}

beforeAll(async () => {
  const db = testDb();
  admin = await makeUser(db, {
    loginName: 'synthetic-admin',
    roles: ['admin'],
  });
  rootOwner = await makeUser(db);
  const temp = await mkdtemp(tempPrefix);
  vi.stubEnv('ATTACHMENTS_DIR', temp);
  try {
    await runImport(db, {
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
  project = await makeProject(db, {
    name: projectName,
    rootOwnerId: rootOwner.userId,
  });
  const fields = { scopeId: project.id, ownerId: admin.userId };
  const parent = await makeWorkItem(db, {
    ...fields,
    title: '虚构顶层',
    type: 'work_package',
  });
  targetId = (
    await makeWorkItem(db, {
      ...fields,
      title: '虚构目标',
      parentId: parent.id,
    })
  ).id;
});

async function record(id: string) {
  const [row] = await testDb()
    .select()
    .from(workRecords)
    .where(eq(workRecords.sourceId, id));
  if (!row) throw new Error('缺少虚构日报');
  return row;
}

async function seed(
  id: string,
  fields: Partial<typeof workRecords.$inferInsert> = {},
) {
  await ownerDb()
    .insert(workRecords)
    .values({
      source: 'oa',
      sourceId: id,
      ownerId: rootOwner.userId,
      createdBy: rootOwner.userId,
      updatedBy: rootOwner.userId,
      workDate: '2026-05-10',
      doneText: '仅供测试的日报正文',
      ...fields,
    });
}

async function resolve(...links: Link[]) {
  const result = await testDb().transaction(
    (q) => resolveRelinkPlan(q, { links }),
    { accessMode: 'read only', isolationLevel: 'repeatable read' },
  );
  if ('errors' in result) throw new Error(result.errors.join('\n'));
  return result.rows;
}

async function cli(
  links: Link[],
  actor: string,
  dryRun: boolean,
  env: NodeJS.ProcessEnv = {},
) {
  const temp = await mkdtemp(tempPrefix);
  try {
    const file = join(temp, 'plan.json');
    await writeFile(file, JSON.stringify({ links }));
    const args = [
      '--import',
      'tsx',
      'src/cli/relink-records.ts',
      '--plan',
      file,
      '--actor',
      actor,
      ...(dryRun ? ['--dry-run'] : []),
    ];
    const { stdout } = await runFile(process.execPath, args, {
      env: {
        ...process.env,
        ...env,
        DATABASE_URL: testDb().$client.options.connectionString,
      },
    });
    return { code: 0, report: JSON.parse(stdout) };
  } catch (error) {
    if (
      !(
        error instanceof Error &&
        'code' in error &&
        'stdout' in error &&
        typeof error.stdout === 'string'
      )
    )
      throw error;
    return { code: error.code, report: JSON.parse(error.stdout) };
  } finally {
    await rm(temp, { recursive: true });
  }
}

test('a valid plan dry-runs into link rows without writing anything', async () => {
  const before = await record('rep-offset');
  const audits = await testDb().$count(auditEvents);
  expect(await resolve(link('rep-offset'))).toEqual([
    {
      oaReportId: 'rep-offset',
      recordId: before.id,
      expectedVersion: before.version,
      targetId,
      result: 'link',
    },
  ]);
  expect(await record('rep-offset')).toEqual(before);
  expect(await testDb().$count(auditEvents)).toBe(audits);
});

test('unknown reports, unknown, ambiguous or cancelled targets are reported before any write', async () => {
  const fields = { scopeId: project.id, ownerId: admin.userId };
  const duplicate = { ...fields, title: '虚构同名项' };
  const a = await makeWorkItem(testDb(), duplicate);
  const b = await makeWorkItem(testDb(), duplicate);
  await makeWorkItem(testDb(), {
    ...fields,
    source: 'oa',
    sourceId: 'cancelled',
    status: 'cancelled',
    cancelReason: '虚构取消原因',
  });
  const before = await record('rep-offset');
  const { code, report } = await cli(
    [
      link('rep-offset'),
      link('missing-report'),
      link(
        'rep-z',
        { oaTaskId: 'task-leaf' },
        { target: { oaTaskId: 'missing-oa' } },
      ),
      link(
        'rep-plain',
        { oaTaskId: 'task-left' },
        { target: { oaTaskId: 'cancelled' } },
      ),
      link('rep-orphan', null, { target: { ...target, path: ['虚构同名项'] } }),
      link(
        'rep-left-open',
        { oaTaskId: 'task-left' },
        {
          target: { ...target, path: ['虚构目标'] },
        },
      ),
      link(
        'rep-left-closed',
        { oaTaskId: 'task-left' },
        {
          target: { ...target, scope: { kind: 'project', name: '虚构不存在' } },
        },
      ),
    ],
    admin.userId,
    false,
  );
  expect(code).toBe(1);
  expect(report.rows).toEqual([]);
  expect(report.errors).toHaveLength(6);
  const errors = report.errors.join('\n');
  for (const id of [
    'missing-report',
    'rep-z',
    'rep-plain',
    'rep-left-open',
    'rep-left-closed',
    a.id,
    b.id,
  ])
    expect(errors).toContain(id);
  expect(await record('rep-offset')).toEqual(before);
});

test('a report listed twice is rejected', async () => {
  const row = link('rep-offset');
  const result = await resolveRelinkPlan(testDb(), { links: [row, row] });
  expect(result).toEqual({ errors: [expect.stringContaining(row.oaReportId)] });
});

test('a project and a release with the same name resolve by kind, and a release can be pinned by product', async () => {
  const releases = [];
  for (const name of ['虚构甲产品', '虚构乙产品']) {
    const [product] = await testDb()
      .insert(products)
      .values({ name })
      .returning();
    if (!product) throw new Error('缺少虚构产品');
    const release = await makeRelease(testDb(), {
      name: projectName,
      productId: product.id,
      rootOwnerId: rootOwner.userId,
    });
    const item = await makeWorkItem(testDb(), {
      title: '虚构顶层',
      scopeId: release.id,
      ownerId: admin.userId,
    });
    releases.push(release.id);
    const [row] = await resolve(
      link(
        'rep-offset',
        { oaTaskId: 'task-leaf' },
        {
          target: {
            scope: { kind: 'release', name: projectName, product: name },
            path: ['虚构顶层'],
          },
        },
      ),
    );
    expect(row?.targetId).toBe(item.id);
  }
  expect((await resolve(link('rep-offset')))[0]?.targetId).toBe(targetId);
  const result = await resolveRelinkPlan(testDb(), {
    links: [
      link(
        'rep-offset',
        { oaTaskId: 'task-leaf' },
        {
          target: {
            scope: { kind: 'release', name: projectName },
            path: ['虚构顶层'],
          },
        },
      ),
    ],
  });
  if (!('errors' in result)) throw new Error('同名版本未报错');
  for (const id of releases) expect(result.errors.join('\n')).toContain(id);
});

test('executing links each row through record.update as the admin', async () => {
  const before = await record('rep-z');
  expect(before.riskItemId).toBeTruthy();
  const links = () =>
    testDb().select().from(riskItemLinks).orderBy(riskItemLinks.id);
  const previous = await links();
  const jobs = await ownerDb().$count(agentJobs);
  const risks = await testDb().$count(riskItems);
  const db = ownerDb();
  const flags = inArray(appSettings.key, [
    'ai_enabled',
    'ai_feature_record_assist',
  ]);
  const previousSettings = await db.select().from(appSettings).where(flags);
  expect(previousSettings).toHaveLength(2);
  await db.update(appSettings).set({ value: 'true' }).where(flags);
  const { code, report } = await cli([link('rep-z')], admin.userId, false, {
    AI_EXTERNAL_ENABLED: 'true',
    AI_REAL_DATA_ALLOWED: 'true',
  }).finally(async () => {
    for (const { key, value } of previousSettings)
      await db
        .update(appSettings)
        .set({ value })
        .where(eq(appSettings.key, key));
  });
  expect(code).toBe(0);
  expect(report.rows).toEqual([
    { oaReportId: 'rep-z', recordId: before.id, result: 'link' },
  ]);
  expect(await record('rep-z')).toEqual({
    ...before,
    workItemId: targetId,
    version: before.version + 1,
    updatedBy: admin.userId,
    updatedAt: expect.any(Date),
  });
  const audits = await testDb()
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectId, before.id),
        eq(auditEvents.action, 'record.update'),
      ),
    );
  expect(audits).toEqual([
    expect.objectContaining({ actorId: admin.userId, actingAs: 'admin' }),
  ]);
  expect(await links()).toEqual(previous);
  expect(await ownerDb().$count(agentJobs)).toBe(jobs);
  expect(await testDb().$count(riskItems)).toBe(risks);
});

test('the target scope root owner can read a relinked record', async () => {
  const before = await record('rep-orphan');
  const visible = async () =>
    (
      await records.list(testDb(), rootOwner, { ownerId: before.ownerId })
    ).items.map((r) => r.id);
  expect(await visible()).not.toContain(before.id);
  await executeRelink(testDb(), admin, await resolve(link('rep-orphan', null)));
  expect(await visible()).toContain(before.id);
});

test('a second run with the same plan reports already and writes no audit', async () => {
  await seed('repeat');
  const row = link('repeat', null, { target: { oaTaskId: 'task-root' } });
  expect(
    (await executeRelink(testDb(), admin, await resolve(row)))[0]?.result,
  ).toBe('link');
  const before = await record('repeat');
  const audits = await testDb().$count(auditEvents);
  expect(
    (await executeRelink(testDb(), admin, await resolve(row)))[0]?.result,
  ).toBe('already');
  expect(await testDb().$count(auditEvents)).toBe(audits);
  expect(await record('repeat')).toEqual(before);
});

test('a corrective plan moves a relinked record from one new-structure task to another', async () => {
  const id = 'correct-position';
  await seed(id);
  await executeRelink(testDb(), admin, await resolve(link(id, null)));
  const current = await record(id);
  expect(current.workItemId).toBe(targetId);
  const next = await makeWorkItem(testDb(), {
    scopeId: project.id,
    ownerId: admin.userId,
    title: '虚构纠正目标',
  });
  const correction = link(id, target, {
    expectedVersion: current.version,
    target: { scope: target.scope, path: [next.title] },
  });
  expect(await cli([correction], admin.userId, false)).toMatchObject({
    code: 0,
    report: { rows: [{ result: 'link' }] },
  });
  expect((await record(id)).workItemId).toBe(next.id);
});

test('undoing a relink with the original OA task as target restores the link', async () => {
  const id = 'undo-position';
  const original = await record('rep-offset');
  await seed(id, { workItemId: original.workItemId });
  await executeRelink(testDb(), admin, await resolve(link(id)));
  const current = await record(id);
  expect(current.workItemId).toBe(targetId);
  const undo = link(id, target, {
    expectedVersion: current.version,
    target: { oaTaskId: 'task-leaf' },
  });
  expect(
    (await executeRelink(testDb(), admin, await resolve(undo)))[0]?.result,
  ).toBe('link');
  expect((await record(id)).workItemId).toBe(original.workItemId);
  const audits = await testDb()
    .select({ actorId: auditEvents.actorId, actingAs: auditEvents.actingAs })
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectId, current.id),
        eq(auditEvents.action, 'record.update'),
      ),
    );
  const adminAudit = { actorId: admin.userId, actingAs: 'admin' };
  expect(audits).toEqual([adminAudit, adminAudit]);
});

test('an expected position that differs from the current link is reported drifted', async () => {
  const id = 'wrong-position';
  await seed(id, { workItemId: targetId, problemText: '虚构问题' });
  const before = await record(id);
  const rows = await resolve(
    link(
      id,
      { scope: target.scope, path: ['虚构顶层'] },
      {
        target: { oaTaskId: 'task-leaf' },
      },
    ),
  );
  expect(rows[0]?.result).toBe('drifted');
  await executeRelink(testDb(), admin, rows);
  expect(await record(id)).toEqual(before);
});

test('an unresolvable expected position is reported before any write', async () => {
  const duplicate = {
    scopeId: project.id,
    ownerId: admin.userId,
    title: '虚构重名现关联',
  };
  const a = await makeWorkItem(testDb(), duplicate);
  const b = await makeWorkItem(testDb(), duplicate);
  await seed('valid-position');
  await seed('missing-position', { workItemId: targetId });
  await seed('ambiguous-position');
  const before = await record('valid-position');
  const audits = await testDb().$count(auditEvents);
  const { code, report } = await cli(
    [
      link('valid-position', null),
      link('missing-position', { scope: target.scope, path: ['虚构不存在'] }),
      link('ambiguous-position', {
        scope: target.scope,
        path: [duplicate.title],
      }),
    ],
    admin.userId,
    false,
  );
  expect(code).toBe(1);
  expect(report.rows).toEqual([]);
  expect(report.errors).toHaveLength(2);
  expect(report.errors[0]).toContain('missing-position');
  expect(report.errors[0]).toContain('NOT_FOUND');
  for (const text of ['ambiguous-position', 'AMBIGUOUS', a.id, b.id])
    expect(report.errors[1]).toContain(text);
  expect(await record('valid-position')).toEqual(before);
  expect(await testDb().$count(auditEvents)).toBe(audits);
});

test('an expected item that is cancelled is accepted', async () => {
  const item = await makeWorkItem(testDb(), {
    scopeId: project.id,
    ownerId: admin.userId,
    title: '虚构已取消现关联',
    status: 'cancelled',
    cancelReason: '虚构取消原因',
  });
  await seed('cancelled-expected', { workItemId: item.id });
  const rows = await resolve(
    link('cancelled-expected', {
      scope: target.scope,
      path: [item.title],
    }),
  );
  expect((await executeRelink(testDb(), admin, rows))[0]?.result).toBe('link');
  expect((await record('cancelled-expected')).workItemId).toBe(targetId);
});

test('the old expectedOaTaskId field is rejected', async () => {
  const temp = await mkdtemp(tempPrefix);
  try {
    const file = join(temp, 'legacy.json');
    const legacy = {
      oaReportId: 'rep-offset',
      expectedVersion: 1,
      expectedOaTaskId: 'task-leaf',
      target,
    };
    for (const row of [
      legacy,
      { ...legacy, expected: { oaTaskId: 'task-leaf' } },
    ]) {
      await writeFile(file, JSON.stringify({ links: [row] }));
      expect(() => loadRelinkPlan(file)).toThrow('INVALID_PLAN');
    }
  } finally {
    await rm(temp, { recursive: true });
  }
});

test('a record whose version or current link differs from the plan is reported drifted and left alone', async () => {
  await seed('scope-only', { scopeId: project.id });
  await seed('manual-target', { workItemId: targetId });
  const rows = [
    link('rep-offset', { oaTaskId: 'task-leaf' }, { expectedVersion: 2 }),
    link('rep-left-open', null),
    link('scope-only', null),
    link('manual-target', null, { target: { oaTaskId: 'task-leaf' } }),
  ];
  const snapshot = () => Promise.all(rows.map((row) => record(row.oaReportId)));
  const before = await snapshot();
  expect(
    (await executeRelink(testDb(), admin, await resolve(...rows))).map(
      (r) => r.result,
    ),
  ).toEqual(rows.map(() => 'drifted'));
  expect(await snapshot()).toEqual(before);
});

test('a record with problem text but no registered issue is reported would_create_issue and skipped', async () => {
  await seed('issue', { problemText: ' 虚构问题 ' });
  await seed('spaces', { problemText: ' \t\n ' });
  const before = await record('issue');
  const risks = await testDb().$count(riskItems);
  const rows = await resolve(link('issue', null), link('spaces', null));
  expect(rows.map((row) => row.result)).toEqual(['would_create_issue', 'link']);
  expect((await executeRelink(testDb(), admin, rows))[0]?.result).toBe(
    'would_create_issue',
  );
  expect(await record('issue')).toEqual(before);
  expect(await testDb().$count(riskItems)).toBe(risks);
});

test("a departed author's record is relinked", async () => {
  const before = await record('rep-plain');
  const [author] = await testDb()
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, before.ownerId));
  expect(author?.status).toBe('departed');
  await executeRelink(
    testDb(),
    admin,
    await resolve(link('rep-plain', { oaTaskId: 'task-left' })),
  );
  expect(await record('rep-plain')).toMatchObject({
    workItemId: targetId,
    ownerId: before.ownerId,
  });
});

test('a row that hits a version conflict during execution is failed and later rows are still linked', async () => {
  await seed('race');
  await seed('after-race');
  const before = await record('race');
  const rows = await resolve(link('race', null), link('after-race', null));
  await records.update(testDb(), rootOwner, {
    id: before.id,
    expectedVersion: before.version,
    doneText: '作者刚改过的虚构正文',
  });
  const results = await executeRelink(testDb(), admin, rows);
  expect(results).toEqual([
    {
      oaReportId: 'race',
      recordId: before.id,
      result: 'failed',
      error: 'STALE_VERSION',
    },
    {
      oaReportId: 'after-race',
      recordId: (await record('after-race')).id,
      result: 'link',
    },
  ]);
  expect((await record('race')).workItemId).toBeNull();
  expect((await record('after-race')).workItemId).toBe(targetId);
});

test('a target cancelled after preflight fails only its row without changing its record or audit', async () => {
  const item = await makeWorkItem(testDb(), {
    ownerId: admin.userId,
    scopeId: project.id,
  });
  await seed('cancel-before-write');
  await seed('after-cancel');
  const rows = await resolve(
    link('cancel-before-write', null, {
      target: { ...target, path: [item.title] },
    }),
    link('after-cancel', null),
  );
  expect(rows.map((row) => row.result)).toEqual(['link', 'link']);
  const before = await record('cancel-before-write');
  const audits = () =>
    testDb()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, before.id));
  const previous = await audits();
  await cancelItem(testDb(), admin, {
    id: item.id,
    expectedVersion: item.version,
    reason: '虚构目标取消',
  });
  expect(await executeRelink(testDb(), admin, rows)).toEqual([
    {
      oaReportId: 'cancel-before-write',
      recordId: before.id,
      result: 'failed',
      error: 'TARGET_CANCELLED',
    },
    {
      oaReportId: 'after-cancel',
      recordId: (await record('after-cancel')).id,
      result: 'link',
    },
  ]);
  expect(await record('cancel-before-write')).toEqual(before);
  expect(await audits()).toEqual(previous);
  expect((await record('after-cancel')).workItemId).toBe(targetId);
});

test.each(['revoked', 'departed'] as const)(
  'the CLI fails only pending links and exits 1 if the preflight admin is %s before execution',
  async (change) => {
    const db = testDb();
    const operator = await makeUser(db, { roles: ['admin'] });
    const first = `first-${change}`;
    const skipped = `already-${change}`;
    const drifted = `drifted-${change}`;
    const issue = `issue-${change}`;
    const last = `last-${change}`;
    await seed(first);
    await seed(skipped, { workItemId: targetId });
    await seed(drifted, { version: 2 });
    await seed(issue, { problemText: '虚构问题' });
    await seed(last);
    const plan = [first, skipped, drifted, issue, last].map((id) =>
      link(id, null),
    );
    const snapshot = () =>
      Promise.all(plan.map((row) => record(row.oaReportId)));
    const before = await snapshot();
    // 在 CLI 的预检快照已核验管理员后拦住日报读取。放行时身份变更已提交。
    let pending: ReturnType<typeof cli> | undefined;
    let result: Awaited<ReturnType<typeof cli>> | undefined;
    try {
      await ownerDb().transaction(async (gate) => {
        await gate.execute(
          sql`lock table work_records in access exclusive mode`,
        );
        pending = cli(plan, operator.userId, false);
        await vi.waitFor(
          async () => {
            const wait = await gate.execute(sql`select 1 from pg_locks
          where not granted and relation = 'work_records'::regclass
          and pg_backend_pid() = any(pg_blocking_pids(pid))`);
            expect(wait.rows).toHaveLength(1);
          },
          { timeout: 10_000 },
        );
        if (change === 'revoked') {
          await updateRoles(db, admin, {
            userId: operator.userId,
            version: 1,
            roles: [],
          });
        } else {
          await markDeparted(db, admin, {
            userId: operator.userId,
            expectedVersion: 1,
            reason: '虚构离职',
            transfers: { workItemsTo: admin.userId, risksTo: admin.userId },
          });
        }
      });
    } finally {
      result = await pending;
    }
    expect(result).toMatchObject({
      code: 1,
      report: {
        counts: {
          failed: 2,
          link: 0,
          already: 1,
          drifted: 1,
          would_create_issue: 1,
        },
        errors: [],
      },
    });
    const expected = [
      { result: 'failed', error: 'INACCESSIBLE' },
      { result: 'already' },
      { result: 'drifted' },
      { result: 'would_create_issue' },
      { result: 'failed', error: 'INACCESSIBLE' },
    ];
    expect(result?.report.rows).toEqual(
      before.map((row, index) => ({
        oaReportId: row.sourceId,
        recordId: row.id,
        ...expected[index],
      })),
    );
    expect(await snapshot()).toEqual(before);
    expect(
      await db.$count(
        auditEvents,
        inArray(
          auditEvents.objectId,
          before.map((row) => row.id),
        ),
      ),
    ).toBe(0);
  },
  30_000,
);

test('revoking the admin after the first commit preserves that row and stops the rest of the batch', async () => {
  const db = testDb();
  const operator = await makeUser(db, { roles: ['admin'] });
  const ids = ['before-revocation', 'at-revocation', 'after-revocation'];
  for (const id of ids) await seed(id);
  const rows = await resolve(...ids.map((id) => link(id, null)));
  const update = records.update;
  const firstWrite = vi
    .spyOn(records, 'update')
    .mockImplementationOnce(async (...args) => {
      const saved = await update(...args);
      await updateRoles(db, admin, {
        userId: operator.userId,
        version: 1,
        roles: [],
      });
      return saved;
    });
  try {
    const results = await executeRelink(db, operator, rows);
    expect(results.map(({ result, error }) => [result, error])).toEqual([
      ['link', undefined],
      ['failed', 'INACCESSIBLE'],
      ['failed', 'INACCESSIBLE'],
    ]);
    expect(firstWrite).toHaveBeenCalledTimes(1);
  } finally {
    firstWrite.mockRestore();
  }
  const saved = await Promise.all(ids.map(record));
  expect(saved.map(({ workItemId }) => workItemId)).toEqual([
    targetId,
    null,
    null,
  ]);
  expect(
    await db.$count(
      auditEvents,
      inArray(
        auditEvents.objectId,
        saved.map((row) => row.id),
      ),
    ),
  ).toBe(1);
});

test('the CLI prints a JSON dry-run report and rejects non-admin or departed actors with exit code 1', async () => {
  const departed = await makeUser(testDb(), {
    status: 'departed',
    roles: ['admin'],
  });
  const before = await record('rep-offset');
  const plan = [link('rep-offset')];
  const [preview, member, former] = await Promise.all([
    cli(plan, 'synthetic-admin', true),
    cli(plan, rootOwner.userId, false),
    cli(plan, departed.userId, false),
  ]);
  expect(preview).toMatchObject({
    code: 0,
    report: {
      dryRun: true,
      counts: { link: 1, already: 0, drifted: 0, would_create_issue: 0 },
      errors: [],
    },
  });
  expect(preview.report.rows).toEqual([
    { oaReportId: 'rep-offset', recordId: before.id, targetId, result: 'link' },
  ]);
  for (const rejected of [member, former])
    expect(rejected).toMatchObject({
      code: 1,
      report: { rows: [], errors: ['INACCESSIBLE'] },
    });
  expect(await record('rep-offset')).toEqual(before);
});

test('invalid plan fields and empty paths are rejected at load time', async () => {
  const temp = await mkdtemp(tempPrefix);
  try {
    const file = join(temp, 'invalid.json');
    for (const change of [
      { expectedVersion: 1.5 },
      { target: { ...target, path: [] } },
      { target: { ...target, oaTaskId: 'task-leaf' } },
    ]) {
      await writeFile(
        file,
        JSON.stringify({ links: [{ ...link('invalid'), ...change }] }),
      );
      expect(() => loadRelinkPlan(file)).toThrow();
    }
  } finally {
    await rm(temp, { recursive: true });
  }
});
