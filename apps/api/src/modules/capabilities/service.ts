import {
  and,
  asc,
  eq,
  gt,
  ilike,
  inArray,
  lte,
  ne,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import { z } from 'zod';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { getSetting } from '../../core/settings.js';
import { systemActor } from '../jobs/reminders.js';
import { domains, groups, users } from '../org/schema.js';
import { directLeads, otherActiveRoleHolders } from '../org/service.js';
import { workRecords } from '../records/schema.js';
import { visibleRecordsWhere } from '../records/visibility.js';
import {
  registerDeciderResolver,
  registerEvidenceAccess,
  registerSuggestionAcceptor,
} from '../suggestions/registry.js';
import type { SuggestionRow } from '../suggestions/schema.js';
import { canReadItem } from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';
import {
  canReadCapabilities,
  canReadGroupCapabilities,
  canReviewCapabilities,
  canSearchCapabilities,
} from './rules.js';
import {
  type CapabilitySearchHit,
  type CapabilityStatus,
  capabilities,
  capabilityCorrections,
  capabilityEvidence,
  type EvidenceView,
  reviewerStatuses,
} from './schema.js';

export type {
  CapabilitySearchHit,
  CapabilityStatus,
  EvidenceView,
} from './schema.js';

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}
function validation(message: string): never {
  throw new AppError('VALIDATION', message);
}
function capabilityWriteError(error: unknown): never {
  const cause = error instanceof Error && error.cause ? error.cause : error;
  if (
    typeof cause === 'object' &&
    cause !== null &&
    'code' in cause &&
    cause.code === '23505' &&
    'constraint' in cause &&
    cause.constraint === 'capabilities_user_name_unique'
  )
    validation('该成员已有同名能力，请核对后更新原记录');
  throw error;
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) validation('能力信息不符合要求');
  return result.data;
}
async function allowed(q: Queryable, actor: Actor, rule: Rule) {
  try {
    await authorize(q, actor, rule);
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'INACCESSIBLE')
      return false;
    throw error;
  }
}
async function load(q: Queryable, id: string, lock = false) {
  const query = q.select().from(capabilities).where(eq(capabilities.id, id));
  const [row] = await (lock ? query.for('update') : query);
  if (!row) inaccessible();
  return row;
}
function checkPrivacy(checked: boolean | undefined) {
  if (checked !== true)
    validation('请确认已检查描述中没有客户名称、报价和受限项目细节');
}
function checkVersion(row: { version: number }, expectedVersion: number) {
  if (row.version !== expectedVersion)
    throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
}
function normalizedName(name: string) {
  return name.replace(/\s/g, '').toLowerCase();
}
function sameName(name: string) {
  return sql`lower(regexp_replace(${capabilities.name}, '\\s', '', 'g')) = ${normalizedName(name)}`;
}

export async function capabilityReviewers(
  q: Queryable,
  userId: string,
): Promise<string[]> {
  const leads = await directLeads(q, userId);
  return leads.length ? leads : otherActiveRoleHolders(q, 'admin', userId);
}

type Source = { sourceKind: 'work_record' | 'work_item'; sourceId: string };
async function sourcesOf(q: Queryable, ids: string[]): Promise<Source[]> {
  if (!ids.length) return [];
  const records = await q
    .select({ sourceId: workRecords.id })
    .from(workRecords)
    .where(inArray(workRecords.id, ids));
  const items = await q
    .select({ sourceId: workItems.id })
    .from(workItems)
    .where(inArray(workItems.id, ids));
  return [
    ...records.map((r) => ({ ...r, sourceKind: 'work_record' as const })),
    ...items.map((i) => ({ ...i, sourceKind: 'work_item' as const })),
  ].sort(
    (a, b) =>
      a.sourceKind.localeCompare(b.sourceKind) ||
      a.sourceId.localeCompare(b.sourceId),
  );
}

async function evidenceViews(
  q: Queryable,
  actor: Actor,
  sources: Source[],
): Promise<EvidenceView[]> {
  const recordIds = sources
    .filter((s) => s.sourceKind === 'work_record')
    .map((s) => s.sourceId);
  const records = recordIds.length
    ? await q
        .select({
          id: workRecords.id,
          date: workRecords.workDate,
        })
        .from(workRecords)
        .where(
          and(
            inArray(workRecords.id, recordIds),
            await visibleRecordsWhere(q, actor),
          ),
        )
    : [];
  const recordMap = new Map(records.map((r) => [r.id, r]));
  const result: EvidenceView[] = [];
  for (const source of sources) {
    if (source.sourceKind === 'work_record') {
      const record = recordMap.get(source.sourceId);
      if (record) {
        result.push({
          kind: 'work_record',
          id: record.id,
          title: `${record.date} 工作记录`,
        });
        continue;
      }
    } else if (await allowed(q, actor, canReadItem(source.sourceId))) {
      const [item] = await q
        .select({ id: workItems.id, title: workItems.title })
        .from(workItems)
        .where(eq(workItems.id, source.sourceId));
      if (item) {
        result.push({ kind: 'work_item', id: item.id, title: item.title });
        continue;
      }
    }
    // 无权来源的 ID、标题和链接都不能透出。
    result.push({ restricted: true, text: '依据来自一条你无权查看的记录' });
  }
  return result;
}

async function canReadCandidateEvidence(
  q: Queryable,
  actor: Actor,
  ids: string[],
) {
  const sources = await sourcesOf(q, ids);
  if (!ids.length || sources.length !== new Set(ids).size) return false;
  return (await evidenceViews(q, actor, sources)).every(
    (v) => !('restricted' in v),
  );
}

// 建议页面和正式记录共用来源权限；链接只由权限过滤后的来源生成。
export async function capabilityEvidenceLinks(
  q: Queryable,
  actor: Actor,
  ids: string[],
) {
  const sources = await sourcesOf(q, ids);
  const views = await evidenceViews(q, actor, sources);
  const links = new Map<string, string>();
  const recordIds = views
    .filter((v) => !('restricted' in v) && v.kind === 'work_record')
    .map((v) => ('id' in v ? v.id : ''));
  const records = recordIds.length
    ? await q
        .select({
          id: workRecords.id,
          ownerId: workRecords.ownerId,
          date: workRecords.workDate,
        })
        .from(workRecords)
        .where(
          and(
            inArray(workRecords.id, recordIds),
            await visibleRecordsWhere(q, actor),
          ),
        )
    : [];
  for (const r of records)
    links.set(r.id, `#/records/feedback/${r.ownerId}/${r.date}/${r.id}`);
  for (const v of views)
    if (!('restricted' in v) && v.kind === 'work_item')
      links.set(v.id, `#/workitems/${v.id}`);
  return links;
}

export async function existingCapabilityReview(
  q: Queryable,
  s: SuggestionRow,
): Promise<{ status: CapabilityStatus; version: number } | null> {
  if (
    s.subjectType !== 'user' ||
    !s.content ||
    typeof s.content !== 'object' ||
    !('name' in s.content) ||
    typeof s.content.name !== 'string'
  )
    return null;
  const [row] = await q
    .select({ status: capabilities.status, version: capabilities.version })
    .from(capabilities)
    .where(and(eq(capabilities.userId, s.subjectId), sameName(s.content.name)));
  return row ?? null;
}

const candidateSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    domain: z.string().trim().max(200),
    scope: z.string().max(20000),
    experience: z.string().max(20000),
    independentScope: z.string().max(20000),
    limits: z.string().max(20000),
    lastEvidenceDate: z.iso.date(),
    evidenceIds: z.array(z.uuid()).min(1),
  })
  .strict();
const adjustedSchema = candidateSchema
  .partial()
  .extend({
    evidenceIds: z.array(z.uuid()).min(1).max(1000).optional(),
    status: z.enum(reviewerStatuses).optional(),
    confidentialityChecked: z.boolean().optional(),
    // 版本元数据由采纳时统一检查，缺失或格式不符也应报告 STALE_VERSION。
    capabilityVersion: z.unknown().optional(),
  })
  .strict();

async function acceptCandidate(
  c: CommandContext,
  suggestion: SuggestionRow,
  adjusted: unknown | null,
) {
  if (suggestion.subjectType !== 'user') validation('能力候选必须对应成员');
  const patch = parse(adjustedSchema, adjusted ?? {});
  checkPrivacy(patch.confidentialityChecked);
  const original = parse(candidateSchema, suggestion.content);
  const {
    status: selectedStatus,
    confidentialityChecked: _checked,
    capabilityVersion,
    ...changes
  } = patch;
  const candidate = parse(candidateSchema, { ...original, ...changes });
  if (candidate.evidenceIds.some((id) => !suggestion.evidenceIds.includes(id)))
    validation('依据必须来自本条候选');
  const sources = await sourcesOf(c.tx, candidate.evidenceIds);
  if (sources.length !== new Set(candidate.evidenceIds).size)
    validation('能力依据不存在');
  if (
    (await evidenceViews(c.tx, c.actor, sources)).some((v) => 'restricted' in v)
  )
    inaccessible();
  const actingAs = await authorize(
    c.tx,
    c.actor,
    canReviewCapabilities(suggestion.subjectId),
  );
  let domainId: string | null = null;
  if (candidate.domain) {
    const [domain] = await c.tx
      .select({ id: domains.id })
      .from(domains)
      .where(eq(domains.name, candidate.domain));
    if (!domain) validation('请使用已登记的专业领域名称');
    domainId = domain.id;
  }
  // 同一成员同名能力的候选串行采纳，避免首次建立时的竞态；不是项目锁。
  await c.tx.execute(
    sql`select pg_advisory_xact_lock(hashtext(${`capability:${suggestion.subjectId}:${normalizedName(original.name)}`}))`,
  );
  const [before] = await c.tx
    .select()
    .from(capabilities)
    .where(
      and(
        eq(capabilities.userId, suggestion.subjectId),
        sameName(original.name),
      ),
    )
    .for('update');
  // 候选和正式能力各自有版本。行锁串行写入，读取时的版本识别过期审核。
  if (
    (before && capabilityVersion !== before.version) ||
    (!before && capabilityVersion != null)
  )
    throw new AppError('STALE_VERSION', '能力记录已被修改，请刷新并重新审核');
  const status = selectedStatus ?? before?.status;
  if (!status) validation('新增能力必须由审核人选择状态');
  const values = {
    userId: suggestion.subjectId,
    name: candidate.name,
    domainId,
    scopeText: candidate.scope,
    experienceText: candidate.experience,
    independentScope: candidate.independentScope,
    limitsText: candidate.limits,
    status,
    lastVerifiedAt: new Date(`${candidate.lastEvidenceDate}T00:00:00+08:00`),
    confirmedBy: c.actor.userId,
    confirmedAt: new Date(),
  };
  const [after] = before
    ? await c.tx
        .update(capabilities)
        .set({ ...values, version: before.version + 1 })
        .where(eq(capabilities.id, before.id))
        .returning()
        .catch(capabilityWriteError)
    : await c.tx
        .insert(capabilities)
        .values(values)
        .returning()
        .catch(capabilityWriteError);
  if (!after) throw new AppError('INVALID_STATE', '保存能力失败');
  const evidenceBefore = before
    ? await c.tx
        .select()
        .from(capabilityEvidence)
        .where(eq(capabilityEvidence.capabilityId, before.id))
    : [];
  await c.tx
    .insert(capabilityEvidence)
    .values(sources.map((s) => ({ ...s, capabilityId: after.id })))
    .onConflictDoNothing();
  const evidenceAfter = await c.tx
    .select()
    .from(capabilityEvidence)
    .where(eq(capabilityEvidence.capabilityId, after.id));
  await c.audit({
    action: 'capability.accept',
    objectType: 'capability',
    objectId: after.id,
    actingAs,
    before: before ? { ...before, evidence: evidenceBefore } : null,
    after: { ...after, evidence: evidenceAfter },
  });
}

export const pageSchema = z
  .object({
    limit: z.number().int().min(1).max(100).default(20),
    cursor: z.uuid().optional(),
  })
  .strict();
type Page = { limit?: number; cursor?: string };

async function list(q: Queryable, actor: Actor, where: SQL, input: Page) {
  const { limit, cursor } = parse(pageSchema, input);
  const rows = await q
    .select({
      capability: capabilities,
      userName: users.displayName,
      departed: sql<boolean>`${users.status} = 'departed'`,
      domain: domains.name,
    })
    .from(capabilities)
    .innerJoin(users, eq(users.id, capabilities.userId))
    .leftJoin(domains, eq(domains.id, capabilities.domainId))
    .where(and(where, cursor ? gt(capabilities.id, cursor) : undefined))
    .orderBy(asc(capabilities.id))
    .limit(limit + 1);
  const items = await Promise.all(
    rows.slice(0, limit).map(async (r) => {
      const sources = await q
        .select({
          sourceId: capabilityEvidence.sourceId,
          sourceKind: capabilityEvidence.sourceKind,
        })
        .from(capabilityEvidence)
        .where(eq(capabilityEvidence.capabilityId, r.capability.id))
        .orderBy(
          asc(capabilityEvidence.sourceKind),
          asc(capabilityEvidence.sourceId),
        );
      const corrections = await q
        .select()
        .from(capabilityCorrections)
        .where(eq(capabilityCorrections.capabilityId, r.capability.id))
        .orderBy(asc(capabilityCorrections.id));
      const [reviewer] = await q
        .select({ name: users.displayName })
        .from(users)
        .where(eq(users.id, r.capability.confirmedBy));
      return {
        ...r.capability,
        userName: r.userName,
        departed: r.departed,
        domain: r.domain,
        confirmedByName: reviewer?.name ?? '未知审核人',
        evidence: await evidenceViews(q, actor, sources),
        corrections,
        evidenceLinks: Object.fromEntries(
          await capabilityEvidenceLinks(
            q,
            actor,
            sources.map((s) => s.sourceId),
          ),
        ),
        canEdit: await allowed(
          q,
          actor,
          canReviewCapabilities(r.capability.userId),
        ),
        canRequestCorrection: actor.userId === r.capability.userId,
      };
    }),
  );
  return {
    items,
    nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}

export async function forUser(
  q: Queryable,
  actor: Actor,
  input: Page & { userId: string },
) {
  const [user] = await q
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, input.userId));
  if (!user) inaccessible();
  await authorize(q, actor, canReadCapabilities(user.id));
  return list(q, actor, eq(capabilities.userId, user.id), {
    limit: input.limit,
    cursor: input.cursor,
  });
}
export async function mine(q: Queryable, actor: Actor, input: Page = {}) {
  return forUser(q, actor, { ...input, userId: actor.userId });
}
export async function forGroup(
  q: Queryable,
  actor: Actor,
  input: Page & { groupId: string },
) {
  const [group] = await q
    .select({ id: groups.id })
    .from(groups)
    .where(eq(groups.id, input.groupId));
  if (!group) inaccessible();
  await authorize(q, actor, canReadGroupCapabilities(input.groupId));
  return list(q, actor, eq(users.groupId, input.groupId), {
    limit: input.limit,
    cursor: input.cursor,
  });
}

export const searchSchema = z
  .object({
    q: z.string().trim().min(1).max(200),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .strict();
const descriptionFields = {
  scope: capabilities.scopeText,
  experience: capabilities.experienceText,
  independentScope: capabilities.independentScope,
  limits: capabilities.limitsText,
};
function describeCapability(
  fields: Record<keyof typeof descriptionFields, string>,
) {
  return [
    `适用范围：${fields.scope}`,
    `已有经验：${fields.experience}`,
    `独立承担范围：${fields.independentScope}`,
    `限制与未验证事项：${fields.limits}`,
  ].join('\n');
}

export async function search(
  q: Queryable,
  actor: Actor,
  input: { q: string; limit?: number; offset?: number },
): Promise<CapabilitySearchHit[]> {
  await authorize(q, actor, canSearchCapabilities);
  const values = parse(searchSchema, input);
  const term = `%${values.q.replace(/[\\%_]/g, '\\$&')}%`;
  // 明确投影：反查查询不连接来源表，也不返回依据 ID 或来源标题。
  const rows = await q
    .select({
      userId: users.id,
      name: users.displayName,
      departed: sql<boolean>`${users.status} = 'departed'`,
      capability: capabilities.name,
      ...descriptionFields,
      evidenceCount: sql<number>`(select count(*)::int from capability_evidence e where e.capability_id = ${capabilities.id})`,
      evidenceKinds: sql<
        string[]
      >`array(select distinct e.source_kind from capability_evidence e where e.capability_id = ${capabilities.id} order by e.source_kind)`,
    })
    .from(capabilities)
    .innerJoin(users, eq(users.id, capabilities.userId))
    .where(
      or(
        ilike(capabilities.name, term),
        ilike(capabilities.scopeText, term),
        ilike(capabilities.experienceText, term),
      ),
    )
    .orderBy(
      asc(users.displayName),
      asc(users.id),
      asc(capabilities.name),
      asc(capabilities.id),
    )
    .limit(values.limit)
    .offset(values.offset);
  return rows.map(
    ({ scope, experience, independentScope, limits, ...hit }) => ({
      ...hit,
      description: describeCapability({
        scope,
        experience,
        independentScope,
        limits,
      }),
    }),
  );
}

export const updateSchema = z
  .object({
    id: z.uuid(),
    expectedVersion: z.number().int().positive(),
    name: z.string().trim().min(1).max(200).optional(),
    domainId: z.uuid().nullable().optional(),
    scopeText: z.string().max(20000).optional(),
    experienceText: z.string().max(20000).optional(),
    independentScope: z.string().max(20000).optional(),
    limitsText: z.string().max(20000).optional(),
    status: z.enum(reviewerStatuses).optional(),
    lastEvidenceDate: z.iso.date().optional(),
    confidentialityChecked: z.boolean().optional(),
  })
  .strict();
export async function update(
  db: Db,
  actor: Actor,
  input: z.infer<typeof updateSchema>,
  key?: string,
) {
  input = parse(updateSchema, input);
  await authorize(
    db,
    actor,
    canReviewCapabilities((await load(db, input.id)).userId),
  );
  checkPrivacy(input.confidentialityChecked);
  return runCommand(
    db,
    { name: 'capability.update', actor, input, key },
    async (c) => {
      const before = await load(c.tx, input.id, true);
      const actingAs = await authorize(
        c.tx,
        actor,
        canReviewCapabilities(before.userId),
      );
      checkVersion(before, input.expectedVersion);
      const {
        id,
        expectedVersion: _version,
        confidentialityChecked: _checked,
        lastEvidenceDate,
        ...changes
      } = input;
      if (changes.domainId) {
        const [domain] = await c.tx
          .select({ id: domains.id })
          .from(domains)
          .where(eq(domains.id, changes.domainId));
        if (!domain) validation('专业领域不存在');
      }
      if (changes.name) {
        const [duplicate] = await c.tx
          .select({ id: capabilities.id })
          .from(capabilities)
          .where(
            and(
              eq(capabilities.userId, before.userId),
              sameName(changes.name),
              ne(capabilities.id, id),
            ),
          );
        if (duplicate) validation('该成员已有同名能力');
      }
      const [after] = await c.tx
        .update(capabilities)
        .set({
          ...changes,
          version: before.version + 1,
          confirmedBy: actor.userId,
          confirmedAt: new Date(),
          ...(lastEvidenceDate
            ? { lastVerifiedAt: new Date(`${lastEvidenceDate}T00:00:00+08:00`) }
            : {}),
        })
        .where(eq(capabilities.id, id))
        .returning()
        .catch(capabilityWriteError);
      if (!after) inaccessible();
      await c.audit({
        action: 'capability.update',
        objectType: 'capability',
        objectId: id,
        actingAs,
        before,
        after,
      });
      return { id, version: after.version };
    },
  );
}

export const correctionSchema = z
  .object({ capabilityId: z.uuid(), text: z.string().trim().min(1).max(20000) })
  .strict();
export async function requestCorrection(
  db: Db,
  actor: Actor,
  input: z.infer<typeof correctionSchema>,
  key?: string,
) {
  input = parse(correctionSchema, input);
  const check = async (q: Queryable) => {
    const row = await load(q, input.capabilityId);
    await authorize(q, actor, canReadCapabilities(row.userId));
    if (row.userId !== actor.userId) inaccessible();
  };
  await check(db);
  return runCommand(
    db,
    { name: 'capability.requestCorrection', actor, input, key },
    async (c) => {
      await check(c.tx);
      const [after] = await c.tx
        .insert(capabilityCorrections)
        .values({ ...input, requesterId: actor.userId })
        .returning();
      if (!after) throw new AppError('INVALID_STATE', '提交更正失败');
      const actingAs = await authorize(c.tx, actor, async () => 'self');
      await c.audit({
        action: 'capability.requestCorrection',
        objectType: 'capability_correction',
        objectId: after.id,
        actingAs,
        before: null,
        after,
      });
      await c.notify(
        (await capabilityReviewers(c.tx, actor.userId)).map((recipientId) => ({
          recipientId,
          kind: 'capability_correction',
          title: '能力记录收到更正申请',
          objectType: 'capability',
          objectId: input.capabilityId,
          dedupeKey: `capability_correction:${after.id}`,
        })),
      );
      return { id: after.id };
    },
  );
}
export const handleSchema = z
  .object({ id: z.uuid(), result: z.string().trim().min(1).max(20000) })
  .strict();
export async function handleCorrection(
  db: Db,
  actor: Actor,
  input: z.infer<typeof handleSchema>,
  key?: string,
) {
  input = parse(handleSchema, input);
  const check = async (q: Queryable, lock = false) => {
    const query = q
      .select()
      .from(capabilityCorrections)
      .where(eq(capabilityCorrections.id, input.id));
    const [row] = await (lock ? query.for('update') : query);
    if (!row) inaccessible();
    const capability = await load(q, row.capabilityId);
    const actingAs = await authorize(
      q,
      actor,
      canReviewCapabilities(capability.userId),
    );
    return { row, actingAs };
  };
  await check(db);
  return runCommand(
    db,
    { name: 'capability.handleCorrection', actor, input, key },
    async (c) => {
      const { row: before, actingAs } = await check(c.tx, true);
      if (before.status !== 'pending')
        throw new AppError('INVALID_STATE', '更正申请已经处理');
      const [after] = await c.tx
        .update(capabilityCorrections)
        .set({
          status: 'handled',
          handledBy: actor.userId,
          result: input.result,
        })
        .where(eq(capabilityCorrections.id, input.id))
        .returning();
      if (!after) inaccessible();
      await c.audit({
        action: 'capability.handleCorrection',
        objectType: 'capability_correction',
        objectId: after.id,
        actingAs,
        before,
        after,
      });
      await c.notify([
        {
          recipientId: before.requesterId,
          kind: 'capability_correction_handled',
          title: '能力更正申请已处理',
          objectType: 'capability',
          objectId: before.capabilityId,
          dedupeKey: `capability_correction_handled:${before.id}`,
        },
      ]);
      return { id: after.id };
    },
  );
}

export async function recheckCapabilities(db: Db, now: Date) {
  await runCommand(
    db,
    {
      name: 'job.capability_recheck',
      actor: systemActor,
      actorType: 'system',
      input: { now: now.toISOString() },
    },
    async (c) => {
      const days = Number(await getSetting(c.tx, 'review_cycle_days'));
      if (!Number.isSafeInteger(days) || days <= 0)
        validation('能力复核周期配置不正确');
      const cutoff = new Date(now.getTime() - days * 86400_000);
      const rows = await c.tx
        .select()
        .from(capabilities)
        .where(
          and(
            ne(capabilities.status, 'needs_recheck'),
            lte(capabilities.lastVerifiedAt, cutoff),
          ),
        )
        .orderBy(asc(capabilities.id))
        .for('update');
      for (const before of rows) {
        const [after] = await c.tx
          .update(capabilities)
          .set({ status: 'needs_recheck', version: before.version + 1 })
          .where(eq(capabilities.id, before.id))
          .returning();
        if (!after) inaccessible();
        await c.audit({
          action: 'job.capability_recheck',
          objectType: 'capability',
          objectId: before.id,
          actingAs: 'self',
          before,
          after,
        });
        await c.notify(
          (await capabilityReviewers(c.tx, before.userId)).map(
            (recipientId) => ({
              recipientId,
              kind: 'capability_recheck',
              title: '能力记录需要重新确认',
              objectType: 'capability',
              objectId: before.id,
              dedupeKey: `capability_recheck:${before.id}:${after.version}`,
            }),
          ),
        );
      }
    },
  );
}

export async function singlePointCapabilities(
  q: Queryable,
  eligibleIds?: string[],
): Promise<{ capability: string; domainId: string | null; userId: string }[]> {
  return q
    .select({
      capability: sql<string>`min(${capabilities.name})`,
      domainId: capabilities.domainId,
      userId: sql<string>`min(${capabilities.userId}::text)`,
    })
    .from(capabilities)
    .innerJoin(users, eq(users.id, capabilities.userId))
    .where(
      and(
        eq(users.status, 'active'),
        eq(capabilities.status, 'independent'),
        eligibleIds && inArray(capabilities.id, eligibleIds),
      ),
    )
    .groupBy(
      sql`lower(regexp_replace(${capabilities.name}, '\\s', '', 'g'))`,
      capabilities.domainId,
    )
    .having(sql`count(distinct ${capabilities.userId}) = 1`);
}
export async function confirmedCapabilitySummariesOf(
  q: Queryable,
  userIds: string[],
) {
  if (!userIds.length) return [];
  const rows = await q
    .select({
      id: capabilities.id,
      name: capabilities.name,
      status: capabilities.status,
      userId: capabilities.userId,
      ...descriptionFields,
    })
    .from(capabilities)
    .innerJoin(users, eq(users.id, capabilities.userId))
    .where(
      and(inArray(capabilities.userId, userIds), eq(users.status, 'active')),
    )
    .orderBy(asc(capabilities.name), asc(capabilities.id));
  return rows.map(
    ({ scope, experience, independentScope, limits, ...row }) => ({
      ...row,
      description: describeCapability({
        scope,
        experience,
        independentScope,
        limits,
      }),
    }),
  );
}

export async function confirmedCapabilitiesOf(q: Queryable, userIds: string[]) {
  const result = new Map<
    string,
    { id: string; name: string; status: CapabilityStatus }[]
  >();
  for (const {
    userId,
    id,
    name,
    status,
  } of await confirmedCapabilitySummariesOf(q, userIds)) {
    const list = result.get(userId) ?? [];
    list.push({ id, name, status });
    result.set(userId, list);
  }
  return result;
}

// API router 与 worker 的 jobs/definitions 都加载本模块。测试可在启动加载后覆盖注册。
registerDeciderResolver('capability_candidate', (q, s) =>
  s.subjectType === 'user'
    ? capabilityReviewers(q, s.subjectId)
    : Promise.resolve([]),
);
registerSuggestionAcceptor('capability_candidate', acceptCandidate);
registerEvidenceAccess('capability_candidate', canReadCandidateEvidence);
