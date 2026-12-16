import { eq, sql } from 'drizzle-orm';
import { featureTokensUsedToday } from '../../core/agent/quota.js';
import { todayInShanghai } from '../../core/calendar.js';
import type { Queryable, Tx } from '../../core/db.js';
import { appSettings, notifications } from '../../core/schema.js';
import { userRoles } from '../auth/schema.js';
import { users } from '../org/schema.js';

export function qaTokensUsedToday(q: Queryable, now: Date): Promise<number> {
  return featureTokensUsedToday(q, 'qa', now);
}

const quotaKey = 'qa_daily_token_quota';
export async function qaQuotaSetting(q: Queryable) {
  const [quota] = await q
    .select({ id: appSettings.id, value: appSettings.value })
    .from(appSettings)
    .where(eq(appSettings.key, quotaKey));
  if (!quota) throw new Error('缺少问答额度设置');
  return quota;
}

// 与 finished_at 的更新在同一事务内。按额度归属日串行核算，后一个结算可见前一个提交的用量。
export async function notifyQaQuotaOnFinish(
  tx: Tx,
  startedAt: Date,
  tokens: number,
  quotaSkipped = false,
) {
  if (!tokens && !quotaSkipped) return;
  const day = todayInShanghai(startedAt);
  await tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`qa-quota:${day}`}))`,
  );
  const quota = await qaQuotaSetting(tx);
  if (!quotaSkipped) {
    const used = await qaTokensUsedToday(tx, startedAt);
    if (used < Number(quota.value) || used - tokens >= Number(quota.value))
      return;
  }
  const title = '今天的问答额度已用完';
  // 在写入通知的同一条语句中核对在职状态和管理员角色。
  await tx.execute(sql`insert into ${notifications} (recipient_id, kind, title, object_type, object_id, dedupe_key)
    select ${users.id}, ${title}, ${title}, 'app_setting', ${quota.id}::uuid, ${`qa_quota_exhausted:${day}`}
    from ${users} join ${userRoles} on ${users.id} = ${userRoles.userId}
    where ${users.status} = 'active' and ${userRoles.role} = 'admin' on conflict do nothing`);
}
