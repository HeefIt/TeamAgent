import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { buildServer } from '../../src/core/http.js';
import { auditEvents, notifications } from '../../src/core/schema.js';
import { sessions } from '../../src/modules/auth/schema.js';
import { tokenHash } from '../../src/modules/auth/service.js';
import { users } from '../../src/modules/org/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopes,
} from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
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
  const user = () => makeUser(db, { mustChangePassword: false });
  const editor = await user();
  const projectRoot = await user();
  const releaseRoot = await user();
  const project = await makeProject(db, { rootOwnerId: projectRoot.userId });
  const release = await makeRelease(db, { rootOwnerId: releaseRoot.userId });
  await db
    .insert(projectReleaseLinks)
    .values({ projectId: project.id, releaseId: release.id });
  const item = (scopeId: string, ownerId: string, title: string) =>
    makeWorkItem(db, { scopeId, ownerId, title, type: 'deliverable' });
  const target = await item(project.id, editor.userId, '虚构项目交付物');
  const source = await item(release.id, releaseRoot.userId, '虚构版本交付物');
  // 项目成员通过工作项引用只能读这个节点。
  await db
    .insert(projectItemRefs)
    .values({ projectId: project.id, workItemId: source.id });
  const api = (actor = editor, key?: string) =>
    callerFor(db, actor, key).deliverable;
  const submit = (label: string, deliverableId = source.id) =>
    api(releaseRoot).submitRevision({
      deliverableId,
      label,
      kind: 'git',
      location: '虚构仓库',
      gitCommit: 'abcd123',
      gitTag: '虚构标签',
    });
  const r1 = await submit('版本一');
  const input = {
    deliverableId: target.id,
    sourceRevisionId: r1.id,
    label: '项目一',
  };
  const get = () => api().get({ deliverableId: target.id });
  const accept = (revisionId: string, actor = projectRoot) =>
    api(actor).recordAcceptance({
      revisionId,
      conclusion: 'pass',
      conditionResults: [],
    });
  return {
    db,
    editor,
    project,
    release,
    releaseRoot,
    projectRoot,
    target,
    source,
    r1,
    input,
    api,
    get,
    submit,
    accept,
    item,
  };
}

let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
const fails = (p: Promise<unknown>, code: string) =>
  expect(p).rejects.toMatchObject({ cause: { code } });

test.each(['closed', 'cancelled'] as const)(
  '%s 的目标项目拒绝修订、引用、验收和更正，保留历史',
  async (status) => {
    await f.db
      .update(scopes)
      .set({ status: 'closed' })
      .where(eq(scopes.id, f.release.id));
    const first = await f.api().referenceRevision(f.input);
    const record = await f.accept(first.id);
    const next = await f.api().submitRevision({
      deliverableId: f.target.id,
      label: '二版',
      kind: 'physical',
    });
    await f.db
      .update(scopes)
      .set({ status })
      .where(eq(scopes.id, f.project.id));
    const error = {
      message: expect.stringContaining(
        status === 'closed' ? '已结项' : '已取消',
      ),
      cause: { code: 'INVALID_STATE' },
    };
    await expect(
      f.api().submitRevision({
        deliverableId: f.target.id,
        label: '三版',
        kind: 'physical',
      }),
    ).rejects.toMatchObject(error);
    await expect(
      f.api().referenceRevision({ ...f.input, label: '再次引用' }),
    ).rejects.toMatchObject(error);
    await expect(
      f.api(f.projectRoot).startReview({ revisionId: next.id }),
    ).rejects.toMatchObject(error);
    await expect(f.accept(next.id)).rejects.toMatchObject(error);
    await expect(
      f.api(f.projectRoot).recordAcceptance({
        revisionId: first.id,
        correctsRecordId: record.id,
        conclusion: 'fail',
        conditionResults: [],
        findings: '虚构问题',
      }),
    ).rejects.toMatchObject(error);
    expect(
      await f.api(f.projectRoot).get({ deliverableId: f.target.id }),
    ).toMatchObject({
      canAccept: false,
      canSubmit: false,
      canReference: false,
      revisions: [
        { id: next.id, records: [] },
        { id: first.id, records: [{ id: record.id }] },
      ],
    });
  },
);

test.each(['submitRevision', 'referenceRevision'] as const)(
  '%s 拒绝超过 200 字的修订名称',
  async (method) => {
    const input =
      method === 'submitRevision'
        ? { deliverableId: f.target.id, kind: 'physical' }
        : f.input;
    const app = buildServer(f.db);
    const token = randomUUID();
    await f.db.insert(sessions).values({
      userId: f.editor.userId,
      tokenHash: tokenHash(token),
      expiresAt: new Date(Date.now() + 60_000),
    });
    try {
      const send = (length: number) =>
        app.inject({
          method: 'POST',
          url: `/trpc/deliverable.${method}`,
          headers: { 'x-teamhub-csrf': '1' },
          cookies: { teamhub_session: token },
          payload: { ...input, label: '甲'.repeat(length) },
        });
      const invalid = await send(201);
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.data.appCode).toBe('VALIDATION');
      expect((await send(200)).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  },
);

test('a project deliverable references a revision of a linked release and needs its own acceptance', async () => {
  await f.accept(f.r1.id, f.releaseRoot);
  const saved = await f.api().referenceRevision({
    ...f.input,
    deliverableId: f.target.id.toUpperCase(),
    sourceRevisionId: f.r1.id.toUpperCase(),
    note: '项目说明',
  });
  expect(await f.get()).toMatchObject({
    state: 'submitted',
    acceptanceOwner: { id: f.projectRoot.userId },
    latestRevisionId: saved.id,
    revisions: [
      {
        label: '项目一',
        kind: 'git',
        location: '虚构仓库',
        gitCommit: 'abcd123',
        gitTag: '虚构标签',
        verifyState: 'fixed',
        note: '项目说明',
        submittedBy: f.editor.userId,
        records: [],
        source: {
          revisionId: f.r1.id,
          deliverableTitle: f.source.title,
          label: '版本一',
          newerRevisionExists: false,
        },
      },
    ],
  });
  await fails(f.api().referenceRevision(f.input), 'VALIDATION');
});

test('referencing a revision of an unlinked release or an unreadable deliverable is rejected', async () => {
  await fails(f.api(f.releaseRoot).referenceRevision(f.input), 'INACCESSIBLE');
  // 来源及项目均可读，但只负责项目中的另一个工作项。
  await f.item(f.project.id, f.releaseRoot.userId, '项目内其他成果');
  await fails(f.api(f.releaseRoot).referenceRevision(f.input), 'INVALID_STATE');
  const other = await makeRelease(f.db, { rootOwnerId: f.editor.userId });
  const outside = await f.item(other.id, f.editor.userId, '未关联成果');
  const r = await f.api().submitRevision({
    deliverableId: outside.id,
    label: '一',
    kind: 'physical',
  });
  await fails(
    f.api().referenceRevision({ ...f.input, sourceRevisionId: r.id }),
    'INVALID_STATE',
  );
  const hidden = await f.item(
    f.release.id,
    f.releaseRoot.userId,
    '无权查看的成果',
  );
  await fails(
    f.api().referenceRevision({
      ...f.input,
      sourceRevisionId: (await f.submit('一', hidden.id)).id,
    }),
    'INACCESSIBLE',
  );
  await fails(
    f.api().referenceRevision({ ...f.input, sourceRevisionId: randomUUID() }),
    'INACCESSIBLE',
  );
  const task = await makeWorkItem(f.db, {
    scopeId: f.project.id,
    ownerId: f.editor.userId,
  });
  await fails(
    f.api().referenceRevision({ ...f.input, deliverableId: task.id }),
    'INVALID_STATE',
  );
  await fails(
    f
      .api(f.releaseRoot)
      .referenceRevision({ ...f.input, deliverableId: f.source.id }),
    'INVALID_STATE',
  );
  const candidates = await f
    .api()
    .referenceOptions({ deliverableId: f.target.id.toUpperCase() });
  expect(candidates.map((c) => c.id)).toEqual([f.source.id]);
  await f.db
    .update(workItems)
    .set({ status: 'cancelled', cancelReason: '虚构原因' })
    .where(eq(workItems.id, f.target.id));
  await fails(f.api().referenceRevision(f.input), 'INVALID_STATE');
});

test('a newer release revision notifies the project deliverable owner and leaves the reference on r1', async () => {
  const pinned = await f.api().referenceRevision(f.input);
  const stale = await f.item(f.project.id, f.editor.userId, '已改为独立提交');
  await f.api().referenceRevision({ ...f.input, deliverableId: stale.id });
  await f.api().submitRevision({
    deliverableId: stale.id,
    label: '独立修订',
    kind: 'physical',
  });
  const r2 = await f.submit('版本二');
  const notices = await f.db
    .select()
    .from(notifications)
    .where(eq(notifications.recipientId, f.editor.userId));
  expect(notices).toHaveLength(1);
  expect(notices[0]).toMatchObject({ objectId: f.target.id });
  expect(notices[0]?.dedupeKey).toContain(f.target.id);
  expect(notices[0]?.dedupeKey).toContain(r2.id);
  expect(notices[0]?.title).not.toMatch(/版本二|虚构仓库|abcd123/);
  expect(await f.get()).toMatchObject({
    latestRevisionId: pinned.id,
    revisions: [{ source: { revisionId: f.r1.id, newerRevisionExists: true } }],
  });
  await f.db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.editor.userId));
  await f.submit('版本三');
  expect(
    await f.db
      .select()
      .from(notifications)
      .where(eq(notifications.recipientId, f.editor.userId)),
  ).toHaveLength(1);
});

test('switching to r2 is a new revision that must be accepted again', async () => {
  const p1 = await f.api().referenceRevision(f.input);
  await f.accept(p1.id);
  const r2 = await f.submit('版本二');
  const input = { ...f.input, sourceRevisionId: r2.id, label: '项目二' };
  const command = f.api(f.editor, randomUUID()).referenceRevision;
  const [a, b] = await Promise.all([command(input), command(input)]);
  expect(a).toEqual(b);
  expect(await f.get()).toMatchObject({
    state: 'submitted',
    latestRevisionId: a.id,
    revisions: [
      {
        id: a.id,
        source: { revisionId: r2.id, newerRevisionExists: false },
        records: [],
      },
      {
        id: p1.id,
        source: { revisionId: f.r1.id },
        records: [{ conclusion: 'pass' }],
      },
    ],
  });
});

test('loss of source access redacts identifiers and copied content and blocks replay', async () => {
  const command = f.api(f.editor, randomUUID()).referenceRevision;
  await command(f.input);
  await f.db
    .delete(projectItemRefs)
    .where(eq(projectItemRefs.workItemId, f.source.id));
  await fails(command(f.input), 'INACCESSIBLE');
  const history = await f.get();
  expect(history.revisions[0]?.source).toEqual({
    label: '版本一',
    deliverableTitle: f.source.title,
    revisionId: null,
    newerRevisionExists: null,
  });
  const json = JSON.stringify(history);
  for (const secret of [f.r1.id, '虚构仓库', 'abcd123', '虚构标签'])
    expect(json).not.toContain(secret);
});

test('a deliverable moved into a release offers only its original revisions to another project', async () => {
  const copied = await f.api().referenceRevision(f.input);
  const middle = await makeRelease(f.db, { rootOwnerId: f.editor.userId });
  await callerFor(f.db, f.editor).workItem.move({
    id: f.target.id,
    expectedVersion: f.target.version,
    scopeId: middle.id,
    parentId: null,
  });
  const reader = await makeUser(f.db, { mustChangePassword: false });
  const project = await makeProject(f.db, { rootOwnerId: reader.userId });
  const target = await f.item(project.id, reader.userId, '另一项目的成果');
  await f.db
    .insert(projectReleaseLinks)
    .values({ projectId: project.id, releaseId: middle.id });
  const [grant] = await f.db
    .insert(projectItemRefs)
    .values({ projectId: project.id, workItemId: f.target.id })
    .returning();
  if (!grant) throw new Error('缺少测试工作项引用');
  const api = f.api(reader);
  const input = { deliverableId: target.id };
  expect(
    (await api.get({ deliverableId: f.target.id })).revisions[0],
  ).toMatchObject({
    location: null,
    gitCommit: null,
    gitTag: null,
    source: { revisionId: null },
  });
  expect.soft(await api.referenceOptions(input)).toEqual([]);
  await expect(
    api.referenceRevision({
      ...input,
      label: '再次引用',
      sourceRevisionId: copied.id,
    }),
  ).rejects.toMatchObject({
    cause: { code: 'INVALID_STATE', message: '只能引用版本交付物的原始修订' },
  });

  const original = await f.api().submitRevision({
    deliverableId: f.target.id,
    label: '移动后的原始修订',
    kind: 'git',
    location: '虚构中间仓库',
    gitCommit: 'abcd789',
    gitTag: '样件标签',
  });
  expect(await api.referenceOptions(input)).toEqual([
    {
      id: f.target.id,
      title: f.target.title,
      revisions: [{ id: original.id, label: '移动后的原始修订' }],
    },
  ]);
  const pinned = await api.referenceRevision({
    ...input,
    label: '项目用样件',
    sourceRevisionId: original.id,
  });
  expect((await api.get(input)).revisions[0]).toMatchObject({
    id: pinned.id,
    sourceRevisionId: original.id,
    location: '虚构中间仓库',
    gitCommit: 'abcd789',
    gitTag: '样件标签',
  });
  await callerFor(f.db, reader).scope.removeItemRef({
    projectId: project.id,
    workItemId: f.target.id,
    id: grant.id,
    expectedVersion: grant.version,
  });
  expect((await api.get(input)).revisions[0]).toMatchObject({
    id: pinned.id,
    location: null,
    gitCommit: null,
    gitTag: null,
    sourceRevisionId: null,
    source: {
      label: '移动后的原始修订',
      deliverableTitle: f.target.title,
      revisionId: null,
      newerRevisionExists: null,
    },
  });
});

test('an administrator can reference an eligible revision with an admin audit', async () => {
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    totpSecret: 'synthetic',
    mustChangePassword: false,
  });
  const saved = await f.api(admin).referenceRevision(f.input);
  const events = await f.db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, saved.id));
  expect(events).toMatchObject([
    { action: 'deliverable.referenceRevision', actingAs: 'admin' },
  ]);
  await fails(
    f.api(admin).referenceRevision({ ...f.input, sourceRevisionId: saved.id }),
    'INVALID_STATE',
  );
});
