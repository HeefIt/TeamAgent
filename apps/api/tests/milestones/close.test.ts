import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test, vi } from 'vitest';
import { auditEvents, notifications } from '../../src/core/schema.js';
import { sendReminders } from '../../src/modules/jobs/reminders.js';
import { users } from '../../src/modules/org/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopeMembers,
  scopes,
} from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { ownerDb, testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

async function fixture() {
  const db = testDb();
  const user = () => makeUser(db, { mustChangePassword: false });
  const [owner, reviewer, root] = await Promise.all([user(), user(), user()]);
  const scope = await makeProject(db, { rootOwnerId: root.userId });
  const fields = { scopeId: scope.id, ownerId: owner.userId };
  const milestone = await makeWorkItem(db, {
    ...fields,
    type: 'milestone',
    acceptanceOwnerId: reviewer.userId,
  });
  const task = await makeWorkItem(db, {
    ...fields,
    parentId: milestone.id,
    status: 'done',
  });
  const item = await makeWorkItem(db, {
    ...fields,
    parentId: task.id,
    type: 'deliverable',
  });
  const target = { milestoneId: milestone.id };
  const api = (actor = owner, key?: string) => callerFor(db, actor, key);
  const request = async () => {
    const r = await api().milestone.requestClose(target);
    return {
      requestId: r.id,
      snapshotHash: r.snapshotHash,
      decision: 'confirm' as const,
      conditionResults: [],
    };
  };
  const status = (actor = owner) => api(actor).milestone.closeStatus(target);
  const issue = (workItemId: string | null = item.id) =>
    api().risk.create({
      kind: 'issue',
      title: '虚构运输问题',
      handlerId: owner.userId,
      links: [{ scopeId: scope.id, workItemId }],
    });
  const condition = () =>
    api().condition.create({
      scopeId: scope.id,
      workItemId: milestone.id,
      kind: 'milestone_required',
      text: '虚构必要条件',
    });
  const submit = (label: string) =>
    api().deliverable.submitRevision({
      deliverableId: item.id,
      label,
      kind: 'physical',
    });
  return {
    db,
    owner,
    reviewer,
    root,
    fields,
    milestone,
    item,
    api,
    request,
    status,
    issue,
    condition,
    submit,
    target,
    user,
  };
}
let f: Awaited<ReturnType<typeof fixture>>;
beforeEach(async () => {
  f = await fixture();
});
const fails = (p: Promise<unknown>, code: string) =>
  expect(p).rejects.toMatchObject({ cause: { code } });

async function closeRecipients() {
  await sendReminders(f.db, new Date('2030-01-07T10:00:00+08:00'));
  const rows = await f.db
    .select()
    .from(notifications)
    .where(eq(notifications.objectId, f.milestone.id));
  return rows
    .filter((n) => n.dedupeKey.startsWith('reminder:close_confirmation:'))
    .map((n) => n.recipientId);
}

test.each(['失去读权', '已离职'] as const)(
  '交接后保留确认，%s的原验收负责人不收关闭通知',
  async (change) => {
    const r = await f.request();
    await f.api(f.reviewer).milestone.decideClose(r);
    const next = await f.user();
    const milestone = await f.api(f.root).workItem.get({ id: f.milestone.id });
    await f.api(f.root).workItem.changeAcceptanceOwner({
      id: milestone.id,
      expectedVersion: milestone.version,
      newOwnerId: next.userId,
      reason: '虚构交接',
    });
    expect((await f.api(next).center.my()).todos).not.toContainEqual(
      expect.objectContaining({
        kind: 'close_confirmation',
        objectId: milestone.id,
      }),
    );
    expect(await closeRecipients()).toEqual([f.root.userId]);
    if (change === '已离职') {
      await f.db
        .insert(scopeMembers)
        .values({ scopeId: f.fields.scopeId, userId: f.reviewer.userId });
      await f.db
        .update(users)
        .set({ status: 'departed' })
        .where(eq(users.id, f.reviewer.userId));
    } else {
      await fails(f.status(f.reviewer), 'INACCESSIBLE');
    }
    expect(await f.api(f.root).milestone.decideClose(r)).toMatchObject({
      closed: true,
    });
    const notices = await f.db
      .select()
      .from(notifications)
      .where(eq(notifications.objectId, milestone.id));
    expect(
      notices
        .filter((n) => n.kind === 'milestone.closed')
        .map((n) => n.recipientId)
        .sort(),
    ).toEqual([f.owner.userId, f.root.userId, next.userId].sort());
  },
);

test.each(['里程碑', '上级工作包'])(
  '申请关闭后不能移动%s，撤回后可以移动',
  async (target) => {
    const pack = await makeWorkItem(f.db, {
      ...f.fields,
      type: 'work_package',
    });
    await f.api(f.root).workItem.move({
      id: f.milestone.id,
      expectedVersion: f.milestone.version,
      scopeId: f.fields.scopeId,
      parentId: pack.id,
    });
    const request = await f.request();
    const id = target === '里程碑' ? f.milestone.id : pack.id;
    const dest = await makeProject(f.db, { rootOwnerId: f.root.userId });
    const move = async () => {
      const item = await f.api(f.root).workItem.get({ id });
      return f.api(f.root).workItem.move({
        id,
        expectedVersion: item.version,
        scopeId: dest.id,
        parentId: null,
      });
    };
    await expect(move()).rejects.toMatchObject({
      message: '关闭申请中的里程碑不能移动，请先撤回申请',
      cause: { code: 'INVALID_STATE' },
    });
    await f.api().milestone.withdrawClose({ requestId: request.requestId });
    await move();
    expect((await f.api().workItem.get({ id: f.milestone.id })).scopeId).toBe(
      dest.id,
    );
  },
);

test.each(['里程碑', '上级工作包'])(
  '编辑父节点时保护申请中的%s',
  async (target) => {
    const pack = await makeWorkItem(f.db, {
      ...f.fields,
      type: 'work_package',
    });
    const dest = await makeWorkItem(f.db, {
      ...f.fields,
      type: 'work_package',
    });
    await f.api().workItem.update({
      id: f.milestone.id,
      expectedVersion: f.milestone.version,
      parentId: pack.id,
    });
    const r = await f.request();
    const id = target === '里程碑' ? f.milestone.id : pack.id;
    const move = async () =>
      f.api().workItem.update({
        id,
        expectedVersion: (await f.api().workItem.get({ id })).version,
        parentId: dest.id,
      });
    await expect(move()).rejects.toMatchObject({
      message: '关闭申请中的里程碑不能移动，请先撤回申请',
      cause: { code: 'INVALID_STATE' },
    });
    await f.api().milestone.withdrawClose({ requestId: r.requestId });
    expect(await move()).toMatchObject({ parentId: dest.id });
  },
);

test.each(['里程碑', '项目'])(
  '取消%s时撤回申请、审计并通知申请人和确认人',
  async (target) => {
    const r = await f.request();
    await f.api(f.reviewer).milestone.decideClose(r);
    const todo = expect.objectContaining({
      kind: 'close_confirmation',
      objectId: f.milestone.id,
    });
    expect((await f.api(f.root).center.my()).todos).toContainEqual(todo);
    const reason = '虚构取消原因';
    if (target === '项目') {
      await f
        .api(f.root)
        .scope.cancel({ id: f.fields.scopeId, expectedVersion: 1, reason });
    } else {
      const m = await f.api().workItem.get({ id: f.milestone.id });
      await f
        .api()
        .workItem.cancel({ id: m.id, expectedVersion: m.version, reason });
    }
    expect(await f.status()).toMatchObject({
      closureState: 'open',
      request: { id: r.requestId, state: 'withdrawn' },
    });
    expect((await f.api(f.root).center.my()).todos).not.toContainEqual(todo);
    const events = await f.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, f.milestone.id));
    expect(
      events.filter((e) => e.action === 'milestone.withdrawClose'),
    ).toMatchObject([
      {
        reason: expect.stringContaining('取消'),
        before: { state: 'pending' },
        after: { state: 'withdrawn' },
      },
    ]);
    const notices = await f.db
      .select()
      .from(notifications)
      .where(eq(notifications.objectId, f.milestone.id));
    expect(
      notices
        .filter((n) => n.kind === 'milestone.withdrawn')
        .map((n) => n.recipientId)
        .sort(),
    ).toEqual([f.owner.userId, f.reviewer.userId].sort());
  },
);

test('取消版本撤回其中每份申请，清单变更后只通知申请人', async () => {
  const release = await makeRelease(f.db, { rootOwnerId: f.root.userId });
  const requests = [];
  for (const title of ['阶段一', '阶段二']) {
    const m = await makeWorkItem(f.db, {
      scopeId: release.id,
      ownerId: f.owner.userId,
      type: 'milestone',
      acceptanceOwnerId: f.reviewer.userId,
      title,
    });
    const r = await f.api().milestone.requestClose({ milestoneId: m.id });
    await f.api(f.reviewer).milestone.decideClose({
      requestId: r.id,
      snapshotHash: r.snapshotHash,
      decision: 'confirm',
      conditionResults: [],
    });
    await makeWorkItem(f.db, {
      scopeId: release.id,
      ownerId: f.owner.userId,
      parentId: m.id,
      type: 'deliverable',
    });
    requests.push({ m, r });
  }
  const separate = await f.request();
  await f.api(f.root).scope.cancel({
    id: release.id,
    expectedVersion: release.version,
    reason: '虚构版本取消',
  });
  for (const { m, r } of requests) {
    expect(
      await f.api().milestone.closeStatus({ milestoneId: m.id }),
    ).toMatchObject({ request: { id: r.id, state: 'withdrawn' } });
    const notices = await f.db
      .select()
      .from(notifications)
      .where(eq(notifications.objectId, m.id));
    expect(
      notices
        .filter((n) => n.kind === 'milestone.withdrawn')
        .map((n) => n.recipientId),
    ).toEqual([f.owner.userId]);
  }
  expect(await f.status()).toMatchObject({
    request: { id: separate.requestId, state: 'pending' },
  });
});

async function blockedBy(pid: number) {
  const { rows } = await f.db.execute<{ pid: number; query: string }>(sql`
    select pid,query from pg_stat_activity where datname=current_database()
    and ${pid}::int = any(pg_blocking_pids(pid))`);
  return rows[0];
}

test.each([
  ['里程碑', '风险先改'],
  ['里程碑', '取消先办'],
  ['项目', '风险先改'],
  ['项目', '取消先办'],
])('取消%s与判定作废并发，%s时按同一顺序通知', async (target, order) => {
  const risk = await acceptedIssue();
  const r = await f.request();
  await f.api(f.reviewer).milestone.decideClose(r);
  const m = await f.api().workItem.get({ id: f.milestone.id });
  const cancel = (key?: string) => {
    const reason = '虚构取消原因';
    return target === '里程碑'
      ? f
          .api(f.owner, key)
          .workItem.cancel({ id: m.id, expectedVersion: m.version, reason })
      : f
          .api(f.root, key)
          .scope.cancel({ id: f.fields.scopeId, expectedVersion: 1, reason });
  };
  const invalidate = (key?: string) =>
    f
      .api(f.owner, key)
      .risk.update({ id: risk.id, expectedVersion: 3, response: '' });
  const riskFirst = order === '风险先改';
  const first = riskFirst ? invalidate : cancel;
  const second = riskFirst ? cancel : invalidate;
  const operations: Promise<PromiseSettledResult<unknown>[]>[] = [];
  const polling = { timeout: 5000, interval: 10 };
  let waitingQuery: string | undefined;
  try {
    await ownerDb().transaction(async (gate) => {
      // 只有先行命令带幂等键；将其暂停在提交前，后行命令只能被业务锁挡住。
      await gate.execute(sql`lock table command_receipts in share mode`);
      const {
        rows: [session],
      } = await gate.execute<{ pid: number }>(
        sql`select pg_backend_pid() as pid`,
      );
      if (!session) throw new Error('未取得测试连接标识');
      operations.push(Promise.allSettled([first(randomUUID())]));
      const writer = await vi.waitUntil(() => blockedBy(session.pid), polling);
      expect(writer.query).toMatch(/insert into "command_receipts"/i);
      let finished = false;
      operations.push(
        Promise.allSettled([second()]).finally(() => {
          finished = true;
        }),
      );
      const blocked = await vi.waitUntil(
        async () => finished || (await blockedBy(writer.pid)),
        polling,
      );
      if (blocked !== true) waitingQuery = blocked.query;
    });
  } finally {
    await Promise.all(operations);
  }
  for (const result of (await Promise.all(operations)).flat()) {
    if (result.status === 'rejected') throw result.reason;
  }
  const recipients = async (id: string, kind: string) =>
    (
      await f.db
        .select()
        .from(notifications)
        .where(eq(notifications.objectId, id))
    )
      .filter((n) => n.kind === kind)
      .map((n) => n.recipientId)
      .sort();
  expect(await recipients(risk.id, 'risk.rejudge')).toEqual(
    riskFirst ? [f.reviewer.userId] : [],
  );
  expect(await recipients(m.id, 'milestone.withdrawn')).toEqual(
    riskFirst ? [f.owner.userId] : [f.owner.userId, f.reviewer.userId].sort(),
  );
  expect(waitingQuery).toMatch(
    riskFirst
      ? /from risk_items.*for share/is
      : /from "risk_items".*for update/is,
  );
  expect((await f.status()).request).toMatchObject({
    id: r.requestId,
    state: 'withdrawn',
  });
  expect(await f.api().risk.get({ id: risk.id })).toMatchObject({
    blocksClosure: null,
  });
});

test('没有进行中的申请时，处理资料清空不通知验收负责人重新判定', async () => {
  const risk = await acceptedIssue();
  await f.api().risk.update({ ...risk, expectedVersion: 3, response: '' });
  const notices = await f.db
    .select()
    .from(notifications)
    .where(eq(notifications.objectId, risk.id));
  expect(notices.filter((n) => n.kind === 'risk.rejudge')).toEqual([]);
});

test('项目结项后隐藏关闭操作、拒绝写入，申请人仍可撤回原申请', async () => {
  const risk = await f.issue();
  await f.api(f.reviewer).risk.judgeBlocking({
    id: risk.id,
    expectedVersion: 1,
    blocksClosure: true,
  });
  const r = {
    ...(await f.request()),
    isException: true,
    reason: '虚构例外依据',
  };
  await f.api(f.reviewer).milestone.decideClose(r);
  await f.api(f.root).milestone.decideClose(r);
  const makeMilestone = () =>
    makeWorkItem(f.db, {
      ...f.fields,
      type: 'milestone',
      acceptanceOwnerId: f.reviewer.userId,
    });
  const open = await makeMilestone();
  const pending = await makeMilestone();
  const request = await f
    .api()
    .milestone.requestClose({ milestoneId: pending.id });
  await f.db
    .update(scopes)
    .set({ status: 'delivered' })
    .where(eq(scopes.id, f.fields.scopeId));
  await f.api(f.root).scope.close({ id: f.fields.scopeId, expectedVersion: 1 });
  const terminal = {
    message: expect.stringContaining('已结项'),
    cause: { code: 'INVALID_STATE' },
  };
  await expect(
    f.api().milestone.requestClose({ milestoneId: open.id }),
  ).rejects.toMatchObject(terminal);
  await expect(
    f.api(f.root).milestone.decideClose({
      requestId: request.id,
      snapshotHash: request.snapshotHash,
      decision: 'confirm',
    }),
  ).rejects.toMatchObject(terminal);
  await expect(
    f.api(f.root).milestone.reopen({
      ...f.target,
      riskItemId: risk.id,
      reason: '虚构复查',
    }),
  ).rejects.toMatchObject(terminal);
  expect(await f.status(f.root)).toMatchObject({ canReopen: false });
  expect(
    await f.api().milestone.closeStatus({ milestoneId: open.id }),
  ).toMatchObject({ canRequest: false });
  expect(
    await f.api(f.root).milestone.closeStatus({ milestoneId: pending.id }),
  ).toMatchObject({ canDecideAs: [] });
  expect(
    await f.api().milestone.closeStatus({ milestoneId: pending.id }),
  ).toMatchObject({ canWithdraw: true });
  await f.api().milestone.withdrawClose({ requestId: request.id });
});

test('空清单沿用已存申请和客户端使用的哈希', async () => {
  const empty = await makeWorkItem(f.db, {
    ...f.fields,
    type: 'milestone',
    acceptanceOwnerId: f.reviewer.userId,
  });
  const request = await f
    .api()
    .milestone.requestClose({ milestoneId: empty.id });
  expect(request.snapshotHash).toBe(
    '602329d9eb44e871858bed5cc09943a57de2355d050781b399383f5936427778',
  );
});

test('业务账号不能直接删除关闭或交付历史', async () => {
  for (const table of [
    'milestone_closures',
    'milestone_close_requests',
    'delivery_outstanding_items',
  ]) {
    await expect(
      f.db.execute(sql`delete from ${sql.identifier(table)} where false`),
    ).rejects.toMatchObject({ code: '42501' });
  }
});

async function acceptedIssue() {
  const risk = await f.issue();
  await f.api().risk.update({
    ...risk,
    expectedVersion: 1,
    response: '按周检查',
    dueDate: '2026-12-01',
    dueReason: '样件复核',
  });
  await f.api(f.reviewer).risk.judgeBlocking({
    ...risk,
    expectedVersion: 2,
    blocksClosure: false,
    basis: '已接受复核安排',
  });
  return risk;
}

test('moving a deliverable redacts historical snapshots and closure basis for new members without changing the archive', async () => {
  const risk = await acceptedIssue();
  const revision = await f.submit('移出后受限的修订');
  const record = await f.api(f.reviewer).deliverable.recordAcceptance({
    revisionId: revision.id,
    conclusion: 'pass',
    conditionResults: [],
  });
  const r = await f.request();
  await f.api(f.root).milestone.decideClose(r);
  await f.api(f.reviewer).milestone.decideClose(r);
  const original = await f.status();
  const destination = await makeProject(f.db, { rootOwnerId: f.root.userId });
  const item = await f.api().workItem.get({ id: f.item.id });
  await f.api(f.root).workItem.move({
    id: item.id,
    expectedVersion: item.version,
    scopeId: destination.id,
    parentId: null,
  });
  const reader = await f.user();
  await f.db
    .insert(scopeMembers)
    .values({ scopeId: f.fields.scopeId, userId: reader.userId });
  await fails(
    f.api(reader).deliverable.get({ deliverableId: item.id }),
    'INACCESSIBLE',
  );
  await fails(f.api(reader).risk.get(risk), 'INACCESSIBLE');
  const view = await f.status(reader);
  expect(view.request?.snapshotHash).toBe(r.snapshotHash);
  expect(view.snapshotChanged).toBe(true);
  expect(view.snapshot.deliverables).toEqual([]);
  expect(view.request?.snapshot.deliverables).toEqual([null]);
  expect(view.request?.snapshot.risks).toEqual([null]);
  expect(view.history[0]?.basis).toEqual([null]);
  for (const secret of [
    item.id,
    revision.id,
    record.id,
    risk.id,
    '虚构运输问题',
    '移出后受限的修订',
  ])
    expect(JSON.stringify(view)).not.toContain(secret);
  const allowed = await f.status(f.root);
  expect(allowed.request).toEqual(original.request);
  expect(allowed.history).toEqual(original.history);
});

test('a legacy non-blocking decision without a basis must be judged again', async () => {
  const risk = await f.issue();
  await f.db.execute(
    sql`update risk_items set response='按周跟踪', due_reason='等待样件',blocks_closure=false,judged_at=now(),judged_by=${f.reviewer.userId} where id=${risk.id}`,
  );
  const r = await f.request();
  await fails(f.api(f.root).milestone.decideClose(r), 'INVALID_STATE');
  expect((await f.status()).snapshot.risks).toMatchObject([
    { blocksClosure: null },
  ]);
  await f.api(f.reviewer).risk.judgeBlocking({
    ...risk,
    expectedVersion: 1,
    blocksClosure: false,
    basis: '接受安排',
  });
  expect((await f.status()).snapshot.risks).toMatchObject([
    { blocksClosure: false },
  ]);
});

test.each([{ response: '  ' }, { dueDate: null, dueReason: ' ' }])(
  'clearing required handling data invalidates the judgment, audits it and notifies the reviewer: %j',
  async (patch) => {
    const risk = await acceptedIssue();
    const r = await f.request();
    await f.api(f.root).milestone.decideClose(r);
    const updated = await f
      .api()
      .risk.update({ ...risk, expectedVersion: 3, ...patch });
    expect(updated).toMatchObject({
      blocksClosure: null,
      judgedBy: null,
      judgedAt: null,
    });
    const events = await f.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, risk.id));
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: 'risk.update',
          before: expect.objectContaining({ closureBasis: '已接受复核安排' }),
          after: expect.objectContaining({ closureBasis: null }),
        }),
      ]),
    );
    expect(
      await f.db
        .select()
        .from(notifications)
        .where(eq(notifications.objectId, risk.id)),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          title: expect.stringContaining('重新判定'),
          recipientId: f.reviewer.userId,
        }),
      ]),
    );
    expect(await f.api(f.reviewer).milestone.decideClose(r)).toEqual({
      closed: false,
      snapshotChanged: true,
    });
    const refreshed = await f.status();
    await fails(
      f
        .api(f.root)
        .milestone.decideClose({ ...r, snapshotHash: refreshed.snapshotHash }),
      'INVALID_STATE',
    );
  },
);

test.each(['追加关联', '清除判定', '移除原关联'])(
  'an archived leftover remains restricted until reopening: %s',
  async (change) => {
    const risk = await acceptedIssue();
    const r = await f.request();
    await f.api(f.root).milestone.decideClose(r);
    await f.api(f.reviewer).milestone.decideClose(r);
    const [link] = (await f.api().risk.get(risk)).links;
    if (!link) throw new Error('缺少测试事项关联');
    const updated = await f.api().risk.update({
      ...risk,
      expectedVersion: 3,
      ...(change === '清除判定'
        ? { response: '' }
        : {
            addLinks: [{ scopeId: f.fields.scopeId }],
            removeLinks:
              change === '移除原关联'
                ? [{ id: link.id, expectedVersion: link.version }]
                : [],
          }),
    });
    expect(updated).toMatchObject({ blocksClosure: null, closureBasis: null });
    if (change === '追加关联')
      expect(updated.links.map((l) => l.id)).toContain(link.id);
    await fails(
      f.api().risk.close({
        ...risk,
        expectedVersion: updated.version,
        closeResult: '处理完毕',
      }),
      'INACCESSIBLE',
    );
    // 原关联仍保留的另一事项允许重新打开；重新打开后归还普通关闭权限。
    const linked = await f.issue();
    await f.api(f.reviewer).milestone.reopen({
      ...f.target,
      riskItemId: linked.id,
      reason: '重新审查',
    });
    expect(
      (
        await f.api().risk.close({
          ...risk,
          expectedVersion: updated.version,
          closeResult: '处理完毕',
        })
      ).status,
    ).toBe('closed');
  },
);

test.each([false, true])(
  'archived risk close and replay follow current read access when linked only to another project (initial read access: %s)',
  async (initiallyReadable) => {
    const risk = await acceptedIssue();
    const request = await f.request();
    await f.api(f.root).milestone.decideClose(request);
    await f.api(f.reviewer).milestone.decideClose(request);

    const destination = await makeProject(f.db, {
      rootOwnerId: f.owner.userId,
    });
    const [link] = (await f.api().risk.get(risk)).links;
    if (!link) throw new Error('缺少原项目关联');
    const moved = await f.api().risk.update({
      ...risk,
      expectedVersion: 3,
      removeLinks: [{ id: link.id, expectedVersion: link.version }],
      addLinks: [{ scopeId: destination.id }],
      title: '乙项目样件复核',
      response: '乙项目处理安排',
    });
    const commented = await f.api().risk.addComment({
      ...risk,
      expectedVersion: moved.version,
      text: '乙项目跟踪留言',
    });
    expect(commented.links).toMatchObject([{ scopeId: destination.id }]);
    const membership = initiallyReadable
      ? await f.api().scope.addMember({
          scopeId: destination.id,
          userId: f.reviewer.userId,
        })
      : null;
    if (!membership)
      await fails(f.api(f.reviewer).risk.get(risk), 'INACCESSIBLE');
    const api = f.api(f.reviewer, randomUUID()).risk;
    const close = () =>
      api.close({
        ...risk,
        expectedVersion: commented.version,
        closeResult: '复核完毕',
      });
    const minimal = {
      id: risk.id,
      version: commented.version + 1,
      status: 'closed',
    };
    const first = await close();
    if (membership) {
      expect(first).toMatchObject({
        ...minimal,
        title: commented.title,
        response: commented.response,
        links: commented.links,
        comments: commented.comments,
      });
      await f.api().scope.removeMember({
        scopeId: destination.id,
        userId: f.reviewer.userId,
        id: membership.id,
        expectedVersion: membership.version,
      });
    } else expect.soft(first).toEqual(minimal);
    await fails(f.api(f.reviewer).risk.get(risk), 'INACCESSIBLE');
    expect(await close()).toEqual(minimal);
    expect(await f.api().risk.get(risk)).toMatchObject(minimal);
    expect(
      (await f.api().risk.history(risk)).items.filter(
        (e) => e.action === 'risk.close',
      ),
    ).toHaveLength(1);
  },
);

test('a reader of a referenced milestone cannot read its child revisions through close status or item history', async () => {
  const release = await makeRelease(f.db, { rootOwnerId: f.root.userId });
  const referenced = await makeWorkItem(f.db, {
    scopeId: release.id,
    ownerId: f.owner.userId,
    type: 'milestone',
    acceptanceOwnerId: f.reviewer.userId,
  });
  const child = await makeWorkItem(f.db, {
    scopeId: release.id,
    parentId: referenced.id,
    ownerId: f.owner.userId,
    type: 'deliverable',
  });
  await f.api().deliverable.submitRevision({
    deliverableId: child.id,
    label: '仅版本项目可见的修订',
    kind: 'physical',
  });
  const reader = await f.user();
  const project = await makeProject(f.db, { rootOwnerId: reader.userId });
  await f.db
    .insert(projectReleaseLinks)
    .values({ projectId: project.id, releaseId: release.id });
  await f.db
    .insert(projectItemRefs)
    .values({ projectId: project.id, workItemId: referenced.id });
  await f.api().milestone.requestClose({ milestoneId: referenced.id });
  const status = await f
    .api(reader)
    .milestone.closeStatus({ milestoneId: referenced.id });
  expect(status.closureState).toBe('pending');
  const history = await f.api(reader).workItem.history({ id: referenced.id });
  expect(JSON.stringify([status, history])).not.toContain(
    '仅版本项目可见的修订',
  );
});

test('a pending or closed milestone cannot lose its closure state through a type change', async () => {
  const r = await f.request();
  const change = (expectedVersion: number) =>
    f.api(f.root).workItem.update({
      id: f.milestone.id,
      expectedVersion,
      type: 'task',
      acceptanceOwnerId: null,
      reason: '改为任务',
    });
  await fails(change(2), 'VALIDATION');
  await f.api(f.root).milestone.decideClose(r);
  await f.api(f.reviewer).milestone.decideClose(r);
  await fails(change(3), 'VALIDATION');
});

test('a reopened milestone retains its type and the issue still opens its historical closure', async () => {
  const r = await f.request();
  await f.api(f.root).milestone.decideClose(r);
  await f.api(f.reviewer).milestone.decideClose(r);
  const [closure] = (await f.status()).history;
  if (!closure) throw new Error('缺少关闭记录');
  const issue = await f.api().risk.create({
    title: '虚构复查问题',
    kind: 'issue',
    handlerId: f.owner.userId,
    links: [{ milestoneClosureId: closure.id }],
  });
  await f
    .api(f.reviewer)
    .milestone.reopen({ ...f.target, reason: '复查', riskItemId: issue.id });
  const item = await f.api().workItem.get({ id: f.milestone.id });
  await fails(
    f.api(f.root).workItem.update({
      id: item.id,
      expectedVersion: item.version,
      type: 'task',
      acceptanceOwnerId: null,
      reason: '尝试改型',
    }),
    'VALIDATION',
  );
  const [link] = (await f.api().risk.get(issue)).links;
  if (!link?.workItemId) throw new Error('缺少工作项关联');
  expect(link).toMatchObject({
    canOpenOrigin: true,
    origin: { id: closure.id, kind: 'milestone_closure' },
  });
  expect(
    (await f.api().milestone.closeStatus({ milestoneId: link.workItemId }))
      .history,
  ).toMatchObject([
    { id: closure.id, reopenReason: '复查', linkedRisks: [{ id: issue.id }] },
  ]);
});

test('a withdrawn close request also prevents changing the milestone type', async () => {
  const r = await f.request();
  await f.api().milestone.withdrawClose({ requestId: r.requestId });
  const item = await f.api().workItem.get({ id: f.milestone.id });
  await fails(
    f.api(f.root).workItem.update({
      id: item.id,
      expectedVersion: item.version,
      type: 'task',
      acceptanceOwnerId: null,
      reason: '尝试改型',
    }),
    'VALIDATION',
  );
});

test('an invalidated confirmation stays invalid if the checklist later returns to the original hash', async () => {
  const first = await f.request();
  await f.api(f.root).milestone.decideClose(first);
  const issue = await f.issue();
  await f.api(f.reviewer).milestone.decideClose(first);
  const changed = await f.status();
  await f
    .api()
    .risk.close({ ...issue, expectedVersion: 1, closeResult: '已解决' });
  expect(
    await f
      .api(f.reviewer)
      .milestone.decideClose({ ...first, snapshotHash: changed.snapshotHash }),
  ).toEqual({ closed: false, snapshotChanged: true });
  expect((await f.status()).snapshotHash).toBe(first.snapshotHash);
  expect(await f.api(f.reviewer).milestone.decideClose(first)).toEqual({
    closed: false,
    snapshotChanged: false,
  });
});

test('AT-09 all tasks done but a key deliverable not passed is listed and cannot be removed', async () => {
  const revision = await f.submit('虚构初版');
  const record = await f.api(f.reviewer).deliverable.recordAcceptance({
    revisionId: revision.id,
    conclusion: 'fail',
    findings: '虚构缺陷',
    conditionResults: [],
  });
  await makeWorkItem(f.db, {
    ...f.fields,
    type: 'deliverable',
    parentId: f.milestone.id,
    status: 'cancelled',
    cancelReason: '取消样件',
  });
  await f.issue(null);
  await f.request();
  const { request } = await f.status();
  expect(request?.snapshot.deliverables).toEqual([
    {
      id: f.item.id,
      title: f.item.title,
      state: 'failed',
      revisionId: revision.id,
      recordId: record.id,
      revisionLabel: '虚构初版',
    },
  ]);
  expect(request?.snapshot.risks).toEqual([]);
  await expect(
    f.api().milestone.requestClose({ ...f.target, deliverables: [] } as never),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});
test('the acceptance owner returns or rejects; nothing closes automatically', async () => {
  expect((await f.status()).closureState).toBe('open');
  for (const decision of ['return', 'reject'] as const) {
    const r = await f.request();
    await fails(
      f.api(f.reviewer).milestone.decideClose({ ...r, decision }),
      'VALIDATION',
    );
    await f
      .api(f.reviewer)
      .milestone.decideClose({ ...r, decision, reason: '补充材料' });
    expect(await f.status()).toMatchObject({
      closureState: 'open',
      request: { state: 'returned' },
      decisions: [{ decision }],
      history: [],
    });
  }
  const r = await f.request();
  await fails(
    f.api(f.root).milestone.withdrawClose({ requestId: r.requestId }),
    'INACCESSIBLE',
  );
  await f.api().milestone.withdrawClose({ requestId: r.requestId });
  expect(await f.status()).toMatchObject({
    canRequest: true,
    request: { state: 'withdrawn' },
  });
});
test('an unjudged linked issue must be judged before any confirm', async () => {
  await f.issue();
  const r = await f.request();
  await fails(f.api(f.root).milestone.decideClose(r), 'INVALID_STATE');
  await f
    .api(f.root)
    .milestone.decideClose({ ...r, decision: 'return', reason: '请先判定' });
});
test.each(['条件', '阻断'])(
  'an unmet required condition or an open blocking issue needs both confirmers to mark an exception with a reason (%s)',
  async (kind) => {
    const c = await f.condition();
    if (kind === '阻断') {
      const risk = await f.issue();
      await f.api(f.reviewer).risk.judgeBlocking({
        ...risk,
        expectedVersion: 1,
        blocksClosure: true,
      });
    }
    const r = await f.request();
    const result = {
      conditionVersionId: c.currentVersionId.toUpperCase(),
      result: kind === '条件' ? ('unmet' as const) : ('met' as const),
    };
    await f.api(f.root).milestone.decideClose(r);
    for (const conditionResults of [
      undefined,
      [],
      [result, result],
      [{ ...result, conditionVersionId: randomUUID() }],
    ])
      await fails(
        f.api(f.reviewer).milestone.decideClose({ ...r, conditionResults }),
        'VALIDATION',
      );
    const accept = { ...r, conditionResults: [result], isException: true };
    await fails(f.api(f.reviewer).milestone.decideClose(accept), 'VALIDATION');
    expect(
      (
        await f
          .api(f.reviewer)
          .milestone.decideClose({ ...accept, reason: '保留跟踪' })
      ).closed,
    ).toBe(false);
    expect((await f.api(f.root).center.my()).todos).toContainEqual(
      expect.objectContaining({
        kind: 'close_confirmation',
        objectId: f.milestone.id,
      }),
    );
    expect(await closeRecipients()).toEqual([f.root.userId]);
    expect(
      await f.db
        .select()
        .from(notifications)
        .where(eq(notifications.objectId, f.milestone.id)),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          recipientId: f.root.userId,
          title: expect.stringContaining('例外'),
        }),
      ]),
    );
    expect(
      (
        await f.api(f.root).milestone.decideClose({
          ...r,
          isException: true,
          reason: '已登记跟踪',
        })
      ).closed,
    ).toBe(true);
  },
);
test('both confirmations on the same hash close the milestone with the basis revisions and records', async () => {
  await f.db
    .update(workItems)
    .set({ acceptanceOwnerId: f.root.userId })
    .where(eq(workItems.id, f.milestone.id));
  const revision = await f.submit('样件');
  const record = await f.api(f.root).deliverable.recordAcceptance({
    revisionId: revision.id,
    conclusion: 'pass',
    conditionResults: [],
  });
  const r = await f.request();
  expect(await f.api(f.root).milestone.decideClose(r)).toEqual({
    closed: true,
    snapshotChanged: false,
  });
  expect((await f.status()).history[0]?.basis).toEqual([
    { deliverableId: f.item.id, revisionId: revision.id, recordId: record.id },
  ]);
  for (const statement of [
    sql`update milestone_close_decisions set reason='修改' where request_id=${r.requestId}`,
    sql`delete from milestone_close_decisions where request_id=${r.requestId}`,
  ])
    await expect(f.db.execute(statement)).rejects.toThrow();
});
test.each(['新修订', '新问题', '新结论'])(
  'a changed checklist voids earlier confirmations, the current one does not count, and confirmers are told (%s)',
  async (change) => {
    const revision = await f.submit('初版');
    const r = await f.request();
    await f.api(f.root).milestone.decideClose(r);
    if (change === '新修订') await f.submit('新版');
    if (change === '新问题') await f.issue();
    if (change === '新结论')
      await f.api(f.reviewer).deliverable.recordAcceptance({
        revisionId: revision.id,
        conclusion: 'pass',
        conditionResults: [],
      });
    expect((await f.status()).snapshotChanged).toBe(true);
    expect(await f.api(f.reviewer).milestone.decideClose(r)).toEqual({
      snapshotChanged: true,
      closed: false,
    });
    expect((await f.status()).decisions).toEqual([]);
    await fails(f.api(f.reviewer).milestone.decideClose(r), 'STALE_VERSION');
    expect(
      await f.db
        .select()
        .from(notifications)
        .where(eq(notifications.objectId, f.milestone.id)),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          recipientId: f.root.userId,
          title: expect.stringContaining('重新确认'),
        }),
      ]),
    );
  },
);
test('an admin may confirm for one or both roles and is recorded as admin', async () => {
  const admin = await makeUser(f.db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  const r = await f.request();
  await fails(
    f.api().milestone.decideClose({ ...r, asRoles: ['acceptance_owner'] }),
    'VALIDATION',
  );
  await fails(
    f.api(f.root).milestone.decideClose({ ...r, asRoles: ['root_owner'] }),
    'VALIDATION',
  );
  await fails(f.api(admin).milestone.decideClose(r), 'VALIDATION');
  expect(
    (
      await f
        .api(admin)
        .milestone.decideClose({ ...r, asRoles: ['root_owner'] })
    ).closed,
  ).toBe(false);
  expect(
    (
      await f.api(admin).milestone.decideClose({
        ...r,
        asRoles: ['acceptance_owner', 'root_owner'],
      })
    ).closed,
  ).toBe(true);
  expect((await f.status()).decisions.map((d) => d.actingAs)).toEqual([
    'admin',
    'admin',
  ]);
  expect(
    await f.db
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.actorId, admin.userId)),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: 'milestone.decideClose',
        actingAs: 'admin',
      }),
    ]),
  );
});
test('concurrent confirmations produce exactly one closure', async () => {
  const r = await f.request();
  const decide = (actor: typeof f.root) =>
    f.api(actor).milestone.decideClose(r);
  const operations: Promise<
    PromiseSettledResult<Awaited<ReturnType<typeof decide>>>[]
  >[] = [];
  const waiter = (pid: number) =>
    vi.waitUntil(() => blockedBy(pid), { timeout: 5000, interval: 10 });
  try {
    await ownerDb().transaction(async (gate) => {
      // A 已锁住里程碑，写决定时等待屏障。此时启动 B 并确认它排在 A 的工作项行锁上。
      await gate.execute(
        sql`lock table milestone_close_decisions in share mode`,
      );
      const {
        rows: [session],
      } = await gate.execute<{ pid: number }>(
        sql`select pg_backend_pid() as pid`,
      );
      if (!session) throw new Error('未取得测试连接标识');
      operations.push(Promise.allSettled([decide(f.root)]));
      const first = await waiter(session.pid);
      operations.push(Promise.allSettled([decide(f.reviewer)]));
      expect((await waiter(first.pid)).query).toMatch(
        /from "work_items".*for update/is,
      );
    });
  } finally {
    await Promise.all(operations);
  }
  const outcomes = (await Promise.all(operations)).flat().map((result) => {
    if (result.status === 'rejected') throw result.reason;
    return result.value.closed;
  });
  expect(outcomes).toEqual([false, true]);
  expect((await f.status()).history).toHaveLength(1);
});
test('a non-blocking leftover issue needs handler, due date or reason, response and a basis', async () => {
  const risk = await f.issue();
  const judge = (expectedVersion: number, basis?: string) =>
    f.api(f.reviewer).risk.judgeBlocking({
      ...risk,
      expectedVersion,
      blocksClosure: false,
      basis,
    });
  await fails(judge(1, '接受跟踪'), 'VALIDATION');
  await f
    .api()
    .risk.update({ ...risk, expectedVersion: 1, response: '每周核查' });
  await fails(judge(2, '接受跟踪'), 'VALIDATION');
  await f
    .api()
    .risk.update({ ...risk, expectedVersion: 2, dueReason: '取决于样件' });
  await fails(judge(3, '  '), 'VALIDATION');
  await judge(3, '接受跟踪');
  expect((await f.api().risk.history(risk)).items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: 'risk.judgeBlocking',
        reason: '接受跟踪',
      }),
    ]),
  );
});
test('after closing, only the acceptance owner closes a non-blocking leftover issue', async () => {
  const risk = await f.issue();
  await f.api().risk.update({
    ...risk,
    expectedVersion: 1,
    response: '检查',
    dueDate: '2026-12-25',
  });
  await f.api(f.reviewer).risk.judgeBlocking({
    ...risk,
    expectedVersion: 2,
    blocksClosure: false,
    basis: '已接受',
  });
  const r = await f.request();
  await f.api(f.root).milestone.decideClose(r);
  await f.api(f.reviewer).milestone.decideClose(r);
  await f
    .api()
    .risk.addComment({ ...risk, expectedVersion: 3, text: '补充材料' });
  const input = { ...risk, expectedVersion: 4, closeResult: '已处理' };
  await fails(f.api().risk.close(input), 'INACCESSIBLE');
  expect((await f.api(f.reviewer).risk.close(input)).status).toBe('closed');
});
test('reopening needs a reason and a linked issue and keeps the original closure', async () => {
  const r = await f.request();
  await f.api(f.root).milestone.decideClose(r);
  await f.api(f.reviewer).milestone.decideClose(r);
  const unrelated = await f.issue(null);
  const reopen = f.api(f.root).milestone.reopen;
  await fails(
    reopen({ ...f.target, riskItemId: unrelated.id, reason: '复查' }),
    'VALIDATION',
  );
  const risk = await f.issue();
  await expect(
    reopen({ ...f.target, riskItemId: risk.id, reason: ' ' }),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  await reopen({ ...f.target, riskItemId: risk.id, reason: '复查' });
  expect(await f.status()).toMatchObject({
    closureState: 'open',
    history: [
      {
        requestId: r.requestId,
        reopenedAt: expect.anything(),
        reopenReason: '复查',
        riskItemId: risk.id,
      },
    ],
  });
});
test('required conditions cannot change while a close request is pending or after closing', async () => {
  const c = await f.condition();
  const r = await f.request();
  const revise = () =>
    f.api().condition.revise({ id: c.id, expectedVersion: 1, text: '修改' });
  await fails(revise(), 'INVALID_STATE');
  await f.api(f.root).milestone.decideClose(r);
  await f.api(f.reviewer).milestone.decideClose({
    ...r,
    conditionResults: [
      { conditionVersionId: c.currentVersionId, result: 'met' },
    ],
  });
  await fails(f.condition(), 'INVALID_STATE');
  await fails(revise(), 'INVALID_STATE');
  const risk = await f.issue();
  await f
    .api(f.root)
    .milestone.reopen({ ...f.target, reason: '复查', riskItemId: risk.id });
  expect((await revise()).version).toBe(2);
});
test('a departed acceptance owner cannot decide; the new owner sees the request', async () => {
  const r = await f.request();
  const next = await f.user();
  await f.db
    .update(workItems)
    .set({ acceptanceOwnerId: next.userId })
    .where(eq(workItems.id, f.milestone.id));
  await fails(f.api(f.reviewer).milestone.decideClose(r), 'INACCESSIBLE');
  await f.db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.reviewer.userId));
  await fails(f.api(f.reviewer).milestone.decideClose(r), 'UNAUTHENTICATED');
  expect(await f.status(next)).toMatchObject({
    request: { id: r.requestId },
    canDecideAs: ['acceptance_owner'],
  });
  await f.api(next).milestone.decideClose(r);
});
