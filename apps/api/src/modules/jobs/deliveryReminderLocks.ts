import { sql } from 'drizzle-orm';
import type { Tx } from '../../core/db.js';
import {
  type DeliveryTodoRow,
  deliveryTodoKinds,
  deliveryTodoQuery,
} from '../center/deliveryTodos.js';

export async function lockedDeliveryTodos(tx: Tx, before: Date) {
  const read = (initial?: DeliveryTodoRow[]) =>
    tx.execute<DeliveryTodoRow>(
      sql`${sql.join(
        deliveryTodoKinds.map(
          (kind) =>
            sql`(${deliveryTodoQuery(kind, {
              before,
              ids: initial
                ?.filter((row) => row.kind === kind)
                .map((row) => row.id),
            })})`,
        ),
        sql` union all `,
      )} order by kind,id,"recipientId"`,
    );
  const { rows: initial } = await read();
  if (!initial.length) return [];
  const ids = (kind: DeliveryTodoRow['kind']) =>
    initial.filter((row) => row.kind === kind).map((row) => row.id);
  const targets = sql.param(
    initial
      .filter((row) => row.objectType === 'work_item')
      .map((row) => row.objectId),
  );
  const risks = sql.param(ids('blocking_judgement'));
  const milestones = sql.param(ids('close_confirmation'));
  const dependencies = sql.param([
    ...ids('dependency_review'),
    ...ids('condition_confirmation'),
  ]);

  // 和结构变更一样先锁相关范围，然后按 ID 锁工作项、事项及关系。整轮共用事务，
  // 故按对象类别一次加锁，避免处理下一位收件人时反过来补锁范围。
  const targetScopes = sql`select w.id as target_id,w.scope_id from work_items w where w.id=any(${targets}::uuid[])
    union all select l.risk_item_id,w.scope_id from risk_item_links l join work_items w on w.id=l.work_item_id
      where l.risk_item_id=any(${risks}::uuid[])`;
  const { rows: scopes } = await tx.execute<{
    id: string;
  }>(sql`select id from scopes
    where id in (select scope_id from (${targetScopes}) t) order by id for key share`);
  const subtree = sql`with recursive subtree(id) as (
    select id from work_items where id=any(${milestones}::uuid[])
    union select w.id from work_items w join subtree p on w.parent_id=p.id
  )`;
  await tx.execute(sql`${subtree}, ancestors(id) as (
    select work_item_id from risk_item_links where risk_item_id=any(${risks}::uuid[])
    union select unnest(${sql.param(ids('acceptance'))}::uuid[])
    union select w.parent_id from work_items w join ancestors a on a.id=w.id where w.parent_id is not null
  ) select id from work_items where id=any(${targets}::uuid[]) or id in (select id from subtree)
    or id in (select id from ancestors) or id in (select upstream_id from dependencies where id=any(${dependencies}::uuid[]))
    order by id for share`);
  await tx.execute(sql`${subtree} select id from risk_items where id=any(${risks}::uuid[])
    or id in (select risk_item_id from risk_item_links where work_item_id in (select id from subtree))
    order by id for share`);
  await tx.execute(sql`select id from milestone_close_requests where milestone_id=any(${milestones}::uuid[])
    and state='pending' order by id for share`);
  await tx.execute(
    sql`select id from dependencies where id=any(${dependencies}::uuid[]) order by id for share`,
  );

  // 锁范围期间若工作项被移走或事项增加了其他范围的关联，这一轮不能用旧范围保证它的归属。
  const { rows: moved } = await tx.execute<{
    target_id: string;
  }>(sql`select distinct target_id from (${targetScopes}) t
    where scope_id <> all(${sql.param(scopes.map((s) => s.id))}::uuid[])`);
  const unprotected = new Set(moved.map((r) => r.target_id));
  const key = (r: DeliveryTodoRow) => `${r.kind}:${r.id}:${r.recipientId}`;
  const recipients = new Set(initial.map(key));
  // READ COMMITTED 中的新语句可以看到等待行锁期间已提交的处理、换人和重新确认。
  const { rows: current } = await read(initial);
  return current.filter(
    (r) => !unprotected.has(r.objectId) && recipients.has(key(r)),
  );
}
