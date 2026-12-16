import { and, asc, count, eq, inArray } from 'drizzle-orm';
import type { Actor } from '../../core/authz.js';
import { todayInShanghai } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { groups, users } from '../org/schema.js';
import { isFinishedScope } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import type { AliasMap } from './tools/registry.js';

const unfinished = scopes.status.enumValues.filter(
  (status) => !isFinishedScope(status),
);

function escapeIdentityName(name: string): string {
  // 按 JSON 字符串内容编码，再转义身份格式的标点和 JSON 保留的换行符。
  return JSON.stringify(name)
    .slice(1, -1)
    .replace(
      /[（）、，：\u0085\u2028\u2029]/gu,
      (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`,
    );
}

export async function askerContext(
  tx: Queryable,
  actor: Actor,
  aliases: AliasMap,
  now: Date,
): Promise<string> {
  const [user] = await tx
    .select({ name: users.displayName })
    .from(users)
    .where(eq(users.id, actor.userId));
  if (!user) throw new Error('缺少提问人');
  const ledGroups = await tx
    .select({ name: groups.name })
    .from(groups)
    .where(eq(groups.leaderId, actor.userId))
    .orderBy(asc(groups.name));
  const [owned] = await tx
    .select({ n: count() })
    .from(scopes)
    .where(
      and(
        eq(scopes.rootOwnerId, actor.userId),
        inArray(scopes.status, unfinished),
      ),
    );

  const roles = [];
  if (actor.roles.includes('admin')) roles.push('管理员');
  if (actor.roles.includes('team_manager')) roles.push('团队管理者');
  if (actor.roles.includes('business')) roles.push('商务或市场');
  for (const group of ledGroups)
    roles.push(`组长（${escapeIdentityName(group.name)}）`);
  if (owned && owned.n > 0)
    roles.push(`根负责人（${owned.n} 个未结项的项目或版本）`);

  const today = todayInShanghai(now);
  const weekday = '日一二三四五六'[new Date(today).getUTCDay()];
  return `今天是 ${today}，星期${weekday}（上海时间）；团队工作周从周日开始\n提问人："${escapeIdentityName(user.name)}"（本次别名 ${aliases.toAlias(actor.userId)}），身份：${roles.join('、') || '成员'}`;
}
