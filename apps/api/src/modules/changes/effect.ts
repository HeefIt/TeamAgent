import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm';
import type { ActingAs } from '../../core/authz.js';
import type { CommandContext } from '../../core/command.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { userRoles } from '../auth/schema.js';
import { baselineItemIds } from '../baselines/content.js';
import { currentBaseline, writeBaselineVersion } from '../baselines/service.js';
import { resolveDraft, syncBaseline } from '../baselines/sync.js';
import { acceptanceConditions } from '../conditions/schema.js';
import { createRechecks } from '../deliverables/service.js';
import { deliveryOutstandingItems } from '../delivery/schema.js';
import { users } from '../org/schema.js';
import { scopes } from '../scopes/schema.js';
import { moveSubtree } from '../workitems/service.js';
import { changeRequestAccess } from './access.js';
import { computeAffected } from './impact.js';
import { type ChangePayload, draftItems } from './payload.js';
import { changeTargets, changeRequests as requests } from './schema.js';
import { currentChange, type EffectStatus, effectStatus } from './status.js';

type Request = typeof requests.$inferSelect;
export async function notifyChange(
  c: CommandContext,
  request: Pick<Request, 'id' | 'currentRevisionId'>,
  ids: string[],
  event: string,
  title: string,
) {
  const active = await c.tx
    .select({ userId: users.id })
    .from(users)
    .where(
      and(inArray(users.id, [...new Set(ids)]), eq(users.status, 'active')),
    );
  for (const { userId } of active) {
    const roles = await c.tx
      .select({ role: userRoles.role })
      .from(userRoles)
      .where(eq(userRoles.userId, userId));
    try {
      await changeRequestAccess(
        c.tx,
        { userId, roles: roles.map((r) => r.role) },
        request.id,
      );
    } catch (e) {
      if (e instanceof AppError && e.code === 'INACCESSIBLE') continue;
      throw e;
    }
    await c.notify([
      {
        recipientId: userId,
        kind: 'change_request',
        objectType: 'change_request',
        objectId: request.id,
        title,
        dedupeKey: `change_request:${request.currentRevisionId}:${event}`,
      },
    ]);
  }
}
export async function notifyExternalIfNeeded(
  c: CommandContext,
  request: Pick<Request, 'id' | 'currentRevisionId'>,
  external: EffectStatus['external'],
) {
  if (!external.required || external.confirmed) return;
  const business = await c.tx
    .select({ id: userRoles.userId })
    .from(userRoles)
    .innerJoin(users, eq(users.id, userRoles.userId))
    .where(and(eq(userRoles.role, 'business'), eq(users.status, 'active')));
  await c.notify(
    business.map(({ id }) => ({
      recipientId: id,
      kind: 'change_request',
      objectType: 'change_request',
      objectId: request.id,
      title: '有变更申请需要登记对外确认',
      dedupeKey: `change_request:${request.currentRevisionId}:external:${id}`,
    })),
  );
}
export async function withdrawChange(
  c: CommandContext,
  actingAs: ActingAs,
  request: Request,
  reason?: string,
) {
  const endedAt = new Date();
  await c.tx
    .update(requests)
    .set({
      state: 'withdrawn',
      endedAt,
      updatedAt: endedAt,
      version: request.version + 1,
    })
    .where(eq(requests.id, request.id));
  await c.audit({
    actingAs,
    action: 'changeRequest.withdraw',
    objectType: 'change_request',
    objectId: request.id,
    before: { state: request.state, revisionId: request.currentRevisionId },
    after: { state: 'withdrawn', revisionId: request.currentRevisionId },
    reason,
  });
  if (reason)
    await notifyChange(c, request, [request.applicantId], 'withdrawn', reason);
  return { id: request.id, version: request.version + 1 };
}
export async function endChange(
  c: CommandContext,
  actingAs: ActingAs,
  request: Request,
  state: 'ended_baseline_changed' | 'rejected' | 'effective',
  otherRecipients: string[] = [],
) {
  const now = new Date();
  await c.tx
    .update(requests)
    .set({
      state,
      endedAt: now,
      updatedAt: now,
      version: sql`${requests.version}+1`,
      ...(state === 'effective' && { effectiveAt: now }),
    })
    .where(eq(requests.id, request.id));
  await c.audit({
    action: `changeRequest.${state}`,
    actingAs,
    objectType: 'change_request',
    objectId: request.id,
    before: { state: request.state, revisionId: request.currentRevisionId },
    after: { state, revisionId: request.currentRevisionId },
  });
  const titles = {
    ended_baseline_changed: '基线已变化，变更申请已结束',
    rejected: '变更申请已拒绝',
    effective: '变更申请已生效',
  };
  await notifyChange(
    c,
    request,
    [request.applicantId, ...otherRecipients],
    state,
    titles[state],
  );
}
// 目标范围锁稳定了树结构。依次模拟的移动可能涉及共同祖先，先合并整棵移动子树、旧父链、新父链与草稿项。
async function lockEffectItems(
  c: CommandContext,
  payload: ChangePayload,
  baseItemIds: string[],
) {
  const roots = payload.moves.map((m) => m.workItemId),
    parents = payload.moves.flatMap((m) =>
      m.toParentId ? [m.toParentId] : [],
    ),
    draftIds = payload.targets.flatMap((t) =>
      draftItems(t.draft).map((i) => i.workItemId),
    );
  const scopeIds = payload.targets.map((t) => t.scopeId);
  await c.tx.execute(sql`with recursive moved(id) as (
 select id from work_items where id=any(${sql.param(roots)}::uuid[]) and scope_id=any(${sql.param(scopeIds)}::uuid[])
 union select w.id from work_items w join moved m on w.parent_id=m.id
 ), ancestors(id,parent_id) as (
 select id,parent_id from work_items where id=any(${sql.param([...roots, ...parents])}::uuid[]) and scope_id=any(${sql.param(scopeIds)}::uuid[])
 union select w.id,w.parent_id from work_items w join ancestors a on w.id=a.parent_id
 ) select id from work_items where scope_id=any(${sql.param(scopeIds)}::uuid[]) and (id in (select id from moved union select id from ancestors) or id=any(${sql.param([...baseItemIds, ...draftIds])}::uuid[])) order by id for update`);
}
async function snapshotDeliverableConditions(q: Queryable, ids: string[]) {
  const before = new Map(ids.map((id) => [id, new Set<string>()]));
  const rows = await q
    .select({
      itemId: acceptanceConditions.workItemId,
      versionId: acceptanceConditions.currentVersionId,
    })
    .from(acceptanceConditions)
    .where(
      and(
        inArray(acceptanceConditions.workItemId, ids),
        eq(acceptanceConditions.active, true),
      ),
    );
  for (const { itemId, versionId } of rows) {
    if (itemId) before.get(itemId)?.add(versionId);
  }
  return before;
}
// 调用方按升序持有范围锁，随后持有当前申请锁，并已追加新出现的须确认方。
export async function tryEffect(
  c: CommandContext,
  actingAs: ActingAs,
  requestId: string,
): Promise<boolean> {
  const { request, revision } = await currentChange(c.tx, requestId);
  if (request.state !== 'pending') return false;
  const targets = await c.tx
    .select()
    .from(changeTargets)
    .where(eq(changeTargets.revisionId, revision.id))
    .orderBy(asc(changeTargets.scopeId));
  const bases = new Map<string, Awaited<ReturnType<typeof currentBaseline>>>();
  for (const t of targets) {
    const base = await currentBaseline(c.tx, t.scopeId);
    if ((base?.id ?? null) !== t.baseVersionId) {
      await endChange(c, actingAs, request, 'ended_baseline_changed');
      return false;
    }
    bases.set(t.scopeId, base);
  }
  let status = await effectStatus(c.tx, requestId);
  if (status.ready) {
    const baseItemIds = Array.from(bases.values()).flatMap((base) => {
      if (!base) return [];
      const ids = baselineItemIds(base.content);
      return [...ids.milestones, ...ids.deliverables];
    });
    await lockEffectItems(c, revision.payload, baseItemIds);
    // 与 dependency.create 同序：先锁工作项，再串行化依赖图的写入及最终读取。
    await c.tx.execute(
      sql`select pg_advisory_xact_lock(hashtext('dependencies'))`,
    );
    status = await effectStatus(c.tx, requestId);
    // 依赖写入也会锁工作项。若等待期间又出现了未锁定的下游，回滚整条命令，由重试按新集合取锁。
    const known = new Set(status.downstream.map((r) => r.scopeId));
    if (
      (await computeAffected(c.tx, revision.payload)).some(
        (r) => r.requiresConfirmation && !known.has(r.scopeId),
      )
    )
      throw new AppError('OPERATION_CONFLICT', '影响范围已变化，请重试');
  }
  if (status.contentProblems.length)
    await notifyChange(
      c,
      request,
      [request.applicantId],
      'content',
      '变更内容需要修改，请核对当前修订',
    );
  if (!status.ready) {
    await notifyExternalIfNeeded(c, request, status.external);
    return false;
  }
  const reason = `变更申请 ${requestId}`;
  // 移动子树也可能触发祖先复核和引用清理，这些审计同样关联到本申请。
  const applying: CommandContext = {
    ...c,
    audit: (event) =>
      c.audit({
        ...event,
        reason:
          event.reason && event.reason !== reason
            ? `${event.reason}（${reason}）`
            : reason,
      }),
  };
  // 在移动或写条件之前按工作项取实际条件，包含首次纳入和跨范围移动的交付物。
  const beforeConditions = await snapshotDeliverableConditions(
    c.tx,
    targets.flatMap((t) =>
      draftItems(t.newContent).flatMap((item) =>
        'conditions' in item ? [item.workItemId] : [],
      ),
    ),
  );
  for (const move of revision.payload.moves)
    await moveSubtree(applying, actingAs, { ...move, reason });
  const writtenScopeIds: string[] = [];
  const recheckTargets: Parameters<typeof createRechecks>[2][] = [];
  for (const t of targets) {
    if (!t.newContent) continue;
    const before = bases.get(t.scopeId)?.content ?? null;
    const content = await resolveDraft(
      applying,
      actingAs,
      t.scopeId,
      t.newContent,
      before,
      reason,
    );
    await syncBaseline(applying, actingAs, t.scopeId, before, content, {
      reason,
      recheckDone: true,
    });
    const version = await writeBaselineVersion(c, actingAs, {
      kind: 'change',
      scopeId: t.scopeId,
      content,
      changeRequestId: requestId,
      reason,
    });
    writtenScopeIds.push(t.scopeId);
    recheckTargets.push({
      changeRequestId: requestId,
      baselineVersionId: version.id,
      beforeConditions,
      after: content,
    });
  }
  for (const target of recheckTargets)
    await createRechecks(applying, actingAs, target);
  if (revision.payload.outstandingRemovals.length) {
    const removed = await c.tx
      .update(deliveryOutstandingItems)
      .set({
        state: 'removed',
        removedChangeRequestId: requestId,
        version: sql`${deliveryOutstandingItems.version}+1`,
        updatedAt: new Date(),
      })
      .where(
        and(
          inArray(
            deliveryOutstandingItems.id,
            revision.payload.outstandingRemovals,
          ),
          eq(deliveryOutstandingItems.state, 'open'),
        ),
      )
      .returning({ id: deliveryOutstandingItems.id });
    for (const row of removed)
      await c.audit({
        actingAs,
        action: 'changeRequest.removeOutstanding',
        objectType: 'delivery_outstanding_item',
        objectId: row.id,
        before: { state: 'open' },
        after: { state: 'removed', requestId },
      });
  }
  const others = await c.tx
    .select()
    .from(requests)
    .where(
      and(
        ne(requests.id, requestId),
        eq(requests.state, 'pending'),
        inArray(
          requests.currentRevisionId,
          c.tx
            .select({ id: changeTargets.revisionId })
            .from(changeTargets)
            .where(inArray(changeTargets.scopeId, writtenScopeIds)),
        ),
      ),
    )
    .orderBy(asc(requests.id))
    .for('update');
  for (const other of others)
    await endChange(c, actingAs, other, 'ended_baseline_changed');
  const roots = await c.tx
    .select({ id: scopes.rootOwnerId })
    .from(scopes)
    .where(
      inArray(
        scopes.id,
        [...status.targets, ...status.downstream].map((t) => t.scopeId),
      ),
    );
  await endChange(
    c,
    actingAs,
    request,
    'effective',
    roots.map((r) => r.id),
  );
  return true;
}
