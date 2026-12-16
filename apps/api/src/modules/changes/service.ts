import { randomUUID } from 'node:crypto';
import { and, asc, desc, eq, getTableColumns, inArray, sql } from 'drizzle-orm';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import {
  type CommandContext,
  requestHash,
  runCommand,
} from '../../core/command.js';
import type { Db, Queryable, Tx } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import {
  BaselineDraft,
  baselineItemIds,
  viewFromContent,
} from '../baselines/content.js';
import { diffDrafts } from '../baselines/diff.js';
import { baselineVersions } from '../baselines/schema.js';
import { approverIds, canApproveFor } from '../delegations/rules.js';
import { deliveryOutstandingItems } from '../delivery/schema.js';
import { users } from '../org/schema.js';
import { lockScopes } from '../scopes/locks.js';
import { canReadBusiness, canReadScope } from '../scopes/rules.js';
import { scopeMembers, scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';
import {
  changeRequestAccess,
  inaccessible,
  permits,
  presentAffected,
  scopeRef,
} from './access.js';
import { businessRule } from './decide.js';
import { notifyExternalIfNeeded, withdrawChange } from './effect.js';
import { analyzeImpact, computeAffected } from './impact.js';
import { afterChange, changeListOrder, cursorColumn } from './pagination.js';
import {
  type ChangePayload,
  checkPayload,
  draftItems,
  preparePayload,
  validatePrepared,
} from './payload.js';
import {
  changeDecisions,
  changeDownstream as downstream,
  externalConfirmations,
  changeRequests as requests,
  changeRequestRevisions as revisions,
  changeTargets as targets,
} from './schema.js';
import { effectStatus } from './status.js';
export type ChangeInput = {
  title: string;
  reason: string;
  impact: string;
  marksExternal: boolean;
  payload: ChangePayload;
};
const applicantRule =
  (applicantId: string): Rule =>
  async (_q, actor) =>
    actor.userId === applicantId ? 'self' : null;
async function eligible(q: Queryable, actor: Actor, payload: ChangePayload) {
  for (const { scopeId } of payload.targets) {
    await authorize(q, actor, canReadScope(scopeId));
    const [exists] = await q
      .select({ id: scopes.id })
      .from(scopes)
      .where(eq(scopes.id, scopeId));
    if (!exists) inaccessible();
  }
  return authorize(q, actor, async (tx, reader) => {
    for (const { scopeId } of payload.targets) {
      const approver = await canApproveFor(scopeId)(tx, reader);
      if (approver) return approver;
    }
    const [membership] = await tx
      .select({ id: scopeMembers.id })
      .from(scopeMembers)
      .where(
        and(
          inArray(
            scopeMembers.scopeId,
            payload.targets.map((t) => t.scopeId),
          ),
          eq(scopeMembers.userId, reader.userId),
        ),
      )
      .limit(1);
    return membership ? 'member' : null;
  });
}
async function authorizePayload(
  q: Queryable,
  actor: Actor,
  payload: ChangePayload,
) {
  const actingAs = await eligible(q, actor, payload);
  for (const { scopeId, draft } of payload.targets)
    if (
      draft?.externalCommitments !== undefined &&
      !(await permits(q, actor, canReadBusiness(scopeId)))
    )
      throw new AppError('VALIDATION', '无商务资料权限时请省略对外承诺');
  return actingAs;
}
async function assess(q: Queryable, actor: Actor, input: ChangeInput) {
  const actingAs = await authorizePayload(q, actor, input.payload);
  const prepared = await preparePayload(q, input.payload);
  await validatePrepared(q, input.payload, prepared, 'throw');
  return {
    actingAs,
    ...(await analyzeImpact(q, prepared, input.marksExternal)),
  };
}
export async function preview(q: Queryable, actor: Actor, input: ChangeInput) {
  const result = await assess(q, actor, input);
  return {
    affected: await presentAffected(q, actor, result.affected),
    externalTriggers: result.externalTriggers,
    diffs: result.targets.map(({ scopeId, diff }) => ({ scopeId, diff })),
  };
}
async function notifyRevision(
  c: CommandContext,
  id: string,
  revisionId: string,
  result: Awaited<ReturnType<typeof assess>>,
) {
  const recipients = new Set<string>();
  for (const { scopeId } of [
    ...result.targets,
    ...result.affected.filter((r) => r.requiresConfirmation),
  ])
    for (const user of await approverIds(c.tx, scopeId)) recipients.add(user);
  await c.notify(
    [...recipients].map((recipientId) => ({
      recipientId,
      kind: 'change_request',
      objectType: 'change_request',
      objectId: id,
      title: '有新的变更申请修订待查看',
      dedupeKey: `change_request:${revisionId}`,
    })),
  );
}
async function findRequest(q: Queryable, id: string, lock = false) {
  const query = q.select().from(requests).where(eq(requests.id, id));
  const [row] = await (lock ? query.for('update') : query);
  return row ?? inaccessible();
}
function stale(): never {
  throw new AppError('STALE_VERSION', '申请已变化，请刷新后重试');
}
async function saveRevision(
  c: CommandContext,
  input: ChangeInput,
  edit?: { id: string; expectedRevisionNo: number },
) {
  const { tx, actor } = c;
  const { title, reason, impact, payload, marksExternal } = input;
  const prior = edit ? await findRequest(tx, edit.id) : null;
  if (prior) await authorize(tx, actor, applicantRule(prior.applicantId));
  const oldTargets = prior
    ? await tx
        .select({ scopeId: targets.scopeId })
        .from(targets)
        .where(eq(targets.revisionId, prior.currentRevisionId))
    : [];
  // 下游外键同样会锁 scopes。先找全范围并统一升序加锁，持有业务行锁后只复核集合。
  await authorizePayload(tx, actor, payload);
  await checkPayload(tx, payload, 'throw');
  const observedDownstream = await computeAffected(tx, payload);
  const targetIds = new Set(
    [...oldTargets, ...payload.targets].map((t) => t.scopeId),
  );
  const lockedScopes = new Set([
    ...targetIds,
    ...observedDownstream.map((t) => t.scopeId),
  ]);
  for (const id of [...lockedScopes].sort()) {
    await lockScopes(tx, [id], targetIds.has(id) ? 'update' : 'key share');
  }
  const itemIds = [
    ...payload.targets.flatMap((t) =>
      draftItems(t.draft).map((i) => i.workItemId),
    ),
    ...payload.moves.flatMap((m) =>
      m.toParentId ? [m.workItemId, m.toParentId] : [m.workItemId],
    ),
  ];
  if (itemIds.length)
    await tx
      .select({ id: workItems.id })
      .from(workItems)
      .where(
        and(
          inArray(
            workItems.scopeId,
            payload.targets.map((t) => t.scopeId),
          ),
          inArray(workItems.id, itemIds),
        ),
      )
      .orderBy(asc(workItems.id))
      .for('share');
  let revisionNo = 1;
  const id = prior?.id ?? randomUUID(),
    revisionId = randomUUID();
  let before = {};
  if (prior && edit) {
    const row = await findRequest(tx, id, true);
    if (row.state !== 'pending')
      throw new AppError('INVALID_STATE', '只有待决申请可以修改');
    const [current] = await tx
      .select()
      .from(revisions)
      .where(eq(revisions.id, row.currentRevisionId));
    if (
      !current ||
      current.revisionNo !== edit.expectedRevisionNo ||
      row.currentRevisionId !== prior.currentRevisionId
    )
      stale();
    revisionNo = current.revisionNo + 1;
    before = {
      revisionId: current.id,
      revisionNo: current.revisionNo,
      payloadHash: current.payloadHash,
      state: row.state,
    };
  }
  const result = await assess(tx, actor, input);
  if (result.affected.some((row) => !lockedScopes.has(row.scopeId)))
    throw new AppError('OPERATION_CONFLICT', '影响范围已变化，请重试');
  const payloadHash = requestHash({
    title,
    reason,
    impact,
    payload,
    marksExternal,
  });
  if (!prior)
    await tx.insert(requests).values({
      id,
      applicantId: actor.userId,
      title,
      currentRevisionId: revisionId,
    });
  await tx.insert(revisions).values({
    id: revisionId,
    changeRequestId: id,
    revisionNo,
    reason,
    impact,
    payload,
    payloadHash,
    touchesExternalCommitment: !!result.externalTriggers.length,
    externalTriggers: result.externalTriggers,
    createdBy: actor.userId,
  });
  await tx.insert(targets).values(
    result.targets.map((t) => ({
      revisionId,
      scopeId: t.scopeId,
      baseVersionId: t.baseVersionId,
      newContent: t.draft,
    })),
  );
  if (result.affected.length)
    await tx.insert(downstream).values(
      result.affected.map((r) => ({
        revisionId,
        scopeId: r.scopeId,
        affectedItems: r.items,
        requiresConfirmation: r.requiresConfirmation,
      })),
    );
  if (prior)
    await tx
      .update(requests)
      .set({
        title,
        currentRevisionId: revisionId,
        version: sql`${requests.version}+1`,
        updatedAt: new Date(),
      })
      .where(eq(requests.id, id));
  await c.audit({
    action: prior ? 'changeRequest.revise' : 'changeRequest.submit',
    actingAs: prior
      ? await authorize(tx, actor, applicantRule(prior.applicantId))
      : result.actingAs,
    objectType: 'change_request',
    objectId: id,
    before,
    after: { revisionId, revisionNo, payloadHash, state: 'pending' },
  });
  await notifyRevision(c, id, revisionId, result);
  const status = await effectStatus(tx, id);
  await notifyExternalIfNeeded(
    c,
    { id, currentRevisionId: revisionId },
    status.external,
  );
  return { id, revisionId };
}
export function submit(db: Db, actor: Actor, input: ChangeInput, key?: string) {
  return runCommand(
    db,
    {
      name: 'changeRequest.submit',
      actor,
      input,
      key,
      authorizeReplay: async (tx) => {
        await eligible(tx, actor, input.payload);
      },
    },
    (c) => saveRevision(c, input),
  );
}
export function revise(
  db: Db,
  actor: Actor,
  input: ChangeInput & { id: string; expectedRevisionNo: number },
  key?: string,
) {
  return runCommand(
    db,
    {
      name: 'changeRequest.revise',
      actor,
      input,
      key,
      authorizeReplay: async (tx) => {
        await authorize(
          tx,
          actor,
          applicantRule((await findRequest(tx, input.id)).applicantId),
        );
        await eligible(tx, actor, input.payload);
      },
    },
    async (c) => ({
      revisionId: (await saveRevision(c, input, input)).revisionId,
    }),
  );
}
export function withdraw(
  db: Db,
  actor: Actor,
  input: { id: string; expectedVersion: number },
  key?: string,
) {
  const rule = async (tx: Tx) =>
    authorize(
      tx,
      actor,
      applicantRule((await findRequest(tx, input.id)).applicantId),
    );
  return runCommand(
    db,
    {
      name: 'changeRequest.withdraw',
      actor,
      input,
      key,
      authorizeReplay: async (tx) => {
        await rule(tx);
      },
    },
    async (c) => {
      const row = await findRequest(c.tx, input.id, true);
      const actingAs = await authorize(
        c.tx,
        actor,
        applicantRule(row.applicantId),
      );
      if (row.state !== 'pending')
        throw new AppError('INVALID_STATE', '只有待决申请可以撤回');
      if (row.version !== input.expectedVersion) stale();
      return withdrawChange(c, actingAs, row);
    },
  );
}
export async function get(q: Queryable, actor: Actor, id: string) {
  const access = await changeRequestAccess(q, actor, id);
  const request = await findRequest(q, id);
  const [applicant] = await q
    .select({ id: users.id, name: users.displayName })
    .from(users)
    .where(eq(users.id, request.applicantId));
  const [current] = await q
    .select()
    .from(revisions)
    .where(eq(revisions.id, request.currentRevisionId));
  if (!current) inaccessible();
  const history = await q
    .select({
      id: revisions.id,
      revisionNo: revisions.revisionNo,
      createdBy: revisions.createdBy,
      createdAt: revisions.createdAt,
    })
    .from(revisions)
    .where(eq(revisions.changeRequestId, id))
    .orderBy(desc(revisions.revisionNo));
  const rows = await q
    .select({
      scopeId: targets.scopeId,
      draft: targets.newContent,
      baseVersionId: targets.baseVersionId,
      content: baselineVersions.content,
    })
    .from(targets)
    .leftJoin(baselineVersions, eq(baselineVersions.id, targets.baseVersionId))
    .where(eq(targets.revisionId, current.id));
  const visibleIds = [...access.targets].flatMap(([scopeId, level]) =>
    level === 'hidden' ? [] : [scopeId],
  );
  const removals = current.payload.outstandingRemovals.length
    ? await q
        .select({
          projectId: deliveryOutstandingItems.projectId,
          id: deliveryOutstandingItems.id,
          text: deliveryOutstandingItems.text,
          ownerId: users.id,
          ownerName: users.displayName,
        })
        .from(deliveryOutstandingItems)
        .innerJoin(users, eq(users.id, deliveryOutstandingItems.ownerId))
        .where(
          and(
            inArray(deliveryOutstandingItems.projectId, visibleIds),
            inArray(
              deliveryOutstandingItems.id,
              current.payload.outstandingRemovals,
            ),
          ),
        )
    : [];
  const byId = new Map(removals.map((r) => [r.id, r]));
  const outstandingRemovals = current.payload.outstandingRemovals.filter((id) =>
    byId.has(id),
  );
  const targetViews = await Promise.all(
    rows.map(async (row) => {
      const level = access.targets.get(row.scopeId);
      const visible = level === 'general' || level === 'business';
      const business = level === 'business';
      const scope = await scopeRef(q, actor, row.scopeId, visible);
      const base =
        visible && row.content
          ? await viewFromContent(q, row.content, business)
          : null;
      const draft = visible && row.draft ? { ...row.draft } : null;
      if (draft && !business) delete draft.externalCommitments;
      const { externalCommitments, ...generalDiff } = diffDrafts(
        base ? BaselineDraft.parse(base) : null,
        draft,
      );
      return {
        scope,
        ...(visible && {
          outstandingRemovals: outstandingRemovals.flatMap((id) => {
            const removal = byId.get(id);
            if (removal?.projectId !== row.scopeId) return [];
            const { projectId: _, ...details } = removal;
            return [details];
          }),
        }),
        baseVersionId: visible ? row.baseVersionId : null,
        base,
        draft,
        diff: visible
          ? { ...generalDiff, ...(business && { externalCommitments }) }
          : null,
      };
    }),
  );
  const snapshots = await q
    .select({
      scopeId: downstream.scopeId,
      items: downstream.affectedItems,
      requiresConfirmation: downstream.requiresConfirmation,
    })
    .from(downstream)
    .where(eq(downstream.revisionId, current.id));
  // 一条提示快照后来升级为须确认时，详情取后者，原始快照保留。
  const required = new Set(
    snapshots.filter((r) => r.requiresConfirmation).map((r) => r.scopeId),
  );
  const affected = snapshots.filter(
    (r) => r.requiresConfirmation || !required.has(r.scopeId),
  );
  const status = await effectStatus(q, id);
  const activeDownstream = new Set(
    status.downstream.map((side) => side.scopeId),
  );
  const decisions = await q
    .select({
      ...getTableColumns(changeDecisions),
      actorName: users.displayName,
    })
    .from(changeDecisions)
    .innerJoin(users, eq(users.id, changeDecisions.actorId))
    .where(eq(changeDecisions.revisionId, current.id))
    .orderBy(asc(changeDecisions.createdAt), asc(changeDecisions.id));
  const targetAccess = [...access.targets.values()];
  const canReadExternal =
    targetAccess.length > 0 &&
    targetAccess.every((level) => level === 'business');
  const canDecideScopes: string[] = [];
  if (
    request.state === 'pending' &&
    !status.downstream.some((r) => r.decision === 'require_inclusion')
  ) {
    for (const r of [...status.targets, ...status.downstream])
      if (!r.decision && (await permits(q, actor, canApproveFor(r.scopeId))))
        canDecideScopes.push(r.scopeId);
  }
  const hidden = new Set(
    [...access.targets]
      .filter(([, level]) => level === 'hidden')
      .map(([id]) => id),
  );
  let { moves } = current.payload;
  if (hidden.size) {
    const moveRows = await q
      .select({ id: workItems.id, scopeId: workItems.scopeId })
      .from(workItems)
      .where(
        inArray(
          workItems.id,
          moves.map((m) => m.workItemId),
        ),
      );
    const sources = new Map(moveRows.map((row) => [row.id, row.scopeId]));
    // 基线已有的工作项按提交时的归属裁剪，即使随后已执行移动。
    for (const row of rows) {
      if (!row.content) continue;
      const base = baselineItemIds(row.content);
      for (const id of [...base.milestones, ...base.deliverables])
        sources.set(id, row.scopeId);
    }
    moves = moves.filter(
      (m) =>
        visibleIds.includes(sources.get(m.workItemId) ?? '') &&
        visibleIds.includes(m.toScopeId),
    );
  }
  return {
    ...request,
    status,
    canDecideScopes,
    canApplyIfReady:
      status.ready && (await permits(q, actor, async () => access.partyAs)),
    decisions: decisions.filter((d) => !hidden.has(d.scopeId)),
    externalConfirmations: canReadExternal
      ? await q
          .select()
          .from(externalConfirmations)
          .where(eq(externalConfirmations.revisionId, current.id))
          .orderBy(
            asc(externalConfirmations.createdAt),
            asc(externalConfirmations.id),
          )
      : null,
    canRecordExternal:
      targetAccess.includes('business') &&
      request.state === 'pending' &&
      status.external.required &&
      !status.downstream.some((r) => r.decision === 'require_inclusion') &&
      (await permits(q, actor, businessRule)),
    applicant,
    canManage: await permits(q, actor, applicantRule(request.applicantId)),
    revisions: history,
    currentRevision: {
      id: current.id,
      revisionNo: current.revisionNo,
      reason: current.reason,
      impact: current.impact,
      touchesExternalCommitment: current.touchesExternalCommitment,
      externalTriggers: current.externalTriggers,
      targets: targetViews,
      moves,
      outstandingRemovals,
    },
    affected: await presentAffected(
      q,
      actor,
      affected.map((side) => ({
        ...side,
        requiresConfirmation: activeDownstream.has(side.scopeId),
      })),
      hidden,
    ),
  };
}
export async function listForScope(
  q: Queryable,
  actor: Actor,
  scopeId: string,
  cursor?: string,
) {
  await authorize(q, actor, canReadScope(scopeId));
  const [exists] = await q
    .select({ id: scopes.id })
    .from(scopes)
    .where(eq(scopes.id, scopeId));
  if (!exists) inaccessible();
  const items: {
    cursor: string;
    id: string;
    title: string;
    state: typeof requests.$inferSelect.state;
  }[] = [];
  let after = cursor;
  while (items.length <= 30) {
    const batch = await q
      .select({
        id: requests.id,
        title: requests.title,
        state: requests.state,
        cursor: cursorColumn,
      })
      .from(requests)
      .where(
        and(
          afterChange(after),
          sql`(exists(select 1 from change_targets t where t.revision_id=${requests.currentRevisionId} and t.scope_id=${scopeId}) or exists(select 1 from change_downstream d where d.revision_id=${requests.currentRevisionId} and d.scope_id=${scopeId}))`,
        ),
      )
      .orderBy(...changeListOrder())
      .limit(32);
    for (const row of batch) {
      try {
        await changeRequestAccess(q, actor, row.id);
        items.push(row);
        if (items.length > 30) break;
      } catch (e) {
        if (!(e instanceof AppError && e.code === 'INACCESSIBLE')) throw e;
      }
    }
    if (batch.length < 32) break;
    after = batch.at(-1)?.cursor;
  }
  return {
    items: items.slice(0, 30).map(({ cursor: _, ...row }) => row),
    nextCursor: items.length > 30 ? items[29]?.cursor : null,
  };
}
