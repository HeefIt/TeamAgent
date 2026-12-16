import {
  and,
  arrayContains,
  asc,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lte,
  type SQL,
  sql,
} from 'drizzle-orm';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import { todayInShanghai } from '../../core/calendar.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { auditEvents, reminderStates } from '../../core/schema.js';
import { canOpenAlert } from '../alerts/access.js';
import { type Level, riskEscalations } from '../alerts/schema.js';
import { userRoles } from '../auth/schema.js';
import { projectDeliveries, releasePublications } from '../delivery/schema.js';
import { comments } from '../feedback/schema.js';
import { closures } from '../milestones/schema.js';
import { users } from '../org/schema.js';
import { assertActiveUser } from '../org/service.js';
import { workRecords } from '../records/schema.js';
import { visibleRecordsWhere } from '../records/visibility.js';
import { lockScopes } from '../scopes/locks.js';
import { canReadScope } from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { agentSuggestions } from '../suggestions/schema.js';
import { canReadItem } from '../workitems/rules.js';
import { workItemCollaborators, workItems } from '../workitems/schema.js';
import {
  effectiveBlocking,
  hasHandlingPlan,
  linkedMilestones,
} from './closure.js';
import { detailRiskLinks, resolvedRiskLinks } from './links.js';
import {
  canEditRisk,
  canHandleRisk,
  canReadRisk,
  visibleRisksWhere,
} from './rules.js';
import { riskItemLinks, riskItems } from './schema.js';

export { visibleRisksWhere } from './rules.js';

type Risk = typeof riskItems.$inferSelect;
type Link = { scopeId: string; workItemId?: string | null };
type OriginIds = {
  milestoneClosureId?: string;
  releasePublicationId?: string;
  projectDeliveryId?: string;
};
type CreateLink = Partial<Link> & OriginIds;
type Versioned = { id: string; expectedVersion: number };
type Page = { limit?: number; cursor?: string };
export type NewRiskItem = {
  kind: Risk['kind'];
  title: string;
  impact?: string;
  level?: Risk['level'];
  handlerId: string;
  response?: string;
  occurred?: boolean;
  dueDate?: string | null;
  dueReason?: string | null;
  links?: CreateLink[];
  // 只供记录登记、导入等内部调用；公共路由不接受来源字段。
  source?: string | null;
  sourceId?: string | null;
};
type Update = Versioned &
  Partial<
    Pick<
      NewRiskItem,
      'title' | 'impact' | 'response' | 'occurred' | 'dueDate' | 'dueReason'
    >
  > & {
    status?: 'open' | 'in_progress';
    addLinks?: Link[];
    removeLinks?: Versioned[];
  };

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}
function validate(ok: unknown, message: string): asserts ok {
  if (!ok) throw new AppError('VALIDATION', message);
}
function checkVersion(row: { version: number }, expected: number) {
  if (row.version !== expected)
    throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
}
async function find(q: Queryable, id: string, lock = false) {
  const query = q.select().from(riskItems).where(eq(riskItems.id, id));
  const [row] = await (lock ? query.for('update') : query);
  if (!row) inaccessible();
  return row;
}
function publicFields(r: Risk) {
  // OA 解决人/时间只作导入溯源保存，不扩展现有风险公共字段契约。
  const {
    source: _source,
    sourceId: _sourceId,
    resolvedBy: _resolvedBy,
    resolvedAt: _resolvedAt,
    ...fields
  } = r;
  return { ...fields, blocksClosure: effectiveBlocking(r) };
}
const snapshotKeys = [
  'id',
  'version',
  'createdAt',
  'updatedAt',
  'kind',
  'title',
  'impact',
  'level',
  'handlerId',
  'status',
  'deferredUntil',
  'deferredFrom',
  'response',
  'occurred',
  'closeResult',
  'blocksClosure',
  'closureBasis',
  'judgedBy',
  'judgedAt',
  'dueDate',
  'dueReason',
] as const;
function safeSnapshot(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const safe: Record<string, unknown> = {};
  for (const key of snapshotKeys) if (key in row) safe[key] = row[key];
  // 嵌套内容也逐字段投影，不能直接复制审计 JSON。
  for (const [key, keys] of [
    ['links', ['id', 'version', 'scopeId', 'workItemId']],
    ['comments', ['id', 'version', 'authorId', 'text', 'createdAt']],
  ] as const) {
    if (Array.isArray(row[key]))
      safe[key] = row[key].map((entry: unknown) => {
        const object =
          entry && typeof entry === 'object'
            ? (entry as Record<string, unknown>)
            : {};
        return Object.fromEntries(
          keys.filter((k) => k in object).map((k) => [k, object[k]]),
        );
      });
  }
  return safe;
}
export async function linksFor(q: Queryable, id: string) {
  const links = resolvedRiskLinks(q);
  return q
    .select()
    .from(links)
    .where(eq(links.riskItemId, id))
    .orderBy(asc(links.id));
}
async function details(q: Queryable, r: Risk, reader?: Actor) {
  const links = await detailRiskLinks(q, r.id, reader);
  const feedback = await q
    .select({
      id: comments.id,
      version: comments.version,
      authorId: comments.authorId,
      text: comments.text,
      createdAt: comments.createdAt,
    })
    .from(comments)
    .where(and(eq(comments.riskItemId, r.id), isNull(comments.deletedAt)))
    .orderBy(desc(comments.createdAt), desc(comments.id))
    .limit(100);
  return {
    ...publicFields(r),
    links,
    comments: feedback,
  };
}
export async function readable(q: Queryable, actor: Actor, rule: Rule) {
  try {
    await authorize(q, actor, rule);
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'INACCESSIBLE')
      return false;
    throw error;
  }
}
// 普通关联保留请求中的目标，记录关联从外键取得当前目标。规范化仅用于业务处理。
async function linkTarget(q: Queryable, input: CreateLink): Promise<Link> {
  const { milestoneClosureId, releasePublicationId, projectDeliveryId } = input;
  let target: Link | undefined;
  if (milestoneClosureId) {
    [target] = await q
      .select({ scopeId: workItems.scopeId, workItemId: workItems.id })
      .from(closures)
      .innerJoin(workItems, eq(workItems.id, closures.milestoneId))
      .where(eq(closures.id, milestoneClosureId));
  } else if (releasePublicationId) {
    [target] = await q
      .select({ scopeId: releasePublications.releaseId })
      .from(releasePublications)
      .where(eq(releasePublications.id, releasePublicationId));
  } else if (projectDeliveryId) {
    [target] = await q
      .select({ scopeId: projectDeliveries.projectId })
      .from(projectDeliveries)
      .where(eq(projectDeliveries.id, projectDeliveryId));
  } else {
    validate(input.scopeId, '请选择关联的项目或版本');
    return {
      scopeId: input.scopeId.toLowerCase(),
      workItemId: input.workItemId?.toLowerCase(),
    };
  }
  if (!target) inaccessible();
  return target;
}
function readLink(target: Link) {
  return target.workItemId
    ? canReadItem(target.workItemId)
    : canReadScope(target.scopeId);
}
async function resolveCreateLinks(
  q: Queryable,
  actor: Actor,
  inputs: CreateLink[],
) {
  const plain: Link[] = [];
  const records: (Link & OriginIds)[] = [];
  for (const input of inputs) {
    const count = [
      input.milestoneClosureId,
      input.releasePublicationId,
      input.projectDeliveryId,
    ].filter(Boolean).length;
    validate(count <= 1, '每个关联最多指定一条记录');
    const target = await linkTarget(q, input);
    if (!count) {
      plain.push(target);
      continue;
    }
    await authorize(q, actor, readLink(target));
    validate(
      (!input.scopeId || input.scopeId.toLowerCase() === target.scopeId) &&
        (input.workItemId === undefined ||
          input.workItemId?.toLowerCase() === target.workItemId),
      '关联对象与记录不一致',
    );
    records.push({ ...input, ...target });
  }
  validateUniqueLinks(plain);
  if (!records.length) return plain;
  // 同一普通目标由带记录的那行承载。不同记录或归属不匹配的重复目标仍须拒绝。
  const links = [
    ...records,
    ...plain.filter(
      (link) =>
        !records.some(
          (r) =>
            r.scopeId === link.scopeId &&
            (r.workItemId ?? null) === (link.workItemId ?? null),
        ),
    ),
  ];
  validateUniqueLinks(links);
  return links;
}
async function checkLinks(c: CommandContext, links: Link[]) {
  for (const link of links) {
    const [scope] = await c.tx
      .select({ id: scopes.id })
      .from(scopes)
      .where(eq(scopes.id, link.scopeId));
    if (!scope) inaccessible();
    if (link.workItemId) {
      const [item] = await c.tx
        .select()
        .from(workItems)
        .where(eq(workItems.id, link.workItemId));
      if (!item) inaccessible();
      await authorize(c.tx, c.actor, canReadItem(item.id));
      validate(item.scopeId === link.scopeId, '工作项必须属于关联的项目或版本');
    } else await authorize(c.tx, c.actor, canReadScope(link.scopeId));
  }
}
async function insertLinks(
  c: CommandContext,
  riskId: string,
  links: (Link & OriginIds)[],
) {
  if (links.length)
    await c.tx.insert(riskItemLinks).values(
      links.map((l) => ({
        riskItemId: riskId,
        scopeId: l.workItemId ? null : l.scopeId,
        workItemId: l.workItemId ?? null,
        milestoneClosureId: l.milestoneClosureId,
        releasePublicationId: l.releasePublicationId,
        projectDeliveryId: l.projectDeliveryId,
      })),
    );
}
function validateUniqueLinks(links: Link[]) {
  validate(links.length <= 100, '每个事项最多关联一百个对象');
  const keys = links.map((l) =>
    l.workItemId ? `item:${l.workItemId}` : `scope:${l.scopeId}`,
  );
  validate(new Set(keys).size === keys.length, '关联不能重复');
}
export async function ancestry(q: Queryable, id: string | string[]) {
  const rows = await q.execute<{
    id: string;
    type: string;
    owner_id: string;
    acceptance_owner_id: string | null;
    closure_state: string | null;
  }>(sql`with recursive ancestors as (
    select id, parent_id, type, owner_id, acceptance_owner_id, closure_state from work_items where ${inArray(sql`id`, Array.isArray(id) ? id : [id])}
    union
    select w.id, w.parent_id, w.type, w.owner_id, w.acceptance_owner_id, w.closure_state
    from work_items w join ancestors a on w.id = a.parent_id
  ) select id, type, owner_id, acceptance_owner_id, closure_state from ancestors`);
  return rows.rows;
}
export async function levelRecipientIds(
  q: Queryable,
  targets: { workItemId: string | null; scopeId: string }[],
  level: Level,
): Promise<Set<string>> {
  const ids = new Set<string>();
  for (const link of targets) {
    if (link.workItemId) {
      const [item] = await q
        .select()
        .from(workItems)
        .where(eq(workItems.id, link.workItemId));
      if (!item) continue;
      ids.add(item.ownerId);
      const collaborators = await q
        .select()
        .from(workItemCollaborators)
        .where(eq(workItemCollaborators.workItemId, item.id));
      for (const member of collaborators) ids.add(member.userId);
      const ancestors = await ancestry(q, item.id);
      if (level !== 'L1')
        for (const ancestor of ancestors) {
          if (ancestor.type === 'milestone') ids.add(ancestor.owner_id);
        }
      if (level === 'L3') {
        const ancestorIds = sql.join(
          ancestors.map((a) => sql`${a.id}::uuid`),
          sql`, `,
        );
        // 依赖或引用上级的范围也受子节点风险影响，但不因此获得子节点可读权限。
        const affected = await q.execute<{ root_owner_id: string }>(sql`
          select s.root_owner_id from project_item_refs ref
          join project_release_links rel on rel.project_id = ref.project_id and rel.release_id = ${item.scopeId}
          join scopes s on s.id = ref.project_id
          where ref.work_item_id in (${ancestorIds})
          union
          select s.root_owner_id from dependencies d
          join work_items downstream on downstream.id = d.downstream_id
          join scopes s on s.id = downstream.scope_id
          where d.upstream_id in (${ancestorIds}) and d.state = 'unmet'
            and downstream.scope_id <> ${item.scopeId}`);
        for (const row of affected.rows) ids.add(row.root_owner_id);
      }
    }
    if (level === 'L3') {
      const [scope] = await q
        .select()
        .from(scopes)
        .where(eq(scopes.id, link.scopeId));
      if (scope) ids.add(scope.rootOwnerId);
    }
  }
  return ids;
}

export async function activeRecipientActors(
  q: Queryable,
  ids: Set<string>,
): Promise<Actor[]> {
  const active = await q
    .select({ id: users.id })
    .from(users)
    .where(and(inArray(users.id, [...ids]), eq(users.status, 'active')));
  const actors: Actor[] = [];
  for (const user of active) {
    const roles = await q
      .select({ role: userRoles.role })
      .from(userRoles)
      .where(eq(userRoles.userId, user.id));
    actors.push({ userId: user.id, roles: roles.map((r) => r.role) });
  }
  return actors;
}

export async function riskRecipients(
  q: Queryable,
  riskItemId: string,
  level: 'L1' | 'L2' | 'L3',
): Promise<{ userId: string; canRead: boolean }[]> {
  const risk = await find(q, riskItemId);
  const links = await linksFor(q, riskItemId);
  const ids = await levelRecipientIds(q, links, level);
  ids.add(risk.handlerId);
  const result = [];
  for (const actor of await activeRecipientActors(q, ids)) {
    let canRead =
      links.length === 0 && (await readable(q, actor, canReadRisk(risk.id)));
    for (const link of links) {
      if (
        await readable(
          q,
          actor,
          link.workItemId
            ? canReadItem(link.workItemId)
            : canReadScope(link.scopeId),
        )
      )
        canRead = true;
    }
    result.push({ userId: actor.userId, canRead });
  }
  return result;
}
type LevelNotificationFilter = (
  q: Queryable,
  risk: Risk,
) => Promise<Set<string>>;
const levelNotificationFilters = new Map<string, LevelNotificationFilter>();

export function registerLevelNotificationFilter(
  source: string,
  filter: LevelNotificationFilter,
): void {
  levelNotificationFilters.set(source, filter);
}

async function levelNotifications(c: CommandContext, risk: Risk) {
  const recipients = await riskRecipients(c.tx, risk.id, risk.level);
  const filter = risk.source && levelNotificationFilters.get(risk.source);
  const skipped = filter ? await filter(c.tx, risk) : new Set<string>();
  await c.notify(
    recipients
      .filter((r) => !skipped.has(r.userId))
      .map((r) => ({
        recipientId: r.userId,
        kind: 'risk.level',
        objectType: 'risk_item',
        objectId: risk.id,
        title: r.canRead
          ? `风险等级${risk.level}：${risk.title}`
          : '你的项目受一项严重风险影响',
        dedupeKey: `risk:${risk.id}:level:${risk.level}:version:${risk.version}`,
      })),
  );
}
async function assigned(c: CommandContext, r: Risk) {
  await c.notify([
    {
      recipientId: r.handlerId,
      kind: 'risk.assigned',
      title: `请处理：${r.title}`,
      objectType: 'risk_item',
      objectId: r.id,
      dedupeKey: `risk:${r.id}:assigned:${r.version}`,
    },
  ]);
}
export async function createRiskItem(
  c: CommandContext,
  input: NewRiskItem,
): Promise<{ id: string }> {
  const actingAs = await authorize(c.tx, c.actor, async () => 'member');
  validate(input.title.trim(), '标题不能为空');
  const { links: inputs = [], ...fields } = input;
  const links = await resolveCreateLinks(c.tx, c.actor, inputs);
  await lockScopes(
    c.tx,
    links.map((l) => l.scopeId),
  );
  await checkLinks(c, links);
  await assertActiveUser(c.tx, input.handlerId);
  const [risk] = await c.tx.insert(riskItems).values(fields).returning();
  if (!risk) throw new Error('未创建事项');
  await insertLinks(c, risk.id, links);
  await c.audit({
    action: 'risk.create',
    objectType: 'risk_item',
    objectId: risk.id,
    actingAs,
    before: null,
    after: await details(c.tx, risk),
  });
  await assigned(c, risk);
  await levelNotifications(c, risk);
  return { id: risk.id };
}
export async function create(
  db: Db,
  actor: Actor,
  input: NewRiskItem,
  key?: string,
) {
  return runCommand(
    db,
    {
      name: 'risk.create',
      actor,
      input,
      key,
      authorizeReplay: async (tx) => {
        // 同一回执的输入已通过哈希核对，原归属可能因跨项目移动而过时。
        for (const link of input.links ?? []) {
          const target = await linkTarget(tx, link);
          await authorize(tx, actor, readLink(target));
        }
      },
    },
    (c) => createRiskItem(c, input),
  );
}
type Mutation = (
  c: CommandContext,
  row: Risk,
) => Promise<Partial<typeof riskItems.$inferInsert>>;
async function mutate(
  db: Db,
  actor: Actor,
  action: string,
  input: Versioned,
  key: string | undefined,
  rule: Rule,
  fn: Mutation,
  structuralScopes?: string[],
  reason?: string,
) {
  await find(db, input.id);
  await authorize(db, actor, rule);
  return runCommand(db, { name: action, actor, input, key }, async (c) => {
    if (structuralScopes) await lockScopes(c.tx, structuralScopes);
    const row = await find(c.tx, input.id, true);
    const actingAs = await authorize(c.tx, actor, rule);
    checkVersion(row, input.expectedVersion);
    if (structuralScopes) {
      const current = await linksFor(c.tx, row.id);
      if (current.some((l) => !structuralScopes.includes(l.scopeId)))
        throw new AppError('OPERATION_CONFLICT', '关联已变化，请重试');
    }
    const before = await details(c.tx, row);
    const patch = await fn(c, row);
    if (!Object.keys(patch).length) return before;
    const [updated] = await c.tx
      .update(riskItems)
      .set({ ...patch, version: row.version + 1, updatedAt: new Date() })
      .where(eq(riskItems.id, row.id))
      .returning();
    if (!updated) inaccessible();
    const after = await details(c.tx, updated);
    await c.audit({
      action,
      objectType: 'risk_item',
      objectId: row.id,
      actingAs,
      before,
      after,
      reason,
    });
    if (action === 'risk.assign') await assigned(c, updated);
    if (action === 'risk.setLevel' && updated.level > row.level)
      await levelNotifications(c, updated);
    return after;
  });
}
export async function update(
  db: Db,
  actor: Actor,
  input: Update,
  key?: string,
) {
  let structuralScopes: string[] | undefined;
  if (input.addLinks?.length || input.removeLinks?.length) {
    await authorize(db, actor, canEditRisk(input.id));
    structuralScopes = [
      ...(await linksFor(db, input.id)).map((l) => l.scopeId),
      ...(input.addLinks ?? []).map((l) => l.scopeId),
    ];
  }
  return mutate(
    db,
    actor,
    'risk.update',
    input,
    key,
    canEditRisk(input.id),
    async (c, row) => {
      const {
        id: _id,
        expectedVersion: _version,
        addLinks = [],
        removeLinks = [],
        ...patch
      } = input;
      validate(
        !input.status || row.status === 'open' || row.status === 'in_progress',
        '请通过重新打开或取消暂缓恢复状态',
      );
      const linksChanged = addLinks.length > 0 || removeLinks.length > 0;
      if (linksChanged) {
        const current = await linksFor(c.tx, row.id);
        validate(
          new Set(removeLinks.map((l) => l.id)).size === removeLinks.length,
          '移除的关联不能重复',
        );
        for (const removal of removeLinks) {
          const link = current.find((l) => l.id === removal.id);
          if (!link) inaccessible();
          checkVersion(link, removal.expectedVersion);
        }
        const remaining = current.filter(
          (l) => !removeLinks.some((r) => r.id === l.id),
        );
        validateUniqueLinks([...remaining, ...addLinks]);
        await checkLinks(c, addLinks);
        for (const removal of removeLinks)
          await c.tx
            .delete(riskItemLinks)
            .where(
              and(
                eq(riskItemLinks.id, removal.id),
                eq(riskItemLinks.riskItemId, row.id),
              ),
            );
        await insertLinks(c, row.id, addLinks);
      }
      if (
        linksChanged ||
        (row.blocksClosure === false && !hasHandlingPlan({ ...row, ...patch }))
      ) {
        if (row.blocksClosure !== null && row.status !== 'closed') {
          const milestones = await milestonesFor(c.tx, row.id);
          const recipients = new Set(
            milestones
              .filter((m) => m.closure_state === 'pending')
              .map((m) => m.acceptance_owner_id),
          );
          await c.notify(
            [...recipients]
              .filter((id): id is string => id !== null)
              .map((recipientId) => ({
                recipientId,
                kind: 'risk.rejudge',
                objectId: row.id,
                objectType: 'risk_item',
                title: `请重新判定事项是否阻断关闭：${row.title}`,
                dedupeKey: `risk:${row.id}:rejudge:${row.version + 1}`,
              })),
          );
        }
        return {
          ...patch,
          blocksClosure: null,
          closureBasis: null,
          judgedBy: null,
          judgedAt: null,
        };
      }
      return patch;
    },
    structuralScopes,
  );
}
export function assign(
  db: Db,
  actor: Actor,
  input: Versioned & { handlerId: string },
  key?: string,
) {
  return mutate(
    db,
    actor,
    'risk.assign',
    input,
    key,
    canEditRisk(input.id),
    async (c, r) => {
      if (input.handlerId === r.handlerId) return {};
      await assertActiveUser(c.tx, input.handlerId);
      return { handlerId: input.handlerId };
    },
  );
}
async function resetReminder(c: CommandContext, row: Risk, now: Date) {
  await c.tx
    .update(reminderStates)
    .set({
      lastSentAt: now,
      updatedAt: now,
      version: sql`${reminderStates.version} + 1`,
    })
    .where(eq(reminderStates.objectId, row.id));
  await c.tx
    .insert(reminderStates)
    .values({
      kind: 'risk',
      objectId: row.id,
      recipientId: row.handlerId,
      lastSentAt: now,
    })
    .onConflictDoUpdate({
      target: [
        reminderStates.kind,
        reminderStates.objectId,
        reminderStates.recipientId,
      ],
      set: { lastSentAt: now, updatedAt: now },
    });
}
async function restore(c: CommandContext, row: Risk, now = new Date()) {
  validate(row.status === 'deferred' && row.deferredFrom, '事项当前未暂缓');
  await resetReminder(c, row, now);
  return { status: row.deferredFrom, deferredFrom: null, deferredUntil: null };
}
export function setLevel(
  db: Db,
  actor: Actor,
  input: Versioned & { level: Risk['level'] },
  key?: string,
) {
  return mutate(
    db,
    actor,
    'risk.setLevel',
    input,
    key,
    canEditRisk(input.id),
    async (c, row) => {
      if (row.level === input.level) return {};
      return {
        level: input.level,
        ...(row.status === 'deferred' && input.level > row.level
          ? await restore(c, row)
          : {}),
      };
    },
  );
}
function activeAcceptanceOwners(q: Queryable, riskId: string) {
  return q
    .select({
      scopeId: workItems.scopeId,
      ownerId: workItems.acceptanceOwnerId,
    })
    .from(closures)
    .innerJoin(workItems, eq(workItems.id, closures.milestoneId))
    .where(
      and(
        isNull(closures.reopenedAt),
        arrayContains(closures.leftoverRiskIds, [riskId]),
      ),
    );
}
export async function close(
  db: Db,
  actor: Actor,
  input: Versioned & { closeResult: string },
  key?: string,
): Promise<
  Awaited<ReturnType<typeof details>> | Pick<Risk, 'id' | 'version' | 'status'>
> {
  const rule: Rule = async (q, a) => {
    const owners = await activeAcceptanceOwners(q, input.id);
    if (owners.length)
      return owners.every((m) => m.ownerId === a.userId)
        ? 'acceptance_owner'
        : null;
    return canEditRisk(input.id)(q, a);
  };
  const owners = await activeAcceptanceOwners(db, input.id);
  const structuralScopes = owners.length
    ? [
        ...owners.map((m) => m.scopeId),
        ...(await linksFor(db, input.id)).map((l) => l.scopeId),
      ]
    : undefined;
  const result = await mutate(
    db,
    actor,
    'risk.close',
    input,
    key,
    rule,
    async (_c, row) => {
      validate(row.status !== 'closed', '事项已关闭');
      validate(input.closeResult.trim(), '关闭必须填写结果');
      return {
        status: 'closed',
        closeResult: input.closeResult,
        deferredFrom: null,
        deferredUntil: null,
      };
    },
    structuralScopes,
  );
  // 首次关闭和幂等重放都按此刻的事项读权投影；归档只授予关闭权。
  if (await readable(db, actor, canReadRisk(input.id))) return result;
  return { id: result.id, version: result.version, status: result.status };
}
export function reopen(db: Db, actor: Actor, input: Versioned, key?: string) {
  return mutate(
    db,
    actor,
    'risk.reopen',
    input,
    key,
    canEditRisk(input.id),
    async (_c, row) => {
      validate(row.status === 'closed', '只能重新打开已关闭的事项');
      return {
        status: 'open',
        closeResult: null,
        blocksClosure: null,
        closureBasis: null,
        judgedBy: null,
        judgedAt: null,
      };
    },
  );
}
export function defer(
  db: Db,
  actor: Actor,
  input: Versioned & { deferredUntil: string },
  key?: string,
) {
  return mutate(
    db,
    actor,
    'risk.defer',
    input,
    key,
    canHandleRisk(input.id),
    async (c, row) => {
      validate(
        row.status === 'open' || row.status === 'in_progress',
        '只能暂缓未关闭且未暂缓的事项',
      );
      validate(
        input.deferredUntil && input.deferredUntil > todayInShanghai(),
        '复查日期必须晚于今天',
      );
      if (row.level === 'L3') {
        const links = resolvedRiskLinks(c.tx);
        const linked = await c.tx
          .select({ rootOwnerId: scopes.rootOwnerId })
          .from(links)
          .innerJoin(scopes, eq(scopes.id, links.scopeId))
          .where(eq(links.riskItemId, row.id));
        await c.notify(
          [...new Set(linked.map((l) => l.rootOwnerId))].map((recipientId) => ({
            recipientId,
            kind: 'risk.deferred',
            title: `严重风险已暂缓：${row.title}`,
            objectType: 'risk_item',
            objectId: row.id,
            dedupeKey: `risk:${row.id}:deferred:${row.version + 1}`,
          })),
        );
      }
      return {
        status: 'deferred',
        deferredFrom: row.status,
        deferredUntil: input.deferredUntil,
      };
    },
  );
}
export function undefer(db: Db, actor: Actor, input: Versioned, key?: string) {
  return mutate(
    db,
    actor,
    'risk.undefer',
    input,
    key,
    canHandleRisk(input.id),
    (c, row) => restore(c, row),
  );
}
async function milestonesFor(q: Queryable, riskId: string) {
  const result = await q.execute<{
    id: string;
    acceptance_owner_id: string | null;
    closure_state: string | null;
  }>(linkedMilestones(sql`${riskId}`));
  return result.rows;
}
export async function judgeBlocking(
  db: Db,
  actor: Actor,
  input: Versioned & { blocksClosure: boolean; basis?: string },
  key?: string,
) {
  const rule: Rule = async (q, a) => {
    const milestones = await milestonesFor(q, input.id);
    return milestones.length &&
      milestones.every((m) => m.acceptance_owner_id === a.userId)
      ? 'owner'
      : null;
  };
  const linked = await linksFor(db, input.id);
  return mutate(
    db,
    actor,
    'risk.judgeBlocking',
    input,
    key,
    rule,
    async (c, row) => {
      validate(
        (await milestonesFor(c.tx, row.id)).length,
        '仅关联里程碑或其下工作项的事项可以判定',
      );
      if (!input.blocksClosure) {
        validate(
          hasHandlingPlan(row),
          '不阻断的事项必须有处理人、截止日期或日期依据以及应对措施',
        );
        validate(input.basis?.trim(), '请填写接受遗留问题的依据');
      }
      return {
        blocksClosure: input.blocksClosure,
        closureBasis: input.blocksClosure ? null : input.basis?.trim(),
        judgedBy: actor.userId,
        judgedAt: new Date(),
      };
    },
    linked.map((l) => l.scopeId),
    input.blocksClosure ? undefined : input.basis?.trim(),
  );
}
export function addComment(
  db: Db,
  actor: Actor,
  input: Versioned & { text: string },
  key?: string,
) {
  return mutate(
    db,
    actor,
    'risk.addComment',
    input,
    key,
    canReadRisk(input.id),
    async (c, row) => {
      validate(input.text.trim(), '留言不能为空');
      await c.tx.insert(comments).values({
        riskItemId: row.id,
        authorId: actor.userId,
        text: input.text,
      });
      return { updatedAt: new Date() };
    },
  );
}
export async function get(db: Queryable, actor: Actor, input: { id: string }) {
  const [r] = await db
    .select()
    .from(riskItems)
    .where(and(eq(riskItems.id, input.id), await visibleRisksWhere(db, actor)));
  if (!r) inaccessible();
  const [registrar] =
    r.source === 'agent_alert' && r.sourceId
      ? await db
          .select({ registeredByName: users.displayName })
          .from(auditEvents)
          .innerJoin(users, eq(users.id, auditEvents.actorId))
          .where(
            and(
              eq(auditEvents.objectType, 'risk_item'),
              eq(auditEvents.objectId, r.id),
              eq(auditEvents.action, 'risk.create'),
            ),
          )
          .limit(1)
      : [];
  const escalationRows = await db
    .select({
      level: riskEscalations.level,
      reason: riskEscalations.reason,
      createdAt: riskEscalations.createdAt,
    })
    .from(riskEscalations)
    .where(eq(riskEscalations.riskItemId, r.id))
    .orderBy(asc(riskEscalations.createdAt), asc(riskEscalations.id));
  const [fromSuggestion] =
    r.source === 'agent_suggestion' && r.sourceId
      ? await db
          .select({ id: agentSuggestions.id, decidedByName: users.displayName })
          .from(agentSuggestions)
          .leftJoin(users, eq(users.id, agentSuggestions.decidedBy))
          .where(eq(agentSuggestions.id, r.sourceId))
      : [];
  const [record] = await db
    .select({ id: workRecords.id })
    .from(workRecords)
    .where(
      and(
        eq(workRecords.riskItemId, r.id),
        await visibleRecordsWhere(db, actor),
      ),
    );
  return {
    ...(await details(db, r, actor)),
    fromSuggestion: fromSuggestion ?? null,
    fromAlert:
      registrar && r.sourceId
        ? {
            id: r.sourceId,
            registeredByName: registrar.registeredByName,
            canOpen: await canOpenAlert(db, actor, r.sourceId),
          }
        : null,
    escalations: escalationRows.map((row) => ({
      ...row,
      createdAt: row.createdAt.toISOString(),
    })),
    ...(record ? { sourceRecordId: record.id } : {}),
  };
}
export async function list(
  db: Db,
  actor: Actor,
  input: Page & {
    status?: Risk['status'];
    kind?: Risk['kind'];
    level?: Risk['level'];
    scopeId?: string;
  } = {},
) {
  const limit = Math.min(input.limit ?? 50, 100);
  const links = resolvedRiskLinks(db);
  const rows = await db
    .select()
    .from(riskItems)
    .where(
      and(
        await visibleRisksWhere(db, actor),
        input.status ? eq(riskItems.status, input.status) : undefined,
        input.kind ? eq(riskItems.kind, input.kind) : undefined,
        input.level ? eq(riskItems.level, input.level) : undefined,
        input.cursor ? gt(riskItems.id, input.cursor) : undefined,
        input.scopeId
          ? sql`exists (select 1 from ${links} where ${links.riskItemId} = ${riskItems.id} and ${links.scopeId} = ${input.scopeId})`
          : undefined,
      ),
    )
    .orderBy(asc(riskItems.id))
    .limit(limit + 1);
  return {
    items: rows.slice(0, limit).map(publicFields),
    nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
  };
}
export async function history(
  db: Queryable,
  actor: Actor,
  input: Page & { id: string },
) {
  await get(db, actor, input);
  const limit = Math.min(input.limit ?? 50, 100);
  let cursor: SQL | undefined;
  if (input.cursor) {
    const [event] = await db
      .select()
      .from(auditEvents)
      .where(
        and(
          eq(auditEvents.id, input.cursor),
          eq(auditEvents.objectId, input.id),
          eq(auditEvents.objectType, 'risk_item'),
        ),
      );
    if (!event) inaccessible();
    // 在数据库中比较原始时间戳，避免 JS 毫秒精度截断后重复游标行。
    cursor = sql`(${auditEvents.createdAt}, ${auditEvents.id}) >
      (select created_at, id from audit_events where id = ${event.id})`;
  }
  const rows = await db
    .select()
    .from(auditEvents)
    .where(
      and(
        eq(auditEvents.objectType, 'risk_item'),
        eq(auditEvents.objectId, input.id),
        cursor,
      ),
    )
    .orderBy(asc(auditEvents.createdAt), asc(auditEvents.id))
    .limit(limit + 1);
  return {
    items: rows.slice(0, limit).map((e) => ({
      id: e.id,
      action: e.action,
      actorId: e.actorId,
      actorType: e.actorType,
      actingAs: e.actingAs,
      createdAt: e.createdAt,
      reason: e.action === 'risk.judgeBlocking' ? e.reason : null,
      before: safeSnapshot(e.before),
      after: safeSnapshot(e.after),
    })),
    nextCursor: rows.length > limit ? (rows[limit - 1]?.id ?? null) : null,
  };
}
export async function hasOpenBlocker(
  q: Queryable,
  workItemId: string,
  allowedRiskIds?: string[],
): Promise<boolean> {
  if (allowedRiskIds?.length === 0) return false;
  const result = await q.execute(sql`with recursive subtree as (
    select id from work_items where id = ${workItemId}
    union select w.id from work_items w join subtree p on w.parent_id = p.id
  ) select 1 from risk_items r join risk_item_links l on l.risk_item_id = r.id
    where r.status <> 'closed' and (r.kind = 'blocker' or r.blocks_closure = true)
      ${allowedRiskIds ? sql`and ${inArray(sql`r.id`, allowedRiskIds)}` : sql``}
      and l.work_item_id in (select id from subtree) limit 1`);
  return result.rows.length > 0;
}
export async function resumeDueDeferrals(db: Db, now: Date): Promise<number> {
  const today = todayInShanghai(now);
  // 工作日/上班时点调度归 Task 17；此函数只恢复调用时已经到期的事项。
  const candidates = await db
    .select({ id: riskItems.id, handlerId: riskItems.handlerId })
    .from(riskItems)
    .where(
      and(
        eq(riskItems.status, 'deferred'),
        lte(riskItems.deferredUntil, today),
      ),
    )
    .orderBy(asc(riskItems.id));
  let count = 0;
  for (const candidate of candidates) {
    count += await runCommand(
      db,
      {
        name: 'risk.resumeDueDeferral',
        actor: { userId: candidate.handlerId, roles: [] },
        actorType: 'system',
        input: { id: candidate.id, today },
      },
      async (c) => {
        const row = await find(c.tx, candidate.id, true);
        if (
          row.status !== 'deferred' ||
          !row.deferredUntil ||
          row.deferredUntil > today
        )
          return 0;
        const patch = await restore(c, row, now);
        const [after] = await c.tx
          .update(riskItems)
          .set({ ...patch, version: row.version + 1, updatedAt: now })
          .where(eq(riskItems.id, row.id))
          .returning();
        await c.audit({
          action: 'risk.resumeDueDeferral',
          objectType: 'risk_item',
          objectId: row.id,
          actingAs: 'owner',
          before: publicFields(row),
          after: after ? publicFields(after) : null,
        });
        await c.notify([
          {
            recipientId: row.handlerId,
            kind: 'risk.resumed',
            title: `事项已恢复：${row.title}`,
            objectType: 'risk_item',
            objectId: row.id,
            dedupeKey: `risk:${row.id}:resumed:${today}`,
          },
        ]);
        return 1;
      },
    );
  }
  return count;
}
