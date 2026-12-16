import { eq, inArray } from 'drizzle-orm';
import { expect, test, vi } from 'vitest';
import * as authz from '../../src/core/authz.js';
import { nextWorkday } from '../../src/core/calendar.js';
import { AppError } from '../../src/core/errors.js';
import {
  alertRecipients,
  canSeeAlertAi,
  canSeeAlertRules,
  rootOwnerOf,
} from '../../src/modules/alerts/recipients.js';
import { type AlertOrigin, alerts } from '../../src/modules/alerts/schema.js';
import { userRoles } from '../../src/modules/auth/schema.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { users } from '../../src/modules/org/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import {
  levelRecipientIds,
  riskRecipients,
} from '../../src/modules/risks/service.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { workItemCollaborators } from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

async function fixture() {
  const db = testDb();
  const root = await makeUser(db, { mustChangePassword: false });
  const owner = await makeUser(db);
  const collaborator = await makeUser(db);
  const milestoneOwner = await makeUser(db);
  const scope = await makeProject(db, { rootOwnerId: root.userId });
  const milestone = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: milestoneOwner.userId,
    type: 'milestone',
    acceptanceOwnerId: root.userId,
  });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
    parentId: milestone.id,
  });
  await db.insert(workItemCollaborators).values({
    workItemId: item.id,
    userId: collaborator.userId,
  });
  return { db, root, owner, collaborator, milestoneOwner, scope, item };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function makeAlert(
  { db, scope, item }: Fixture,
  origin: AlertOrigin,
  aiSourceIds: string[] = [],
) {
  const [alert] = await db
    .insert(alerts)
    .values({
      scopeId: scope.id,
      objectId: item.id,
      origin,
      scenario: origin === 'model' ? 'root_decision' : 'dependency_stalled',
      baseLevel: 'L2',
      level: 'L2',
      state: 'open',
      content: aiSourceIds.length ? { reason: '虚构依据' } : null,
      aiSourceIds,
    })
    .returning();
  if (!alert) throw new Error('未创建测试告警');
  return alert;
}

async function dailyRecord({ db, owner }: Fixture, workItemId: string | null) {
  const [record] = await db
    .insert(workRecords)
    .values({
      workItemId,
      workDate: await nextWorkday(db, '2026-12-05'),
      ownerId: owner.userId,
      doneText: '虚构的进展记录',
      createdBy: owner.userId,
      updatedBy: owner.userId,
    })
    .returning({ id: workRecords.id });
  if (!record) throw new Error('未创建测试日报');
  return record.id;
}

test('levelRecipientIds keeps the L1, L2 and L3 sets riskRecipients produced before', async () => {
  const { db, root, owner, collaborator, milestoneOwner, scope, item } =
    await fixture();
  const handler = await makeUser(db);
  const links = [{ scopeId: scope.id, workItemId: item.id }];
  const risk = await callerFor(db, root).risk.create({
    kind: 'risk',
    title: '虚构的材料风险',
    handlerId: handler.userId,
    level: 'L1',
    links,
  });
  const l1 = [owner.userId, collaborator.userId];
  const l2 = [...l1, milestoneOwner.userId];
  const expected = { L1: l1, L2: l2, L3: [...l2, root.userId] };
  for (const level of ['L1', 'L2', 'L3'] as const) {
    const recipients = await riskRecipients(db, risk.id, level);
    expect(new Set(recipients.map((r) => r.userId))).toEqual(
      new Set([...expected[level], handler.userId]),
    );
    expect(await levelRecipientIds(db, links, level)).toEqual(
      new Set(expected[level]),
    );
  }
});

test('a rule alert at L2 reaches the object owner, collaborators and the milestone owner above it', async () => {
  const f = await fixture();
  const alert = await makeAlert(f, 'rule');
  expect(new Set(await alertRecipients(f.db, alert, 'L2'))).toEqual(
    new Set(
      [f.owner, f.collaborator, f.milestoneOwner].map(({ userId }) => ({
        userId,
        canReadObject: true,
      })),
    ),
  );
});

test('rule visibility honors authorize for admins and propagates errors other than INACCESSIBLE', async () => {
  const f = await fixture();
  const admin = await makeUser(f.db, { roles: ['admin'] });
  const alert = await makeAlert(f, 'rule');
  const authorize = vi.spyOn(authz, 'authorize');
  try {
    authorize.mockRejectedValueOnce(
      new AppError('INACCESSIBLE', '无权访问或对象不存在'),
    );
    await expect(canSeeAlertRules(f.db, admin, alert)).resolves.toBe(false);
    const error = new AppError('INVALID_STATE', '测试异常');
    authorize.mockRejectedValueOnce(error);
    await expect(canSeeAlertRules(f.db, admin, alert)).rejects.toBe(error);
  } finally {
    authorize.mockRestore();
  }
});

test('a rule alert at L3 adds the root owner and the root owner of a downstream scope through an unmet dependency, who cannot read the object', async () => {
  const f = await fixture();
  const other = await makeUser(f.db);
  const scope = await makeProject(f.db, { rootOwnerId: other.userId });
  const downstream = await makeWorkItem(f.db, {
    scopeId: scope.id,
    ownerId: other.userId,
  });
  await f.db.insert(dependencies).values({
    upstreamId: f.item.id,
    downstreamId: downstream.id,
    createdBy: f.root.userId,
    state: 'unmet',
  });
  const alert = await makeAlert(f, 'rule', [f.item.id]);
  expect(new Set(await alertRecipients(f.db, alert, 'L3'))).toEqual(
    new Set([
      ...[f.owner, f.collaborator, f.milestoneOwner, f.root].map(
        ({ userId }) => ({ userId, canReadObject: true }),
      ),
      { userId: other.userId, canReadObject: false },
    ]),
  );
  expect(await canSeeAlertAi(f.db, other, alert)).toBe(false);
  await f.db.insert(userRoles).values({ userId: other.userId, role: 'admin' });
  expect(await alertRecipients(f.db, alert, 'L3')).toContainEqual({
    userId: other.userId,
    canReadObject: true,
  });
});

test('a model alert goes to the root owner only, and to nobody when the root owner cannot read every ai source', async () => {
  const f = await fixture();
  const alert = await makeAlert(f, 'model', [
    f.item.id,
    await dailyRecord(f, f.item.id),
  ]);
  const rootOnly = [{ userId: f.root.userId, canReadObject: true }];
  expect(await alertRecipients(f.db, alert, 'L2')).toEqual(rootOnly);
  const mixed = {
    ...alert,
    aiSourceIds: [...alert.aiSourceIds, await dailyRecord(f, null)],
  };
  expect(await alertRecipients(f.db, mixed, 'L2')).toEqual([]);
  await f.db
    .insert(userRoles)
    .values({ userId: f.root.userId, role: 'team_manager' });
  expect(await alertRecipients(f.db, mixed, 'L2')).toEqual(rootOnly);
});

test("the milestone owner can see the rule layer but not the AI layer of an alert built on another member's daily record", async () => {
  const f = await fixture();
  const alert = await makeAlert(f, 'rule', [await dailyRecord(f, f.item.id)]);
  for (const actor of [f.milestoneOwner, f.collaborator]) {
    expect(await canSeeAlertRules(f.db, actor, alert)).toBe(true);
    expect(await canSeeAlertAi(f.db, actor, alert)).toBe(false);
  }
});

test('a former root owner loses the AI layer after the scope changes hands', async () => {
  const f = await fixture();
  const alert = await makeAlert(f, 'model', [await dailyRecord(f, f.item.id)]);
  expect(await canSeeAlertAi(f.db, f.root, alert)).toBe(true);
  const next = await makeUser(f.db);
  await f.db
    .update(scopes)
    .set({ rootOwnerId: next.userId })
    .where(eq(scopes.id, f.scope.id));
  expect(await rootOwnerOf(f.db, f.scope.id)).toBe(next.userId);
  expect(await canSeeAlertAi(f.db, f.root, alert)).toBe(false);
  expect(await alertRecipients(f.db, alert, 'L2')).toEqual([
    { userId: next.userId, canReadObject: true },
  ]);
});

test('departed members are never recipients', async () => {
  const f = await fixture();
  await f.db
    .update(users)
    .set({ status: 'departed' })
    .where(inArray(users.id, [f.collaborator.userId, f.root.userId]));
  const rule = await makeAlert(f, 'rule');
  expect(
    await levelRecipientIds(
      f.db,
      [{ workItemId: f.item.id, scopeId: f.scope.id }],
      'L1',
    ),
  ).toContain(f.collaborator.userId);
  expect(new Set(await alertRecipients(f.db, rule, 'L3'))).toEqual(
    new Set(
      [f.owner, f.milestoneOwner].map(({ userId }) => ({
        userId,
        canReadObject: true,
      })),
    ),
  );
  const model = await makeAlert(f, 'model', [f.item.id]);
  expect(await alertRecipients(f.db, model, 'L2')).toEqual([]);
});

test('the AI layer requires content and at least one recognized source even for an administrator', async () => {
  const f = await fixture();
  const admin = await makeUser(f.db, { roles: ['admin'] });
  const alert = await makeAlert(f, 'rule', [f.item.id]);
  expect(await canSeeAlertAi(f.db, admin, alert)).toBe(true);
  for (const incomplete of [
    { ...alert, content: null },
    { ...alert, aiSourceIds: [] },
    { ...alert, aiSourceIds: [f.scope.id] },
  ]) {
    expect(await canSeeAlertAi(f.db, admin, incomplete)).toBe(false);
  }
});
