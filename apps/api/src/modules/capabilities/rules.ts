import { eq } from 'drizzle-orm';
import type { Rule } from '../../core/authz.js';
import { groups } from '../org/schema.js';
import { canSeeMemberProfile, directLeads } from '../org/service.js';
import { scopes } from '../scopes/schema.js';

export const canReadCapabilities = canSeeMemberProfile;

export function canReviewCapabilities(userId: string): Rule {
  return async (q, actor) =>
    (await directLeads(q, userId)).includes(actor.userId)
      ? actor.roles.includes('team_manager')
        ? 'team_manager'
        : 'group_leader'
      : null;
}

export function canReadGroupCapabilities(groupId: string): Rule {
  return async (q, actor) => {
    if (actor.roles.includes('team_manager')) return 'team_manager';
    const [group] = await q
      .select({ leaderId: groups.leaderId })
      .from(groups)
      .where(eq(groups.id, groupId));
    return group?.leaderId === actor.userId ? 'group_leader' : null;
  };
}

export const canSearchCapabilities: Rule = async (q, actor) => {
  if (actor.roles.includes('team_manager')) return 'team_manager';
  if (actor.roles.includes('business')) return 'business';
  const [group] = await q
    .select({ id: groups.id })
    .from(groups)
    .where(eq(groups.leaderId, actor.userId))
    .limit(1);
  if (group) return 'group_leader';
  const [scope] = await q
    .select({ id: scopes.id })
    .from(scopes)
    .where(eq(scopes.rootOwnerId, actor.userId))
    .limit(1);
  return scope ? 'root_owner' : null;
};
