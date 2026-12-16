import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gte,
  isNull,
  lte,
} from 'drizzle-orm';
import { type ActingAs, type Actor, authorize } from '../../core/authz.js';
import { todayInShanghai } from '../../core/calendar.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { userRoles } from '../auth/schema.js';
import { users } from '../org/schema.js';
import { assertActiveUser } from '../org/service.js';
import { lockScopes } from '../scopes/locks.js';
import {
  assertScopeUnfinished,
  canManageScope,
  canReadScope,
} from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { delegations } from './schema.js';

type Delegation = typeof delegations.$inferSelect;
type Grant = Pick<
  Delegation,
  'scopeId' | 'delegateId' | 'validFrom' | 'validTo'
>;

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}

async function scopeFor(q: Queryable, scopeId: string) {
  const [scope] = await q
    .select({ rootOwnerId: scopes.rootOwnerId, status: scopes.status })
    .from(scopes)
    .where(eq(scopes.id, scopeId));
  return scope ?? inaccessible();
}

async function notifyDelegate(
  c: CommandContext,
  row: Delegation,
  kind: 'delegation_granted' | 'delegation_ended',
) {
  const roles = await c.tx
    .select({ role: userRoles.role })
    .from(users)
    .leftJoin(userRoles, eq(userRoles.userId, users.id))
    .where(and(eq(users.id, row.delegateId), eq(users.status, 'active')));
  if (!roles.length) return;
  const recipient = {
    userId: row.delegateId,
    roles: roles.flatMap((r) => (r.role ? [r.role] : [])),
  };
  try {
    await authorize(c.tx, recipient, canReadScope(row.scopeId));
  } catch (error) {
    if (error instanceof AppError && error.code === 'INACCESSIBLE') return;
    throw error;
  }
  await c.notify([
    {
      recipientId: row.delegateId,
      kind,
      objectType: 'scope',
      objectId: row.scopeId,
      title:
        kind === 'delegation_granted'
          ? '你已被指定为基线批准代理人'
          : '你的基线批准代理已结束',
      dedupeKey: `${kind}:${row.id}`,
    },
  ]);
}

export async function create(db: Db, actor: Actor, input: Grant, key?: string) {
  const rule = canManageScope(input.scopeId);
  await authorize(db, actor, rule);
  return runCommand(
    db,
    { name: 'delegation.create', actor, input, key },
    async (c) => {
      await lockScopes(c.tx, [input.scopeId]);
      const actingAs = await authorize(c.tx, actor, rule);
      const scope = await scopeFor(c.tx, input.scopeId);
      assertScopeUnfinished(scope.status);
      if (input.validFrom > input.validTo)
        throw new AppError('VALIDATION', '结束日期不能早于开始日期');
      if (scope.rootOwnerId === input.delegateId.toLowerCase())
        throw new AppError('VALIDATION', '不能指定根负责人本人为代理人');
      await assertActiveUser(c.tx, input.delegateId);
      const [overlap] = await c.tx
        .select({ id: delegations.id })
        .from(delegations)
        .where(
          and(
            eq(delegations.scopeId, input.scopeId),
            eq(delegations.delegateId, input.delegateId),
            isNull(delegations.endedAt),
            lte(delegations.validFrom, input.validTo),
            gte(delegations.validTo, input.validFrom),
          ),
        )
        .limit(1);
      if (overlap)
        throw new AppError('VALIDATION', '该代理人的有效期与已有代理重叠');
      const [row] = await c.tx
        .insert(delegations)
        .values({ ...input, delegatorId: scope.rootOwnerId })
        .returning();
      if (!row) throw new AppError('INVALID_STATE', '创建代理失败');
      await c.audit({
        action: 'delegation.create',
        objectType: 'delegation',
        objectId: row.id,
        actingAs,
        before: {},
        after: row,
      });
      await notifyDelegate(c, row, 'delegation_granted');
      return { id: row.id, version: row.version };
    },
  );
}

// 调用方已锁定范围和代理行，逐条保留独立的审计与通知。
async function endLocked(
  c: CommandContext,
  actingAs: ActingAs,
  before: Delegation,
  reason: string,
) {
  const now = new Date();
  const [after] = await c.tx
    .update(delegations)
    .set({
      endedAt: now,
      endReason: reason,
      updatedAt: now,
      version: before.version + 1,
    })
    .where(eq(delegations.id, before.id))
    .returning();
  if (!after) inaccessible();
  await c.audit({
    action: 'delegation.end',
    objectType: 'delegation',
    objectId: before.id,
    actingAs,
    before,
    after,
    reason,
  });
  return { id: after.id, version: after.version };
}

export async function endDelegations(
  c: CommandContext,
  actingAs: ActingAs,
  where: { scopeId: string } | { delegateId: string },
  reason: string,
): Promise<void> {
  const rows = await c.tx
    .select()
    .from(delegations)
    .where(
      and(
        'scopeId' in where
          ? eq(delegations.scopeId, where.scopeId)
          : eq(delegations.delegateId, where.delegateId),
        isNull(delegations.endedAt),
      ),
    )
    .orderBy(asc(delegations.id))
    .for('update');
  // 按撤权前的同一组代理判断可读性，避免结果依赖多段有效期的处理顺序。
  for (const row of rows) await notifyDelegate(c, row, 'delegation_ended');
  for (const row of rows) await endLocked(c, actingAs, row, reason);
}

export async function end(
  db: Db,
  actor: Actor,
  input: { id: string; expectedVersion: number },
  key?: string,
) {
  const [target] = await db
    .select({ scopeId: delegations.scopeId })
    .from(delegations)
    .where(eq(delegations.id, input.id));
  if (!target) inaccessible();
  const rule = canManageScope(target.scopeId);
  await authorize(db, actor, rule);
  return runCommand(
    db,
    { name: 'delegation.end', actor, input, key },
    async (c) => {
      await lockScopes(c.tx, [target.scopeId]);
      const actingAs = await authorize(c.tx, actor, rule);
      const [row] = await c.tx
        .select()
        .from(delegations)
        .where(eq(delegations.id, input.id))
        .for('update');
      if (!row) inaccessible();
      if (row.version !== input.expectedVersion)
        throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
      if (row.endedAt) throw new AppError('INVALID_STATE', '代理已结束');
      await notifyDelegate(c, row, 'delegation_ended');
      return endLocked(c, actingAs, row, '手动结束代理');
    },
  );
}

export async function list(q: Queryable, actor: Actor, scopeId: string) {
  await authorize(q, actor, canReadScope(scopeId));
  const scope = await scopeFor(q, scopeId);
  const today = todayInShanghai();
  const rows = await q
    .select({
      ...getTableColumns(delegations),
      delegateName: users.displayName,
      delegateStatus: users.status,
    })
    .from(delegations)
    .innerJoin(users, eq(delegations.delegateId, users.id))
    .where(eq(delegations.scopeId, scopeId))
    .orderBy(desc(delegations.validFrom), asc(delegations.id));
  return rows.map(({ delegateStatus, ...row }) => {
    let status: 'active' | 'upcoming' | 'expired' | 'ended' = 'active';
    if (
      row.endedAt ||
      scope.rootOwnerId !== row.delegatorId ||
      delegateStatus !== 'active'
    )
      status = 'ended';
    else if (row.validFrom > today) status = 'upcoming';
    else if (row.validTo < today) status = 'expired';
    return { ...row, status };
  });
}
