import { and, asc, eq, inArray, isNull } from 'drizzle-orm';
import { type Actor, authorize } from '../../core/authz.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { inaccessible, permits, readChangeReason } from '../changes/access.js';
import { changeDecisions, changeRequests } from '../changes/schema.js';
import { deliverableState } from '../deliverables/rules.js';
import { refFields } from '../dependencies/service.js';
import { closures } from '../milestones/schema.js';
import { users } from '../org/schema.js';
import { canReadScope } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { canReadItem } from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';
import type { BaselineContent } from './content.js';
import { baselineVersions } from './schema.js';

// 只投影比较所需的字段，根级交付物和里程碑下的交付物按同一工作项 ID 对齐。
function plan(content: BaselineContent) {
  const milestones = new Map(
    content.milestones.map(
      ({ workItemId, title, targetDate }) =>
        [workItemId, { title, targetDate }] as const,
    ),
  );
  const deliverables = new Map(
    [
      ...content.deliverables,
      ...content.milestones.flatMap((m) => m.deliverables),
    ].map(({ workItemId, title }) => [workItemId, { title }] as const),
  );
  return { milestones, deliverables };
}

export async function compare(q: Queryable, actor: Actor, scopeId: string) {
  await authorize(q, actor, canReadScope(scopeId));
  const [scope] = await q
    .select({ currentId: scopes.currentBaselineVersionId })
    .from(scopes)
    .where(eq(scopes.id, scopeId));
  if (!scope) inaccessible();
  if (!scope.currentId) return null;

  const rows = await q
    .select({
      id: baselineVersions.id,
      versionNo: baselineVersions.versionNo,
      kind: baselineVersions.kind,
      effectiveAt: baselineVersions.effectiveAt,
      reason: baselineVersions.reason,
      content: baselineVersions.content,
      request: { id: changeRequests.id, title: changeRequests.title },
      decision: {
        actingAs: changeDecisions.actingAs,
        isSelfApproval: changeDecisions.isSelfApproval,
        decidedAt: changeDecisions.createdAt,
      },
      actorName: users.displayName,
    })
    .from(baselineVersions)
    .leftJoin(
      changeRequests,
      and(
        eq(baselineVersions.kind, 'change'),
        eq(changeRequests.id, baselineVersions.changeRequestId),
      ),
    )
    .leftJoin(
      changeDecisions,
      and(
        eq(changeDecisions.revisionId, changeRequests.currentRevisionId),
        eq(changeDecisions.scopeId, scopeId),
        eq(changeDecisions.kind, 'approve'),
      ),
    )
    .leftJoin(users, eq(users.id, changeDecisions.actorId))
    .where(eq(baselineVersions.scopeId, scopeId))
    .orderBy(asc(baselineVersions.versionNo));
  const plans = rows.map((row) => ({ ...row, ...plan(row.content) }));
  const first = plans.find((p) => p.versionNo === 1);
  const current = plans.find((p) => p.id === scope.currentId);
  if (!first || !current)
    throw new AppError('INVALID_STATE', '找不到原定或当前批准的基线');
  const text = (key: 'goal' | 'scopeText' | 'acceptanceRequirements') => ({
    first: first.content[key],
    current: current.content[key],
  });
  const versions = [];
  for (const row of rows) {
    let changeRequest = null;
    let reason = row.reason;
    if (row.request) {
      const visible = await readChangeReason(q, actor, row.request.id);
      if (visible.canOpen) reason = visible.reason;
      changeRequest = { ...row.request, canOpen: visible.canOpen };
    }
    versions.push({
      id: row.id,
      versionNo: row.versionNo,
      kind: row.kind,
      effectiveAt: row.effectiveAt.toISOString(),
      reason,
      changeRequest,
      approvals:
        row.decision && row.actorName !== null
          ? [
              {
                actorName: row.actorName,
                ...row.decision,
                decidedAt: row.decision.decidedAt.toISOString(),
              },
            ]
          : [],
    });
  }
  const milestoneIds = new Set(plans.flatMap((p) => [...p.milestones.keys()]));
  const deliverableIds = new Set(
    plans.flatMap((p) => [...p.deliverables.keys()]),
  );
  const items = await q
    .select({
      ...refFields,
      type: workItems.type,
      closureState: workItems.closureState,
      closedAt: closures.closedAt,
    })
    .from(workItems)
    .innerJoin(users, eq(users.id, workItems.ownerId))
    .leftJoin(
      closures,
      and(eq(closures.milestoneId, workItems.id), isNull(closures.reopenedAt)),
    )
    .where(inArray(workItems.id, [...milestoneIds, ...deliverableIds]));
  const byId = new Map(items.map((item) => [item.id, item]));
  async function actual(id: string) {
    const item = byId.get(id);
    if (!item) throw new AppError('INVALID_STATE', '找不到基线引用的工作项');
    const { type, closureState, closedAt, ...ref } = item;
    const canOpen = await permits(q, actor, canReadItem(id));
    return { type, closureState, closedAt, ref: { ...ref, canOpen } };
  }
  const milestones = [];
  for (const workItemId of milestoneIds) {
    const { ref, closureState, closedAt } = await actual(workItemId);
    milestones.push({
      workItemId,
      first: first.milestones.get(workItemId) ?? null,
      current: current.milestones.get(workItemId) ?? null,
      dates: plans.map((p) => ({
        versionNo: p.versionNo,
        targetDate: p.milestones.get(workItemId)?.targetDate ?? null,
      })),
      actual: {
        ...ref,
        closureState: ref.canOpen ? closureState : null,
        closedAt: ref.canOpen && closedAt ? closedAt.toISOString() : null,
      },
    });
  }
  const deliverables = [];
  for (const workItemId of deliverableIds) {
    const { ref, type } = await actual(workItemId);
    const deliveryState =
      ref.canOpen && type === 'deliverable'
        ? (await deliverableState(q, workItemId)).state
        : null;
    deliverables.push({
      workItemId,
      first: first.deliverables.get(workItemId) ?? null,
      current: current.deliverables.get(workItemId) ?? null,
      actual: { ...ref, deliveryState },
    });
  }
  return {
    versions,
    scopeText: {
      goal: text('goal'),
      scopeText: text('scopeText'),
      acceptanceRequirements: text('acceptanceRequirements'),
    },
    milestones,
    deliverables,
  };
}
