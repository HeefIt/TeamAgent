import { and, eq, or, type SQL, sql } from 'drizzle-orm';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import { todayInShanghai } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import {
  effectiveDelegationWhere,
  isEffectiveDelegate,
} from '../delegations/rules.js';
import { workItemCollaborators, workItems } from '../workitems/schema.js';
import { scopeMembers, scopes } from './schema.js';

export function isFinishedScope(status: typeof scopes.$inferSelect.status) {
  return status === 'closed' || status === 'cancelled';
}

export function assertScopeUnfinished(
  status: typeof scopes.$inferSelect.status,
) {
  if (isFinishedScope(status))
    throw new AppError(
      'INVALID_STATE',
      status === 'closed' ? '所属项目或版本已结项' : '所属项目或版本已取消',
    );
}

export const canCreateScope: Rule = async (_q, actor) =>
  actor.roles.includes('team_manager') ? 'team_manager' : null;

export function canManageScope(scopeId: string): Rule {
  return async (q, actor) => {
    const [scope] = await q
      .select({ rootOwnerId: scopes.rootOwnerId })
      .from(scopes)
      .where(eq(scopes.id, scopeId));
    return scope?.rootOwnerId === actor.userId ? 'root_owner' : null;
  };
}

export function canReadBusiness(scopeId: string): Rule {
  return async (q, actor) => {
    const [scope] = await q
      .select({ rootOwnerId: scopes.rootOwnerId })
      .from(scopes)
      .where(eq(scopes.id, scopeId));
    if (!scope) return null;
    if (scope.rootOwnerId === actor.userId) return 'root_owner';
    if (actor.roles.includes('team_manager')) return 'team_manager';
    if (actor.roles.includes('business')) return 'business';
    return (await isEffectiveDelegate(q, scopeId, actor.userId))
      ? 'delegate'
      : null;
  };
}

export function canReadScope(scopeId: string): Rule {
  return async (q, actor) => {
    const [scope] = await q.select().from(scopes).where(eq(scopes.id, scopeId));
    if (!scope) return null;
    if (scope.rootOwnerId === actor.userId) return 'root_owner';
    if (actor.roles.includes('team_manager')) return 'team_manager';
    if (
      actor.roles.includes('business') &&
      scope.kind === 'project' &&
      scope.isExternal
    )
      return 'business';
    if (await isEffectiveDelegate(q, scopeId, actor.userId)) return 'delegate';
    const [membership] = await q
      .select({ id: scopeMembers.id })
      .from(scopeMembers)
      .where(
        and(
          eq(scopeMembers.scopeId, scopeId),
          eq(scopeMembers.userId, actor.userId),
        ),
      );
    if (membership) return 'member';
    const [participation] = await q
      .select({ id: workItems.id })
      .from(workItems)
      .where(
        and(eq(workItems.scopeId, scopeId), itemParticipantWhere(actor.userId)),
      )
      .limit(1);
    return participation ? 'member' : null;
  };
}

export function itemParticipantWhere(userId: string) {
  return or(
    eq(workItems.ownerId, userId),
    eq(workItems.acceptanceOwnerId, userId),
    sql`exists (select 1 from ${workItemCollaborators}
      where ${workItemCollaborators.workItemId} = ${workItems.id}
      and ${workItemCollaborators.userId} = ${userId})`,
  );
}

export async function visibleScopesWhere(
  q: Queryable,
  actor: Actor,
  today: string | SQL = todayInShanghai(),
) {
  // 全局身份仍经 authorize 派生，管理员放行只在该入口实现。
  const actingAs = await authorize(q, actor, async (_q, reader) =>
    reader.roles.includes('team_manager')
      ? 'team_manager'
      : reader.roles.includes('business')
        ? 'business'
        : 'member',
  );
  if (actingAs === 'admin' || actingAs === 'team_manager') return sql`true`;
  return or(
    eq(scopes.rootOwnerId, actor.userId),
    effectiveDelegationWhere(sql`${scopes.id}`, sql`${actor.userId}`, today),
    sql`exists (select 1 from ${scopeMembers} where ${scopeMembers.scopeId} = ${scopes.id} and ${scopeMembers.userId} = ${actor.userId})`,
    sql`exists (select 1 from ${workItems} where ${workItems.scopeId} = ${scopes.id} and ${itemParticipantWhere(actor.userId)})`,
    actingAs === 'business'
      ? and(eq(scopes.kind, 'project'), eq(scopes.isExternal, true))
      : undefined,
  );
}
