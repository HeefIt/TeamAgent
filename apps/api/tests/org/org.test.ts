import { randomUUID } from 'node:crypto';
import { verify } from '@node-rs/argon2';
import { and, eq, inArray, ne } from 'drizzle-orm';
import { assert, beforeEach, expect, test } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import { isWorkday } from '../../src/core/calendar.js';
import type { Db } from '../../src/core/db.js';
import {
  appSettings,
  auditEvents,
  commandReceipts,
} from '../../src/core/schema.js';
import { getSetting } from '../../src/core/settings.js';
import { sessions, userRoles } from '../../src/modules/auth/schema.js';
import { login, resolveSession } from '../../src/modules/auth/service.js';
import {
  domains,
  groups,
  userDomains,
  users,
  userUnavailability,
} from '../../src/modules/org/schema.js';
import {
  assertActiveUser,
  directLeads,
} from '../../src/modules/org/service.js';
import { missingRecords } from '../../src/modules/records/service.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { expectAppError, makeUser } from '../helpers/factory.js';

let db: Db;
let admin: Actor;
let member: Actor;
let other: Actor;

beforeEach(async () => {
  db = testDb();
  admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  member = await makeUser(db, { mustChangePassword: false });
  other = await makeUser(db, { mustChangePassword: false });
});

async function inaccessible(promise: Promise<unknown>) {
  await expect(promise).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
}

test('direct leads fall back to team managers when a group has no leader', async () => {
  const manager = await makeUser(db, { roles: ['team_manager'] });
  const departed = await makeUser(db, {
    roles: ['team_manager'],
    status: 'departed',
  });
  const [group] = await db
    .insert(groups)
    .values({ name: '虚构无组长小组' })
    .returning();
  assert(group);
  await db
    .update(users)
    .set({ groupId: group.id })
    .where(eq(users.id, member.userId));
  const leads = await directLeads(db, member.userId);
  expect(leads).toContain(manager.userId);
  expect(leads).not.toContain(departed.userId);
  expect(await directLeads(db, other.userId)).toEqual(leads);
});

test('a group leader can lead multiple groups and inactive leaders are not returned', async () => {
  const leader = await makeUser(db);
  const [first, second] = await db
    .insert(groups)
    .values([
      { name: '虚构小组甲', leaderId: leader.userId },
      { name: '虚构小组乙', leaderId: leader.userId },
    ])
    .returning();
  assert(first);
  assert(second);
  await db
    .update(users)
    .set({ groupId: first.id })
    .where(eq(users.id, member.userId));
  await db
    .update(users)
    .set({ groupId: second.id })
    .where(eq(users.id, other.userId));
  expect(await directLeads(db, member.userId)).toEqual([leader.userId]);
  expect(await directLeads(db, other.userId)).toEqual([leader.userId]);
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, leader.userId));
  expect(await directLeads(db, member.userId)).not.toContain(leader.userId);
});

test('a leader placed in the group they lead is not their own direct lead', async () => {
  const manager = await makeUser(db, { roles: ['team_manager'] });
  const group = await callerFor(db, admin).org.upsertGroup({
    name: '虚构组长所在小组',
    leaderId: member.userId,
  });
  await callerFor(db, admin).org.updateRoles({
    userId: member.userId,
    version: 1,
    roles: ['team_manager'],
    groupId: group.id,
  });
  const leads = await directLeads(db, member.userId);
  expect(leads).toContain(manager.userId);
  expect(leads).not.toContain(member.userId);
  expect(await directLeads(db, member.userId.toUpperCase())).toEqual(leads);
});

test('inactive and nonexistent users cannot be owners', async () => {
  await expect(assertActiveUser(db, member.userId)).resolves.toBeUndefined();
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, member.userId));
  await expectAppError(assertActiveUser(db, member.userId), 'INVALID_OWNER');
  await expectAppError(assertActiveUser(db, randomUUID()), 'INVALID_OWNER');
});

test('members manage their own domains and unavailability but not others', async () => {
  const domain = await callerFor(db, admin).org.upsertDomain({
    name: `虚构领域-${randomUUID()}`,
  });
  const profile = {
    userId: member.userId,
    version: 1,
    domainIds: [domain.id],
    primaryDomainId: domain.id,
  };
  await callerFor(db, member).org.updateMyProfile(profile);
  expect(
    await db
      .select()
      .from(userDomains)
      .where(eq(userDomains.userId, member.userId)),
  ).toMatchObject([{ domainId: domain.id, isPrimary: true }]);
  await inaccessible(
    callerFor(db, member).org.updateMyProfile({
      ...profile,
      userId: other.userId,
    }),
  );
  const absence = {
    userId: member.userId,
    startDate: '2026-11-01',
    endDate: '2026-11-03',
    kind: 'leave' as const,
    note: '虚构休假',
  };
  const result = await callerFor(
    db,
    member,
    'absence-once',
  ).org.addUnavailability(absence);
  expect(
    await callerFor(db, member, 'absence-once').org.addUnavailability(absence),
  ).toEqual(result);
  await inaccessible(
    callerFor(db, other).org.removeUnavailability({
      id: result.id,
      version: result.version,
    }),
  );
  await inaccessible(
    callerFor(db, member).org.addUnavailability({
      ...absence,
      userId: other.userId,
    }),
  );
  await inaccessible(
    callerFor(db, other).org.removeUnavailability({
      id: randomUUID(),
      version: 1,
    }),
  );
  await callerFor(db, member).org.removeUnavailability({
    id: result.id,
    version: result.version,
  });
  expect(
    await db
      .select()
      .from(userUnavailability)
      .where(eq(userUnavailability.id, result.id)),
  ).toHaveLength(0);
});

test('only admin can create accounts', async () => {
  const manager = await makeUser(db, {
    roles: ['team_manager'],
    mustChangePassword: false,
  });
  const input = {
    loginName: `virtual-${randomUUID()}`,
    displayName: '虚构新成员',
  };
  await inaccessible(callerFor(db, manager).org.createUser(input));
  const created = await callerFor(db, admin, 'create-user-once').org.createUser(
    input,
  );
  expect(
    await callerFor(db, admin, 'create-user-once').org.createUser(input),
  ).toEqual(created);
  expect(created).toMatchObject({
    loginName: input.loginName,
    displayName: input.displayName,
  });
  expect(created).not.toHaveProperty('passwordHash');
  const audits = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, created.id));
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({
    actorId: admin.userId,
    actingAs: 'admin',
    action: 'org.createUser',
  });
  expect(audits[0]?.before).not.toBeNull();
  expect(audits[0]?.after).not.toBeNull();
});

test('a one-time password forces a change at first login', async () => {
  const created = await callerFor(db, admin).org.createUser({
    loginName: `virtual-${randomUUID()}`,
    displayName: '虚构新成员',
  });
  const { password } = await callerFor(
    db,
    admin,
    'password-must-not-be-stored',
  ).org.issueOneTimePassword({ userId: created.id, version: created.version });
  assert(password);
  const [user] = await db.select().from(users).where(eq(users.id, created.id));
  assert(user?.passwordHash);
  expect(user?.mustChangePassword).toBe(true);
  expect(await verify(user.passwordHash, password)).toBe(true);
  const session = await login(db, { loginName: created.loginName, password });
  const resolved = await resolveSession(db, session.token);
  assert(resolved);
  expect(resolved?.actor.userId).toBe(created.id);
  await expect(
    callerFor(db, resolved.actor).org.listUsers({}),
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'MUST_CHANGE_PASSWORD' },
  });
  const audits = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, created.id));
  const receipts = await db
    .select()
    .from(commandReceipts)
    .where(eq(commandReceipts.key, 'password-must-not-be-stored'));
  expect(receipts).toHaveLength(1);
  const stored = JSON.stringify({ audits, receipts });
  expect(stored).not.toContain(password);
  expect(stored).not.toContain(user.passwordHash);
});

test('a lost password response can be retried without reissuing or persisting the password', async () => {
  const input = { userId: member.userId, version: 1 };
  const caller = callerFor(db, admin, 'lost-password-response');
  const first = await caller.org.issueOneTimePassword(input);
  expect(first).toMatchObject({
    userId: member.userId,
    version: 2,
    passwordAlreadyShown: false,
  });
  assert(first.password);
  const [before] = await db
    .select()
    .from(users)
    .where(eq(users.id, member.userId));
  assert(before?.passwordHash);

  // 假设首次响应丢失，重建 caller，用原键和原入参重试。
  const replay = await callerFor(
    db,
    admin,
    'lost-password-response',
  ).org.issueOneTimePassword(input);
  expect(replay).toEqual({
    userId: member.userId,
    version: 2,
    password: null,
    passwordAlreadyShown: true,
  });
  const [after] = await db
    .select()
    .from(users)
    .where(eq(users.id, member.userId));
  expect(after).toEqual(before);
  expect(await verify(before.passwordHash, first.password)).toBe(true);
  const receipts = await db
    .select()
    .from(commandReceipts)
    .where(eq(commandReceipts.key, 'lost-password-response'));
  expect(receipts).toHaveLength(1);
  expect(receipts[0]?.response).toMatchObject({
    userId: member.userId,
    version: 2,
  });
  const audits = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectId, member.userId),
        eq(auditEvents.action, 'org.issueOneTimePassword'),
      ),
    );
  expect(audits).toHaveLength(1);
  const persisted = JSON.stringify({ receipts, audits });
  expect(persisted).not.toContain(first.password);
  expect(persisted).not.toContain(before.passwordHash);
});

test('the same password command key with different inputs conflicts before changing another account', async () => {
  const caller = callerFor(db, admin, 'password-input-conflict');
  await caller.org.issueOneTimePassword({ userId: member.userId, version: 1 });
  for (const input of [
    { userId: other.userId, version: 1 },
    { userId: member.userId, version: 2 },
  ]) {
    await expect(caller.org.issueOneTimePassword(input)).rejects.toMatchObject({
      code: 'CONFLICT',
      cause: { code: 'IDEMPOTENCY_CONFLICT' },
    });
  }
  const [untouched] = await db
    .select()
    .from(users)
    .where(eq(users.id, other.userId));
  expect(untouched).toMatchObject({ passwordHash: null, version: 1 });
});

test('concurrent password retries disclose the password once and create one receipt', async () => {
  const input = { userId: member.userId, version: 1 };
  const results = await Promise.all([
    callerFor(db, admin, 'concurrent-password').org.issueOneTimePassword(input),
    callerFor(db, admin, 'concurrent-password').org.issueOneTimePassword(input),
  ]);
  expect(
    results.filter((result) => typeof result.password === 'string'),
  ).toHaveLength(1);
  expect(results.filter((result) => result.password === null)).toHaveLength(1);
  expect(results.find((result) => result.password === null)).toMatchObject({
    userId: member.userId,
    version: 2,
    passwordAlreadyShown: true,
  });
  const receipts = await db
    .select()
    .from(commandReceipts)
    .where(eq(commandReceipts.key, 'concurrent-password'));
  expect(receipts).toHaveLength(1);
});

test('password reset revokes old sessions and rejects stale versions', async () => {
  const account = await callerFor(db, admin).org.createUser({
    loginName: `virtual-${randomUUID()}`,
    displayName: '虚构成员',
  });
  const first = await callerFor(db, admin).org.issueOneTimePassword({
    userId: account.id,
    version: account.version,
  });
  assert(first.password);
  const session = await login(db, {
    loginName: account.loginName,
    password: first.password,
  });
  const [current] = await db
    .select()
    .from(users)
    .where(eq(users.id, account.id));
  assert(current);
  await callerFor(db, admin).org.issueOneTimePassword({
    userId: account.id,
    version: current.version,
  });
  expect(await resolveSession(db, session.token)).toBeNull();
  const [revoked] = await db
    .select()
    .from(sessions)
    .where(eq(sessions.userId, account.id));
  expect(revoked?.revokedAt).not.toBeNull();
  await expect(
    callerFor(db, admin).org.issueOneTimePassword({
      userId: account.id,
      version: current.version,
    }),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
    cause: { code: 'STALE_VERSION' },
  });
});

test('admin business validation still rejects inactive leaders and invalid profiles', async () => {
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, other.userId));
  await expect(
    callerFor(db, admin).org.upsertGroup({
      name: '虚构小组',
      leaderId: other.userId,
    }),
  ).rejects.toMatchObject({
    cause: { code: 'INVALID_OWNER' },
  });
  await expect(
    callerFor(db, admin).org.updateMyProfile({
      userId: member.userId,
      version: 1,
      domainIds: [],
      primaryDomainId: randomUUID(),
    }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  await expect(
    callerFor(db, admin).org.addUnavailability({
      userId: member.userId,
      startDate: '2026-11-04',
      endDate: '2026-11-01',
      kind: 'unavailable',
    }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
});

test('roles and group membership can only be administered and use row versions', async () => {
  const group = await callerFor(db, admin).org.upsertGroup({
    name: '虚构小组',
    leaderId: member.userId,
  });
  const input = {
    userId: other.userId,
    version: 1,
    roles: ['business' as const],
    groupId: group.id,
  };
  await inaccessible(callerFor(db, member).org.updateRoles(input));
  await callerFor(db, admin).org.updateRoles(input);
  expect(
    await db.select().from(userRoles).where(eq(userRoles.userId, other.userId)),
  ).toMatchObject([{ role: 'business' }]);
  const [user] = await db
    .select()
    .from(users)
    .where(eq(users.id, other.userId));
  expect(user).toMatchObject({ groupId: group.id, version: 2 });
  await expect(
    callerFor(db, admin).org.updateRoles(input),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
    cause: { code: 'STALE_VERSION' },
  });
  await inaccessible(
    callerFor(db, admin).org.updateRoles({ ...input, userId: randomUUID() }),
  );
});

test('an admin can turn off requiresDailyRecord without touching roles or group, and it is audited', async () => {
  const caller = callerFor(db, admin);
  const group = await caller.org.upsertGroup({ name: '虚构日报小组' });
  const account = await makeUser(db, {
    roles: ['business'],
    groupId: group.id,
    requiresDailyRecord: true,
  });
  const input = {
    userId: account.userId,
    version: 1,
    roles: account.roles,
    requiresDailyRecord: false,
  };

  await inaccessible(callerFor(db, member).org.updateRoles(input));
  const expected = {
    roles: ['business'],
    groupId: group.id,
    requiresDailyRecord: false,
    version: 2,
  };
  expect(await caller.org.updateRoles(input)).toMatchObject(expected);
  expect(
    (await caller.org.listUsers({ id: account.userId })).items,
  ).toMatchObject([expected]);
  const audits = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, account.userId));
  expect(audits).toMatchObject([
    {
      action: 'org.updateRoles',
      actorId: admin.userId,
      actingAs: 'admin',
      before: { ...expected, requiresDailyRecord: true, version: 1 },
      after: expected,
    },
  ]);
});

test('saving roles or group without the field keeps requiresDailyRecord as it was', async () => {
  const caller = callerFor(db, admin);
  const group = await caller.org.upsertGroup({ name: '虚构免填成员小组' });
  const account = await makeUser(db, { requiresDailyRecord: false });
  const roles = ['business' as const];

  const afterRoles = await caller.org.updateRoles({
    userId: account.userId,
    version: 1,
    roles,
  });
  expect(afterRoles).toMatchObject({ roles, requiresDailyRecord: false });
  const afterGroup = await caller.org.updateRoles({
    userId: account.userId,
    version: afterRoles.version,
    roles,
    groupId: group.id,
  });
  expect(afterGroup).toMatchObject({
    roles,
    groupId: group.id,
    requiresDailyRecord: false,
    version: 3,
  });
  const audits = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, account.userId));
  expect(audits).toMatchObject(
    Array.from({ length: 2 }, () => ({
      action: 'org.updateRoles',
      before: { requiresDailyRecord: false },
      after: { requiresDailyRecord: false },
    })),
  );
});

test('a member with requiresDailyRecord off is no longer listed as missing', async () => {
  const date = '2026-11-01';
  const ids = [member.userId, other.userId];
  expect(await missingRecords(db, date, ids)).toEqual(
    expect.arrayContaining(ids),
  );
  const input = {
    userId: member.userId,
    version: 1,
    roles: member.roles,
    requiresDailyRecord: false,
  };
  await callerFor(db, admin).org.updateRoles(input);
  expect(await missingRecords(db, date, ids)).toEqual([other.userId]);
});

test('an admin cannot remove their own admin role', async () => {
  await makeUser(db, { roles: ['admin'] });
  const caller = callerFor(db, admin);
  await expect(
    caller.org.updateRoles({ userId: admin.userId, roles: [], version: 1 }),
  ).rejects.toMatchObject({
    cause: { code: 'INVALID_STATE', message: '不能取消自己的管理员角色' },
  });
  const page = await caller.org.listUsers({ id: admin.userId });
  expect(page.items).toMatchObject([{ roles: ['admin'], version: 1 }]);
});

async function departOtherAdmins() {
  const adminIds = db
    .select({ id: userRoles.userId })
    .from(userRoles)
    .where(eq(userRoles.role, 'admin'));
  await db
    .update(users)
    .set({ status: 'departed' })
    .where(and(inArray(users.id, adminIds), ne(users.id, admin.userId)));
}

test('the last active admin role cannot be removed', async () => {
  await departOtherAdmins();
  await makeUser(db, { roles: ['admin'], status: 'departed' });
  const second = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  // 模拟两个请求都已通过身份认证，第一个请求先撤掉第二个操作者的角色。
  const inFlight = callerFor(db, second);
  await callerFor(db, admin).org.updateRoles({
    userId: second.userId,
    roles: [],
    version: 1,
  });
  await expect(
    inFlight.org.updateRoles({ userId: admin.userId, roles: [], version: 1 }),
  ).rejects.toMatchObject({
    cause: { code: 'INVALID_STATE', message: '至少要保留一名在职管理员' },
  });
  const page = await callerFor(db, admin).org.listUsers({ id: admin.userId });
  expect(page.items).toMatchObject([{ roles: ['admin'], version: 1 }]);
});

test('concurrent admin removals keep one active admin', async () => {
  await departOtherAdmins();
  const second = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  const remove = (actor: Actor, target: Actor) =>
    callerFor(db, actor).org.updateRoles({
      userId: target.userId,
      roles: [],
      version: 1,
    });
  const results = await Promise.allSettled([
    remove(admin, second),
    remove(second, admin),
  ]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(results.find((r) => r.status === 'rejected')).toMatchObject({
    reason: {
      cause: { code: 'INVALID_STATE', message: '至少要保留一名在职管理员' },
    },
  });
});

test('switching primary domain is atomic and stale profile edits do not replace it', async () => {
  const first = await callerFor(db, admin).org.upsertDomain({
    name: `虚构领域甲-${randomUUID()}`,
  });
  const second = await callerFor(db, admin).org.upsertDomain({
    name: `虚构领域乙-${randomUUID()}`,
  });
  const caller = callerFor(db, member);
  await caller.org.updateMyProfile({
    userId: member.userId,
    version: 1,
    domainIds: [first.id, second.id],
    primaryDomainId: first.id,
  });
  await caller.org.updateMyProfile({
    userId: member.userId,
    version: 2,
    domainIds: [first.id, second.id],
    primaryDomainId: second.id,
  });
  await expect(
    caller.org.updateMyProfile({
      userId: member.userId,
      version: 2,
      domainIds: [],
      primaryDomainId: null,
    }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  expect(
    await db
      .select()
      .from(userDomains)
      .where(
        and(
          eq(userDomains.userId, member.userId),
          eq(userDomains.isPrimary, true),
        ),
      ),
  ).toMatchObject([{ domainId: second.id }]);
});

test('calendar is readable by members and only admin can change rules and exceptions', async () => {
  const range = { startDate: '2026-11-01', endDate: '2026-11-30' };
  const calendar = await callerFor(db, member).org.getCalendar(range);
  const friday = { weekday: 5, isWorkday: true, version: null };
  await inaccessible(callerFor(db, member).org.setCalendar(friday));
  const rule = await callerFor(db, admin).org.setCalendar(friday);
  assert(rule);
  expect(await isWorkday(db, '2026-11-06')).toBe(true);
  await expect(
    callerFor(db, admin).org.setCalendar(friday),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  await callerFor(db, admin).org.setCalendar({
    id: rule.id,
    weekday: 5,
    isWorkday: false,
    version: rule.version,
  });
  expect(await isWorkday(db, '2026-11-06')).toBe(false);
  const exception = await callerFor(db, admin).org.setCalendar({
    date: '2026-11-06',
    isWorkday: true,
    version: null,
    reason: '虚构调休',
  });
  assert(exception);
  expect(await isWorkday(db, '2026-11-06')).toBe(true);
  await callerFor(db, admin).org.setCalendar({
    date: '2026-12-01',
    isWorkday: false,
    version: null,
  });
  const updated = await callerFor(db, member).org.getCalendar(range);
  expect(updated.weekdays).toEqual(calendar.weekdays);
  expect(updated.exceptions).toMatchObject([
    { date: '2026-11-06', reason: '虚构调休' },
  ]);
  await callerFor(db, admin).org.setCalendar({
    id: exception.id,
    date: '2026-11-06',
    isWorkday: null,
    version: exception.version,
  });
  expect(await isWorkday(db, '2026-11-06')).toBe(false);
});

test('a removed and recreated calendar row cannot be changed using the old row version', async () => {
  const caller = callerFor(db, admin);
  const first = await caller.org.setCalendar({
    date: '2027-01-01',
    isWorkday: true,
    version: null,
  });
  assert(first);
  await caller.org.setCalendar({
    id: first.id,
    date: '2027-01-01',
    isWorkday: null,
    version: first.version,
  });
  const replacement = await caller.org.setCalendar({
    date: '2027-01-01',
    isWorkday: true,
    version: null,
  });
  assert(replacement);
  expect(replacement.id).not.toBe(first.id);
  await expect(
    caller.org.setCalendar({
      id: first.id,
      date: '2027-01-01',
      isWorkday: false,
      version: first.version,
    }),
  ).rejects.toMatchObject({
    code: 'CONFLICT',
    cause: { code: 'STALE_VERSION' },
  });
  expect(await isWorkday(db, '2027-01-01')).toBe(true);
});

test('concurrent profile edits keep one result and reject the stale request', async () => {
  const caller = callerFor(db, member);
  const input = {
    userId: member.userId,
    version: 1,
    domainIds: [],
    primaryDomainId: null,
  };
  const results = await Promise.allSettled([
    caller.org.updateMyProfile(input),
    caller.org.updateMyProfile(input),
  ]);
  expect(
    results.filter((result) => result.status === 'fulfilled'),
  ).toHaveLength(1);
  expect(results.find((result) => result.status === 'rejected')).toMatchObject({
    reason: { code: 'CONFLICT', cause: { code: 'STALE_VERSION' } },
  });
  const audits = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, member.userId));
  expect(audits).toHaveLength(1);
  expect(audits[0]).toMatchObject({ actorId: member.userId, actingAs: 'self' });
});

test('settings validate supported keys and values and preserve versions', async () => {
  const [setting] = await db
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, 'summary_time'));
  assert(setting);
  const input = {
    key: 'summary_time',
    value: '07:45',
    version: setting.version,
  };
  await inaccessible(callerFor(db, member).org.setSetting(input));
  const api = callerFor(db, admin);
  const invalidOrder = {
    message:
      '默认绑定时间必须早于日汇总时间，请在「管理 → AI 设置」中修改默认绑定时间',
    cause: { code: 'VALIDATION' },
  };
  await expect(api.org.setSetting(input)).rejects.toMatchObject(invalidOrder);
  expect(await getSetting(db, 'summary_time')).toBe(setting.value);
  const bind = (await api.admin.aiSettings.get()).find(
    (s) => s.key === 'record_auto_link_time',
  );
  assert(bind);
  await expect(
    api.org.setSetting({
      key: bind.key,
      value: setting.value,
      version: bind.version,
    }),
  ).rejects.toMatchObject(invalidOrder);
  await api.org.setSetting({
    key: bind.key,
    value: '07:30',
    version: bind.version,
  });
  await callerFor(db, admin).org.setSetting(input);
  expect(await getSetting(db, 'summary_time')).toBe('07:45');
  await expect(
    callerFor(db, admin).org.setSetting(input),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  for (const invalid of [
    { key: 'summary_time', value: '24:00' },
    { key: 'reminder_interval_hours', value: '0' },
    { key: 'unknown', value: 'x' },
  ]) {
    await expect(
      callerFor(db, admin).org.setSetting({ ...invalid, version: 1 }),
    ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  }
});

test('listUsers is paginated and never exposes credentials', async () => {
  const caller = callerFor(db, admin);
  const prefix = `virtual-${randomUUID()}`;
  await caller.org.createUser({
    loginName: `${prefix}-1`,
    displayName: '虚构可检索成员甲',
  });
  await caller.org.createUser({
    loginName: `${prefix}-2`,
    displayName: '虚构可检索成员乙',
  });
  const first = await callerFor(db, member).org.listUsers({
    search: prefix,
    limit: 1,
  });
  expect(first.items).toHaveLength(1);
  expect(first.nextCursor).not.toBeNull();
  assert(first.nextCursor);
  const second = await callerFor(db, member).org.listUsers({
    search: prefix,
    limit: 1,
    cursor: first.nextCursor,
  });
  expect(second.items).toHaveLength(1);
  expect(second.items[0]?.id).not.toBe(first.items[0]?.id);
  expect(second.nextCursor).toBeNull();
  for (const user of [...first.items, ...second.items]) {
    expect(user).not.toHaveProperty('passwordHash');
    expect(user).not.toHaveProperty('totpSecret');
    expect(user).not.toHaveProperty('failedLogins');
  }
});

test.each([
  ['self', true],
  ['direct leader', true],
  ['team manager', true],
  ['admin', true],
  ['unrelated member', false],
  ['same-group member', false],
  ['unrelated group leader', false],
  ['business', false],
] as const)('listUsers profile visibility: %s', async (identity, allowed) => {
  const leader = await makeUser(db, { mustChangePassword: false });
  const group = await callerFor(db, admin).org.upsertGroup({
    name: '虚构资料权限组',
    leaderId: leader.userId,
  });
  const [target] = await db
    .update(users)
    .set({ groupId: group.id })
    .where(eq(users.id, member.userId))
    .returning({ loginName: users.loginName });
  assert(target);
  const domain = await callerFor(db, admin).org.upsertDomain({
    name: `虚构资料领域-${randomUUID()}`,
  });
  await callerFor(db, member).org.updateMyProfile({
    userId: member.userId,
    version: 1,
    domainIds: [domain.id],
    primaryDomainId: domain.id,
  });
  await callerFor(db, member).org.addUnavailability({
    userId: member.userId,
    startDate: '2026-11-01',
    endDate: '2026-11-03',
    kind: 'leave',
    note: '虚构私人备注',
  });
  let reader: Actor;
  switch (identity) {
    case 'self':
      reader = member;
      break;
    case 'direct leader':
      reader = leader;
      break;
    case 'admin':
      reader = admin;
      break;
    case 'team manager':
      reader = await makeUser(db, {
        mustChangePassword: false,
        roles: ['team_manager'],
      });
      break;
    case 'business':
      reader = await makeUser(db, {
        mustChangePassword: false,
        roles: ['business'],
      });
      break;
    case 'same-group member':
      reader = await makeUser(db, {
        mustChangePassword: false,
        groupId: group.id,
      });
      break;
    case 'unrelated group leader':
      reader = other;
      await callerFor(db, admin).org.upsertGroup({
        name: '虚构无关小组',
        leaderId: reader.userId,
      });
      break;
    default:
      reader = other;
  }
  const result = await callerFor(db, reader).org.listUsers({
    search: target.loginName,
  });
  expect(result.items).toHaveLength(1);
  const entry = result.items[0];
  expect(entry).toMatchObject({
    id: member.userId,
    displayName: '虚构成员',
    status: 'active',
  });
  if (allowed) {
    expect(entry).toHaveProperty('domains', [
      { id: domain.id, name: domain.name, isPrimary: true },
    ]);
  } else {
    for (const field of [
      'domains',
      'domainIds',
      'primaryDomainId',
      'unavailability',
    ]) {
      expect(entry).not.toHaveProperty(field);
    }
    expect(JSON.stringify(result)).not.toContain(domain.name);
    expect(JSON.stringify(result)).not.toContain('虚构私人备注');
  }
});

test('listUsers checks profile access for each member in a mixed page', async () => {
  const prefix = `虚构混合资料-${randomUUID()}`;
  const [group] = await db
    .insert(groups)
    .values({ name: '虚构直属组', leaderId: member.userId })
    .returning();
  assert(group);
  await db
    .update(users)
    .set({ groupId: group.id })
    .where(eq(users.id, other.userId));
  const unrelated = await makeUser(db, { mustChangePassword: false });
  const domain = await callerFor(db, admin).org.upsertDomain({
    name: `虚构混合资料领域-${randomUUID()}`,
  });
  for (const userId of [member.userId, other.userId, unrelated.userId]) {
    await db
      .update(users)
      .set({ displayName: prefix })
      .where(eq(users.id, userId));
    await callerFor(db, admin).org.updateMyProfile({
      userId,
      version: 1,
      domainIds: [domain.id],
      primaryDomainId: domain.id,
    });
  }
  const result = await callerFor(db, member).org.listUsers({ search: prefix });
  expect(result.items).toHaveLength(3);
  expect(result.items.find((user) => user.id === member.userId)).toHaveProperty(
    'domains',
  );
  expect(result.items.find((user) => user.id === other.userId)).toHaveProperty(
    'domains',
  );
  expect(
    result.items.find((user) => user.id === unrelated.userId),
  ).not.toHaveProperty('domains');
});

test.each(['no group', 'no leader'] as const)(
  'team manager fallback can read profiles with %s',
  async (kind) => {
    const manager = await makeUser(db, {
      mustChangePassword: false,
      roles: ['team_manager'],
    });
    if (kind === 'no leader') {
      const group = await callerFor(db, admin).org.upsertGroup({
        name: '虚构无组长资料组',
      });
      await db
        .update(users)
        .set({ groupId: group.id })
        .where(eq(users.id, member.userId));
    }
    const leads = await directLeads(db, member.userId);
    expect(leads).toContain(manager.userId);
    const [target] = await db
      .select({ loginName: users.loginName })
      .from(users)
      .where(eq(users.id, member.userId));
    assert(target);
    const result = await callerFor(db, manager).org.listUsers({
      search: target.loginName,
    });
    expect(result.items[0]).toHaveProperty('domains', []);
  },
);

test('domain and group edits enforce expected versions and audit before and after', async () => {
  const caller = callerFor(db, admin);
  const domain = await caller.org.upsertDomain({
    name: `虚构领域-${randomUUID()}`,
  });
  const updated = await caller.org.upsertDomain({
    id: domain.id,
    version: domain.version,
    name: `虚构新领域-${randomUUID()}`,
  });
  await expect(
    caller.org.upsertDomain({
      id: domain.id,
      version: domain.version,
      name: '虚构冲突领域',
    }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  expect(
    (await db.select().from(domains).where(eq(domains.id, domain.id)))[0]?.name,
  ).toBe(updated.name);
  const group = await caller.org.upsertGroup({ name: '虚构小组' });
  await caller.org.upsertGroup({
    id: group.id,
    version: group.version,
    name: '虚构新小组',
    leaderId: null,
  });
  await expect(
    caller.org.upsertGroup({
      id: group.id,
      version: group.version,
      name: '虚构冲突小组',
    }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  const audits = await db
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, group.id));
  expect(audits).toHaveLength(2);
  expect(
    audits.find(
      (event) => (event.before as { name?: string }).name === '虚构小组',
    )?.after,
  ).toMatchObject({ name: '虚构新小组' });
});
