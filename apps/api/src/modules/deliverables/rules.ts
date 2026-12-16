import { type SQL, sql } from 'drizzle-orm';
import type { Rule } from '../../core/authz.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';

export type DeliverableState =
  | 'not_submitted'
  | 'submitted'
  | 'in_review'
  | 'passed'
  | 'failed'
  | 'need_more';

// 单条详情、里程碑清单和总览使用同一套最新修订、最新更正排序。
export function latestRevision(itemId: SQL, before?: Date) {
  return sql`select id,label,submitted_at from revisions where deliverable_id=${itemId}
    ${before ? sql`and submitted_at < ${before}` : sql``}
    order by submitted_at desc,id desc limit 1`;
}

export function pendingRecheckQuery(deliverableId: SQL): SQL {
  return sql`select rc.* from acceptance_recheck_items rc
    join work_items wi on wi.id=rc.deliverable_id
    join scopes sc on sc.id=wi.scope_id
    where rc.deliverable_id=${deliverableId} and rc.state='pending'
      and wi.status<>'cancelled' and sc.status not in ('closed','cancelled')
      and rc.revision_id=(select latest.id from (${latestRevision(sql`rc.deliverable_id`)}) latest)
    order by rc.created_at,rc.id`;
}

export function deliveryStatus(itemId: SQL) {
  return sql`select r.id as revision_id,r.label,a.id as record_id,
    case a.conclusion when 'pass' then 'passed' when 'fail' then 'failed' when 'need_more' then 'need_more'
      else case when v.id is null then 'submitted' else 'in_review' end end as state
    from (${latestRevision(itemId)}) r
    left join revision_reviews v on v.revision_id=r.id
    left join lateral (select id, conclusion from acceptance_records where revision_id=r.id order by created_at desc,id desc limit 1) a on true`;
}

export async function deliverableState(
  q: Queryable,
  deliverableId: string,
): Promise<{
  state: DeliverableState;
  latestRevisionId: string | null;
  latestRecordId: string | null;
}> {
  const {
    rows: [row],
  } = await q.execute<{
    revision_id: string;
    record_id: string | null;
    state: DeliverableState;
  }>(deliveryStatus(sql`${deliverableId}`));
  if (!row)
    return {
      state: 'not_submitted',
      latestRevisionId: null,
      latestRecordId: null,
    };
  return {
    state: row.state,
    latestRevisionId: row.revision_id,
    latestRecordId: row.record_id,
  };
}

export function acceptanceOwnerQuery(deliverableId: SQL) {
  return sql`
    with recursive chain as (
      select id, parent_id, type, acceptance_owner_id, scope_id, 0 as depth
      from work_items where id=${deliverableId} and type='deliverable'
      union all
      select p.id, p.parent_id, p.type, p.acceptance_owner_id, p.scope_id, c.depth+1
      from work_items p join chain c on c.parent_id=p.id
    )
    select coalesce((select acceptance_owner_id from chain where type='milestone' order by depth limit 1),
      s.root_owner_id) as owner_id from chain c join scopes s on s.id=c.scope_id where c.depth=0`;
}

export async function acceptanceOwnerOf(
  q: Queryable,
  deliverableId: string,
): Promise<string> {
  const {
    rows: [row],
  } = await q.execute<{ owner_id: string }>(
    acceptanceOwnerQuery(sql`${deliverableId}`),
  );
  if (!row) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  return row.owner_id;
}

export function canAcceptDeliverable(deliverableId: string): Rule {
  return async (q, actor) =>
    (await acceptanceOwnerOf(q, deliverableId)) === actor.userId
      ? 'acceptance_owner'
      : null;
}
