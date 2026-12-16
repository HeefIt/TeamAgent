import { asc, inArray } from 'drizzle-orm';
import type { Tx } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { scopes } from './schema.js';

// 跨 scope 关系和树结构写入的统一锁序：
// 一次收集全部 scope ID，升序锁 scopes，再锁工作项/关系行。
// 调用方必须在锁后复查权限、归属和版本；不能持有业务行锁后再补锁 scope。
// 普通字段/状态修改仍只锁对象行，不增加项目级版本号。
export async function lockScopes(
  tx: Tx,
  ids: readonly string[],
  strength: 'update' | 'key share' = 'update',
) {
  const unique = [...new Set(ids)];
  if (!unique.length) return;
  const rows = await tx
    .select({ id: scopes.id })
    .from(scopes)
    .where(inArray(scopes.id, unique))
    .orderBy(asc(scopes.id))
    .for(strength);
  if (rows.length !== unique.length) {
    throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  }
}
