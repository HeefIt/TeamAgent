import type { Role } from '@teamhub/shared';
import type { Queryable } from './db.js';
import { AppError } from './errors.js';

export type Actor = { userId: string; roles: Role[] };
export type ActingAs =
  | 'admin'
  | 'self'
  | 'root_owner'
  | 'delegate'
  | 'owner'
  | 'ancestor_owner'
  | 'acceptance_owner'
  | 'confirmer'
  | 'group_leader'
  | 'team_manager'
  | 'business'
  | 'member';
export type Rule = (q: Queryable, actor: Actor) => Promise<ActingAs | null>;

export async function authorize(
  q: Queryable,
  actor: Actor,
  rule: Rule,
): Promise<ActingAs> {
  if (actor.roles.includes('admin')) return 'admin';
  const actingAs = await rule(q, actor);
  if (actingAs === null) {
    throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  }
  return actingAs;
}
