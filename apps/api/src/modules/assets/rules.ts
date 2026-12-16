import { and, asc, eq } from 'drizzle-orm';
import type { Rule } from '../../core/authz.js';
import type { Queryable } from '../../core/db.js';
import { userRoles } from '../auth/schema.js';
import { users } from '../org/schema.js';
import { scopes } from '../scopes/schema.js';

export async function assetReviewers(
  q: Queryable,
  sourceScopeId: string | null,
): Promise<string[]> {
  if (sourceScopeId) {
    const [root] = await q
      .select({ id: users.id })
      .from(scopes)
      .innerJoin(users, eq(users.id, scopes.rootOwnerId))
      .where(and(eq(scopes.id, sourceScopeId), eq(users.status, 'active')));
    if (root) return [root.id];
  }
  const managers = await q
    .select({ id: users.id })
    .from(userRoles)
    .innerJoin(users, eq(users.id, userRoles.userId))
    .where(and(eq(userRoles.role, 'team_manager'), eq(users.status, 'active')))
    .orderBy(asc(users.id));
  return managers.map((m) => m.id);
}

export const activeMember: Rule = async (q, actor) => {
  const [member] = await q
    .select({ id: users.id })
    .from(users)
    .where(and(eq(users.id, actor.userId), eq(users.status, 'active')));
  return member ? 'member' : null;
};
export function canReviewAsset(sourceScopeId: string | null): Rule {
  return async (q, actor) => {
    if (!(await assetReviewers(q, sourceScopeId)).includes(actor.userId))
      return null;
    if (sourceScopeId) {
      const [source] = await q
        .select({ rootOwnerId: scopes.rootOwnerId })
        .from(scopes)
        .where(eq(scopes.id, sourceScopeId));
      if (source?.rootOwnerId === actor.userId) return 'root_owner';
    }
    return 'team_manager';
  };
}
