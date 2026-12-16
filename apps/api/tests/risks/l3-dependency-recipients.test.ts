import { and, eq } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import type { Db } from '../../src/core/db.js';
import { notifications } from '../../src/core/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { riskRecipients } from '../../src/modules/risks/service.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

let db: Db;
let upstreamRoot: Actor;
let downstreamRoot: Actor;
let upstreamScopeId: string;
let packageId: string;
let upstreamId: string;
let downstreamId: string;
const title = '虚构上游供应风险';

beforeEach(async () => {
  db = testDb();
  upstreamRoot = await makeUser(db, { mustChangePassword: false });
  downstreamRoot = await makeUser(db, { mustChangePassword: false });
  const downstreamItemOwner = await makeUser(db);
  const upstreamScope = await makeProject(db, {
    rootOwnerId: upstreamRoot.userId,
  });
  const downstreamScope = await makeProject(db, {
    rootOwnerId: downstreamRoot.userId,
  });
  upstreamScopeId = upstreamScope.id;
  const workPackage = await makeWorkItem(db, {
    scopeId: upstreamScopeId,
    ownerId: upstreamRoot.userId,
    type: 'work_package',
  });
  packageId = workPackage.id;
  upstreamId = (
    await makeWorkItem(db, {
      scopeId: upstreamScopeId,
      ownerId: upstreamRoot.userId,
      parentId: packageId,
    })
  ).id;
  downstreamId = (
    await makeWorkItem(db, {
      scopeId: downstreamScope.id,
      ownerId: downstreamItemOwner.userId,
    })
  ).id;
});

function addDependency(
  from = upstreamId,
  to = downstreamId,
  state: 'unmet' | 'met' | 'cancelled' = 'unmet',
) {
  return db.insert(dependencies).values({
    createdBy: upstreamRoot.userId,
    upstreamId: from,
    downstreamId: to,
    state,
    cancelReason: state === 'cancelled' ? '虚构依赖已取消' : null,
  });
}

function createRisk(
  level: 'L1' | 'L2' | 'L3' = 'L3',
  links: { scopeId: string; workItemId?: string }[] = [
    { scopeId: upstreamScopeId, workItemId: upstreamId },
  ],
) {
  return callerFor(db, upstreamRoot).risk.create({
    kind: 'risk',
    title,
    level,
    handlerId: upstreamRoot.userId,
    links,
  });
}

function levelNotices(riskId: string) {
  return db
    .select({
      recipientId: notifications.recipientId,
      title: notifications.title,
    })
    .from(notifications)
    .where(
      and(
        eq(notifications.objectId, riskId),
        eq(notifications.kind, 'risk.level'),
      ),
    );
}

test('an L3 risk on an upstream item notifies the downstream scope root owner', async () => {
  await addDependency();
  const risk = await createRisk();
  expect(
    (await levelNotices(risk.id)).map((n) => n.recipientId).sort(),
  ).toEqual([upstreamRoot.userId, downstreamRoot.userId].sort());
});

test("a dependency on the item's parent work package also counts", async () => {
  await addDependency(packageId);
  const risk = await createRisk();
  expect((await levelNotices(risk.id)).map((n) => n.recipientId)).toContain(
    downstreamRoot.userId,
  );
});

test('L1 and L2 risks do not add downstream root owners', async () => {
  await addDependency();
  for (const level of ['L1', 'L2'] as const) {
    const risk = await createRisk(level);
    expect((await levelNotices(risk.id)).map((n) => n.recipientId)).toEqual([
      upstreamRoot.userId,
    ]);
  }
});

test('met or cancelled dependencies do not add downstream root owners', async () => {
  await addDependency(upstreamId, downstreamId, 'met');
  await addDependency(packageId, downstreamId, 'cancelled');
  const risk = await createRisk();
  expect((await levelNotices(risk.id)).map((n) => n.recipientId)).toEqual([
    upstreamRoot.userId,
  ]);
});

test('a downstream item in the same scope adds no extra recipient', async () => {
  const localItem = await makeWorkItem(db, {
    scopeId: upstreamScopeId,
    ownerId: downstreamRoot.userId,
  });
  await addDependency(upstreamId, localItem.id);
  const risk = await createRisk();
  expect((await levelNotices(risk.id)).map((n) => n.recipientId)).toEqual([
    upstreamRoot.userId,
  ]);
});

test('a risk linked only to a scope does not follow dependencies', async () => {
  await addDependency();
  const risk = await createRisk('L3', [{ scopeId: upstreamScopeId }]);
  expect((await levelNotices(risk.id)).map((n) => n.recipientId)).toEqual([
    upstreamRoot.userId,
  ]);
});

test('a downstream root owner who cannot read the risk is notified with canRead=false', async () => {
  await addDependency();
  const risk = await createRisk();
  await expect(
    callerFor(db, downstreamRoot).risk.get(risk),
  ).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
  expect(await riskRecipients(db, risk.id, 'L3')).toContainEqual({
    userId: downstreamRoot.userId,
    canRead: false,
  });
  const notice = (await levelNotices(risk.id)).find(
    (n) => n.recipientId === downstreamRoot.userId,
  );
  expect(notice?.title).toBe('你的项目受一项严重风险影响');
  expect(notice?.title).not.toContain(title);
});

test('raising a risk to L3 with setLevel notifies the downstream root owner', async () => {
  await addDependency();
  const risk = await createRisk('L2');
  const api = callerFor(db, upstreamRoot).risk;
  const { version } = await api.get(risk);
  expect((await levelNotices(risk.id)).map((n) => n.recipientId)).not.toContain(
    downstreamRoot.userId,
  );
  await api.setLevel({ id: risk.id, expectedVersion: version, level: 'L3' });
  expect(
    (await levelNotices(risk.id)).filter(
      (n) => n.recipientId === downstreamRoot.userId,
    ),
  ).toHaveLength(1);
});
