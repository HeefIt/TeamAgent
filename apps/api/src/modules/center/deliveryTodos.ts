import { type SQL, sql } from 'drizzle-orm';
import { acceptanceOwnerQuery, latestRevision } from '../deliverables/rules.js';
import { closeRoleStatusQuery } from '../milestones/closeRoles.js';
import { effectiveBlockingSql, judgementOwners } from '../risks/closure.js';

export const deliveryTodoKinds = [
  'acceptance',
  'blocking_judgement',
  'close_confirmation',
  'dependency_review',
  'condition_confirmation',
] as const;
export type DeliveryTodoKind = (typeof deliveryTodoKinds)[number];
export type DeliveryTodoRow = {
  id: string;
  kind: DeliveryTodoKind;
  objectId: string;
  objectType: 'risk_item' | 'work_item';
  recipientId: string;
  title: string;
  dueDate: string | null;
};

// id 标识待办（同一下游可以有多条依赖），object_id 标识要打开的详情。
function candidates(kind: DeliveryTodoKind, readable?: SQL) {
  switch (kind) {
    case 'acceptance':
      return sql`select w.id, w.id as object_id, w.title, w.planned_due as due, owner.owner_id as recipient, rev.submitted_at as since
        from work_items w join scopes s on s.id=w.scope_id cross join lateral (${latestRevision(sql`w.id`)}) rev
        cross join lateral (${acceptanceOwnerQuery(sql`w.id`)}) owner
        where w.type='deliverable' and w.status<>'cancelled' and s.status not in ('closed','cancelled')
          and not exists (select 1 from acceptance_records a where a.revision_id=rev.id)`;
    case 'blocking_judgement':
      return sql`select r.id,r.id as object_id,r.title,r.due_date as due,j.owner_id as recipient,
          case when r.status <> 'deferred' then j.since end as since
        from risk_items r cross join lateral (${judgementOwners(sql`r.id`)}) j
        where r.status<>'closed' and (${effectiveBlockingSql}) is null and j.owners=1 and j.since is not null`;
    case 'close_confirmation':
      return sql`select distinct m.id,m.id as object_id,m.title,m.planned_due as due,
        case when p.role='root_owner' then s.root_owner_id else m.acceptance_owner_id end as recipient,c.created_at as since
        from milestone_close_requests c join work_items m on m.id=c.milestone_id join scopes s on s.id=m.scope_id
        cross join lateral (${closeRoleStatusQuery(sql`c.id`)}) p where c.state='pending' and p.pending
          and m.status<>'cancelled' and s.status not in ('closed','cancelled')`;
    case 'dependency_review':
    case 'condition_confirmation':
      return sql`select d.id,work_items.id as object_id,work_items.title,work_items.planned_due as due,
        ${kind === 'dependency_review' ? sql`work_items.owner_id` : sql`d.confirmer_id`} as recipient,d.updated_at as since
        from dependencies d join work_items on work_items.id=d.downstream_id
        join work_items u on u.id=d.upstream_id join scopes s on s.id=work_items.scope_id
        where work_items.status not in ('done','cancelled') and u.status<>'cancelled'
          and s.status not in ('closed','cancelled') and ${kind === 'dependency_review' ? sql`d.review_pending and d.state<>'cancelled'` : sql`d.kind='condition' and d.state='unmet' and ${readable ?? sql`true`}`}`;
  }
}

export function deliveryTodoQuery(
  kind: DeliveryTodoKind,
  options: {
    recipient?: string;
    cursor?: string;
    limit?: number;
    before?: Date;
    ids?: string[];
    readable?: SQL;
  },
) {
  return sql`select t.id,${kind}::text as kind,t.object_id as "objectId",t.title,t.due::text as "dueDate",
    t.recipient as "recipientId",${kind === 'blocking_judgement' ? 'risk_item' : 'work_item'}::text as "objectType"
    from (${candidates(kind, options.readable)}) t where true
    ${options.recipient ? sql`and t.recipient=${options.recipient}` : sql``}
    ${options.cursor ? sql`and t.id>${options.cursor}::uuid` : sql``}
    ${options.before ? sql`and t.since<=${options.before}` : sql``}
    ${options.ids ? sql`and t.id=any(${sql.param(options.ids)}::uuid[])` : sql``}
    order by t.id ${options.limit ? sql`limit ${options.limit}` : sql``}`;
}
