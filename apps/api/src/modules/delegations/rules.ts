import { and, eq, or, type SQL, sql } from 'drizzle-orm';
import type { Rule } from '../../core/authz.js';
import { todayInShanghai } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { users } from '../org/schema.js';
import { scopes } from '../scopes/schema.js';

export function effectiveDelegationWhere(
  scopeId: SQL,
  userId: SQL,
  today: string | SQL,
): SQL {
  // 内表使用独立别名，调用者可以传外层 scopes、users 或其他行的列。
  return sql`exists (
    select 1 from delegations d
    join scopes delegated_scope on delegated_scope.id = d.scope_id and delegated_scope.root_owner_id = d.delegator_id
    join users delegate_user on delegate_user.id = d.delegate_id and delegate_user.status = 'active'
    where d.scope_id = ${scopeId} and d.delegate_id = ${userId}
      and d.ended_at is null and ${today} between d.valid_from and d.valid_to
  )`;
}

export async function isEffectiveDelegate(
  q: Queryable,
  scopeId: string,
  userId: string,
): Promise<boolean> {
  const predicate = effectiveDelegationWhere(
    sql`${scopeId}`,
    sql`${userId}`,
    todayInShanghai(),
  );
  const result = await q.execute<{ effective: boolean }>(
    sql`select ${predicate} as effective`,
  );
  return result.rows[0]?.effective === true;
}

function approvers(q: Queryable, scopeId: string, userId?: string) {
  return q
    .select({ id: users.id, rootOwnerId: scopes.rootOwnerId })
    .from(scopes)
    .innerJoin(
      users,
      or(
        eq(users.id, scopes.rootOwnerId),
        effectiveDelegationWhere(
          sql`${scopes.id}`,
          sql`${users.id}`,
          todayInShanghai(),
        ),
      ),
    )
    .where(
      and(
        eq(scopes.id, scopeId),
        eq(users.status, 'active'),
        userId ? eq(users.id, userId) : undefined,
      ),
    );
}

export async function approverIds(
  q: Queryable,
  scopeId: string,
): Promise<string[]> {
  return (await approvers(q, scopeId)).map((row) => row.id);
}

export function canApproveFor(scopeId: string): Rule {
  return async (q, actor) => {
    const [row] = await approvers(q, scopeId, actor.userId);
    if (!row) return null;
    return row.id === row.rootOwnerId ? 'root_owner' : 'delegate';
  };
}
