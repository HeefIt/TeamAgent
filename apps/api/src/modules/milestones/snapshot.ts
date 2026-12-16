import { createHash } from 'node:crypto';
import { type SQL, sql } from 'drizzle-orm';
import type { Queryable, Tx } from '../../core/db.js';
import {
  type DeliverableState,
  deliveryStatus,
} from '../deliverables/rules.js';
import { effectiveBlockingSql } from '../risks/closure.js';

export type CloseSnapshot = {
  deliverables: {
    id: string;
    title: string;
    state: DeliverableState;
    revisionId: string | null;
    revisionLabel: string | null;
    recordId: string | null;
  }[];
  conditions: { conditionId: string; versionId: string; text: string }[];
  risks: {
    id: string;
    title: string;
    kind: string;
    level: string;
    status: string;
    blocksClosure: boolean | null;
  }[];
};
const subtree = (id: string | SQL) => sql`with recursive subtree(id) as (
  select id from work_items where id=${id}
  union select w.id from work_items w join subtree p on w.parent_id=p.id
)`;
const linkedRisks = sql`select risk_item_id from risk_item_links where work_item_id in (select id from subtree)`;

// 范围共享锁稳定树结构和事项关联。普通字段、修订和结论由对应工作项或事项行保护。
export async function lockSnapshotRows(tx: Tx, id: string) {
  await tx.execute(
    sql`${subtree(id)} select id from work_items where id in (select id from subtree) order by id for share`,
  );
  await tx.execute(
    sql`${subtree(id)} select id from risk_items where id in (${linkedRisks}) order by id for share`,
  );
}
export async function linkedRisk(q: Queryable, id: string, riskItemId: string) {
  const result = await q.execute(
    sql`${subtree(id)} select 1 where ${riskItemId}::uuid in (${linkedRisks})`,
  );
  return result.rows.length > 0;
}
export async function reopenOptions(q: Queryable, id: string) {
  const result = await q.execute<{ id: string; title: string }>(
    sql`${subtree(id)} select id,title from risk_items where id in (${linkedRisks}) order by title,id`,
  );
  return result.rows;
}
// 清单的实时投影也用于查询关闭待办。按 ID 排序使历史快照的哈希保持稳定。
export function closeSnapshotQuery(milestoneId: SQL) {
  return sql`${subtree(milestoneId)} select jsonb_build_object(
    'deliverables', (select coalesce(jsonb_agg(to_jsonb(d) order by d.id),'[]') from (
      select w.id,w.title,coalesce(s.state,'not_submitted') as state,s.revision_id as "revisionId",
        s.label as "revisionLabel",s.record_id as "recordId"
      from work_items w left join lateral (${deliveryStatus(sql`w.id`)}) s on true
      where w.id in (select id from subtree) and w.type='deliverable' and w.status<>'cancelled'
    ) d),
    'conditions', (select coalesce(jsonb_agg(jsonb_build_object('conditionId',c.id,
      'versionId',v.id,'text',v.text) order by c.id),'[]') from acceptance_conditions c
      join acceptance_condition_versions v on v.id=c.current_version_id
      where c.work_item_id=${milestoneId} and c.active),
    'risks', (select coalesce(jsonb_agg(jsonb_build_object('id',r.id,'title',r.title,'kind',r.kind,
      'level',r.level,'status',r.status,'blocksClosure',${effectiveBlockingSql}) order by r.id),'[]')
      from risk_items r where r.status<>'closed' and r.id in (${linkedRisks}))
  ) as snapshot`;
}

// 哈希随申请、决定持久化，也用于客户端提交时的版本核对。保持原有的键排序、数组顺序和编码，
// 否则升级前取得的清单哈希将失效。命令幂等哈希的格式可以独立演进。
function closeSnapshotHash(snapshot: CloseSnapshot) {
  const canonical = JSON.stringify(snapshot, (_key, value: unknown) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    }
    return value;
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export function sameCloseSnapshot(saved: SQL, current: SQL) {
  return sql`(${saved} = ${current})`;
}

export async function closeSnapshot(
  q: Queryable,
  milestoneId: string,
  saved?: CloseSnapshot,
) {
  const changed = saved
    ? sql`not ${sameCloseSnapshot(sql`${JSON.stringify(saved)}::jsonb`, sql`live.snapshot`)}`
    : sql`false`;
  const {
    rows: [row],
  } = await q.execute<{
    snapshot: CloseSnapshot;
    snapshotChanged: boolean;
  }>(sql`
    with live as materialized (${closeSnapshotQuery(sql`${milestoneId}::uuid`)})
    select live.snapshot, ${changed} as "snapshotChanged" from live`);
  if (!row) throw new Error('未生成里程碑关闭清单');
  return { ...row, hash: closeSnapshotHash(row.snapshot) };
}
