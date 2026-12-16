import {
  and,
  asc,
  desc,
  eq,
  getTableColumns,
  inArray,
  ne,
  sql,
} from 'drizzle-orm';
import { type Actor, authorize } from '../../core/authz.js';
import { runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { baselineItemIds } from '../baselines/content.js';
import { currentBaseline } from '../baselines/service.js';
import { activeConditions } from '../conditions/service.js';
import { deliverableState } from '../deliverables/rules.js';
import {
  acceptanceRecords,
  type ConditionResult,
  revisions,
} from '../deliverables/schema.js';
import type { ItemRef } from '../dependencies/service.js';
import { users } from '../org/schema.js';
import { assertActiveUser } from '../org/service.js';
import { withLinkedRisks } from '../risks/links.js';
import { canManageScope, canReadScope } from '../scopes/rules.js';
import { projectReleaseLinks, scopes } from '../scopes/schema.js';
import { readableItems } from '../summary/service.js';
import { workItems } from '../workitems/schema.js';
import {
  type DeliveredItem,
  deliveryOutstandingItems,
  projectDeliveries,
  releasePublications,
} from './schema.js';

type ReleaseTarget = { releaseId: string };
type PublishInput = ReleaseTarget & {
  expectedVersion: number;
  conditionResults: ConditionResult[];
  note?: string;
};

async function findRelease(q: Queryable, releaseId: string, lock = false) {
  const query = q
    .select({
      name: scopes.name,
      kind: scopes.kind,
      status: scopes.status,
      version: scopes.version,
    })
    .from(scopes)
    .where(eq(scopes.id, releaseId));
  const [scope] = await (lock ? query.for('update') : query);
  if (!scope) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  if (scope.kind !== 'release')
    throw new AppError('VALIDATION', '只能对版本操作');
  return scope;
}

export function publishRelease(
  db: Db,
  actor: Actor,
  input: PublishInput,
  key?: string,
) {
  const { releaseId, expectedVersion } = input;
  const rule = canManageScope(releaseId);
  return runCommand(
    db,
    {
      name: 'delivery.publishRelease',
      input,
      key,
      actor,
      authorizeReplay: async (tx) => {
        await authorize(tx, actor, rule);
      },
    },
    async (c) => {
      await authorize(c.tx, actor, rule);
      const before = await findRelease(c.tx, releaseId, true);
      const actingAs = await authorize(c.tx, actor, rule);
      if (before.version !== expectedVersion)
        throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
      if (before.status !== 'active')
        throw new AppError(
          'INVALID_STATE',
          before.status === 'draft'
            ? '请先启用版本'
            : '只有进行中的版本可以发布',
        );

      const conditions = await activeConditions(c.tx, { releaseId });
      const byVersion = new Map(
        input.conditionResults.map((r) => [r.conditionVersionId, r]),
      );
      if (
        conditions.length !== input.conditionResults.length ||
        conditions.some((c) => !byVersion.has(c.versionId))
      ) {
        throw new AppError(
          'VALIDATION',
          '请逐条判定全部有效发布条件，如条件已更新请刷新',
        );
      }
      if (input.conditionResults.some((r) => r.result !== 'met'))
        throw new AppError('INVALID_STATE', '全部发布条件满足后才能发布');
      const conditionResults = conditions.map(
        ({ versionId, text, versionNo }) => ({
          conditionVersionId: versionId,
          result: 'met' as const,
          note: byVersion.get(versionId)?.note,
          text,
          versionNo,
        }),
      );
      const [publication] = await c.tx
        .insert(releasePublications)
        .values({
          releaseId,
          conditionResults,
          note: input.note,
          actorId: actor.userId,
          actingAs,
        })
        .returning({ id: releasePublications.id });
      if (!publication) throw new AppError('INVALID_STATE', '未生成发布记录');
      const after = {
        status: 'published' as const,
        version: before.version + 1,
      };
      await c.tx
        .update(scopes)
        .set({ ...after, updatedAt: new Date() })
        .where(eq(scopes.id, releaseId));
      await c.audit({
        action: 'delivery.publishRelease',
        objectType: 'scope',
        objectId: releaseId,
        actingAs,
        before: { status: before.status, version: before.version },
        after: { ...after, publicationId: publication.id },
      });
      // 在同一查询里取关联项目当前在职的根负责人。canReadScope 赋予该负责人项目读权限。
      const recipients = await c.tx
        .select({
          projectId: scopes.id,
          projectName: scopes.name,
          recipientId: users.id,
        })
        .from(projectReleaseLinks)
        .innerJoin(scopes, eq(scopes.id, projectReleaseLinks.projectId))
        .innerJoin(users, eq(users.id, scopes.rootOwnerId))
        .where(
          and(
            eq(projectReleaseLinks.releaseId, releaseId),
            eq(scopes.kind, 'project'),
            eq(users.status, 'active'),
            ne(users.id, actor.userId),
          ),
        );
      await c.notify(
        recipients.map(({ projectId, projectName, recipientId }) => ({
          recipientId,
          kind: 'release_published',
          title: `版本已发布：${before.name}（${projectName}）`,
          objectType: 'scope',
          objectId: projectId,
          dedupeKey: `release_published:${publication.id}:${projectId}`,
        })),
      );
      return publication;
    },
  );
}

export async function publications(
  db: Db,
  actor: Actor,
  { releaseId }: ReleaseTarget,
) {
  return db.transaction(
    async (tx) => {
      await authorize(tx, actor, canReadScope(releaseId));
      await findRelease(tx, releaseId);
      const rows = await tx
        .select({
          ...getTableColumns(releasePublications),
          actorName: users.displayName,
        })
        .from(releasePublications)
        .innerJoin(users, eq(users.id, releasePublications.actorId))
        .where(eq(releasePublications.releaseId, releaseId))
        .orderBy(
          desc(releasePublications.createdAt),
          desc(releasePublications.id),
        );
      return withLinkedRisks(tx, actor, 'releasePublicationId', rows);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}

type DeliveryPreviewInput = {
  projectId: string;
  kind: 'partial' | 'complete';
  items: Pick<DeliveredItem, 'deliverableId' | 'revisionId'>[];
  fulfilledOutstandingIds?: string[];
};
type RecordDeliveryInput = DeliveryPreviewInput & {
  expectedVersion: number;
  customerConclusion: string;
  acknowledgedWarnings: string[];
  outstanding?: { text: string; ownerId: string; plan: string }[];
};
async function findProject(
  q: Queryable,
  projectId: string,
  lock?: 'update' | 'no key update',
) {
  const query = q
    .select({
      kind: scopes.kind,
      status: scopes.status,
      version: scopes.version,
    })
    .from(scopes)
    .where(eq(scopes.id, projectId));
  const [project] = await (lock ? query.for(lock) : query);
  if (!project) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  if (project.kind !== 'project')
    throw new AppError('VALIDATION', '只能对项目操作');
  return project;
}
function projectDeliverableFilter(projectId: string) {
  return and(
    eq(workItems.scopeId, projectId),
    eq(workItems.type, 'deliverable'),
    ne(workItems.status, 'cancelled'),
  );
}
export async function projectDeliverableIds(
  q: Queryable,
  projectId: string,
): Promise<string[]> {
  const baseline = await currentBaseline(q, projectId);
  const rows = await q
    .select({ id: workItems.id })
    .from(workItems)
    .where(
      and(
        projectDeliverableFilter(projectId),
        baseline
          ? inArray(workItems.id, [
              ...baselineItemIds(baseline.content).deliverables,
            ])
          : undefined,
      ),
    )
    .orderBy(workItems.id);
  return rows.map((r) => r.id);
}
async function deliveryAssessment(
  q: Queryable,
  input: DeliveryPreviewInput,
  lock = false,
) {
  const { projectId, items, kind, fulfilledOutstandingIds = [] } = input;
  // 预览展示整个项目的缺口；部分交付写入只核对本条所选的行。
  const partialWrite = lock && kind === 'partial';
  const selected = new Set(items.map((i) => i.deliverableId));
  if (kind === 'partial' && !items.length)
    throw new AppError('VALIDATION', '部分交付至少需要一个交付物');
  if (selected.size !== items.length)
    throw new AppError('VALIDATION', '同一次交付不能重复选择交付物');
  const required = new Set(
    partialWrite ? [] : await projectDeliverableIds(q, projectId),
  );
  const history = partialWrite
    ? []
    : await q
        .select({ items: projectDeliveries.deliveredItems })
        .from(projectDeliveries)
        .where(eq(projectDeliveries.projectId, projectId))
        .orderBy(asc(projectDeliveries.createdAt), asc(projectDeliveries.id));
  const latest = new Map<string, string>();
  for (const record of history)
    for (const item of record.items)
      latest.set(item.deliverableId, item.revisionId);
  // 已交付过的基线外样件也要检查修订提示，未覆盖仍只看 required。
  const candidateIds = new Set([...required, ...selected]);
  if (kind === 'complete') for (const id of latest.keys()) candidateIds.add(id);
  const candidates = q
    .select({
      id: workItems.id,
      title: workItems.title,
      ownerName: users.displayName,
      status: workItems.status,
    })
    .from(workItems)
    .innerJoin(users, eq(users.id, workItems.ownerId))
    .where(
      and(
        projectDeliverableFilter(projectId),
        inArray(workItems.id, [...candidateIds]),
      ),
    )
    .orderBy(asc(workItems.id));
  const current = await (lock
    ? candidates.for('share', { of: workItems })
    : candidates);
  const byId = new Map(current.map((i) => [i.id, i]));
  const chosen = await q
    .select({
      id: revisions.id,
      deliverableId: revisions.deliverableId,
      label: revisions.label,
    })
    .from(revisions)
    .where(
      inArray(
        revisions.id,
        items.map((i) => i.revisionId),
      ),
    );
  const byRevision = new Map(chosen.map((r) => [r.id, r]));
  const deliveredItems = items.map(({ deliverableId, revisionId }) => {
    const item = byId.get(deliverableId);
    const revision = byRevision.get(revisionId);
    if (!item || !revision || revision.deliverableId !== deliverableId)
      throw new AppError('VALIDATION', '请选择本项目未取消的交付物及其修订');
    return {
      deliverableId,
      revisionId,
      deliverableTitle: item.title,
      revisionLabel: revision.label,
    };
  });
  for (const item of deliveredItems)
    latest.set(item.deliverableId, item.revisionId);
  const uncovered: ItemRef[] = current
    .filter((i) => required.has(i.id) && !latest.has(i.id))
    .map((i) => ({ ...i, canOpen: true }));
  const openQuery = q
    .select({
      id: deliveryOutstandingItems.id,
      text: deliveryOutstandingItems.text,
    })
    .from(deliveryOutstandingItems)
    .where(
      and(
        eq(deliveryOutstandingItems.projectId, projectId),
        eq(deliveryOutstandingItems.state, 'open'),
        partialWrite
          ? inArray(deliveryOutstandingItems.id, fulfilledOutstandingIds)
          : undefined,
      ),
    )
    .orderBy(
      asc(deliveryOutstandingItems.createdAt),
      asc(deliveryOutstandingItems.id),
    );
  const open = await (lock ? openQuery.for('update') : openQuery);
  const fulfilled = new Set(fulfilledOutstandingIds);
  const openOutstanding = open.filter((i) => !fulfilled.has(i.id));
  if (open.length - openOutstanding.length !== fulfilledOutstandingIds.length)
    throw new AppError('VALIDATION', '请选择本项目尚未履行的未完成内容');
  const warnings: string[] = [];
  const warningItemIds: string[] = [];
  for (const item of current) {
    const revisionId = latest.get(item.id);
    if (!revisionId || (kind === 'partial' && !selected.has(item.id))) continue;
    const state = await deliverableState(q, item.id);
    let passed = state.state === 'passed';
    if (state.latestRevisionId !== revisionId) {
      warnings.push(`「${item.title}」有比所交付修订更新的修订`);
      warningItemIds.push(item.id);
      const [last] = await q
        .select({ conclusion: acceptanceRecords.conclusion })
        .from(acceptanceRecords)
        .where(eq(acceptanceRecords.revisionId, revisionId))
        .orderBy(desc(acceptanceRecords.createdAt), desc(acceptanceRecords.id))
        .limit(1);
      passed = last?.conclusion === 'pass';
    }
    if (!passed) {
      warnings.push(`「${item.title}」所交付修订的最新结论不是验收通过`);
      warningItemIds.push(item.id);
    }
  }
  return {
    preview: { uncovered, openOutstanding, warnings },
    deliveredItems,
    warningItemIds,
  };
}

function requireActiveProject(status: string) {
  if (status !== 'active')
    throw new AppError('INVALID_STATE', '只有进行中的项目可以登记交付');
}
export function previewDelivery(
  db: Db,
  actor: Actor,
  input: DeliveryPreviewInput,
) {
  return db.transaction(
    async (tx) => {
      await authorize(tx, actor, canManageScope(input.projectId));
      requireActiveProject((await findProject(tx, input.projectId)).status);
      return (await deliveryAssessment(tx, input)).preview;
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
export function recordDelivery(
  db: Db,
  actor: Actor,
  input: RecordDeliveryInput,
  key?: string,
) {
  const {
    projectId,
    kind,
    outstanding = [],
    fulfilledOutstandingIds = [],
  } = input;
  const rule = canManageScope(projectId);
  return runCommand(
    db,
    {
      name: 'delivery.recordDelivery',
      actor,
      input,
      key,
      authorizeReplay: async (tx) => {
        await authorize(tx, actor, rule);
      },
    },
    async (c) => {
      await authorize(c.tx, actor, rule);
      // 两种登记均保护状态、负责人和版本。部分交付允许其他修订取得项目键共享锁。
      const before = await findProject(
        c.tx,
        projectId,
        kind === 'complete' ? 'update' : 'no key update',
      );
      const actingAs = await authorize(c.tx, actor, rule);
      if (before.version !== input.expectedVersion)
        throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
      requireActiveProject(before.status);
      if (kind === 'complete' && outstanding.length)
        throw new AppError('VALIDATION', '交付完成时不能登记新的未完成内容');
      const { preview, deliveredItems, warningItemIds } =
        await deliveryAssessment(c.tx, input, true);
      if (
        kind === 'complete' &&
        (preview.uncovered.length || preview.openOutstanding.length)
      )
        throw new AppError(
          'INVALID_STATE',
          '交付完成前须覆盖全部交付物，且不能有待履行的内容',
        );
      if (
        JSON.stringify(preview.warnings) !==
        JSON.stringify(input.acknowledgedWarnings)
      )
        throw new AppError('VALIDATION', '提示内容已变，请重新预览并确认');
      for (const ownerId of new Set(outstanding.map((i) => i.ownerId)))
        await assertActiveUser(c.tx, ownerId);
      const [record] = await c.tx
        .insert(projectDeliveries)
        .values({
          projectId,
          kind,
          deliveredItems,
          customerConclusion: input.customerConclusion,
          warnings: preview.warnings,
          warningItemIds,
          actorId: actor.userId,
          actingAs,
        })
        .returning({ id: projectDeliveries.id });
      if (!record) throw new AppError('INVALID_STATE', '未生成交付记录');
      if (outstanding.length)
        await c.tx.insert(deliveryOutstandingItems).values(
          outstanding.map((i) => ({
            ...i,
            projectId,
            createdByDeliveryId: record.id,
          })),
        );
      if (fulfilledOutstandingIds.length)
        await c.tx
          .update(deliveryOutstandingItems)
          .set({
            state: 'fulfilled',
            fulfilledByDeliveryId: record.id,
            version: sql`${deliveryOutstandingItems.version}+1`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(deliveryOutstandingItems.projectId, projectId),
              eq(deliveryOutstandingItems.state, 'open'),
              inArray(deliveryOutstandingItems.id, fulfilledOutstandingIds),
            ),
          );
      const after = {
        status:
          kind === 'complete' ? ('delivered' as const) : ('active' as const),
        version: before.version + 1,
      };
      await c.tx
        .update(scopes)
        .set({ ...after, updatedAt: new Date() })
        .where(eq(scopes.id, projectId));
      await c.audit({
        action: 'delivery.recordDelivery',
        objectType: 'scope',
        objectId: projectId,
        actingAs,
        before: { status: before.status, version: before.version },
        after: {
          ...after,
          deliveryId: record.id,
          kind,
          fulfilledOutstandingIds,
        },
      });
      return record;
    },
  );
}
export function listForProject(
  db: Db,
  actor: Actor,
  { projectId }: { projectId: string },
) {
  return db.transaction(
    async (tx) => {
      await authorize(tx, actor, canReadScope(projectId));
      await findProject(tx, projectId);
      const rows = await tx
        .select({
          ...getTableColumns(projectDeliveries),
          actorName: users.displayName,
        })
        .from(projectDeliveries)
        .innerJoin(users, eq(users.id, projectDeliveries.actorId))
        .where(eq(projectDeliveries.projectId, projectId))
        .orderBy(desc(projectDeliveries.createdAt), desc(projectDeliveries.id));
      const ids = new Set(
        rows.flatMap((r) => [
          ...r.deliveredItems.map((i) => i.deliverableId),
          ...r.warningItemIds,
        ]),
      );
      const readable = await tx
        .select({ id: workItems.id })
        .from(workItems)
        .where(
          and(inArray(workItems.id, [...ids]), await readableItems(tx, actor)),
        );
      const visible = new Set(readable.map((i) => i.id));
      const deliveries = rows.map(
        ({ warningItemIds, deliveredItems, warnings, ...record }) => ({
          ...record,
          deliveredItems: deliveredItems.filter((i) =>
            visible.has(i.deliverableId),
          ),
          warnings: warnings.filter((_, n) =>
            visible.has(warningItemIds[n] ?? ''),
          ),
        }),
      );
      const outstanding = await tx
        .select({
          ...getTableColumns(deliveryOutstandingItems),
          ownerName: users.displayName,
        })
        .from(deliveryOutstandingItems)
        .innerJoin(users, eq(users.id, deliveryOutstandingItems.ownerId))
        .where(eq(deliveryOutstandingItems.projectId, projectId))
        .orderBy(
          asc(deliveryOutstandingItems.createdAt),
          asc(deliveryOutstandingItems.id),
        );
      return {
        deliveries: await withLinkedRisks(
          tx,
          actor,
          'projectDeliveryId',
          deliveries,
        ),
        outstanding,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' },
  );
}
