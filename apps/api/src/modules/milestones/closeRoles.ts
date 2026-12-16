import { type SQL, sql } from 'drizzle-orm';
import type { Queryable } from '../../core/db.js';
import type { CloseRole } from './schema.js';
import {
  type CloseSnapshot,
  closeSnapshotQuery,
  sameCloseSnapshot,
} from './snapshot.js';

// 每个角色恰好一行。实时清单变化会使旧决定失效，换人不改变同一角色的决定。
export function closeRoleStatusQuery(requestId: SQL, liveSnapshot?: SQL) {
  return sql`with request as (
    select * from milestone_close_requests where id=${requestId} and state='pending'
  ), live as (
    select request.*, ${liveSnapshot ?? sql`(${closeSnapshotQuery(sql`request.milestone_id`)})`} as current_snapshot
    from request
  ), latest as (
    select distinct on (d.role) d.* from live join milestone_close_decisions d
      on d.request_id=live.id and d.snapshot_version=live.snapshot_version and d.snapshot_hash=live.snapshot_hash
    where ${sameCloseSnapshot(sql`live.snapshot`, sql`live.current_snapshot`)}
    order by d.role,d.created_at desc,d.id desc
  ), requirement as (
    select current_snapshot @> '{"risks":[{"blocksClosure":true}]}'
      or exists (select 1 from latest where role='acceptance_owner' and condition_results @> '[{"result":"unmet"}]') as exception
    from live
  )
  select p.role, d.actor_id, requirement.exception,
    d.decision is distinct from 'confirm' or
      (requirement.exception and not coalesce(d.is_exception and d.reason<>'',false)) as pending
  from requirement cross join (values ('acceptance_owner'),('root_owner')) p(role)
  left join latest d on d.role=p.role`;
}

export async function closeRoleStatus(
  q: Queryable,
  requestId: string,
  snapshot: CloseSnapshot,
) {
  const { rows } = await q.execute<{
    role: CloseRole;
    actor_id: string | null;
    exception: boolean;
    pending: boolean;
  }>(
    closeRoleStatusQuery(
      sql`${requestId}`,
      sql`${JSON.stringify(snapshot)}::jsonb`,
    ),
  );
  return rows;
}
