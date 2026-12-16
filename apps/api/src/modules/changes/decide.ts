import { and, eq } from 'drizzle-orm';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import {
  type CommandContext,
  requestHash,
  runCommand,
} from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { approverIds, canApproveFor } from '../delegations/rules.js';
import { lockScopes } from '../scopes/locks.js';
import { changeRequestAccess, inaccessible } from './access.js';
import { endChange, notifyChange, tryEffect } from './effect.js';
import { computeAffected } from './impact.js';
import {
  changeDecisions,
  changeDownstream,
  changeRequests,
  externalConfirmations,
} from './schema.js';
import { currentChange, type EffectStatus, effectStatus } from './status.js';

type RevisionInput = { id: string; revisionId: string };
type Decision = RevisionInput & {
  scopeId: string;
  kind: typeof changeDecisions.$inferSelect.kind;
  comment?: string;
  marksExternal?: boolean;
};
type Confirmation = RevisionInput &
  Pick<
    typeof externalConfirmations.$inferSelect,
    'form' | 'confirmer' | 'content' | 'confirmedOn'
  >;
export const businessRule: Rule = async (_q, actor) =>
  actor.roles.includes('business') ? 'business' : null;
async function externalAccess(q: Queryable, actor: Actor, id: string) {
  const access = await changeRequestAccess(q, actor, id);
  if (![...access.targets.values()].includes('business')) inaccessible();
  return authorize(q, actor, businessRule);
}
function requiredDownstream(q: Queryable, revisionId: string) {
  return q
    .select({ scopeId: changeDownstream.scopeId })
    .from(changeDownstream)
    .where(
      and(
        eq(changeDownstream.revisionId, revisionId),
        eq(changeDownstream.requiresConfirmation, true),
      ),
    );
}
async function lockChange(c: CommandContext, input: RevisionInput) {
  const { request, revision } = await currentChange(c.tx, input.id);
  const targets = new Set([
    ...revision.payload.targets.map((t) => t.scopeId),
    ...revision.payload.moves.map((m) => m.toScopeId),
  ]);
  const observed = await computeAffected(c.tx, revision.payload);
  const locked = new Set([
    ...targets,
    ...(await requiredDownstream(c.tx, revision.id)).map((r) => r.scopeId),
    ...observed.filter((r) => r.requiresConfirmation).map((r) => r.scopeId),
  ]);
  for (const id of [...locked].sort())
    await lockScopes(c.tx, [id], targets.has(id) ? 'update' : 'key share');
  const [row] = await c.tx
    .select()
    .from(changeRequests)
    .where(eq(changeRequests.id, request.id))
    .for('update');
  if (!row) inaccessible();
  if (row.currentRevisionId !== revision.id || revision.id !== input.revisionId)
    throw new AppError('STALE_VERSION', '申请已变化，请刷新后重试');
  return { request: row, revision, locked };
}
async function appendDownstream(
  c: CommandContext,
  change: Awaited<ReturnType<typeof lockChange>>,
) {
  const { request, revision, locked } = change;
  const required = await requiredDownstream(c.tx, revision.id);
  const known = new Set(required.map((r) => r.scopeId));
  const additions = (await computeAffected(c.tx, revision.payload)).filter(
    (r) => r.requiresConfirmation && !known.has(r.scopeId),
  );
  for (const r of additions) {
    if (!locked.has(r.scopeId))
      throw new AppError('OPERATION_CONFLICT', '影响范围已变化，请重试');
    await c.tx.insert(changeDownstream).values({
      revisionId: revision.id,
      scopeId: r.scopeId,
      requiresConfirmation: true,
      affectedItems: r.items,
    });
    await notifyChange(
      c,
      request,
      await approverIds(c.tx, r.scopeId),
      `downstream:${r.scopeId}`,
      '变更申请新增下游范围，请确认',
    );
  }
  return additions.map((r) => r.scopeId);
}
function assertOpen(request: typeof changeRequests.$inferSelect) {
  if (request.state !== 'pending')
    throw new AppError('INVALID_STATE', '只有待决申请可以处理');
}
async function result(c: CommandContext, id: string, effective: boolean) {
  const { request } = await currentChange(c.tx, id);
  return { state: request.state, effective };
}
export function decide(db: Db, actor: Actor, input: Decision, key?: string) {
  const access = async (q: Queryable) => {
    await changeRequestAccess(q, actor, input.id);
    return authorize(q, actor, canApproveFor(input.scopeId));
  };
  return runCommand(
    db,
    {
      name: 'changeRequest.decide',
      actor,
      input,
      key,
      authorizeReplay: async (q) => {
        await access(q);
      },
    },
    async (c) => {
      await access(c.tx);
      const change = await lockChange(c, input);
      const { request, revision } = change;
      const actingAs = await access(c.tx);
      const status = await effectStatus(c.tx, input.id);
      const target = status.targets.find((r) => r.scopeId === input.scopeId),
        down = status.downstream.find((r) => r.scopeId === input.scopeId);
      if (!target && !down) inaccessible();
      if (!change.locked.has(input.scopeId))
        throw new AppError('OPERATION_CONFLICT', '影响范围已变化，请重试');
      if (target?.decision || down?.decision)
        throw new AppError('INVALID_STATE', '本方已处理');
      assertOpen(request);
      if (status.downstream.some((r) => r.decision === 'require_inclusion'))
        throw new AppError('INVALID_STATE', '下游已要求纳入，请修改或撤回申请');
      if (
        Boolean(target) !==
        (input.kind === 'approve' || input.kind === 'reject')
      )
        throw new AppError('VALIDATION', '决定类型与本方身份不符');
      if (
        (input.kind === 'reject' || input.kind === 'require_inclusion') &&
        !input.comment?.trim()
      )
        throw new AppError('VALIDATION', '请填写意见');
      if (input.marksExternal && input.kind !== 'approve')
        throw new AppError('VALIDATION', '只有批准时可以勾选涉及对外承诺');
      await appendDownstream(c, change);
      const [row] = await c.tx
        .insert(changeDecisions)
        .values({
          revisionId: revision.id,
          scopeId: input.scopeId,
          actorId: actor.userId,
          actingAs,
          kind: input.kind,
          comment: input.comment,
          marksExternal: input.marksExternal ?? false,
          isSelfApproval:
            input.kind === 'approve' &&
            actor.userId.toLowerCase() === request.applicantId.toLowerCase(),
        })
        .returning({ id: changeDecisions.id });
      await c.audit({
        actingAs,
        action: 'changeRequest.decide',
        objectType: 'change_request',
        objectId: request.id,
        before: { revisionId: revision.id },
        after: {
          decisionId: row?.id,
          revisionId: revision.id,
          scopeId: input.scopeId,
          kind: input.kind,
        },
      });
      if (input.kind === 'reject') {
        await endChange(c, actingAs, request, 'rejected');
        return { state: 'rejected' as const, effective: false };
      }
      return result(c, input.id, await tryEffect(c, actingAs, input.id));
    },
  );
}
function missingRequirements(status: EffectStatus) {
  const targets = status.targets.filter((t) => !t.decision).length;
  const downstream = status.downstream.filter((t) => !t.decision).length;
  const inclusion = status.downstream.filter(
    (t) => t.decision === 'require_inclusion',
  ).length;
  const missing = [
    ...(targets ? [`${targets} 个目标待批准`] : []),
    ...(downstream ? [`${downstream} 个下游待确认`] : []),
    ...(inclusion ? [`${inclusion} 个下游要求纳入，请修改申请`] : []),
    ...(status.external.required && !status.external.confirmed
      ? ['待登记对外确认']
      : []),
    ...status.contentProblems,
  ];
  return missing.length
    ? `尚未满足生效条件：${missing.join('、')}`
    : '生效条件已变化，请刷新后重试';
}
export async function applyIfReady(
  db: Db,
  actor: Actor,
  input: RevisionInput,
  key?: string,
) {
  const access = async (q: Queryable) => {
    const { partyAs } = await changeRequestAccess(q, actor, input.id);
    return authorize(q, actor, async () => partyAs);
  };
  type Outcome = { state: 'effective'; effective: true } | { missing: string };
  const outcome = await runCommand<Outcome>(
    db,
    {
      name: 'changeRequest.applyIfReady',
      actor,
      input,
      key,
      authorizeReplay: async (q) => {
        await access(q);
      },
      shouldRecordReceipt: (r) => 'effective' in r,
    },
    async (c) => {
      await access(c.tx);
      const change = await lockChange(c, input);
      const actingAs = await access(c.tx);
      assertOpen(change.request);
      const addedDownstreamScopeIds = await appendDownstream(c, change);
      if (addedDownstreamScopeIds.length)
        await c.audit({
          actingAs,
          action: 'changeRequest.applyIfReady',
          objectType: 'change_request',
          objectId: input.id,
          before: { revisionId: input.revisionId },
          after: { revisionId: input.revisionId, addedDownstreamScopeIds },
        });
      if (await tryEffect(c, actingAs, input.id))
        return { state: 'effective', effective: true };
      const { request } = await currentChange(c.tx, input.id);
      if (request.state === 'ended_baseline_changed')
        return { missing: '基线已变化，申请已结束' };
      return {
        missing: missingRequirements(await effectStatus(c.tx, input.id)),
      };
    },
  );
  // 同事务中新增的下游和通知需要保留；未就绪结果不占用成功回执。
  if ('missing' in outcome)
    throw new AppError('INVALID_STATE', outcome.missing);
  return outcome;
}
export function recordExternalConfirmation(
  db: Db,
  actor: Actor,
  input: Confirmation,
  key?: string,
) {
  const access = (q: Queryable) => externalAccess(q, actor, input.id);
  return runCommand(
    db,
    {
      name: 'changeRequest.recordExternalConfirmation',
      actor,
      input,
      key,
      authorizeReplay: async (q) => {
        await access(q);
      },
    },
    async (c) => {
      await access(c.tx);
      const change = await lockChange(c, input);
      const actingAs = await access(c.tx);
      const { revision, request } = change;
      assertOpen(request);
      const status = await effectStatus(c.tx, input.id);
      if (status.downstream.some((r) => r.decision === 'require_inclusion'))
        throw new AppError('INVALID_STATE', '下游已要求纳入，请修改或撤回申请');
      if (!status.external.required)
        throw new AppError('INVALID_STATE', '本修订无需登记对外确认');
      await appendDownstream(c, change);
      const { form, confirmer, confirmedOn, content } = input;
      const [row] = await c.tx
        .insert(externalConfirmations)
        .values({
          revisionId: revision.id,
          form,
          confirmer,
          confirmedOn,
          content,
          recordedBy: actor.userId,
          actingAs,
        })
        .returning({ id: externalConfirmations.id });
      await c.audit({
        actingAs,
        action: 'changeRequest.recordExternalConfirmation',
        objectType: 'change_request',
        objectId: request.id,
        before: { revisionId: revision.id },
        after: {
          revisionId: revision.id,
          confirmationId: row?.id,
          hash: requestHash({ form, confirmer, confirmedOn, content }),
        },
      });
      return result(c, input.id, await tryEffect(c, actingAs, input.id));
    },
  );
}
