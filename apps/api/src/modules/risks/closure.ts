import { type SQL, sql } from 'drizzle-orm';
import type { riskItems } from './schema.js';

export function linkedMilestones(riskId: SQL) {
  return sql`with recursive ancestors(id,since) as (
    select work_item_id,created_at from risk_item_links where risk_item_id=${riskId} and work_item_id is not null
    union select w.parent_id,a.since from ancestors a join work_items w on w.id=a.id where w.parent_id is not null
  ) select w.id,w.scope_id,w.acceptance_owner_id,w.closure_state,min(a.since) as since
    from ancestors a join work_items w on w.id=a.id where w.type='milestone' group by w.id`;
}

// 判定权限仍考虑所有关联里程碑。待办起算时间只取尚需处理的里程碑关联。
export function judgementOwners(riskId: SQL) {
  return sql`select count(distinct m.acceptance_owner_id) as owners,
    min(m.acceptance_owner_id::text)::uuid as owner_id,
    min(m.since) filter (where m.closure_state='pending' and s.status not in ('closed','cancelled')) as since
    from (${linkedMilestones(riskId)}) m join scopes s on s.id=m.scope_id`;
}

// PostgreSQL 的空白字符集依赖排序规则；历史清单用 JavaScript trim()，这里沿用同一字符集。
const trimChars =
  '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';
export const effectiveBlockingSql = sql`case when r.blocks_closure=false and
  (btrim(coalesce(r.closure_basis,''),${trimChars})='' or r.handler_id is null
   or btrim(r.response,${trimChars})='' or (r.due_date is null and btrim(coalesce(r.due_reason,''),${trimChars})=''))
  then null else r.blocks_closure end`;

type HandlingPlan = Pick<
  typeof riskItems.$inferSelect,
  'handlerId' | 'response' | 'dueDate' | 'dueReason'
>;

export function hasHandlingPlan(row: HandlingPlan) {
  return Boolean(
    row.handlerId &&
      row.response.trim() &&
      (row.dueDate || row.dueReason?.trim()),
  );
}

export function effectiveBlocking(
  row: HandlingPlan &
    Pick<typeof riskItems.$inferSelect, 'blocksClosure' | 'closureBasis'>,
) {
  if (
    row.blocksClosure === false &&
    (!row.closureBasis?.trim() || !hasHandlingPlan(row))
  )
    return null;
  return row.blocksClosure;
}
