import { type SQL, sql } from 'drizzle-orm';
import { todayInShanghai } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import {
  approverMarkedExternal,
  liveExternalItemWhere,
} from '../changes/impact.js';
import { effectiveDelegationWhere } from '../delegations/rules.js';
import {
  acceptanceOwnerQuery,
  pendingRecheckQuery,
} from '../deliverables/rules.js';
import type { DeliveryTodoRow } from './deliveryTodos.js';

export const changeTodoKinds = [
  'change_approval',
  'downstream_confirmation',
  'external_confirmation',
  'recheck_decision',
] as const;
export type ChangeTodoKind = (typeof changeTodoKinds)[number];
type ChangeTodoRow = Omit<DeliveryTodoRow, 'kind' | 'objectType'> & {
  kind: ChangeTodoKind;
  objectType: 'change_request' | 'work_item';
};
type Options = {
  recipient?: string;
  cursor?: string;
  limit?: number;
  before?: Date;
  ids?: string[];
};

function candidates(kind: ChangeTodoKind, externalEligibility?: SQL) {
  if (kind === 'recheck_decision')
    return sql`select rc.id,w.id as object_id,w.title,w.planned_due as due,u.id as recipient,rc.created_at as since
      from work_items w cross join lateral (${pendingRecheckQuery(sql`w.id`)}) rc
      cross join lateral (${acceptanceOwnerQuery(sql`w.id`)}) owner
      join users u on u.id=owner.owner_id and u.status='active' where w.type='deliverable'`;

  // 按修订、收件人去重。同一人负责两方时，任一方仍待处理即可收到一个入口。
  const side =
    kind === 'change_approval' ? sql`change_targets` : sql`change_downstream`;
  const recipients =
    kind === 'external_confirmation'
      ? sql`join user_roles b on b.role='business' join users u on u.id=b.user_id
        where not exists(select 1 from external_confirmations e where e.revision_id=v.id)
          ${externalEligibility ? sql`and ${externalEligibility}` : sql``}`
      : sql`join ${side} side on side.revision_id=v.id
          ${kind === 'downstream_confirmation' ? sql`and side.requires_confirmation` : sql``}
        join scopes s on s.id=side.scope_id
          ${kind === 'downstream_confirmation' ? sql`and s.status not in ('closed','cancelled')` : sql``}
        join users u on u.id=s.root_owner_id or ${effectiveDelegationWhere(sql`s.id`, sql`u.id`, todayInShanghai())}
        where not exists(select 1 from change_decisions d where d.revision_id=v.id and d.scope_id=side.scope_id)`;
  return sql`select distinct v.id,r.id as object_id,r.title,null::date as due,u.id as recipient,v.created_at as since
    from change_requests r join change_request_revisions v on v.id=r.current_revision_id
    ${recipients} and r.state='pending' and u.status='active'
      and not exists(select 1 from change_targets t join scopes s on s.id=t.scope_id
        where t.revision_id=v.id and s.status in ('closed','cancelled'))
      and not exists(select 1 from change_decisions d join scopes s on s.id=d.scope_id
        where d.revision_id=v.id and d.kind='require_inclusion' and s.status not in ('closed','cancelled'))`;
}

export function changeTodoQuery(
  kind: ChangeTodoKind,
  options: Options,
  externalEligibility?: SQL,
): SQL {
  return sql`select t.id,${kind}::text as kind,t.object_id as "objectId",t.title,t.due::text as "dueDate",
    t.recipient as "recipientId",${kind === 'recheck_decision' ? 'work_item' : 'change_request'}::text as "objectType"
    from (${candidates(kind, externalEligibility)}) t where true
    ${options.recipient ? sql`and t.recipient=${options.recipient}` : sql``}
    ${options.cursor ? sql`and t.id>${options.cursor}::uuid` : sql``}
    ${options.before ? sql`and t.since<=${options.before}` : sql``}
    ${options.ids ? sql`and t.id=any(${sql.param(options.ids)}::uuid[])` : sql``}
    order by t.id,t.recipient ${options.limit ? sql`limit ${options.limit}` : sql``}`;
}

function changeCandidate(row: ChangeTodoRow, externalEligibility?: SQL) {
  const match = changeTodoQuery(
    row.kind,
    { recipient: row.recipientId, ids: [row.id] },
    externalEligibility,
  );
  return { todo: row, stillPending: sql`exists (${match})` };
}

export async function readChangeTodos(
  q: Queryable,
  kind: ChangeTodoKind,
  options: Options,
) {
  if (kind !== 'external_confirmation')
    return (
      await q.execute<ChangeTodoRow>(changeTodoQuery(kind, options))
    ).rows.map((row) => changeCandidate(row));
  const visible: ReturnType<typeof changeCandidate>[] = [];
  let cursor = options.cursor;
  do {
    const { rows } = await q.execute<ChangeTodoRow>(
      changeTodoQuery(kind, { ...options, cursor }),
    );
    let lastRevision: string | undefined;
    let required: SQL = sql`false`;
    for (const row of rows) {
      if (row.id !== lastRevision) {
        const marked = await liveExternalItemWhere(q, row.id);
        required = sql`(cardinality(v.external_triggers)>0
          or ${approverMarkedExternal(sql`v.id`)}
          or ${marked})`;
        lastRevision = row.id;
      }
      const candidate = changeCandidate(row, required);
      const eligible = await q.execute(
        sql`select 1 where ${candidate.stillPending}`,
      );
      if (!eligible.rowCount) continue;
      visible.push(candidate);
      if (visible.length === options.limit) return visible;
    }
    if (!options.limit || rows.length < options.limit) break;
    cursor = rows.at(-1)?.id;
  } while (cursor);
  return visible;
}
