import { and, eq, inArray, sql } from 'drizzle-orm';
import {
  type ActingAs,
  type Actor,
  authorize,
  type Rule,
} from '../../core/authz.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { canApproveFor } from '../delegations/rules.js';
import { refFields } from '../dependencies/service.js';
import { users } from '../org/schema.js';
import { canReadBusiness, canReadScope } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { canReadItem } from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';
import {
  type Affected,
  approverMarkedExternal,
  currentExternalTriggers,
} from './impact.js';
import {
  changeDownstream,
  changeRequestRevisions,
  changeRequests,
  changeTargets,
  externalConfirmations,
} from './schema.js';
export type ScopeRef = {
  id: string;
  kind: 'project' | 'release';
  name: string | null;
  canOpen: boolean;
};
type Visibility = 'business' | 'general' | 'hidden';
export function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}
export async function permits(q: Queryable, actor: Actor, rule: Rule) {
  try {
    await authorize(q, actor, rule);
    return true;
  } catch (e) {
    if (e instanceof AppError && e.code === 'INACCESSIBLE') return false;
    throw e;
  }
}
export async function changeRequestAccess(
  q: Queryable,
  actor: Actor,
  requestId: string,
): Promise<{
  party: boolean;
  partyAs: ActingAs | null;
  targets: Map<string, Visibility>;
}> {
  const [request] = await q
    .select()
    .from(changeRequests)
    .where(eq(changeRequests.id, requestId));
  if (!request) inaccessible();
  const targetRows = await q
    .select({ scopeId: changeTargets.scopeId })
    .from(changeTargets)
    .where(eq(changeTargets.revisionId, request.currentRevisionId));
  const downstream = await q
    .select({ scopeId: changeDownstream.scopeId })
    .from(changeDownstream)
    .where(
      and(
        eq(changeDownstream.revisionId, request.currentRevisionId),
        eq(changeDownstream.requiresConfirmation, true),
      ),
    );
  let partyAs: ActingAs | null =
    actor.userId === request.applicantId ? 'self' : null;
  for (const { scopeId } of [...targetRows, ...downstream]) {
    if (partyAs) break;
    partyAs = await canApproveFor(scopeId)(q, actor);
  }
  if (!partyAs && actor.roles.includes('business')) {
    const [revision] = await q
      .select({
        id: changeRequestRevisions.id,
        externalTriggers: changeRequestRevisions.externalTriggers,
        approverMarked: approverMarkedExternal(changeRequestRevisions.id),
        recorded: sql<boolean>`exists(select 1 from ${externalConfirmations} e
        join ${changeRequestRevisions} v on v.id=e.revision_id
        where v.change_request_id=${requestId} and e.recorded_by=${actor.userId})`,
      })
      .from(changeRequestRevisions)
      .innerJoin(
        users,
        and(eq(users.id, actor.userId), eq(users.status, 'active')),
      )
      .where(eq(changeRequestRevisions.id, request.currentRevisionId));
    if (
      revision &&
      (revision.recorded ||
        (await currentExternalTriggers(q, revision, revision.approverMarked))
          .length > 0)
    )
      partyAs = 'business';
  }
  const party = partyAs !== null;
  let readable = false;
  const targets = new Map<string, Visibility>();
  for (const { scopeId } of targetRows) {
    const open = await permits(q, actor, canReadScope(scopeId));
    readable ||= open;
    if (!open && !party) {
      targets.set(scopeId, 'hidden');
      continue;
    }
    targets.set(
      scopeId,
      (await permits(q, actor, canReadBusiness(scopeId)))
        ? 'business'
        : 'general',
    );
  }
  if (!party && !readable) inaccessible();
  return { party, partyAs, targets };
}

// 已生效申请的当前修订就是生效修订；读取历史时仍按读者此刻的权限裁剪原因。
export async function readChangeReason(
  q: Queryable,
  actor: Actor,
  requestId: string,
) {
  try {
    await changeRequestAccess(q, actor, requestId);
  } catch (error) {
    if (error instanceof AppError && error.code === 'INACCESSIBLE')
      return { canOpen: false, reason: null };
    throw error;
  }
  const [revision] = await q
    .select({ reason: changeRequestRevisions.reason })
    .from(changeRequests)
    .innerJoin(
      changeRequestRevisions,
      eq(changeRequestRevisions.id, changeRequests.currentRevisionId),
    )
    .where(eq(changeRequests.id, requestId));
  if (!revision) inaccessible();
  return { canOpen: true, reason: revision.reason };
}

export async function scopeRef(
  q: Queryable,
  actor: Actor,
  id: string,
  reveal: boolean,
): Promise<ScopeRef> {
  const [scope] = await q
    .select({ id: scopes.id, kind: scopes.kind, name: scopes.name })
    .from(scopes)
    .where(eq(scopes.id, id));
  if (!scope) inaccessible();
  const canOpen = await permits(q, actor, canReadScope(id));
  return { ...scope, canOpen, name: canOpen || reveal ? scope.name : null };
}
export async function presentAffected(
  q: Queryable,
  actor: Actor,
  affected: Affected,
  hidden = new Set<string>(),
) {
  const ids = affected.flatMap((row) => row.items.map((i) => i.workItemId));
  const refs = ids.length
    ? await q
        .select({ ...refFields, scopeId: workItems.scopeId })
        .from(workItems)
        .innerJoin(users, eq(users.id, workItems.ownerId))
        .where(inArray(workItems.id, ids))
    : [];
  const byId = new Map(refs.map((r) => [r.id, r]));
  return Promise.all(
    affected.map(async (row) => {
      const items = [];
      for (const { workItemId, via } of row.items) {
        const ref = byId.get(workItemId);
        if (!ref || hidden.has(ref.scopeId)) continue;
        const { scopeId: _, ...item } = ref;
        items.push({
          ...item,
          via,
          canOpen: await permits(q, actor, canReadItem(item.id)),
        });
      }
      return {
        scope: await scopeRef(q, actor, row.scopeId, false),
        requiresConfirmation: row.requiresConfirmation,
        items,
      };
    }),
  );
}
