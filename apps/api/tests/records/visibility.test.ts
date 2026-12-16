import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { authorize } from '../../src/core/authz.js';
import { canSeeWholeDay } from '../../src/modules/records/visibility.js';
import { projectItemRefs } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { testDb } from '../helpers/db.js';
import { makeWorkItem } from '../helpers/factory.js';
import { fixture } from './fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture(testDb());
});

test.each([
  ['owner', true],
  ['group leader', true],
  ['team manager', true],
  ['admin', true],
  ['root owner of the linked project', true],
  ['root owner of an unrelated project', false],
  ['root owner of a project referencing the release item', true],
  ['another member', false],
])('%s sees the record: %s', async (who, expected) => {
  const actors = {
    owner: f.owner,
    'group leader': f.leader,
    'team manager': f.manager,
    admin: f.admin,
    'root owner of the linked project': f.root,
    'root owner of an unrelated project': f.unrelatedRoot,
    'root owner of a project referencing the release item': f.refRoot,
    'another member': f.member,
  };
  const actor = actors[who as keyof typeof actors];
  const record = await f.create();
  const page = await f.api(actor).record.list({ ownerId: f.owner.userId });
  expect(page.items.some((r) => r.id === record.id)).toBe(expected);
  const day = await f
    .api(actor)
    .record.listDay({ ownerId: f.owner.userId, workDate: '2026-11-01' });
  expect(day.items.some((r) => r.id === record.id)).toBe(expected);
  if (expected)
    expect(
      (await f.api(actor).record.history({ id: record.id })).items,
    ).toHaveLength(1);
  else
    await expect(
      f.api(actor).record.history({ id: record.id }),
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: { code: 'INACCESSIBLE' },
    });
});

test('a root owner sees only the part linked to their project', async () => {
  const own = await f.create();
  await f.create({
    workItemId: null,
    scopeId: f.unrelated.id,
    doneText: '另一个项目的内容',
  });
  await f.create({ workItemId: null, doneText: '无项目内容' });
  const page = await f
    .api(f.root)
    .record.listDay({ ownerId: f.owner.userId, workDate: '2026-11-01' });
  expect(page.items.map((r) => r.id)).toEqual([own.id]);
  expect(
    (
      await f
        .api()
        .record.listDay({ ownerId: f.owner.userId, workDate: '2026-11-01' })
    ).items,
  ).toHaveLength(3);
});

test('whole-day access excludes project roots even when they see every record', async () => {
  await f.create();
  for (const actor of [f.owner, f.leader, f.manager, f.admin]) {
    await expect(
      authorize(testDb(), actor, canSeeWholeDay(f.owner.userId)),
    ).resolves.toBeTruthy();
  }
  for (const actor of [f.root, f.refRoot, f.member]) {
    await expect(
      authorize(testDb(), actor, canSeeWholeDay(f.owner.userId)),
    ).rejects.toMatchObject({ code: 'INACCESSIBLE' });
  }
});

test('record visibility and scope filters follow the work item current scope', async () => {
  const r = await f.create({ scopeId: f.scope.id });
  await testDb()
    .update(workItems)
    .set({ scopeId: f.unrelated.id })
    .where(eq(workItems.id, f.task.id));
  expect(
    (await f.api(f.root).record.list({ ownerId: f.owner.userId })).items,
  ).toEqual([]);
  expect(
    (await f.api(f.refRoot).record.list({ ownerId: f.owner.userId })).items,
  ).toEqual([]);
  const page = await f
    .api(f.unrelatedRoot)
    .record.list({ ownerId: f.owner.userId, scopeId: f.unrelated.id });
  expect(page.items).toEqual([
    expect.objectContaining({ id: r.id, scopeId: f.unrelated.id }),
  ]);
  expect(
    (
      await f
        .api()
        .record.list({ ownerId: f.owner.userId, scopeId: f.scope.id })
    ).items,
  ).toEqual([]);
});

test('a reference authorizes only the exact item, and revocation also hides history', async () => {
  const r = await f.create();
  const child = await makeWorkItem(testDb(), {
    scopeId: f.scope.id,
    ownerId: f.owner.userId,
    parentId: f.task.id,
  });
  await f.create({ workItemId: child.id });
  expect(
    (await f.api(f.refRoot).record.list({ ownerId: f.owner.userId })).items.map(
      (x) => x.id,
    ),
  ).toEqual([r.id]);
  await testDb()
    .delete(projectItemRefs)
    .where(eq(projectItemRefs.projectId, f.refProject.id));
  expect(
    (await f.api(f.refRoot).record.list({ ownerId: f.owner.userId })).items,
  ).toEqual([]);
  await expect(
    f.api(f.refRoot).record.history({ id: r.id }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  await expect(
    f.api(f.refRoot).record.history({ id: randomUUID() }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
});
