import type { Rule } from '../../core/authz.js';

// 管理员的唯一放行入口仍是 core/authorize。
export const adminOnly: Rule = async () => null;

export function selfOnly(userId: string): Rule {
  return async (_q, actor) => (actor.userId === userId ? 'self' : null);
}
