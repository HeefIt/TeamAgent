import { sql } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { sendReminders } from '../../src/modules/jobs/reminders.js';
import { fixture } from '../changes/fixture.js';
import { ownerDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

const tick = (time: string) =>
  sendReminders(testDb(), new Date(`2030-01-${time}:00+08:00`));
async function sent(id: string) {
  return (
    await testDb().execute(
      sql`select recipient_id,object_type,title from notifications where kind='reminder' and object_id=${id} order by created_at,id`,
    )
  ).rows;
}
async function afterReminderCandidates(
  time: string,
  edit: () => Promise<void>,
) {
  const gate = await ownerDb().$client.connect();
  let run: Promise<void> | undefined;
  try {
    await gate.query('begin');
    await gate.query('lock table reminder_states in share mode');
    run = tick(time);
    await vi.waitUntil(
      async () =>
        (
          await gate.query(
            `select 1 from pg_stat_activity where datname=current_database() and pg_backend_pid()=any(pg_blocking_pids(pid))`,
          )
        ).rowCount,
      { timeout: 5000 },
    );
    await edit();
  } finally {
    await gate.query('rollback');
    gate.release();
    await run;
  }
}
test('AT-13 with V approved and A silent only the root owner of A is reminded; nothing after A rejects', async () => {
  const v = await fixture(),
    a = await fixture();
  await a.api().scope.addMember({ scopeId: a.scopeId, userId: v.root.userId });
  v.payload.targets.push(a.target);
  const request = await v.api().changeRequest.submit(v.input);
  await v
    .api()
    .changeRequest.decide({ ...request, scopeId: v.scopeId, kind: 'approve' });
  await tick('07T10:00');
  const expected = [
    {
      recipient_id: a.root.userId,
      object_type: 'change_request',
      title: `待处理提醒：${v.input.title}`,
    },
  ];
  expect(await sent(request.id)).toEqual(expected);
  await a.api().changeRequest.decide({
    ...request,
    scopeId: a.scopeId,
    kind: 'reject',
    comment: '继续评估',
  });
  await tick('08T10:00');
  expect(await sent(request.id)).toEqual(expected);
});
test('reminders follow the interval and work hours and re-check eligibility in the inserting statement', async () => {
  const f = await fixture();
  const req = await f.api().changeRequest.submit(f.input);
  await tick('07T08:00');
  expect(await sent(req.id)).toHaveLength(0);
  await tick('07T10:00');
  await tick('08T09:59');
  expect(await sent(req.id)).toHaveLength(1);
  await tick('08T10:00');
  expect(await sent(req.id)).toHaveLength(2);
  await afterReminderCandidates('09T10:00', async () => {
    await f.api().changeRequest.withdraw({ id: req.id, expectedVersion: 1 });
  });
  expect(await sent(req.id)).toHaveLength(2);
});

test.each(['在职资格', '最后一个实时标记'] as const)(
  '候选取出后撤销%s，写通知时停止对外确认催办',
  async (revoked) => {
    const f = await fixture();
    const business = await makeUser(f.db, {
      roles: ['business'],
      mustChangePassword: false,
    });
    const item = await makeWorkItem(f.db, {
      scopeId: f.scopeId,
      ownerId: f.root.userId,
      type: 'deliverable',
    });
    f.draft.deliverables.push({
      workItemId: item.id,
      title: item.title,
      conditions: [],
      isExternalCommitment: false,
    });
    const req = await f.api().changeRequest.submit(f.input);
    const marked = await f.api().workItem.update({
      id: item.id,
      expectedVersion: item.version,
      isExternalCommitment: true,
      reason: '样件增加对外承诺',
    });
    const received = async () =>
      (await sent(req.id)).filter((n) => n.recipient_id === business.userId);
    await tick('07T10:00');
    const first = await received();
    expect(first).toHaveLength(1);
    await afterReminderCandidates('08T10:00', async () => {
      if (revoked === '在职资格') {
        await f.db.execute(
          sql`update users set status='departed',departed_at=now() where id=${business.userId}`,
        );
      } else {
        await f.api().workItem.update({
          id: item.id,
          expectedVersion: marked.version,
          isExternalCommitment: false,
          reason: '撤销样件对外承诺',
        });
      }
    });
    expect(await received()).toEqual(first);
    if (revoked === '最后一个实时标记') {
      expect(
        (await f.api(business).center.my()).todos.filter(
          (t) => t.objectId === req.id,
        ),
      ).toEqual([]);
      await expect(
        f.api(business).changeRequest.get({ id: req.id }),
      ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
    }
  },
);

test('候选取出后唯一带标记的基线外子项移出移动子树，商务不再收到催办', async () => {
  const f = await fixture();
  const business = await makeUser(f.db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  const dest = await makeProject(f.db, { rootOwnerId: f.root.userId });
  const owner = { scopeId: f.scopeId, ownerId: f.root.userId };
  const task = await makeWorkItem(f.db, {
    ...owner,
    type: 'task',
    parentId: f.m.id,
  });
  const child = await makeWorkItem(f.db, {
    ...owner,
    type: 'deliverable',
    parentId: task.id,
  });
  f.draft.milestones = [];
  f.payload.targets.push({ scopeId: dest.id, draft: null });
  f.payload.moves.push({
    workItemId: f.m.id,
    toScopeId: dest.id,
    toParentId: null,
  });
  const { id } = await f.api().changeRequest.submit(f.input);
  const marked = await f.api().workItem.update({
    id: child.id,
    expectedVersion: child.version,
    isExternalCommitment: true,
    reason: '样件增加对外承诺',
  });
  expect(
    (await f.api(business).changeRequest.get({ id })).status.external.required,
  ).toBe(true);
  const received = async () =>
    (await sent(id)).filter((row) => row.recipient_id === business.userId);
  await tick('07T10:00');
  const first = await received();
  expect(first).toHaveLength(1);
  await afterReminderCandidates('08T10:00', async () => {
    await f.api().workItem.move({
      id: child.id,
      expectedVersion: marked.version,
      scopeId: f.scopeId,
      parentId: null,
    });
    expect(await f.api().workItem.get({ id: child.id })).toMatchObject({
      isExternalCommitment: true,
      parentId: null,
    });
    expect(
      (await f.api().changeRequest.get({ id })).status.external.required,
    ).toBe(false);
    await expect(
      f.api(business).changeRequest.get({ id }),
    ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
  });
  expect(await received()).toEqual(first);
});

test('须确认下游的商务代理能收到由修订标记或批准人勾选触发的对外确认催办', async () => {
  const f = await fixture(),
    down = await fixture();
  const business = await makeUser(f.db, {
    roles: ['business'],
    mustChangePassword: false,
  });
  await down.api().delegation.create({
    scopeId: down.scopeId,
    delegateId: business.userId,
    validFrom: '2020-01-01',
    validTo: '2099-12-31',
  });
  await f.db.insert(dependencies).values({
    upstreamId: f.m.id,
    downstreamId: down.d.id,
    createdBy: f.root.userId,
  });
  const stored = await f
    .api()
    .changeRequest.submit({ ...f.input, marksExternal: true });
  const approved = await f.api().changeRequest.submit(f.input);
  await f.api().changeRequest.decide({
    ...approved,
    scopeId: f.scopeId,
    kind: 'approve',
    marksExternal: true,
  });
  await tick('07T10:00');
  const { rows } = await f.db.execute<{ object_id: string }>(sql`
    select object_id from notifications where recipient_id=${business.userId} and kind='reminder'
      and object_id in (${stored.id},${approved.id})
      and dedupe_key like 'reminder:external_confirmation:%'`);
  expect(rows.map((r) => r.object_id).sort()).toEqual(
    [stored.id, approved.id].sort(),
  );
});
