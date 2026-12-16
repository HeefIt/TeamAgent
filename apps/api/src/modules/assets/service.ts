import { and, asc, eq, gt, ilike, inArray, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { capabilityEvidenceLinks } from '../capabilities/service.js';
import { users } from '../org/schema.js';
import { assertActiveUser } from '../org/service.js';
import { canReadScope } from '../scopes/rules.js';
import { products, scopes } from '../scopes/schema.js';
import {
  registerDeciderResolver,
  registerEvidenceAccess,
  registerSuggestionAcceptor,
} from '../suggestions/registry.js';
import type { SuggestionRow } from '../suggestions/schema.js';
import { createSuggestion } from '../suggestions/service.js';
import { canReadItem } from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';
import { activeMember, assetReviewers, canReviewAsset } from './rules.js';
import {
  type AssetStatus,
  assetCandidateSchema,
  assetReviews,
  assetStatuses,
  assets,
  mergedAssetCandidateSchema,
} from './schema.js';

export { assetReviewers } from './rules.js';
export type { AssetStatus } from './schema.js';

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}
function validation(message: string): never {
  throw new AppError('VALIDATION', message);
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) validation('资产信息不符合要求');
  return result.data;
}
async function allowed(q: Queryable, actor: Actor, rule: Rule) {
  try {
    await authorize(q, actor, rule);
    return true;
  } catch (e) {
    if (e instanceof AppError && e.code === 'INACCESSIBLE') return false;
    throw e;
  }
}
function privacy(checked?: boolean) {
  if (checked !== true)
    validation('请确认已检查描述中没有客户名称、报价和受限项目细节');
}
function restrictions(status: AssetStatus, text: string | null | undefined) {
  if (status === 'restricted' && !text?.trim())
    validation('受限资产必须填写限制原因');
}
function version(row: { version: number }, expected: number) {
  if (row.version !== expected)
    throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
}
async function load(q: Queryable, id: string, lock = false) {
  const query = q.select().from(assets).where(eq(assets.id, id));
  const [row] = await (lock ? query.for('update') : query);
  if (!row) inaccessible();
  return row;
}
async function canReadEvidence(q: Queryable, actor: Actor, ids: string[]) {
  const links = await capabilityEvidenceLinks(q, actor, ids);
  return ids.every((id) => links.has(id));
}
async function checkSources(
  q: Queryable,
  actor: Actor,
  candidate: z.infer<typeof assetCandidateSchema>,
) {
  if (candidate.sourceScopeId)
    await authorize(q, actor, canReadScope(candidate.sourceScopeId));
  if (candidate.sourceWorkItemId) {
    await authorize(q, actor, canReadItem(candidate.sourceWorkItemId));
    const [item] = await q
      .select({ scopeId: workItems.scopeId })
      .from(workItems)
      .where(eq(workItems.id, candidate.sourceWorkItemId));
    if (!item || item.scopeId !== candidate.sourceScopeId) inaccessible();
  }
  if (!(await canReadEvidence(q, actor, candidate.evidenceIds))) inaccessible();
}
const humanFields = z.object({
  status: z.enum(assetStatuses),
  productId: z.uuid().nullable().optional(),
  ownerId: z.uuid().optional(),
  locationText: z.string().max(20000).optional(),
  verificationText: z.string().max(20000).optional(),
  maturity: z.string().max(20000).optional(),
  restrictionsText: z.string().max(20000).nullable().optional(),
  reuseText: z.string().max(20000).optional(),
  confidentialityChecked: z.boolean().optional(),
});
const adjustedSchema = assetCandidateSchema
  .pick({
    name: true,
    category: true,
    purpose: true,
    scenarios: true,
    evidenceIds: true,
  })
  .partial()
  .extend({ evidenceIds: z.array(z.uuid()).max(1000).optional() })
  .extend(humanFields.shape)
  .strict();

async function acceptCandidate(
  c: CommandContext,
  s: SuggestionRow,
  adjusted: unknown | null,
) {
  const original = parse(mergedAssetCandidateSchema, s.content);
  const patch = parse(adjustedSchema, adjusted ?? {});
  privacy(patch.confidentialityChecked);
  restrictions(patch.status, patch.restrictionsText);
  const {
    name,
    category,
    purpose,
    scenarios,
    evidenceIds,
    confidentialityChecked: _checked,
    ...human
  } = patch;
  const candidate = parse(mergedAssetCandidateSchema, {
    ...original,
    ...(name !== undefined ? { name } : {}),
    ...(category !== undefined ? { category } : {}),
    ...(purpose !== undefined ? { purpose } : {}),
    ...(scenarios !== undefined ? { scenarios } : {}),
    ...(evidenceIds !== undefined ? { evidenceIds } : {}),
  });
  if (
    original.evidenceIds.some((id) => !s.evidenceIds.includes(id)) ||
    candidate.evidenceIds.some((id) => !original.evidenceIds.includes(id))
  )
    validation('依据必须来自本条候选');
  const actingAs = await authorize(
    c.tx,
    c.actor,
    canReviewAsset(original.sourceScopeId),
  );
  await checkSources(c.tx, c.actor, candidate);
  if (human.productId) {
    const [product] = await c.tx
      .select({ id: products.id })
      .from(products)
      .where(eq(products.id, human.productId));
    if (!product) validation('产品不存在');
  }
  const ownerId = human.ownerId ?? c.actor.userId;
  await assertActiveUser(c.tx, ownerId);
  const [after] = await c.tx
    .insert(assets)
    .values({
      ...candidate,
      ...human,
      ownerId,
    })
    .returning();
  if (!after) throw new AppError('INVALID_STATE', '保存资产失败');
  const [review] = await c.tx
    .insert(assetReviews)
    .values({
      assetId: after.id,
      reviewerId: c.actor.userId,
      fromStatus: null,
      toStatus: after.status,
      note: '人工审核收录',
    })
    .returning();
  await c.audit({
    action: 'asset.accept',
    objectType: 'asset',
    objectId: after.id,
    actingAs,
    before: null,
    after: { ...after, review },
  });
}

export const proposeSchema = assetCandidateSchema;
export async function propose(
  db: Db,
  actor: Actor,
  input: z.input<typeof proposeSchema>,
  key?: string,
) {
  const candidate = parse(proposeSchema, input);
  await authorize(db, actor, activeMember);
  await checkSources(db, actor, candidate);
  return runCommand(
    db,
    { name: 'asset.propose', actor, input: candidate, key },
    async (c) => {
      await authorize(c.tx, actor, activeMember);
      await checkSources(c.tx, actor, candidate);
      const suggestion = await createSuggestion(c, {
        kind: 'asset_candidate',
        subjectType: 'asset_candidate',
        subjectId: candidate.sourceScopeId ?? actor.userId,
        content: candidate,
        evidenceIds: candidate.evidenceIds,
        proposedBy: actor.userId,
        runId: null,
      });
      return {
        ...suggestion,
        similarAssets: await similarAssets(c.tx, candidate.name),
      };
    },
  );
}

function term(name: string) {
  return `%${name.trim().replace(/[\\%_]/g, '\\$&')}%`;
}
export async function similarAssets(
  q: Queryable,
  name: string,
): Promise<{ id: string; name: string; status: AssetStatus }[]> {
  if (!name.trim()) return [];
  return q
    .select({ id: assets.id, name: assets.name, status: assets.status })
    .from(assets)
    .where(ilike(assets.name, term(name)))
    .orderBy(asc(assets.name), asc(assets.id))
    .limit(20);
}
export async function assetsForIntake(q: Queryable): Promise<
  {
    id: string;
    name: string;
    productId: string | null;
    status: AssetStatus;
    restrictions: string | null;
  }[]
> {
  return q
    .select({
      id: assets.id,
      name: assets.name,
      productId: assets.productId,
      status: assets.status,
      restrictions: assets.restrictionsText,
    })
    .from(assets)
    .orderBy(asc(assets.name), asc(assets.id));
}

// 正式描述全团队可见。来源 ID 也必须投影，不能只隐藏来源名称。
async function view(
  q: Queryable,
  actor: Actor,
  row: typeof assets.$inferSelect,
) {
  const { sourceScopeId, sourceWorkItemId, evidenceIds, ...publicRow } = row;
  const [product] = row.productId
    ? await q
        .select({ name: products.name })
        .from(products)
        .where(eq(products.id, row.productId))
    : [];
  let sourceScope: { id: string; name: string } | null = null;
  if (sourceScopeId && (await allowed(q, actor, canReadScope(sourceScopeId)))) {
    const [scope] = await q
      .select({ id: scopes.id, name: scopes.name })
      .from(scopes)
      .where(eq(scopes.id, sourceScopeId));
    sourceScope = scope ?? null;
  }
  let sourceWorkItem: { id: string; title: string } | null = null;
  if (
    sourceWorkItemId &&
    (await allowed(q, actor, canReadItem(sourceWorkItemId)))
  ) {
    const [item] = await q
      .select({ id: workItems.id, title: workItems.title })
      .from(workItems)
      .where(eq(workItems.id, sourceWorkItemId));
    sourceWorkItem = item ?? null;
  }
  const links = await capabilityEvidenceLinks(q, actor, evidenceIds);
  return {
    ...publicRow,
    productName: product?.name ?? '未归类',
    sourceScope,
    sourceWorkItem,
    evidence: evidenceIds.map((id) => {
      const href = links.get(id);
      return href
        ? { id, href }
        : { restricted: true as const, text: '依据来自一条你无权查看的记录' };
    }),
    canReview: await allowed(q, actor, canReviewAsset(sourceScopeId)),
  };
}
export const listSchema = z
  .object({
    productId: z.uuid().optional(),
    status: z.enum(assetStatuses).optional(),
    q: z.string().trim().max(200).optional(),
    limit: z.number().int().min(1).max(100).default(20),
    cursor: z.uuid().optional(),
  })
  .strict();
export async function list(
  q: Queryable,
  actor: Actor,
  input: z.input<typeof listSchema>,
) {
  await authorize(q, actor, activeMember);
  const v = parse(listSchema, input);
  const rows = await q
    .select()
    .from(assets)
    .where(
      and(
        v.productId ? eq(assets.productId, v.productId) : undefined,
        v.status ? eq(assets.status, v.status) : undefined,
        v.cursor ? gt(assets.id, v.cursor) : undefined,
        v.q
          ? or(
              ilike(assets.name, term(v.q)),
              ilike(assets.purpose, term(v.q)),
              ilike(assets.scenarios, term(v.q)),
            )
          : undefined,
      ),
    )
    .orderBy(asc(assets.id))
    .limit(v.limit + 1);
  const items = await Promise.all(
    rows.slice(0, v.limit).map((r) => view(q, actor, r)),
  );
  const groups = new Map<
    string | null,
    { productId: string | null; productName: string; assets: typeof items }
  >();
  for (const item of items) {
    const group = groups.get(item.productId) ?? {
      productId: item.productId,
      productName: item.productName,
      assets: [],
    };
    group.assets.push(item);
    groups.set(item.productId, group);
  }
  return {
    items,
    groups: [...groups.values()].sort((a, b) =>
      a.productName.localeCompare(b.productName, 'zh-CN'),
    ),
    nextCursor: rows.length > v.limit ? (items.at(-1)?.id ?? null) : null,
  };
}
export async function get(q: Queryable, actor: Actor, input: { id: string }) {
  await authorize(q, actor, activeMember);
  const row = await load(q, input.id);
  const reviews = await q
    .select()
    .from(assetReviews)
    .where(eq(assetReviews.assetId, row.id))
    .orderBy(asc(assetReviews.createdAt), asc(assetReviews.id));
  const [owner] = await q
    .select({ name: users.displayName })
    .from(users)
    .where(eq(users.id, row.ownerId));
  const [replacedBy] = row.replacedById
    ? await q
        .select({ id: assets.id, name: assets.name })
        .from(assets)
        .where(eq(assets.id, row.replacedById))
    : [];
  const replaces = await q
    .select({ id: assets.id, name: assets.name })
    .from(assets)
    .where(eq(assets.replacedById, row.id))
    .orderBy(asc(assets.id));
  return {
    ...(await view(q, actor, row)),
    ownerName: owner?.name ?? '未知成员',
    reviews,
    replacedBy: replacedBy ?? null,
    replaces,
  };
}
export const reviewSchema = z
  .object({
    id: z.uuid(),
    expectedVersion: z.number().int().positive(),
    toStatus: z.enum(assetStatuses),
    note: z.string().max(20000),
    restrictions: z.string().max(20000).nullable().optional(),
    confidentialityChecked: z.boolean().optional(),
  })
  .strict();
export async function review(
  db: Db,
  actor: Actor,
  input: z.infer<typeof reviewSchema>,
  key?: string,
) {
  input = parse(reviewSchema, input);
  await authorize(
    db,
    actor,
    canReviewAsset((await load(db, input.id)).sourceScopeId),
  );
  privacy(input.confidentialityChecked);
  return runCommand(
    db,
    { name: 'asset.review', actor, input, key },
    async (c) => {
      const before = await load(c.tx, input.id, true);
      const actingAs = await authorize(
        c.tx,
        actor,
        canReviewAsset(before.sourceScopeId),
      );
      version(before, input.expectedVersion);
      if (before.replacedById && input.toStatus !== 'deprecated')
        validation('已被替代的资产不能恢复使用');
      const restrictionsText =
        input.restrictions === undefined
          ? before.restrictionsText
          : input.restrictions;
      restrictions(input.toStatus, restrictionsText);
      const [after] = await c.tx
        .update(assets)
        .set({
          status: input.toStatus,
          restrictionsText,
          lastReviewedAt: new Date(),
          version: before.version + 1,
        })
        .where(eq(assets.id, before.id))
        .returning();
      const [reviewRow] = await c.tx
        .insert(assetReviews)
        .values({
          assetId: before.id,
          reviewerId: actor.userId,
          fromStatus: before.status,
          toStatus: input.toStatus,
          note: input.note,
        })
        .returning();
      await c.audit({
        action: 'asset.review',
        objectType: 'asset',
        objectId: before.id,
        actingAs,
        before,
        after: { ...after, review: reviewRow },
      });
      return { id: before.id, version: before.version + 1 };
    },
  );
}
export const replaceSchema = z
  .object({
    id: z.uuid(),
    byId: z.uuid(),
    expectedVersion: z.number().int().positive(),
  })
  .strict();
export async function replace(
  db: Db,
  actor: Actor,
  input: z.infer<typeof replaceSchema>,
  key?: string,
) {
  input = parse(replaceSchema, input);
  await authorize(
    db,
    actor,
    canReviewAsset((await load(db, input.id)).sourceScopeId),
  );
  return runCommand(
    db,
    { name: 'asset.replace', actor, input, key },
    async (c) => {
      // 替代关系串行建立，避免两个相反方向的并发替代产生环；不锁项目。
      await c.tx.execute(
        sql`select pg_advisory_xact_lock(hashtext('asset:replacement'))`,
      );
      const locked = await c.tx
        .select()
        .from(assets)
        .where(inArray(assets.id, [input.id, input.byId]))
        .orderBy(asc(assets.id))
        .for('update');
      const before = locked.find((r) => r.id === input.id);
      const target = locked.find((r) => r.id === input.byId);
      if (!before || !target) inaccessible();
      const actingAs = await authorize(
        c.tx,
        actor,
        canReviewAsset(before.sourceScopeId),
      );
      version(before, input.expectedVersion);
      if (
        before.id === target.id ||
        before.replacedById ||
        target.status === 'deprecated' ||
        target.replacedById
      )
        validation('请选择尚未弃用且未被替代的其他资产');
      const [after] = await c.tx
        .update(assets)
        .set({
          replacedById: target.id,
          status: 'deprecated',
          lastReviewedAt: new Date(),
          version: before.version + 1,
        })
        .where(eq(assets.id, before.id))
        .returning();
      const [reviewRow] = await c.tx
        .insert(assetReviews)
        .values({
          assetId: before.id,
          reviewerId: actor.userId,
          fromStatus: before.status,
          toStatus: 'deprecated',
          note: '由新资产替代',
        })
        .returning();
      await c.audit({
        action: 'asset.replace',
        objectType: 'asset',
        objectId: before.id,
        actingAs,
        before,
        after: { ...after, review: reviewRow },
      });
      return { id: before.id, version: before.version + 1 };
    },
  );
}

registerDeciderResolver('asset_candidate', async (q, s) => {
  const candidate = mergedAssetCandidateSchema.safeParse(s.content);
  if (
    !candidate.success ||
    candidate.data.evidenceIds.some((id) => !s.evidenceIds.includes(id))
  )
    return [];
  return assetReviewers(q, candidate.data.sourceScopeId);
});
registerSuggestionAcceptor('asset_candidate', acceptCandidate);
registerEvidenceAccess('asset_candidate', canReadEvidence);
