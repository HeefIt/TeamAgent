import { and, asc, count, eq, notInArray } from 'drizzle-orm';
import type { Queryable } from '../../core/db.js';
import { scopes } from '../scopes/schema.js';
import { inaccessible } from './access.js';
import { currentExternalTriggers } from './impact.js';
import { checkPayload } from './payload.js';
import {
  changeDecisions,
  changeDownstream,
  changeRequestRevisions,
  changeRequests,
  changeTargets,
  externalConfirmations,
} from './schema.js';

export type EffectStatus = {
  targets: { scopeId: string; decision: 'approve' | 'reject' | null }[];
  downstream: {
    scopeId: string;
    decision: 'no_impact' | 'require_inclusion' | null;
  }[];
  external: {
    required: boolean;
    triggers: string[];
    confirmed: boolean;
    count: number;
  };
  contentProblems: string[];
  ready: boolean;
};
export async function currentChange(q: Queryable, requestId: string) {
  const [row] = await q
    .select({ request: changeRequests, revision: changeRequestRevisions })
    .from(changeRequests)
    .innerJoin(
      changeRequestRevisions,
      eq(changeRequestRevisions.id, changeRequests.currentRevisionId),
    )
    .where(eq(changeRequests.id, requestId));
  return row ?? inaccessible();
}
export async function effectStatus(
  q: Queryable,
  requestId: string,
): Promise<EffectStatus> {
  const { request, revision } = await currentChange(q, requestId);
  const decisions = await q
    .select({
      scopeId: changeDecisions.scopeId,
      kind: changeDecisions.kind,
      marksExternal: changeDecisions.marksExternal,
    })
    .from(changeDecisions)
    .where(eq(changeDecisions.revisionId, revision.id));
  const byScope = new Map(decisions.map((d) => [d.scopeId, d.kind]));
  const targets: EffectStatus['targets'] = (
    await q
      .select({ scopeId: changeTargets.scopeId })
      .from(changeTargets)
      .where(eq(changeTargets.revisionId, revision.id))
      .orderBy(asc(changeTargets.scopeId))
  ).map(({ scopeId }) => {
    const kind = byScope.get(scopeId);
    return {
      scopeId,
      decision: kind === 'approve' || kind === 'reject' ? kind : null,
    };
  });
  const downstream: EffectStatus['downstream'] = (
    await q
      .select({ scopeId: changeDownstream.scopeId })
      .from(changeDownstream)
      .innerJoin(scopes, eq(scopes.id, changeDownstream.scopeId))
      .where(
        and(
          eq(changeDownstream.revisionId, revision.id),
          eq(changeDownstream.requiresConfirmation, true),
          notInArray(scopes.status, ['closed', 'cancelled']),
        ),
      )
      .orderBy(asc(changeDownstream.scopeId))
  ).map(({ scopeId }) => {
    const kind = byScope.get(scopeId);
    return {
      scopeId,
      decision:
        kind === 'no_impact' || kind === 'require_inclusion' ? kind : null,
    };
  });
  const triggers = await currentExternalTriggers(
    q,
    revision,
    decisions.some((d) => d.marksExternal),
  );
  const [total] = await q
    .select({ value: count() })
    .from(externalConfirmations)
    .where(eq(externalConfirmations.revisionId, revision.id));
  const confirmationCount = total?.value ?? 0;
  const external = {
    required: triggers.length > 0,
    triggers,
    confirmed: confirmationCount > 0,
    count: confirmationCount,
  };
  const contentProblems =
    request.state === 'pending'
      ? await checkPayload(q, revision.payload, 'collect')
      : [];
  return {
    targets,
    downstream,
    external,
    contentProblems,
    ready:
      request.state === 'pending' &&
      targets.every((t) => t.decision === 'approve') &&
      downstream.every((d) => d.decision === 'no_impact') &&
      (!external.required || external.confirmed) &&
      contentProblems.length === 0,
  };
}
