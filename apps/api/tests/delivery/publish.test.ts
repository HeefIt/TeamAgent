import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { auditEvents, notifications } from '../../src/core/schema.js';
import {
  projectReleaseLinks,
  scopeMembers,
} from '../../src/modules/scopes/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

async function fixture() {
  const db = testDb();
  const root = await makeUser(db, {
    displayName: '虚构版本负责人',
    mustChangePassword: false,
  });
  const release = await makeRelease(db, {
    rootOwnerId: root.userId,
    status: 'active',
  });
  const api = (actor = root, key?: string) => callerFor(db, actor, key);
  const target = { releaseId: release.id };
  const input = {
    ...target,
    expectedVersion: release.version,
    conditionResults: [],
  };
  const condition = (text: string) =>
    api().condition.create({
      scopeId: release.id,
      workItemId: null,
      kind: 'release',
      text,
    });
  return { db, root, release, api, target, input, condition };
}
let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
const met = (conditionVersionId: string) => ({
  conditionVersionId,
  result: 'met' as const,
});
const fails = (p: Promise<unknown>, code: string) =>
  expect(p).rejects.toMatchObject({ cause: { code } });

test('the release owner publishes after judging every release condition met', async () => {
  const initial = await f.condition('初版检查');
  const revised = await f.api().condition.revise({
    id: initial.id,
    expectedVersion: initial.version,
    text: '核对最终清单',
  });
  const removed = await f.condition('旧样件检查');
  await f.api().condition.deactivate({
    id: removed.id,
    expectedVersion: removed.version,
    reason: '已撤销',
  });
  const second = await f.condition('样件齐全');
  const input = {
    ...f.input,
    releaseId: f.release.id.toUpperCase(),
    note: '同意发布',
    conditionResults: [
      met(revised.currentVersionId.toUpperCase()),
      met(second.currentVersionId),
    ],
  };
  const api = f.api(f.root, randomUUID()).delivery;
  const receipt = await api.publishRelease(input);
  expect(await api.publishRelease(input)).toEqual(receipt);
  expect(await f.api().scope.get({ id: f.release.id })).toMatchObject({
    status: 'published',
    version: 2,
  });
  expect(await api.publications({ releaseId: input.releaseId })).toMatchObject([
    {
      id: receipt.id,
      note: '同意发布',
      actorName: '虚构版本负责人',
      actingAs: 'root_owner',
      createdAt: expect.any(Date),
      conditionResults: [
        {
          ...met(revised.currentVersionId),
          text: '核对最终清单',
          versionNo: 2,
        },
        { ...met(second.currentVersionId), text: '样件齐全' },
      ],
    },
  ]);
});

test('an unmet or missing condition result blocks publishing', async () => {
  const old = await f.condition('旧要求');
  const current = await f.api().condition.revise({
    id: old.id,
    expectedVersion: old.version,
    text: '新要求',
  });
  const a = met(current.currentVersionId);
  const b = met((await f.condition('另一个要求')).currentVersionId);
  const publish = f.api().delivery.publishRelease;
  for (const conditionResults of [
    [a],
    [a, b, met(randomUUID())],
    [a, a],
    [a, met(randomUUID())],
    [b, met(old.currentVersionId)],
  ]) {
    await fails(publish({ ...f.input, conditionResults }), 'VALIDATION');
  }
  await fails(
    publish({ ...f.input, conditionResults: [a, { ...b, result: 'unmet' }] }),
    'INVALID_STATE',
  );
  expect(await f.api().delivery.publications(f.target)).toEqual([]);
  expect(await f.api().scope.get({ id: f.release.id })).toMatchObject({
    status: 'active',
    version: 1,
  });
});

test('a release with all tasks done and deliverables passed is still not published until confirmed', async () => {
  const fields = { scopeId: f.release.id, ownerId: f.root.userId };
  const task = await makeWorkItem(f.db, fields);
  await f.api().workItem.setStatus({
    id: task.id,
    expectedVersion: task.version,
    status: 'done',
  });
  const item = await makeWorkItem(f.db, { ...fields, type: 'deliverable' });
  const revision = await f.api().deliverable.submitRevision({
    deliverableId: item.id,
    label: '终版',
    kind: 'physical',
  });
  await f.api().deliverable.recordAcceptance({
    revisionId: revision.id,
    conclusion: 'pass',
    conditionResults: [],
  });
  expect(await f.api().scope.get({ id: f.release.id })).toMatchObject({
    status: 'active',
  });
  expect(await f.api().delivery.publications(f.target)).toEqual([]);
  await f.api().delivery.publishRelease(f.input);
  expect(await f.api().scope.get({ id: f.release.id })).toMatchObject({
    status: 'published',
  });
});

test('publishing notifies root owners of linked projects they can read', async () => {
  const owner = await makeUser(f.db, { mustChangePassword: false });
  const departed = await makeUser(f.db, { status: 'departed' });
  const linked = [];
  for (const actor of [owner, owner, f.root, departed]) {
    const project = await makeProject(f.db, { rootOwnerId: actor.userId });
    await f.db
      .insert(projectReleaseLinks)
      .values({ projectId: project.id, ...f.target });
    if (actor === owner) linked.push(project);
  }
  await makeProject(f.db, { rootOwnerId: owner.userId });
  const publication = await f.api().delivery.publishRelease(f.input);
  const rows = await f.db
    .select()
    .from(notifications)
    .where(
      sql`${notifications.dedupeKey} like ${`release_published:${publication.id}:%`}`,
    );
  expect(rows).toHaveLength(2);
  for (const project of linked) {
    const row = rows.find((r) => r.objectId === project.id);
    expect(row).toMatchObject({
      recipientId: owner.userId,
      objectType: 'scope',
      title: `版本已发布：${f.release.name}（${project.name}）`,
    });
    expect(row?.dedupeKey).toContain(publication.id);
  }
  await fails(f.api(owner).delivery.publications(f.target), 'INACCESSIBLE');
});

test('release publications are append-only for teamhub_app', async () => {
  const { id } = await f.api().delivery.publishRelease(f.input);
  for (const statement of [
    sql`update release_publications set note='改写' where id=${id}`,
    sql`delete from release_publications where id=${id}`,
  ])
    await expect(f.db.execute(statement)).rejects.toThrow(/permission denied/);
});

test('only the owner or admin can publish an active release at its current version', async () => {
  const reader = await makeUser(f.db, { mustChangePassword: false });
  await f.db
    .insert(scopeMembers)
    .values({ scopeId: f.release.id, userId: reader.userId });
  await fails(f.api(reader).delivery.publishRelease(f.input), 'INACCESSIBLE');
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  const api = f.api(admin).delivery;
  const draft = await makeRelease(f.db, { rootOwnerId: reader.userId });
  await expect(
    api.publishRelease({ ...f.input, releaseId: draft.id }),
  ).rejects.toMatchObject({
    message: expect.stringContaining('启用'),
    cause: { code: 'INVALID_STATE' },
  });
  const project = await makeProject(f.db, {
    rootOwnerId: reader.userId,
    status: 'active',
  });
  await fails(
    api.publishRelease({ ...f.input, releaseId: project.id }),
    'VALIDATION',
  );
  await fails(
    api.publishRelease({ ...f.input, releaseId: randomUUID() }),
    'INACCESSIBLE',
  );
  await fails(
    api.publishRelease({ ...f.input, expectedVersion: 2 }),
    'STALE_VERSION',
  );
  await api.publishRelease(f.input);
  await fails(
    api.publishRelease({ ...f.input, expectedVersion: 2 }),
    'INVALID_STATE',
  );
  expect(await f.api(reader).delivery.publications(f.target)).toMatchObject([
    { actingAs: 'admin', actorId: admin.userId },
  ]);
  expect(
    await f.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, f.release.id)),
  ).toMatchObject([
    {
      actingAs: 'admin',
      actorId: admin.userId,
      before: { status: 'active', version: 1 },
      after: { status: 'published', version: 2 },
    },
  ]);
});
