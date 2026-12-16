import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  gt,
  ilike,
  inArray,
  or,
  sql,
} from 'drizzle-orm';
import {
  type ActingAs,
  type Actor,
  authorize,
  type Rule,
} from '../../core/authz.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { auditEvents } from '../../core/schema.js';
import { scopeFields } from '../baselines/diff.js';
import { assertNotBaselineControlled } from '../baselines/guards.js';
import { baselineVersions } from '../baselines/schema.js';
import { readChangeReason } from '../changes/access.js';
import { withdrawChange } from '../changes/effect.js';
import { changeRequests, changeTargets } from '../changes/schema.js';
import { delegations } from '../delegations/schema.js';
import { endDelegations } from '../delegations/service.js';
import { projectDeliveries } from '../delivery/schema.js';
import { withdrawCancelledScopeRequests } from '../milestones/service.js';
import { users } from '../org/schema.js';
import { assertActiveUser } from '../org/service.js';
import { workItems } from '../workitems/schema.js';
import { lockScopes } from './locks.js';
import {
  assertScopeUnfinished,
  canCreateScope,
  canManageScope,
  canReadBusiness,
  canReadScope,
  visibleScopesWhere,
} from './rules.js';
import {
  products,
  projectItemRefs,
  projectReleaseLinks,
  scopeMembers,
  scopes,
} from './schema.js';

type Scope = typeof scopes.$inferSelect;
type ScopeView = Omit<Scope, 'customerText'> & { customerText?: string | null };
export type ScopeFields = {
  name: string;
  goal?: string;
  scopeText?: string;
  priority?: number;
  plannedStart?: string | null;
  plannedEnd?: string | null;
  isExternal?: boolean;
  customerText?: string | null;
  acceptanceRequirements?: string;
  externalAiAllowed?: boolean;
};
export type CreateScopeInput = ScopeFields & {
  kind: 'project' | 'release';
  rootOwnerId: string;
  productId?: string;
};
export type UpdateScopeInput = Partial<ScopeFields> & {
  id: string;
  expectedVersion: number;
};
type ListInput = { limit?: number; cursor?: string; search?: string };

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}

function stale(): never {
  throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
}

function checkVersion(row: { version: number }, expectedVersion: number) {
  if (row.version !== expectedVersion) stale();
}

function checkDates(row: {
  plannedStart?: string | null;
  plannedEnd?: string | null;
}) {
  if (row.plannedStart && row.plannedEnd && row.plannedStart > row.plannedEnd) {
    throw new AppError('VALIDATION', '计划结束日期不能早于开始日期');
  }
}

async function findScope(q: Queryable, id: string): Promise<Scope> {
  const [scope] = await q.select().from(scopes).where(eq(scopes.id, id));
  if (!scope) inaccessible();
  return scope;
}

async function scopeCommand<T>(
  db: Db,
  actor: Actor,
  name: string,
  input: unknown,
  key: string | undefined,
  rule: Rule,
  fn: (c: CommandContext, actingAs: ActingAs) => Promise<T>,
) {
  // 重放也先检查当前权限，旧回执不能成为权限撤回后的读取入口。
  await authorize(db, actor, rule);
  try {
    return await runCommand(db, { name, actor, input, key }, async (c) => {
      const actingAs = await authorize(c.tx, actor, rule);
      return fn(c, actingAs);
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.cause !== null &&
      typeof error.cause === 'object' &&
      'code' in error.cause &&
      error.cause.code === '23505'
    ) {
      throw new AppError('VALIDATION', '关联已存在');
    }
    throw error;
  }
}

async function presentScope(
  q: Queryable,
  actor: Actor,
  scope: Scope,
): Promise<ScopeView> {
  await authorize(q, actor, canReadScope(scope.id));
  try {
    await authorize(q, actor, canReadBusiness(scope.id));
    return scope;
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'INACCESSIBLE')
      throw error;
    const { customerText: _customerText, ...general } = scope;
    return general;
  }
}

const scopeDisplayFields = {
  ...getTableColumns(scopes),
  hasPartialDelivery: sql<boolean>`(${scopes.status} = 'active' and exists (select 1 from ${projectDeliveries} where ${projectDeliveries.projectId} = ${scopes}.id and ${projectDeliveries.kind} = 'partial'))`,
};

export async function history(
  q: Queryable,
  actor: Actor,
  input: { id: string; cursor?: string },
) {
  const scope = await presentScope(q, actor, await findScope(q, input.id));
  const events = auditEvents;
  const relevant = or(
    and(eq(events.objectType, 'scope'), eq(events.objectId, input.id)),
    and(
      eq(events.objectType, 'baseline_version'),
      inArray(
        events.objectId,
        q
          .select({ id: baselineVersions.id })
          .from(baselineVersions)
          .where(eq(baselineVersions.scopeId, input.id)),
      ),
    ),
    and(
      eq(events.objectType, 'delegation'),
      inArray(
        events.objectId,
        q
          .select({ id: delegations.id })
          .from(delegations)
          .where(eq(delegations.scopeId, input.id)),
      ),
    ),
  );
  const cursor =
    input.cursor &&
    q
      .select({ time: events.createdAt, id: events.id })
      .from(events)
      .where(and(relevant, eq(events.id, input.cursor)));
  // 游标的时间留在数据库内比较，保留微秒；同一事务的事件以 ID 稳定排序。
  const rows = await q
    .select({
      ...getTableColumns(events),
      actorName: users.displayName,
      baseline: {
        kind: baselineVersions.kind,
        reason: baselineVersions.reason,
        requestId: baselineVersions.changeRequestId,
      },
    })
    .from(events)
    .leftJoin(users, eq(users.id, events.actorId))
    .leftJoin(
      baselineVersions,
      and(
        eq(events.objectType, 'baseline_version'),
        eq(events.objectId, baselineVersions.id),
      ),
    )
    .where(
      and(
        relevant,
        cursor
          ? sql`(${events.createdAt}, ${events.id}) < ${cursor}`
          : undefined,
      ),
    )
    .orderBy(desc(events.createdAt), desc(events.id))
    .limit(51);
  function general(value: unknown) {
    if (value && typeof value === 'object' && 'customerText' in value) {
      const { customerText: _, ...rest } = value;
      return rest;
    }
    return value;
  }
  const items = [];
  for (const { baseline, ...event } of rows.slice(0, 50)) {
    if (baseline?.kind === 'text_correction') event.reason = baseline.reason;
    if (baseline?.kind === 'change') {
      event.reason = baseline.requestId
        ? (await readChangeReason(q, actor, baseline.requestId)).reason
        : null;
    }
    if (event.objectType === 'scope' && !('customerText' in scope)) {
      event.before = general(event.before);
      event.after = general(event.after);
    }
    items.push(event);
  }
  return {
    items,
    nextCursor: rows.length > 50 ? (items.at(-1)?.id ?? null) : null,
  };
}
export async function getScope(
  q: Queryable,
  actor: Actor,
  input: { id: string },
) {
  const [row] = await q
    .select(scopeDisplayFields)
    .from(scopes)
    .where(eq(scopes.id, input.id));
  if (!row) inaccessible();
  return {
    ...(await presentScope(q, actor, row)),
    hasPartialDelivery: row.hasPartialDelivery,
  };
}

export async function changeRootOwner(
  db: Db,
  actor: Actor,
  input: {
    id: string;
    expectedVersion: number;
    newOwnerId: string;
    reason: string;
  },
  key?: string,
) {
  const rule: Rule = async (q, reader) => {
    const scope = await findScope(q, input.id);
    if (scope.rootOwnerId === reader.userId) return 'root_owner';
    return reader.roles.includes('team_manager') ? 'team_manager' : null;
  };
  return scopeCommand(
    db,
    actor,
    'scope.changeRootOwner',
    input,
    key,
    rule,
    async (c) => {
      await lockScopes(c.tx, [input.id]);
      const before = await findScope(c.tx, input.id);
      const actingAs = await authorize(c.tx, actor, rule);
      checkVersion(before, input.expectedVersion);
      if (!input.reason.trim())
        throw new AppError('VALIDATION', '更换负责人必须填写原因');
      if (before.rootOwnerId === input.newOwnerId.toLowerCase())
        throw new AppError('VALIDATION', '请选择不同的负责人');
      await assertActiveUser(c.tx, input.newOwnerId);
      await endDelegations(
        c,
        actingAs,
        { scopeId: input.id },
        '根负责人已更换',
      );
      const [after] = await c.tx
        .update(scopes)
        .set({
          rootOwnerId: input.newOwnerId,
          version: sql`${scopes.version} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(scopes.id, input.id))
        .returning();
      if (!after) inaccessible();
      await c.audit({
        action: 'scope.changeRootOwner',
        objectType: 'scope',
        objectId: input.id,
        actingAs,
        before,
        after,
        reason: input.reason,
      });
      await c.notify([
        {
          recipientId: input.newOwnerId,
          kind: 'root_owner_changed',
          title: '你已被指定为根负责人，请处理在办事项',
          objectType: 'scope',
          objectId: input.id,
          dedupeKey: `root_owner_changed:${input.id}:${after.version}`,
        },
      ]);
      // 原根负责人更换后可能失去读取权限，只返回本次命令的最小回执。
      return { id: after.id, version: after.version };
    },
  );
}

export async function listScopes(
  q: Queryable,
  actor: Actor,
  input: ListInput & {
    kind?: Scope['kind'];
    status?: Scope['status'];
    productId?: string;
  },
) {
  const limit = input.limit ?? 50;
  const page = await q
    .select(scopeDisplayFields)
    .from(scopes)
    .where(
      and(
        await visibleScopesWhere(q, actor),
        input.cursor ? gt(scopes.id, input.cursor) : undefined,
        input.kind ? eq(scopes.kind, input.kind) : undefined,
        input.status ? eq(scopes.status, input.status) : undefined,
        input.productId ? eq(scopes.productId, input.productId) : undefined,
        input.search ? ilike(scopes.name, `%${input.search}%`) : undefined,
      ),
    )
    .orderBy(asc(scopes.id))
    .limit(limit + 1);
  const rows = page.slice(0, limit);
  return {
    items: await Promise.all(
      rows.map(async (scope) => ({
        ...(await presentScope(q, actor, scope)),
        hasPartialDelivery: scope.hasPartialDelivery,
      })),
    ),
    nextCursor: page.length > limit ? (rows.at(-1)?.id ?? null) : null,
  };
}

export async function createScope(
  db: Db,
  actor: Actor,
  input: CreateScopeInput,
  key?: string,
) {
  const rule: Rule = async (q, reader) => {
    const creator = await canCreateScope(q, reader);
    if (!creator) return null;
    // 新建时还没有 scope 行，以即将写入的根负责人判断，不能借 create 绕过外发权限。
    if (input.externalAiAllowed !== undefined) {
      return input.rootOwnerId === reader.userId ? 'root_owner' : null;
    }
    return creator;
  };
  const result = await scopeCommand(
    db,
    actor,
    'scope.create',
    input,
    key,
    rule,
    async (c, actingAs) => {
      await assertActiveUser(c.tx, input.rootOwnerId);
      checkDates(input);
      if ((input.kind === 'release') !== (input.productId !== undefined)) {
        throw new AppError('VALIDATION', '版本必须指定产品，项目不能指定产品');
      }
      if (input.productId) {
        const [product] = await c.tx
          .select({ id: products.id })
          .from(products)
          .where(eq(products.id, input.productId));
        if (!product) inaccessible();
      }
      const [scope] = await c.tx.insert(scopes).values(input).returning();
      if (!scope) throw new AppError('INVALID_STATE', '创建失败');
      await c.audit({
        action: 'scope.create',
        objectType: 'scope',
        objectId: scope.id,
        actingAs,
        before: {},
        after: scope,
      });
      return scope;
    },
  );
  return presentScope(db, actor, result);
}

export async function updateScope(
  db: Db,
  actor: Actor,
  input: UpdateScopeInput,
  key?: string,
) {
  const result = await scopeCommand(
    db,
    actor,
    'scope.update',
    input,
    key,
    canManageScope(input.id),
    async (c, actingAs) => {
      await lockScopes(c.tx, [input.id]);
      actingAs = await authorize(c.tx, actor, canManageScope(input.id));
      const before = await findScope(c.tx, input.id);
      checkVersion(before, input.expectedVersion);
      assertScopeUnfinished(before.status);
      const { id, expectedVersion, ...patch } = input;
      if (!Object.values(patch).some((value) => value !== undefined)) {
        throw new AppError('VALIDATION', '请填写要修改的内容');
      }
      checkDates({ ...before, ...patch });
      await assertNotBaselineControlled(c.tx, {
        kind: 'scopeFields',
        scopeId: id,
        fields: scopeFields.filter(
          (field) =>
            patch[field] !== undefined && patch[field] !== before[field],
        ),
      });
      const [after] = await c.tx
        .update(scopes)
        .set({
          ...patch,
          version: sql`${scopes.version} + 1`,
          updatedAt: new Date(),
        })
        .where(and(eq(scopes.id, id), eq(scopes.version, expectedVersion)))
        .returning();
      if (!after) stale();
      await c.audit({
        action: 'scope.update',
        objectType: 'scope',
        objectId: id,
        actingAs,
        before,
        after,
      });
      return after;
    },
  );
  return presentScope(db, actor, result);
}

export async function setExternalAi(
  db: Db,
  actor: Actor,
  input: { scopeId: string; allowed: boolean },
  key?: string,
) {
  const rule = canManageScope(input.scopeId);
  return scopeCommand(
    db,
    actor,
    'scope.setExternalAi',
    input,
    key,
    rule,
    async (c) => {
      const [before] = await c.tx
        .select()
        .from(scopes)
        .where(eq(scopes.id, input.scopeId))
        .for('update');
      if (!before) inaccessible();
      const actingAs = await authorize(c.tx, actor, rule);
      const [after] = await c.tx
        .update(scopes)
        .set({
          externalAiAllowed: input.allowed,
          version: sql`${scopes.version} + 1`,
          updatedAt: new Date(),
        })
        .where(eq(scopes.id, input.scopeId))
        .returning();
      if (!after) inaccessible();
      await c.audit({
        action: 'scope.setExternalAi',
        objectType: 'scope',
        objectId: input.scopeId,
        actingAs,
        before: { externalAiAllowed: before.externalAiAllowed },
        after: { externalAiAllowed: after.externalAiAllowed },
      });
      return {
        id: after.id,
        externalAiAllowed: after.externalAiAllowed,
        version: after.version,
      };
    },
  );
}

export async function finishScope(
  db: Db,
  actor: Actor,
  input: { id: string; expectedVersion: number; reason?: string },
  key?: string,
) {
  const cancel = input.reason !== undefined;
  const name = cancel ? 'scope.cancel' : 'scope.close';
  const rule = canManageScope(input.id);
  return scopeCommand(db, actor, name, input, key, rule, async (c) => {
    await lockScopes(c.tx, [input.id]);
    const actingAs = await authorize(c.tx, actor, rule);
    const before = await findScope(c.tx, input.id);
    checkVersion(before, input.expectedVersion);
    if (cancel) {
      if (before.status !== 'draft' && before.status !== 'active')
        throw new AppError(
          'INVALID_STATE',
          '只有草稿或进行中的项目和版本可以取消',
        );
    } else if (before.kind === 'project' && before.status !== 'delivered')
      throw new AppError('INVALID_STATE', '项目须先确认交付完成才能结项');
    else if (before.kind === 'release' && before.status !== 'published')
      throw new AppError('INVALID_STATE', '版本须先发布才能结项');
    const scopeKind = before.kind === 'project' ? '项目' : '版本';
    if (cancel)
      await withdrawCancelledScopeRequests(
        c,
        input.id,
        actingAs,
        `因${scopeKind}取消，关闭申请已撤回`,
      );
    const pending = await c.tx
      .select(getTableColumns(changeRequests))
      .from(changeRequests)
      .innerJoin(
        changeTargets,
        eq(changeTargets.revisionId, changeRequests.currentRevisionId),
      )
      .where(
        and(
          eq(changeRequests.state, 'pending'),
          eq(changeTargets.scopeId, input.id),
        ),
      )
      .orderBy(asc(changeRequests.id))
      .for('update', { of: changeRequests });
    if (!cancel && pending.length)
      throw new AppError(
        'INVALID_STATE',
        '该项目或版本有待决的变更申请，请先处理',
      );
    for (const request of pending)
      await withdrawChange(
        c,
        actingAs,
        request,
        `因${scopeKind}取消，变更申请已撤回`,
      );
    await endDelegations(
      c,
      actingAs,
      { scopeId: input.id },
      `${scopeKind}已结束`,
    );
    const after = {
      status: cancel ? ('cancelled' as const) : ('closed' as const),
      cancelReason: input.reason ?? null,
      version: before.version + 1,
    };
    await c.tx
      .update(scopes)
      .set({ ...after, updatedAt: new Date() })
      .where(eq(scopes.id, input.id));
    await c.audit({
      action: name,
      objectType: 'scope',
      objectId: input.id,
      actingAs,
      before: {
        status: before.status,
        cancelReason: before.cancelReason,
        version: before.version,
      },
      after,
      reason: input.reason,
    });
    return { id: input.id, ...after };
  });
}

export async function activateScope(
  db: Db,
  actor: Actor,
  input: { id: string; expectedVersion: number },
  key?: string,
) {
  const result = await scopeCommand(
    db,
    actor,
    'scope.activate',
    input,
    key,
    canManageScope(input.id),
    async (c, actingAs) => {
      const before = await findScope(c.tx, input.id);
      checkVersion(before, input.expectedVersion);
      if (before.status !== 'draft')
        throw new AppError('INVALID_STATE', '只有草稿可以启用');
      await assertActiveUser(c.tx, before.rootOwnerId);
      const [after] = await c.tx
        .update(scopes)
        .set({
          status: 'active',
          version: sql`${scopes.version} + 1`,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(scopes.id, input.id),
            eq(scopes.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!after) stale();
      await c.audit({
        action: 'scope.activate',
        objectType: 'scope',
        objectId: input.id,
        actingAs,
        before,
        after,
      });
      return after;
    },
  );
  return presentScope(db, actor, result);
}

export async function listMembers(
  q: Queryable,
  actor: Actor,
  { scopeId }: { scopeId: string },
) {
  await findScope(q, scopeId);
  await authorize(q, actor, canReadScope(scopeId));
  let canManage = true;
  try {
    await authorize(q, actor, canManageScope(scopeId));
  } catch (error) {
    if (!(error instanceof AppError) || error.code !== 'INACCESSIBLE')
      throw error;
    canManage = false;
  }
  const items = await q
    .select({
      id: scopeMembers.id,
      version: scopeMembers.version,
      userId: scopeMembers.userId,
      displayName: users.displayName,
      status: users.status,
    })
    .from(scopeMembers)
    .innerJoin(users, eq(users.id, scopeMembers.userId))
    .where(eq(scopeMembers.scopeId, scopeId))
    .orderBy(asc(users.displayName), asc(scopeMembers.id));
  return { canManage, items };
}

export async function addMember(
  db: Db,
  actor: Actor,
  input: { scopeId: string; userId: string },
  key?: string,
) {
  return scopeCommand(
    db,
    actor,
    'scope.addMember',
    input,
    key,
    canManageScope(input.scopeId),
    async (c, actingAs) => {
      await findScope(c.tx, input.scopeId);
      const [existing] = await c.tx
        .select({ id: scopeMembers.id })
        .from(scopeMembers)
        .where(
          and(
            eq(scopeMembers.scopeId, input.scopeId),
            eq(scopeMembers.userId, input.userId),
          ),
        );
      if (existing) throw new AppError('VALIDATION', '他已经是成员');
      await assertActiveUser(c.tx, input.userId);
      const [membership] = await c.tx
        .insert(scopeMembers)
        .values(input)
        .returning();
      if (!membership) throw new AppError('INVALID_STATE', '添加成员失败');
      await c.audit({
        action: 'scope.addMember',
        objectType: 'scope_member',
        objectId: membership.id,
        actingAs,
        before: {},
        after: membership,
      });
      return membership;
    },
  );
}

export async function removeMember(
  db: Db,
  actor: Actor,
  input: {
    id: string;
    scopeId: string;
    userId: string;
    expectedVersion: number;
  },
  key?: string,
) {
  return scopeCommand(
    db,
    actor,
    'scope.removeMember',
    input,
    key,
    canManageScope(input.scopeId),
    async (c) => {
      await lockScopes(c.tx, [input.scopeId]);
      const actingAs = await authorize(
        c.tx,
        actor,
        canManageScope(input.scopeId),
      );
      const where = and(
        eq(scopeMembers.id, input.id),
        eq(scopeMembers.scopeId, input.scopeId),
        eq(scopeMembers.userId, input.userId),
      );
      const [before] = await c.tx.select().from(scopeMembers).where(where);
      if (!before) stale();
      checkVersion(before, input.expectedVersion);
      const [removed] = await c.tx
        .delete(scopeMembers)
        .where(
          and(
            eq(scopeMembers.id, input.id),
            eq(scopeMembers.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!removed) stale();
      await c.audit({
        action: 'scope.removeMember',
        objectType: 'scope_member',
        objectId: before.id,
        actingAs,
        before,
        after: {},
      });
      return { id: before.id };
    },
  );
}

async function checkLink(
  q: Queryable,
  actor: Actor,
  projectId: string,
  releaseId: string,
) {
  const project = await findScope(q, projectId);
  await authorize(q, actor, canReadScope(releaseId));
  const release = await findScope(q, releaseId);
  if (project.kind !== 'project' || release.kind !== 'release') {
    throw new AppError('INVALID_STATE', '只能将项目关联到版本');
  }
}

export async function linkRelease(
  db: Db,
  actor: Actor,
  input: { projectId: string; releaseId: string },
  key?: string,
) {
  return scopeCommand(
    db,
    actor,
    'scope.linkRelease',
    input,
    key,
    canManageScope(input.projectId),
    async (c) => {
      await lockScopes(c.tx, [input.projectId, input.releaseId]);
      const actingAs = await authorize(
        c.tx,
        actor,
        canManageScope(input.projectId),
      );
      await checkLink(c.tx, actor, input.projectId, input.releaseId);
      const [link] = await c.tx
        .insert(projectReleaseLinks)
        .values(input)
        .returning();
      if (!link) throw new AppError('INVALID_STATE', '关联版本失败');
      await c.audit({
        action: 'scope.linkRelease',
        objectType: 'project_release_link',
        objectId: link.id,
        actingAs,
        before: {},
        after: link,
      });
      return link;
    },
  );
}

export async function unlinkRelease(
  db: Db,
  actor: Actor,
  input: {
    id: string;
    projectId: string;
    releaseId: string;
    expectedVersion: number;
  },
  key?: string,
) {
  return scopeCommand(
    db,
    actor,
    'scope.unlinkRelease',
    input,
    key,
    canManageScope(input.projectId),
    async (c) => {
      await lockScopes(c.tx, [input.projectId, input.releaseId]);
      const actingAs = await authorize(
        c.tx,
        actor,
        canManageScope(input.projectId),
      );
      await checkLink(c.tx, actor, input.projectId, input.releaseId);
      const [before] = await c.tx
        .select()
        .from(projectReleaseLinks)
        .where(
          and(
            eq(projectReleaseLinks.id, input.id),
            eq(projectReleaseLinks.projectId, input.projectId),
            eq(projectReleaseLinks.releaseId, input.releaseId),
          ),
        )
        .for('update');
      if (!before) stale();
      checkVersion(before, input.expectedVersion);
      const removedRefs = await c.tx
        .delete(projectItemRefs)
        .where(
          and(
            eq(projectItemRefs.projectId, input.projectId),
            inArray(
              projectItemRefs.workItemId,
              c.tx
                .select({ id: workItems.id })
                .from(workItems)
                .where(eq(workItems.scopeId, input.releaseId)),
            ),
          ),
        )
        .returning();
      for (const ref of removedRefs) {
        await c.audit({
          action: 'scope.removeItemRef',
          objectType: 'project_item_ref',
          objectId: ref.id,
          actingAs,
          before: ref,
          after: {},
          reason: '项目已解除版本关联',
        });
      }
      const [removed] = await c.tx
        .delete(projectReleaseLinks)
        .where(
          and(
            eq(projectReleaseLinks.id, input.id),
            eq(projectReleaseLinks.version, input.expectedVersion),
          ),
        )
        .returning();
      if (!removed) stale();
      await c.audit({
        action: 'scope.unlinkRelease',
        objectType: 'project_release_link',
        objectId: before.id,
        actingAs,
        before,
        after: {},
      });
      return { id: before.id };
    },
  );
}

export async function createProduct(
  db: Db,
  actor: Actor,
  input: { name: string; description?: string },
  key?: string,
) {
  return scopeCommand(
    db,
    actor,
    'product.create',
    input,
    key,
    canCreateScope,
    async (c, actingAs) => {
      const [product] = await c.tx.insert(products).values(input).returning();
      if (!product) throw new AppError('INVALID_STATE', '创建产品失败');
      await c.audit({
        action: 'product.create',
        objectType: 'product',
        objectId: product.id,
        actingAs,
        before: {},
        after: product,
      });
      return product;
    },
  );
}

export async function listProducts(q: Queryable, input: ListInput) {
  const limit = input.limit ?? 50;
  const page = await q
    .select()
    .from(products)
    .where(
      and(
        input.cursor ? gt(products.id, input.cursor) : undefined,
        input.search ? ilike(products.name, `%${input.search}%`) : undefined,
      ),
    )
    .orderBy(asc(products.id))
    .limit(limit + 1);
  const items = page.slice(0, limit);
  return {
    items,
    nextCursor: page.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}
