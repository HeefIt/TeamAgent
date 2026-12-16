import { type SQL, type SQLWrapper, sql } from 'drizzle-orm';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import type { Queryable } from '../../core/db.js';
import { directLeads } from '../org/service.js';
import { workRecords } from './schema.js';

export function canSeeWholeDay(ownerId: string): Rule {
  return async (q, actor) => {
    if (actor.userId === ownerId) return 'self';
    if (actor.roles.includes('team_manager')) return 'team_manager';
    return (await directLeads(q, ownerId)).includes(actor.userId)
      ? 'group_leader'
      : null;
  };
}

// 列表投影、过滤、权限判断共用当前归属，不复制 scope 到记录中。
export const recordScopeId = sql<string | null>`coalesce(
  (select w.scope_id from work_items w where w.id = ${workRecords.workItemId}),
  ${workRecords.scopeId})`;

export async function visibleRecordsWhere(
  q: Queryable,
  actor: Actor,
): Promise<SQL> {
  return sql`(
    ${await visibleOwnerWhere(q, actor, workRecords.ownerId, workRecords.workItemId)}
    or exists (
      select 1 from scopes s
      where s.id = ${workRecords.scopeId} and s.root_owner_id = ${actor.userId}
    )
  )`;
}

export async function visibleOwnerWhere(
  q: Queryable,
  actor: Actor,
  ownerColumn: SQLWrapper,
  workItemColumn: SQLWrapper,
): Promise<SQL> {
  const actingAs = await authorize(q, actor, async (_q, a) =>
    a.roles.includes('team_manager') ? 'team_manager' : 'member',
  );
  if (actingAs === 'admin' || actingAs === 'team_manager') return sql`true`;
  return sql`(
    ${ownerColumn} = ${actor.userId}
    or exists (
      select 1 from users u join groups g on g.id = u.group_id
      join users leader on leader.id = g.leader_id and leader.status = 'active'
      where u.id = ${ownerColumn} and leader.id = ${actor.userId}
    )
    or exists (
      select 1 from scopes s
      join work_items w on w.scope_id = s.id
      where w.id = ${workItemColumn} and s.root_owner_id = ${actor.userId}
    )
    or exists (
      select 1 from project_item_refs ref
      join project_release_links rel on rel.project_id = ref.project_id
      join work_items w on w.id = ${workItemColumn} and w.scope_id = rel.release_id
      join scopes s on s.id = ref.project_id
      where ref.work_item_id = ${workItemColumn} and s.root_owner_id = ${actor.userId}
    )
  )`;
}
