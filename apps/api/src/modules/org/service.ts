import { randomBytes } from 'node:crypto';
import { hash } from '@node-rs/argon2';
import type { Role } from '@teamhub/shared';
import {
  and,
  asc,
  eq,
  gt,
  gte,
  ilike,
  inArray,
  isNull,
  lte,
  ne,
  or,
  sql,
} from 'drizzle-orm';
import {
  type ActingAs,
  type Actor,
  authorize,
  type Rule,
} from '../../core/authz.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable, Tx } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import {
  appSettings,
  calendarExceptions,
  workCalendar,
} from '../../core/schema.js';
import { lockSettingForUpdate } from '../../core/settings.js';
import { sessions, userRoles } from '../auth/schema.js';
import { delegations } from '../delegations/schema.js';
import { endDelegations } from '../delegations/service.js';
import { resolvedRiskLinks } from '../risks/links.js';
import { riskItems } from '../risks/schema.js';
import { lockScopes } from '../scopes/locks.js';
import { scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';
import { adminOnly, selfOnly } from './rules.js';
import {
  domains,
  groups,
  userDomains,
  users,
  userUnavailability,
} from './schema.js';

const publicUserColumns = {
  id: users.id,
  loginName: users.loginName,
  displayName: users.displayName,
  status: users.status,
  groupId: users.groupId,
  color: users.color,
  requiresDailyRecord: users.requiresDailyRecord,
  mustChangePassword: users.mustChangePassword,
  version: users.version,
};

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}

function stale(): never {
  throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
}

function checkVersion(row: { version: number }, version: number) {
  if (row.version !== version) stale();
}

function changed() {
  return { version: sql`version + 1`, updatedAt: new Date() };
}

async function orgCommand<T>(
  db: Db,
  actor: Actor,
  name: string,
  input: unknown,
  key: string | undefined,
  rule: Rule,
  fn: (c: CommandContext, actingAs: ActingAs) => Promise<T>,
): Promise<T> {
  try {
    return await runCommand(db, { name, actor, key, input }, async (c) => {
      const actingAs = await authorize(c.tx, actor, rule);
      return fn(c, actingAs);
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.cause !== null &&
      typeof error.cause === 'object' &&
      'code' in error.cause &&
      error.cause.code === '23505'
    ) {
      throw new AppError('VALIDATION', '名称或关联已存在');
    }
    throw error;
  }
}

async function lockedUser(
  tx: Tx,
  userId: string,
  version: number,
  lock: 'update' | 'no key update' = 'update',
) {
  const [user] = await tx
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .for(lock);
  if (!user) inaccessible();
  checkVersion(user, version);
  return user;
}

export async function assertActiveUser(
  q: Queryable,
  userId: string,
): Promise<void> {
  const [user] = await q
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, userId))
    // 在命令事务中保留共享锁，任命和离职不能在校验后交错提交。
    .for('share');
  if (user?.status !== 'active') {
    throw new AppError('INVALID_OWNER', '负责人不存在或已离职');
  }
}

function otherActiveRoleRows(q: Queryable, role: Role, userId: string) {
  return q
    .select({ id: users.id })
    .from(userRoles)
    .innerJoin(users, eq(userRoles.userId, users.id))
    .where(
      and(
        eq(userRoles.role, role),
        eq(users.status, 'active'),
        ne(users.id, userId),
      ),
    )
    .orderBy(asc(users.id));
}

export async function otherActiveRoleHolders(
  q: Queryable,
  role: Role,
  userId: string,
): Promise<string[]> {
  const rows = await otherActiveRoleRows(q, role, userId);
  return rows.map(({ id }) => id);
}

async function lockAdminRemoval(tx: Tx, userId: string) {
  // 仅管理员账号命中；在锁成员行之前串行化撤权与离职，避免互撤时交叉持锁。
  await tx
    .select({ lock: sql`pg_advisory_xact_lock(hashtext('org.removeAdmin'))` })
    .from(userRoles)
    .where(and(eq(userRoles.userId, userId), eq(userRoles.role, 'admin')));
}

async function assertOtherActiveAdmin(tx: Tx, userId: string) {
  // 保留一名在职管理员，其成员行锁持有至提交。
  const [remaining] = await otherActiveRoleRows(tx, 'admin', userId)
    .limit(1)
    .for('update', { of: users });
  if (!remaining)
    throw new AppError('INVALID_STATE', '至少要保留一名在职管理员');
}

export async function directLeads(
  q: Queryable,
  userId: string,
): Promise<string[]> {
  const [user] = await q
    .select({ groupId: users.groupId })
    .from(users)
    .where(eq(users.id, userId));
  if (!user) inaccessible();
  if (user.groupId) {
    const [leader] = await q
      .select({ id: users.id })
      .from(groups)
      .innerJoin(users, eq(groups.leaderId, users.id))
      .where(
        and(
          eq(groups.id, user.groupId),
          eq(users.status, 'active'),
          ne(users.id, userId),
        ),
      );
    if (leader) return [leader.id];
  }
  return otherActiveRoleHolders(q, 'team_manager', userId);
}

export function canSeeMemberProfile(userId: string): Rule {
  return async (q, reader) => {
    if (reader.userId === userId) return 'self';
    if (reader.roles.includes('team_manager')) return 'team_manager';
    return (await directLeads(q, userId)).includes(reader.userId)
      ? 'group_leader'
      : null;
  };
}

function authorizeDeparture(q: Queryable, actor: Actor, userId: string) {
  if (actor.userId === userId.toLowerCase()) inaccessible();
  return authorize(q, actor, async () => {
    const leads = await directLeads(q, userId);
    if (actor.roles.includes('team_manager')) return 'team_manager';
    return leads.includes(actor.userId) ? 'group_leader' : null;
  });
}

export async function markDeparted(
  db: Db,
  actor: Actor,
  input: {
    userId: string;
    expectedVersion: number;
    transfers: { workItemsTo: string; risksTo: string };
    reason: string;
  },
  key?: string,
) {
  // 回执重放也不能绕过当前成员管理权限。
  await authorizeDeparture(db, actor, input.userId);
  return runCommand(
    db,
    { name: 'org.markDeparted', actor, input, key },
    async (c) => {
      await lockAdminRemoval(c.tx, input.userId);
      const unfinished = and(
        eq(workItems.ownerId, input.userId),
        sql`${workItems.status} not in ('done', 'cancelled')`,
      );
      const itemWhere = or(
        unfinished,
        eq(workItems.acceptanceOwnerId, input.userId),
      );
      const riskWhere = and(
        eq(riskItems.handlerId, input.userId),
        ne(riskItems.status, 'closed'),
      );
      const observe = async () => {
        const items = await c.tx
          .select()
          .from(workItems)
          .where(itemWhere)
          .orderBy(asc(workItems.id));
        const risks = await c.tx
          .select()
          .from(riskItems)
          .where(riskWhere)
          .orderBy(asc(riskItems.id));
        const roots = await c.tx
          .select()
          .from(scopes)
          .where(eq(scopes.rootOwnerId, input.userId));
        const links = resolvedRiskLinks(c.tx);
        const riskLinks = risks.length
          ? await c.tx
              .select()
              .from(links)
              .where(
                inArray(
                  links.riskItemId,
                  risks.map((r) => r.id),
                ),
              )
          : [];
        const delegatedScopes = await c.tx
          .selectDistinct({ scopeId: delegations.scopeId })
          .from(delegations)
          .where(
            and(
              eq(delegations.delegateId, input.userId),
              isNull(delegations.endedAt),
            ),
          );
        return { items, risks, roots, riskLinks, delegatedScopes };
      };
      const observed = await observe();
      const scopeIds = new Set([
        ...observed.items.map((i) => i.scopeId),
        ...observed.roots.map((s) => s.id),
        ...observed.riskLinks.map((l) => l.scopeId),
        ...observed.delegatedScopes.map((s) => s.scopeId),
      ]);
      // 一次收齐范围并升序加锁，再锁工作项、风险、成员，最后锁待结束的代理行。
      // 持有业务行锁后不再补锁新的范围。
      await lockScopes(c.tx, [...scopeIds]);
      if (observed.items.length)
        await c.tx
          .select({ id: workItems.id })
          .from(workItems)
          .where(
            inArray(
              workItems.id,
              observed.items.map((i) => i.id),
            ),
          )
          .orderBy(asc(workItems.id))
          .for('update');
      if (observed.risks.length)
        await c.tx
          .select({ id: riskItems.id })
          .from(riskItems)
          .where(
            inArray(
              riskItems.id,
              observed.risks.map((r) => r.id),
            ),
          )
          .orderBy(asc(riskItems.id))
          .for('update');
      const people = await c.tx
        .select(publicUserColumns)
        .from(users)
        .where(
          inArray(users.id, [
            ...new Set([
              input.userId,
              input.transfers.workItemsTo,
              input.transfers.risksTo,
            ]),
          ]),
        )
        .orderBy(asc(users.id))
        .for('update');
      const before = people.find((u) => u.id === input.userId);
      if (!before) inaccessible();
      const actingAs = await authorizeDeparture(c.tx, actor, input.userId);
      checkVersion(before, input.expectedVersion);
      if (!input.reason.trim())
        throw new AppError('VALIDATION', '离职移交必须填写原因');
      if (before.status !== 'active')
        throw new AppError('INVALID_STATE', '成员已离职');
      const [adminRole] = await c.tx
        .select({ role: userRoles.role })
        .from(userRoles)
        .where(
          and(eq(userRoles.userId, before.id), eq(userRoles.role, 'admin')),
        );
      if (adminRole) await assertOtherActiveAdmin(c.tx, before.id);
      for (const id of [input.transfers.workItemsTo, input.transfers.risksTo]) {
        if (id === input.userId)
          throw new AppError('INVALID_OWNER', '不能移交给离职成员本人');
        await assertActiveUser(c.tx, id);
      }
      const current = await observe();
      const sameIds = (a: { id: string }[], b: { id: string }[]) =>
        a.length === b.length &&
        a.every((row, index) => row.id === b[index]?.id);
      // 用户锁阻止新的有效任命；锁前已经发生的新归属或新任务必须重试。
      if (
        !sameIds(observed.items, current.items) ||
        !sameIds(observed.risks, current.risks) ||
        current.items.some((i) => !scopeIds.has(i.scopeId)) ||
        current.roots.some((s) => !scopeIds.has(s.id)) ||
        current.delegatedScopes.some((s) => !scopeIds.has(s.scopeId)) ||
        current.riskLinks.some((l) => !scopeIds.has(l.scopeId))
      )
        throw new AppError(
          'OPERATION_CONFLICT',
          '移交范围已变化，请刷新后重试',
        );

      for (const item of current.items) {
        if (
          item.ownerId !== input.userId ||
          ['done', 'cancelled'].includes(item.status)
        )
          continue;
        const [after] = await c.tx
          .update(workItems)
          .set({
            ownerId: input.transfers.workItemsTo,
            version: sql`${workItems.version} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(workItems.id, item.id))
          .returning();
        await c.audit({
          action: 'org.transferWorkItem',
          objectType: 'work_item',
          objectId: item.id,
          actingAs,
          before: item,
          after,
          reason: input.reason,
        });
        await c.notify([
          {
            recipientId: input.transfers.workItemsTo,
            kind: 'work_item_transferred',
            title: '离职移交：你已接手工作项',
            objectType: 'work_item',
            objectId: item.id,
            dedupeKey: `departure:${input.userId}:${before.version}:work_item:${item.id}`,
          },
        ]);
      }
      for (const risk of current.risks) {
        // 只改处理人，不改变状态、暂缓期限、判定及历史身份。
        const [after] = await c.tx
          .update(riskItems)
          .set({
            handlerId: input.transfers.risksTo,
            version: sql`${riskItems.version} + 1`,
            updatedAt: new Date(),
          })
          .where(eq(riskItems.id, risk.id))
          .returning();
        await c.audit({
          action: 'org.transferRisk',
          objectType: 'risk_item',
          objectId: risk.id,
          actingAs,
          before: risk,
          after,
          reason: input.reason,
        });
        await c.notify([
          {
            recipientId: input.transfers.risksTo,
            kind: 'risk_transferred',
            title: '离职移交：你已接手风险或问题',
            objectType: 'risk_item',
            objectId: risk.id,
            dedupeKey: `departure:${input.userId}:${before.version}:risk:${risk.id}`,
          },
        ]);
      }
      const [after] = await c.tx
        .update(users)
        .set({ status: 'departed', ...changed() })
        .where(eq(users.id, input.userId))
        .returning(publicUserColumns);
      if (!after) inaccessible();
      await endDelegations(
        c,
        actingAs,
        { delegateId: input.userId },
        '代理人已离职',
      );
      await c.audit({
        action: 'org.markDeparted',
        objectType: 'user',
        objectId: input.userId,
        actingAs,
        before,
        after,
        reason: input.reason,
      });
      const activeSessions = await c.tx
        .select({
          id: sessions.id,
          revokedAt: sessions.revokedAt,
          version: sessions.version,
        })
        .from(sessions)
        .where(
          and(eq(sessions.userId, input.userId), isNull(sessions.revokedAt)),
        )
        .orderBy(asc(sessions.id))
        .for('update');
      for (const session of activeSessions) {
        const revokedAt = new Date();
        await c.tx
          .update(sessions)
          .set({ revokedAt, ...changed() })
          .where(eq(sessions.id, session.id));
        await c.audit({
          action: 'org.revokeSession',
          objectType: 'session',
          objectId: session.id,
          actingAs,
          before: session,
          after: { ...session, revokedAt, version: session.version + 1 },
          reason: input.reason,
        });
      }
      const authorities = await c.tx
        .select({ id: users.id, role: userRoles.role })
        .from(userRoles)
        .innerJoin(users, eq(users.id, userRoles.userId))
        .where(
          and(
            eq(users.status, 'active'),
            inArray(userRoles.role, ['admin', 'team_manager']),
          ),
        );
      for (const scope of current.roots) {
        await c.notify(
          [...new Set(authorities.map((u) => u.id))].map((recipientId) => ({
            recipientId,
            kind: 'departed_root_owner',
            title: '根负责人已离职，请任命新负责人',
            objectType: 'scope',
            objectId: scope.id,
            dedupeKey: `departure:${input.userId}:${before.version}:root:${scope.id}`,
          })),
        );
      }
      for (const item of current.items.filter(
        (i) => i.acceptanceOwnerId === input.userId,
      )) {
        const [scope] = await c.tx
          .select({ rootOwnerId: scopes.rootOwnerId })
          .from(scopes)
          .where(eq(scopes.id, item.scopeId));
        if (!scope) inaccessible();
        const [root] = await c.tx
          .select({ id: users.id })
          .from(users)
          .where(
            and(eq(users.id, scope.rootOwnerId), eq(users.status, 'active')),
          );
        const recipients = new Set([
          ...authorities.filter((u) => u.role === 'admin').map((u) => u.id),
          ...(root ? [root.id] : []),
        ]);
        await c.notify(
          [...recipients].map((recipientId) => ({
            recipientId,
            kind: 'departed_acceptance_owner',
            title: '验收负责人已离职，请任命新负责人',
            objectType: 'work_item',
            objectId: item.id,
            dedupeKey: `departure:${input.userId}:${before.version}:acceptance:${item.id}`,
          })),
        );
      }
      return { userId: after.id, version: after.version };
    },
  );
}

async function checkGroup(q: Queryable, groupId: string | null | undefined) {
  if (!groupId) return;
  const [group] = await q
    .select({ id: groups.id })
    .from(groups)
    .where(eq(groups.id, groupId));
  if (!group) inaccessible();
}

export async function createUser(
  db: Db,
  actor: Actor,
  input: { loginName: string; displayName: string; groupId?: string | null },
  key?: string,
) {
  return orgCommand(
    db,
    actor,
    'org.createUser',
    input,
    key,
    adminOnly,
    async (c, actingAs) => {
      await checkGroup(c.tx, input.groupId);
      const [user] = await c.tx
        .insert(users)
        .values(input)
        .returning(publicUserColumns);
      if (!user) throw new AppError('INVALID_STATE', '创建账号失败');
      await c.audit({
        action: 'org.createUser',
        objectType: 'user',
        objectId: user.id,
        actingAs,
        before: {},
        after: user,
      });
      return user;
    },
  );
}

export async function issueOneTimePassword(
  db: Db,
  actor: Actor,
  input: { userId: string; version: number },
  key?: string,
) {
  // 密码只保留在本次调用中；命令管道及其回执只接收不含密码的结果。
  const transient: { password: string | null } = { password: null };
  const result = await orgCommand(
    db,
    actor,
    'org.issueOneTimePassword',
    input,
    key,
    adminOnly,
    async (c, actingAs) => {
      const user = await lockedUser(c.tx, input.userId, input.version);
      await assertActiveUser(c.tx, user.id);
      const password = randomBytes(18).toString('base64url');
      const passwordHash = await hash(password, { algorithm: 2 });
      const [updated] = await c.tx
        .update(users)
        .set({
          passwordHash,
          mustChangePassword: true,
          failedLogins: 0,
          lockedUntil: null,
          ...changed(),
        })
        .where(eq(users.id, user.id))
        .returning({ version: users.version });
      if (!updated) throw new AppError('INVALID_STATE', '更新账号失败');
      const revokedAt = new Date();
      const revoked = await c.tx
        .update(sessions)
        .set({ revokedAt, ...changed() })
        .where(and(eq(sessions.userId, user.id), isNull(sessions.revokedAt)))
        .returning({ id: sessions.id });
      for (const session of revoked) {
        await c.audit({
          action: 'org.revokeSession',
          objectType: 'session',
          objectId: session.id,
          actingAs,
          before: { revokedAt: null },
          after: { revokedAt },
        });
      }
      await c.audit({
        action: 'org.issueOneTimePassword',
        objectType: 'user',
        objectId: user.id,
        actingAs,
        before: {
          passwordSet: user.passwordHash !== null,
          mustChangePassword: user.mustChangePassword,
          failedLogins: user.failedLogins,
          lockedUntil: user.lockedUntil,
          version: user.version,
        },
        after: {
          passwordSet: true,
          mustChangePassword: true,
          failedLogins: 0,
          lockedUntil: null,
          version: updated.version,
        },
      });
      transient.password = password;
      return { userId: user.id, version: updated.version };
    },
  );
  return {
    ...result,
    password: transient.password,
    passwordAlreadyShown: transient.password === null,
  };
}

export async function updateRoles(
  db: Db,
  actor: Actor,
  input: {
    userId: string;
    version: number;
    roles: Role[];
    groupId?: string | null;
    requiresDailyRecord?: boolean;
  },
  key?: string,
) {
  return orgCommand(
    db,
    actor,
    'org.updateRoles',
    input,
    key,
    adminOnly,
    async (c, actingAs) => {
      if (!input.roles.includes('admin'))
        await lockAdminRemoval(c.tx, input.userId);
      // 修改角色不改用户主键，允许并发命令的审计外键引用操作者。
      const user = await lockedUser(
        c.tx,
        input.userId,
        input.version,
        'no key update',
      );
      await assertActiveUser(c.tx, user.id);
      await checkGroup(c.tx, input.groupId);
      const beforeRoles = await c.tx
        .select({ role: userRoles.role })
        .from(userRoles)
        .where(eq(userRoles.userId, user.id));
      if (
        beforeRoles.some(({ role }) => role === 'admin') &&
        !input.roles.includes('admin')
      ) {
        if (actor.userId === user.id)
          throw new AppError('INVALID_STATE', '不能取消自己的管理员角色');
        await assertOtherActiveAdmin(c.tx, user.id);
      }
      await c.tx.delete(userRoles).where(eq(userRoles.userId, user.id));
      if (input.roles.length) {
        await c.tx
          .insert(userRoles)
          .values(input.roles.map((role) => ({ userId: user.id, role })));
      }
      const [updated] = await c.tx
        .update(users)
        .set({
          ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
          ...(input.requiresDailyRecord !== undefined
            ? { requiresDailyRecord: input.requiresDailyRecord }
            : {}),
          ...changed(),
        })
        .where(eq(users.id, user.id))
        .returning(publicUserColumns);
      if (!updated) throw new AppError('INVALID_STATE', '更新账号失败');
      await c.audit({
        action: 'org.updateRoles',
        objectType: 'user',
        objectId: user.id,
        actingAs,
        before: {
          roles: beforeRoles.map(({ role }) => role),
          groupId: user.groupId,
          requiresDailyRecord: user.requiresDailyRecord,
          version: user.version,
        },
        after: {
          roles: input.roles,
          groupId: updated.groupId,
          requiresDailyRecord: updated.requiresDailyRecord,
          version: updated.version,
        },
      });
      return { ...updated, roles: input.roles };
    },
  );
}

export async function listUsers(
  q: Queryable,
  actor: Actor,
  input: {
    limit?: number;
    cursor?: string;
    search?: string;
    status?: 'active' | 'departed';
    groupId?: string;
    id?: string;
  },
) {
  const limit = input.limit ?? 50;
  const page = await q
    .select(publicUserColumns)
    .from(users)
    .where(
      and(
        input.cursor ? gt(users.id, input.cursor) : undefined,
        input.status ? eq(users.status, input.status) : undefined,
        input.groupId ? eq(users.groupId, input.groupId) : undefined,
        input.id ? eq(users.id, input.id) : undefined,
        input.search
          ? or(
              ilike(users.loginName, `%${input.search}%`),
              ilike(users.displayName, `%${input.search}%`),
            )
          : undefined,
      ),
    )
    .orderBy(asc(users.id))
    .limit(limit + 1);
  const items = page.slice(0, limit);
  const ids = items.map(({ id }) => id);
  const roles = ids.length
    ? await q
        .select({ userId: userRoles.userId, role: userRoles.role })
        .from(userRoles)
        .where(inArray(userRoles.userId, ids))
    : [];
  const profileIds = new Set<string>();
  const departureIds = new Set<string>();
  for (const user of items) {
    try {
      await authorize(q, actor, canSeeMemberProfile(user.id));
      profileIds.add(user.id);
    } catch (error) {
      if (!(error instanceof AppError) || error.code !== 'INACCESSIBLE') {
        throw error;
      }
    }
    if (user.status === 'active') {
      try {
        await authorizeDeparture(q, actor, user.id);
        departureIds.add(user.id);
      } catch (error) {
        if (!(error instanceof AppError) || error.code !== 'INACCESSIBLE')
          throw error;
      }
    }
  }
  // 无资料权限的用户仍可用于选人，领域资料不进入查询或返回体。
  const profiles = profileIds.size
    ? await q
        .select({
          userId: userDomains.userId,
          domainId: domains.id,
          name: domains.name,
          isPrimary: userDomains.isPrimary,
        })
        .from(userDomains)
        .innerJoin(domains, eq(domains.id, userDomains.domainId))
        .where(inArray(userDomains.userId, [...profileIds]))
    : [];
  return {
    items: items.map((user) => ({
      ...user,
      canMarkDeparted: departureIds.has(user.id),
      roles: roles
        .filter((role) => role.userId === user.id)
        .map(({ role }) => role),
      ...(profileIds.has(user.id)
        ? {
            domains: profiles
              .filter((profile) => profile.userId === user.id)
              .map(({ domainId, name, isPrimary }) => ({
                id: domainId,
                name,
                isPrimary,
              })),
          }
        : {}),
    })),
    nextCursor: page.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}

type NamedInput = { id?: string; version?: number; name: string };

export async function listGroups(
  q: Queryable,
  actor: Actor,
  input: { limit?: number; cursor?: string; search?: string; id?: string },
) {
  await authorize(q, actor, async (_q, reader) =>
    reader.roles.includes('team_manager') ? 'team_manager' : null,
  );
  const limit = input.limit ?? 50;
  const page = await q
    .select({
      id: groups.id,
      name: groups.name,
      leaderId: groups.leaderId,
      version: groups.version,
      leader: {
        id: users.id,
        loginName: users.loginName,
        displayName: users.displayName,
        status: users.status,
      },
    })
    .from(groups)
    .leftJoin(users, eq(groups.leaderId, users.id))
    .where(
      and(
        input.id ? eq(groups.id, input.id) : undefined,
        input.cursor ? gt(groups.id, input.cursor) : undefined,
        input.search ? ilike(groups.name, `%${input.search}%`) : undefined,
      ),
    )
    .orderBy(asc(groups.id))
    .limit(limit + 1);
  const items = page.slice(0, limit);
  return {
    items,
    nextCursor: page.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}

export async function upsertGroup(
  db: Db,
  actor: Actor,
  input: NamedInput & { leaderId?: string | null },
  key?: string,
) {
  return orgCommand(
    db,
    actor,
    'org.upsertGroup',
    input,
    key,
    adminOnly,
    async (c, actingAs) => {
      const [before] = input.id
        ? await c.tx
            .select()
            .from(groups)
            .where(eq(groups.id, input.id))
            .for('update')
        : [];
      if (input.id && !before) inaccessible();
      if (before) checkVersion(before, input.version ?? 0);
      if (input.leaderId) await assertActiveUser(c.tx, input.leaderId);
      const [after] = before
        ? await c.tx
            .update(groups)
            .set({ name: input.name, leaderId: input.leaderId, ...changed() })
            .where(eq(groups.id, before.id))
            .returning()
        : await c.tx
            .insert(groups)
            .values({ name: input.name, leaderId: input.leaderId })
            .returning();
      if (!after) throw new AppError('INVALID_STATE', '保存小组失败');
      await c.audit({
        action: 'org.upsertGroup',
        objectType: 'group',
        objectId: after.id,
        actingAs,
        before: before ?? {},
        after,
      });
      return {
        id: after.id,
        name: after.name,
        leaderId: after.leaderId,
        version: after.version,
      };
    },
  );
}

export async function upsertDomain(
  db: Db,
  actor: Actor,
  input: NamedInput,
  key?: string,
) {
  return orgCommand(
    db,
    actor,
    'org.upsertDomain',
    input,
    key,
    adminOnly,
    async (c, actingAs) => {
      const [before] = input.id
        ? await c.tx
            .select()
            .from(domains)
            .where(eq(domains.id, input.id))
            .for('update')
        : [];
      if (input.id && !before) inaccessible();
      if (before) checkVersion(before, input.version ?? 0);
      const [after] = before
        ? await c.tx
            .update(domains)
            .set({ name: input.name, ...changed() })
            .where(eq(domains.id, before.id))
            .returning()
        : await c.tx.insert(domains).values({ name: input.name }).returning();
      if (!after) throw new AppError('INVALID_STATE', '保存领域失败');
      await c.audit({
        action: 'org.upsertDomain',
        objectType: 'domain',
        objectId: after.id,
        actingAs,
        before: before ?? {},
        after,
      });
      return { id: after.id, name: after.name, version: after.version };
    },
  );
}

export async function updateMyProfile(
  db: Db,
  actor: Actor,
  input: {
    userId: string;
    version: number;
    domainIds: string[];
    primaryDomainId: string | null;
  },
  key?: string,
) {
  return orgCommand(
    db,
    actor,
    'org.updateMyProfile',
    input,
    key,
    selfOnly(input.userId),
    async (c, actingAs) => {
      const user = await lockedUser(c.tx, input.userId, input.version);
      await assertActiveUser(c.tx, user.id);
      if (
        new Set(input.domainIds).size !== input.domainIds.length ||
        (input.primaryDomainId !== null &&
          !input.domainIds.includes(input.primaryDomainId))
      ) {
        throw new AppError(
          'VALIDATION',
          '主领域必须属于已选领域，领域不能重复',
        );
      }
      if (input.domainIds.length) {
        const selected = await c.tx
          .select({ id: domains.id })
          .from(domains)
          .where(inArray(domains.id, input.domainIds));
        if (selected.length !== input.domainIds.length) inaccessible();
      }
      const before = await c.tx
        .select()
        .from(userDomains)
        .where(eq(userDomains.userId, user.id));
      await c.tx.delete(userDomains).where(eq(userDomains.userId, user.id));
      if (input.domainIds.length) {
        await c.tx.insert(userDomains).values(
          input.domainIds.map((domainId) => ({
            userId: user.id,
            domainId,
            isPrimary: domainId === input.primaryDomainId,
          })),
        );
      }
      const [after] = await c.tx
        .update(users)
        .set(changed())
        .where(eq(users.id, user.id))
        .returning({ version: users.version });
      if (!after) throw new AppError('INVALID_STATE', '更新资料失败');
      await c.audit({
        action: 'org.updateMyProfile',
        objectType: 'user',
        objectId: user.id,
        actingAs,
        before: {
          domains: before.map(({ domainId, isPrimary }) => ({
            domainId,
            isPrimary,
          })),
          version: user.version,
        },
        after: {
          domains: input.domainIds.map((domainId) => ({
            domainId,
            isPrimary: domainId === input.primaryDomainId,
          })),
          version: after.version,
        },
      });
      return { userId: user.id, version: after.version };
    },
  );
}

export async function addUnavailability(
  db: Db,
  actor: Actor,
  input: {
    userId: string;
    startDate: string;
    endDate: string;
    kind: 'leave' | 'unavailable';
    note?: string;
  },
  key?: string,
) {
  return orgCommand(
    db,
    actor,
    'org.addUnavailability',
    input,
    key,
    selfOnly(input.userId),
    async (c, actingAs) => {
      await assertActiveUser(c.tx, input.userId);
      if (input.startDate > input.endDate)
        throw new AppError('VALIDATION', '结束日期不能早于开始日期');
      const [after] = await c.tx
        .insert(userUnavailability)
        .values(input)
        .returning();
      if (!after) throw new AppError('INVALID_STATE', '添加不可用时间失败');
      await c.audit({
        action: 'org.addUnavailability',
        objectType: 'user_unavailability',
        objectId: after.id,
        actingAs,
        before: {},
        after,
      });
      // 与幂等回执的 JSON 语义保持一致。
      return { id: after.id, version: after.version };
    },
  );
}

export async function removeUnavailability(
  db: Db,
  actor: Actor,
  input: { id: string; version: number },
  key?: string,
) {
  return runCommand(
    db,
    { name: 'org.removeUnavailability', actor, input, key },
    async (c) => {
      const [before] = await c.tx
        .select()
        .from(userUnavailability)
        .where(eq(userUnavailability.id, input.id))
        .for('update');
      if (!before) inaccessible();
      const actingAs = await authorize(c.tx, actor, selfOnly(before.userId));
      checkVersion(before, input.version);
      await c.tx
        .delete(userUnavailability)
        .where(eq(userUnavailability.id, before.id));
      await c.audit({
        action: 'org.removeUnavailability',
        objectType: 'user_unavailability',
        objectId: before.id,
        actingAs,
        before,
        after: {},
      });
      return { ok: true };
    },
  );
}

export async function getCalendar(
  q: Queryable,
  input: { startDate: string; endDate: string },
) {
  if (input.startDate > input.endDate)
    throw new AppError('VALIDATION', '结束日期不能早于开始日期');
  return {
    weekdays: await q
      .select()
      .from(workCalendar)
      .orderBy(asc(workCalendar.weekday)),
    exceptions: await q
      .select()
      .from(calendarExceptions)
      .where(
        and(
          gte(calendarExceptions.date, input.startDate),
          lte(calendarExceptions.date, input.endDate),
        ),
      )
      .orderBy(asc(calendarExceptions.date)),
  };
}

type CalendarInput = { id?: string } & (
  | { weekday: number; isWorkday: boolean; version: number | null }
  | {
      date: string;
      isWorkday: boolean | null;
      reason?: string;
      version: number | null;
    }
);

export async function setCalendar(
  db: Db,
  actor: Actor,
  input: CalendarInput,
  key?: string,
) {
  return orgCommand(
    db,
    actor,
    'org.setCalendar',
    input,
    key,
    adminOnly,
    async (c, actingAs) => {
      if ('weekday' in input) {
        const [before] = await c.tx
          .select()
          .from(workCalendar)
          .where(eq(workCalendar.weekday, input.weekday))
          .for('update');
        // 同一星期或日期删除重建后是新对象；只比版本号会误写新行。
        if (
          before
            ? before.id !== input.id || before.version !== input.version
            : input.version !== null || input.id !== undefined
        )
          stale();
        if (input.isWorkday) {
          const [after] = before
            ? await c.tx
                .update(workCalendar)
                .set(changed())
                .where(eq(workCalendar.id, before.id))
                .returning()
            : await c.tx
                .insert(workCalendar)
                .values({ weekday: input.weekday })
                .onConflictDoNothing()
                .returning();
          if (!after) stale();
          await c.audit({
            action: 'org.setCalendar',
            objectType: 'work_calendar',
            objectId: after.id,
            actingAs,
            before: before ?? {},
            after,
          });
          return { id: after.id, version: after.version };
        }
        if (!before) throw new AppError('VALIDATION', '该星期规则已经是休息日');
        await c.tx.delete(workCalendar).where(eq(workCalendar.id, before.id));
        await c.audit({
          action: 'org.setCalendar',
          objectType: 'work_calendar',
          objectId: before.id,
          actingAs,
          before,
          after: {},
        });
        return null;
      }
      const [before] = await c.tx
        .select()
        .from(calendarExceptions)
        .where(eq(calendarExceptions.date, input.date))
        .for('update');
      if (
        before
          ? before.id !== input.id || before.version !== input.version
          : input.version !== null || input.id !== undefined
      )
        stale();
      if (input.isWorkday === null) {
        if (!before) inaccessible();
        await c.tx
          .delete(calendarExceptions)
          .where(eq(calendarExceptions.id, before.id));
        await c.audit({
          action: 'org.setCalendar',
          objectType: 'calendar_exception',
          objectId: before.id,
          actingAs,
          before,
          after: {},
        });
        return null;
      }
      const values = {
        date: input.date,
        isWorkday: input.isWorkday,
        reason: input.reason,
      };
      const [after] = before
        ? await c.tx
            .update(calendarExceptions)
            .set({ ...values, ...changed() })
            .where(eq(calendarExceptions.id, before.id))
            .returning()
        : await c.tx
            .insert(calendarExceptions)
            .values(values)
            .onConflictDoNothing()
            .returning();
      if (!after) stale();
      await c.audit({
        action: 'org.setCalendar',
        objectType: 'calendar_exception',
        objectId: after.id,
        actingAs,
        before: before ?? {},
        after,
      });
      return { id: after.id, version: after.version };
    },
  );
}

export async function setSetting(
  db: Db,
  actor: Actor,
  input: { key: string; value: string; version: number },
  key?: string,
) {
  return orgCommand(
    db,
    actor,
    'org.setSetting',
    input,
    key,
    adminOnly,
    async (c, actingAs) => {
      const timeKeys = [
        'record_auto_link_time',
        'summary_time',
        'work_hours_start',
        'work_hours_end',
      ];
      const valid = timeKeys.includes(input.key)
        ? /^([01]\d|2[0-3]):[0-5]\d$/.test(input.value)
        : input.key === 'reminder_interval_hours' &&
          /^[1-9]\d*$/.test(input.value) &&
          Number.isSafeInteger(Number(input.value));
      if (!valid) throw new AppError('VALIDATION', '配置项或配置值不正确');
      const before = await lockSettingForUpdate(c.tx, input, 'org');
      const [after] = await c.tx
        .update(appSettings)
        .set({ value: input.value, ...changed() })
        .where(eq(appSettings.id, before.id))
        .returning();
      if (!after) throw new AppError('INVALID_STATE', '保存配置失败');
      await c.audit({
        action: 'org.setSetting',
        objectType: 'app_setting',
        objectId: before.id,
        actingAs,
        before,
        after,
      });
      return {
        id: after.id,
        key: after.key,
        value: after.value,
        version: after.version,
      };
    },
  );
}
