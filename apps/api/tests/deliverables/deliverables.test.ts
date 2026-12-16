import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { auditEvents, notifications } from '../../src/core/schema.js';
import { users } from '../../src/modules/org/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

async function fixture() {
  const db = testDb();
  const user = (displayName: string) =>
    makeUser(db, { displayName, mustChangePassword: false });
  const root = await user('虚构根负责人');
  const editor = await user('虚构交付人');
  const reviewer = await user('虚构验收人');
  const scope = await makeProject(db, { rootOwnerId: root.userId });
  const fields = { scopeId: scope.id, ownerId: editor.userId };
  const milestone = await makeWorkItem(db, {
    ...fields,
    type: 'milestone',
    acceptanceOwnerId: reviewer.userId,
  });
  const item = await makeWorkItem(db, {
    ...fields,
    type: 'deliverable',
    parentId: milestone.id,
  });
  const api = (actor = editor, key?: string) => callerFor(db, actor, key);
  const target = { deliverableId: item.id };
  const submit = (label = '第一版') =>
    api().deliverable.submitRevision({ ...target, label, kind: 'physical' });
  const record = (revisionId: string) => ({
    revisionId,
    conclusion: 'pass' as const,
    conditionResults: [],
  });
  const get = () => api().deliverable.get(target);
  const condition = (text: string) =>
    api().condition.create({
      workItemId: item.id,
      scopeId: scope.id,
      kind: 'deliverable',
      text,
    });
  return {
    db,
    user,
    root,
    editor,
    reviewer,
    fields,
    item,
    milestone,
    api,
    target,
    submit,
    get,
    condition,
    record,
  };
}
let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
const fails = (p: Promise<unknown>, code: string) =>
  expect(p).rejects.toMatchObject({ cause: { code } });
const met = (conditionVersionId: string) => ({
  conditionVersionId,
  result: 'met' as const,
});

test('a git revision requires a commit and keeps the commit recorded with its tag', async () => {
  const submit = f.api().deliverable.submitRevision;
  const input = {
    ...f.target,
    label: '交付版',
    kind: 'git' as const,
    gitTag: '测试标签',
  };
  for (const gitCommit of [undefined, 'abcdef', 'z'.repeat(7), 'a'.repeat(41)])
    await fails(submit({ ...input, gitCommit }), 'VALIDATION');
  const revision = await submit({ ...input, gitCommit: 'ABCDEF1' });
  expect((await f.get()).revisions).toMatchObject([
    {
      id: revision.id,
      gitCommit: 'abcdef1',
      gitTag: '测试标签',
      verifyState: 'fixed',
    },
  ]);
  await fails(f.submit(input.label), 'VALIDATION');
  await submit({
    ...input,
    label: '无标签',
    gitTag: undefined,
    gitCommit: 'A'.repeat(40),
  });
});

test('nas, physical and other revisions are marked unverified and still accepted', async () => {
  for (const kind of ['nas', 'physical', 'other'] as const) {
    const input = { ...f.target, label: kind, kind };
    if (kind !== 'physical')
      await fails(f.api().deliverable.submitRevision(input), 'VALIDATION');
    const revision = await f.api().deliverable.submitRevision({
      ...input,
      location: kind === 'physical' ? undefined : '虚构样件库',
    });
    await f.api(f.reviewer).deliverable.recordAcceptance(f.record(revision.id));
    expect(
      (await f.get()).revisions.find((r) => r.id === revision.id),
    ).toMatchObject({
      verifyState: 'unverified',
      records: [{ verifyState: 'unverified', conclusion: 'pass' }],
    });
  }
});

test('the acceptance owner is the nearest milestone acceptance owner, else the root owner', async () => {
  const { acceptanceOwnerOf } = await import(
    '../../src/modules/deliverables/service.js'
  );
  const outer = await makeWorkItem(f.db, {
    ...f.fields,
    type: 'milestone',
    acceptanceOwnerId: f.root.userId,
  });
  await f.db
    .update(workItems)
    .set({ parentId: outer.id })
    .where(eq(workItems.id, f.milestone.id));
  expect(await acceptanceOwnerOf(f.db, f.item.id)).toBe(f.reviewer.userId);
  const revision = await f.submit();
  const key = randomUUID();
  const start = () =>
    f.api(f.reviewer, key).deliverable.startReview({ revisionId: revision.id });
  await start();
  await f.db
    .update(workItems)
    .set({ acceptanceOwnerId: f.editor.userId })
    .where(eq(workItems.id, f.milestone.id));
  expect((await f.get()).acceptanceOwner).toEqual({
    id: f.editor.userId,
    name: '虚构交付人',
  });
  await fails(start(), 'INACCESSIBLE');
  await f.api().deliverable.recordAcceptance(f.record(revision.id));
  await f.db
    .update(workItems)
    .set({ parentId: null })
    .where(eq(workItems.id, f.item.id));
  expect(await acceptanceOwnerOf(f.db, f.item.id)).toBe(f.root.userId);
});

test('only the acceptance owner records a conclusion; a departed owner cannot', async () => {
  const revision = await f.submit();
  const input = f.record(revision.id);
  await fails(f.api().deliverable.recordAcceptance(input), 'INACCESSIBLE');
  await fails(
    f.api(f.reviewer).deliverable.submitRevision({
      ...f.target,
      label: '越权',
      kind: 'physical',
    }),
    'INACCESSIBLE',
  );
  const stranger = f.api(await f.user('虚构外人')).deliverable;
  await fails(stranger.get(f.target), 'INACCESSIBLE');
  await fails(stranger.get({ deliverableId: randomUUID() }), 'INACCESSIBLE');
  await f.db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.reviewer.userId));
  await fails(
    f.api(f.reviewer).deliverable.recordAcceptance(input),
    'UNAUTHENTICATED',
  );
  expect((await f.get()).acceptanceOwner.id).toBe(f.reviewer.userId);
});

test('pass requires every active condition met; fail and need_more require findings', async () => {
  const a = met((await f.condition('虚构条件甲')).currentVersionId);
  const b = met((await f.condition('虚构条件乙')).currentVersionId);
  const input = f.record((await f.submit()).id);
  const record = f.api(f.reviewer).deliverable.recordAcceptance;
  for (const conditionResults of [
    [a],
    [a, a],
    [a, met(randomUUID())],
    [a, b, met(randomUUID())],
    [a, { ...b, result: 'unmet' as const }],
  ])
    await fails(record({ ...input, conditionResults }), 'VALIDATION');
  for (const conclusion of ['fail', 'need_more'] as const) {
    await fails(
      record({
        ...input,
        conclusion,
        conditionResults: [a, b],
        findings: '  ',
      }),
      'VALIDATION',
    );
    await record({
      ...input,
      conclusion,
      conditionResults: [a, b],
      findings: '虚构发现',
    });
    expect((await f.get()).state).toBe(
      conclusion === 'fail' ? 'failed' : 'need_more',
    );
  }
  await record({ ...input, conditionResults: [b, a] });
  expect((await f.get()).state).toBe('passed');
});

test('a new revision shows submitted and does not inherit the previous pass', async () => {
  expect((await f.get()).state).toBe('not_submitted');
  const first = await f.submit();
  const saved = await f
    .api(f.reviewer)
    .deliverable.recordAcceptance(f.record(first.id));
  const second = await f.submit('第二版');
  const { deliverableState } = await import(
    '../../src/modules/deliverables/service.js'
  );
  expect(await deliverableState(f.db, f.item.id)).toEqual({
    state: 'submitted',
    latestRevisionId: second.id,
    latestRecordId: null,
  });
  expect(
    (await f.get()).revisions.find((r) => r.id === first.id)?.records,
  ).toMatchObject([{ id: saved.id, conclusion: 'pass' }]);
  await fails(
    f.api(f.reviewer).deliverable.recordAcceptance(f.record(first.id)),
    'INVALID_STATE',
  );
});

test('a correction points to the record it corrects and a later non-pass is not rolled back', async () => {
  const original = await f.condition('原条件');
  const input = {
    ...f.record((await f.submit()).id),
    conditionResults: [met(original.currentVersionId)],
  };
  const record = f.api(f.reviewer).deliverable.recordAcceptance;
  const first = await record(input);
  const revised = await f.api().condition.revise({
    id: original.id,
    expectedVersion: original.version,
    text: '新条件',
  });
  const correction = {
    ...input,
    correctsRecordId: first.id,
    conclusion: 'fail' as const,
    findings: '虚构缺陷',
  };
  await fails(
    record({
      ...correction,
      conditionResults: [met(revised.currentVersionId)],
    }),
    'VALIDATION',
  );
  const corrected = await record(correction);
  expect(await f.get()).toMatchObject({
    state: 'failed',
    revisions: [
      {
        records: [
          {
            id: corrected.id,
            correctsRecordId: first.id,
            conditionResults: [{ text: '原条件', versionNo: 1 }],
          },
          { id: first.id, conclusion: 'pass' },
        ],
      },
    ],
  });
  await fails(record(correction), 'INVALID_STATE');
  const second = await f.submit('第二版');
  await fails(
    record({
      ...correction,
      revisionId: second.id,
      correctsRecordId: corrected.id,
    }),
    'INVALID_STATE',
  );
  await record({ ...input, correctsRecordId: corrected.id });
  expect((await f.get()).state).toBe('submitted');
});

test('start review moves the latest revision to in_review', async () => {
  const old = await f.submit();
  const input = { revisionId: (await f.submit('第二版')).id };
  const start = f.api(f.reviewer).deliverable.startReview;
  await fails(start({ revisionId: old.id }), 'INVALID_STATE');
  const [a, b] = await Promise.all([start(input), start(input)]);
  expect(a).toEqual(b);
  expect((await f.get()).state).toBe('in_review');
  await f
    .api(f.reviewer)
    .deliverable.recordAcceptance(f.record(input.revisionId));
  await fails(start(input), 'INVALID_STATE');
});

test('a repeated acceptance submission with the same key records once', async () => {
  const input = f.record((await f.submit()).id);
  const record = f.api(f.reviewer, randomUUID()).deliverable.recordAcceptance;
  const [a, b] = await Promise.all([record(input), record(input)]);
  expect(a.id).toBe(b.id);
  expect((await f.get()).revisions[0]?.records).toMatchObject([
    { id: a.id, actingAs: 'acceptance_owner' },
  ]);
});

test('an uppercase revision ID starts review of the latest revision', async () => {
  const revision = await f.submit();
  await f
    .api(f.reviewer)
    .deliverable.startReview({ revisionId: revision.id.toUpperCase() });
  expect(await f.get()).toMatchObject({
    state: 'in_review',
    latestRevisionId: revision.id,
  });
});

test.each(['revisionId', 'conditionVersionId'] as const)(
  'a new acceptance record accepts an uppercase %s',
  async (field) => {
    const revision = await f.submit();
    const condition = await f.condition('虚构尺寸已核对');
    const versionId = condition.currentVersionId;
    await f.api(f.reviewer).deliverable.recordAcceptance({
      ...f.record(
        field === 'revisionId' ? revision.id.toUpperCase() : revision.id,
      ),
      conditionResults: [
        met(
          field === 'conditionVersionId' ? versionId.toUpperCase() : versionId,
        ),
      ],
    });
    expect(await f.get()).toMatchObject({
      state: 'passed',
      revisions: [
        {
          records: [
            { revisionId: revision.id, conditionResults: [met(versionId)] },
          ],
        },
      ],
    });
  },
);

test('an uppercase corrected record ID refers to the same original record', async () => {
  const record = f.api(f.reviewer).deliverable.recordAcceptance;
  const input = f.record((await f.submit()).id);
  const original = await record(input);
  await record({
    ...input,
    correctsRecordId: original.id.toUpperCase(),
    conclusion: 'fail',
    findings: '虚构样件缺件',
  });
  expect(await f.get()).toMatchObject({
    state: 'failed',
    revisions: [
      {
        records: [
          { correctsRecordId: original.id, isCorrection: true },
          { id: original.id },
        ],
      },
    ],
  });
});

test('a non-owner administrator can start, record and correct acceptance with admin audit events', async () => {
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'synthetic',
  });
  const api = f.api(admin).deliverable;
  const input = f.record((await f.submit()).id);
  expect(await f.get()).toMatchObject({ canAccept: false });
  expect(await api.get(f.target)).toMatchObject({
    canAccept: true,
    acceptanceOwner: { id: f.reviewer.userId },
  });
  const start = await api.startReview({ revisionId: input.revisionId });
  const original = await api.recordAcceptance(input);
  const correction = await api.recordAcceptance({
    ...input,
    correctsRecordId: original.id,
    conclusion: 'need_more',
    findings: '缺少样件照片',
  });
  expect(await api.get(f.target)).toMatchObject({
    state: 'need_more',
    latestRecordId: correction.id,
  });
  const events = await f.db
    .select({
      id: auditEvents.objectId,
      action: auditEvents.action,
      actingAs: auditEvents.actingAs,
    })
    .from(auditEvents)
    .where(eq(auditEvents.actorId, admin.userId));
  expect(events).toHaveLength(3);
  expect(events).toEqual(
    expect.arrayContaining([
      { id: start.id, action: 'deliverable.startReview', actingAs: 'admin' },
      {
        id: original.id,
        action: 'deliverable.recordAcceptance',
        actingAs: 'admin',
      },
      {
        id: correction.id,
        action: 'deliverable.recordAcceptance',
        actingAs: 'admin',
      },
    ]),
  );
});

test('revisions, reviews and acceptance records are append-only for teamhub_app', async () => {
  const revision = await f.submit();
  await f.api(f.reviewer).deliverable.startReview({ revisionId: revision.id });
  await f.api(f.reviewer).deliverable.recordAcceptance(f.record(revision.id));
  for (const name of ['revisions', 'revision_reviews', 'acceptance_records']) {
    const table = sql.identifier(name);
    await expect(f.db.execute(sql`update ${table} set id=id`)).rejects.toThrow(
      /permission denied/,
    );
    await expect(f.db.execute(sql`delete from ${table}`)).rejects.toThrow(
      /permission denied/,
    );
  }
});

test('submitting notifies the acceptance owner; recording notifies the deliverable owner', async () => {
  const revision = await f.submit('虚构保密标签');
  await f.api(f.reviewer).deliverable.recordAcceptance({
    ...f.record(revision.id),
    findings: '虚构保密发现',
  });
  const rows = await f.db
    .select()
    .from(notifications)
    .where(eq(notifications.objectId, f.item.id));
  expect(rows.map((r) => r.recipientId).sort()).toEqual(
    [f.reviewer.userId, f.editor.userId].sort(),
  );
  for (const row of rows) {
    expect(row.objectType).toBe('work_item');
    expect(row.title).not.toMatch(/虚构保密/);
  }
});

test('only live deliverables accept revisions and a revision remains available in the item history', async () => {
  const task = await makeWorkItem(f.db, f.fields);
  const submit = (deliverableId: string) =>
    f.api().deliverable.submitRevision({
      deliverableId,
      label: '样件',
      kind: 'physical',
    });
  await fails(submit(task.id), 'VALIDATION');
  await f.submit();
  await fails(
    f.api().workItem.update({
      id: f.item.id,
      expectedVersion: f.item.version,
      type: 'task',
    }),
    'VALIDATION',
  );
  await f.db
    .update(workItems)
    .set({ status: 'cancelled', cancelReason: '虚构取消' })
    .where(eq(workItems.id, f.item.id));
  await fails(submit(f.item.id), 'INVALID_STATE');
  expect((await f.get()).revisions).toHaveLength(1);
});
