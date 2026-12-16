import { and, asc, eq, gt, inArray, lte, or } from 'drizzle-orm';
import { z } from 'zod';
import type { AgentCommandContext } from '../../core/agent/command.js';
import { type AiFeature, aiEnabled } from '../../core/agent/flags.js';
import { agentRuns } from '../../core/agent/schema.js';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import { todayInShanghai } from '../../core/calendar.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import {
  capabilityEvidenceLinks,
  existingCapabilityReview,
} from '../capabilities/service.js';
import { canReadDraftSources, readableScopeNames } from '../intake/access.js';
import { intakeDrafts } from '../intake/schema.js';
import { workRecords } from '../records/schema.js';
import { visibleRecordsWhere } from '../records/visibility.js';
import { suggestionHandlers } from './registry.js';
import {
  agentSuggestions,
  type SuggestionKind,
  type SuggestionRow,
  suggestionKinds,
} from './schema.js';

export type NewSuggestion = {
  kind: SuggestionKind;
  subjectType: string;
  subjectId: string;
  content: unknown;
  evidenceIds: string[];
  runId: string | null;
  proposedBy: string | null;
};

const suggestionFeatures = {
  capability_candidate: 'capability_mining',
  asset_candidate: 'capability_mining',
  intake_adjustment: 'intake',
  risk_candidate: 'risk_assist',
} as const satisfies Record<SuggestionKind, AiFeature>;

const newSuggestionSchema = z
  .object({
    kind: z.enum(suggestionKinds),
    subjectType: z.string().trim().min(1).max(100),
    subjectId: z.uuid(),
    content: z
      .unknown()
      .refine((v) => v !== undefined && v !== null, '建议内容不能为空'),
    evidenceIds: z.array(z.uuid()).max(1000),
    runId: z.uuid().nullable(),
    proposedBy: z.uuid().nullable(),
  })
  .strict();

const minedSuggestionSchema = newSuggestionSchema.extend({
  evidenceIds: z.array(z.uuid()),
});

export async function createSuggestion(
  c: AgentCommandContext | CommandContext,
  s: NewSuggestion,
): Promise<{ id: string }> {
  const schema =
    !('actor' in c) && suggestionFeatures[s.kind] === 'capability_mining'
      ? minedSuggestionSchema
      : newSuggestionSchema;
  const values = schema.parse(s);
  const [after] = await c.tx
    .insert(agentSuggestions)
    .values(values)
    .returning();
  if (!after) throw new AppError('INVALID_STATE', '创建建议失败');
  const event = {
    action: 'suggestion.create',
    objectType: 'agent_suggestion',
    objectId: after.id,
    before: null,
    after,
  };
  if ('actor' in c) {
    const actingAs = await authorize(c.tx, c.actor, async () => 'member');
    await c.audit({ ...event, actingAs });
  } else {
    await c.audit(event);
  }
  return { id: after.id };
}

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}

function isSubject(actor: Actor, s: SuggestionRow) {
  return s.subjectType === 'user' && s.subjectId === actor.userId;
}

function accessRule(s: SuggestionRow, mode: 'read' | 'decide'): Rule {
  return async (q, actor) => {
    const handlers = suggestionHandlers(s.kind);
    if (
      !handlers.canReadEvidence ||
      !(await handlers.canReadEvidence(q, actor, s.evidenceIds))
    )
      return null;
    if (mode === 'read' && isSubject(actor, s)) return 'self';
    const ids = await handlers.resolveDeciders?.(q, s);
    return ids?.includes(actor.userId) ? 'member' : null;
  };
}

async function authorizeSuggestion(
  q: Queryable,
  actor: Actor,
  s: SuggestionRow,
  mode: 'read' | 'decide',
) {
  const actingAs = await authorize(q, actor, accessRule(s, mode));
  if (s.kind === 'intake_adjustment') {
    if (!s.runId || s.subjectType !== 'intake_assessment') {
      if (mode === 'decide')
        throw new AppError('INVALID_STATE', '建议缺少对应的承接评估草稿');
      inaccessible();
    }
    const [source] = await q
      .select({ ids: agentRuns.sourceIds })
      .from(intakeDrafts)
      .innerJoin(agentRuns, eq(agentRuns.id, intakeDrafts.runId))
      .where(
        and(
          eq(intakeDrafts.runId, s.runId),
          eq(intakeDrafts.assessmentId, s.subjectId),
        ),
      );
    if (
      !source ||
      !(await canReadDraftSources(
        q,
        actor,
        source.ids,
        await readableScopeNames(q, actor),
      ))
    )
      inaccessible();
  }
  return actingAs;
}
async function allowed(
  q: Queryable,
  actor: Actor,
  s: SuggestionRow,
  mode: 'read' | 'decide',
) {
  try {
    await authorizeSuggestion(q, actor, s, mode);
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'INACCESSIBLE')
      return false;
    throw error;
  }
}

async function load(q: Queryable, id: string, lock = false) {
  const query = q
    .select()
    .from(agentSuggestions)
    .where(eq(agentSuggestions.id, id));
  const [s] = await (lock ? query.for('update') : query);
  if (!s) inaccessible();
  return s;
}

export async function readableRecordLinks(
  q: Queryable,
  actor: Actor,
  ids: string[],
) {
  const records = ids.length
    ? await q
        .select({
          id: workRecords.id,
          ownerId: workRecords.ownerId,
          date: workRecords.workDate,
        })
        .from(workRecords)
        .where(
          and(
            inArray(workRecords.id, ids),
            await visibleRecordsWhere(q, actor),
          ),
        )
    : [];
  return new Map(
    records.map((r) => [
      r.id,
      `#/records/feedback/${r.ownerId}/${r.date}/${r.id}`,
    ]),
  );
}

async function view(
  q: Queryable,
  actor: Actor,
  s: SuggestionRow,
  aiPaused: boolean,
) {
  // 通用建议沿用工作记录链接，能力候选另补按来源权限过滤的工作项链接。
  const links = await readableRecordLinks(q, actor, s.evidenceIds);
  if (s.kind === 'capability_candidate' || s.kind === 'asset_candidate') {
    for (const [id, href] of await capabilityEvidenceLinks(
      q,
      actor,
      s.evidenceIds,
    ))
      links.set(id, href);
  }
  const capability =
    s.kind === 'capability_candidate'
      ? await existingCapabilityReview(q, s)
      : null;
  const extension = await suggestionHandlers(s.kind).view?.(q, actor, s);
  for (const [id, href] of extension?.links ?? []) links.set(id, href);
  return {
    ...extension?.extra,
    ...s,
    aiPaused,
    capabilityStatus: capability?.status ?? null,
    capabilityVersion: capability?.version ?? null,
    canDecide: await allowed(q, actor, s, 'decide'),
    canMemberNote: isSubject(actor, s),
    evidence: s.evidenceIds.map((id) => ({ id, href: links.get(id) ?? null })),
  };
}

export async function get(q: Queryable, actor: Actor, input: { id: string }) {
  const s = await load(q, input.id);
  await authorizeSuggestion(q, actor, s, 'read');
  return view(q, actor, s, !(await aiEnabled(q, suggestionFeatures[s.kind])));
}

async function* pendingForActor(
  q: Queryable,
  actor: Actor,
  input: { cursor?: string; scopeId?: string },
  mode: 'read' | 'decide',
) {
  let cursor = input.cursor;
  const today = todayInShanghai();
  const scopeFilter = input.scopeId
    ? and(
        eq(agentSuggestions.kind, 'risk_candidate'),
        eq(agentSuggestions.subjectType, 'scope'),
        eq(agentSuggestions.subjectId, input.scopeId),
      )
    : undefined;
  // 注册器可能使用不同业务关系，因此分批过滤后分页，避免只过滤第一页。
  for (;;) {
    const batch = await q
      .select()
      .from(agentSuggestions)
      .where(
        and(
          scopeFilter,
          cursor ? gt(agentSuggestions.id, cursor) : undefined,
          or(
            eq(agentSuggestions.status, 'pending'),
            and(
              eq(agentSuggestions.status, 'deferred'),
              lte(agentSuggestions.deferUntil, today),
            ),
          ),
        ),
      )
      .orderBy(asc(agentSuggestions.id))
      .limit(100);
    for (const s of batch) if (await allowed(q, actor, s, mode)) yield s;
    if (batch.length < 100) break;
    cursor = batch.at(-1)?.id;
  }
}

export async function candidateCount(
  q: Queryable,
  actor: Actor,
  input: { scopeId: string },
) {
  let count = 0;
  for await (const _candidate of pendingForActor(q, actor, input, 'decide'))
    count++;
  return { count };
}

export async function listForMe(
  q: Queryable,
  actor: Actor,
  input: { limit?: number; cursor?: string; scopeId?: string },
) {
  const limit = Math.max(1, Math.min(input.limit ?? 50, 100));
  const visible: SuggestionRow[] = [];
  for await (const s of pendingForActor(q, actor, input, 'read')) {
    visible.push(s);
    if (visible.length > limit) break;
  }
  const page = visible.slice(0, limit);
  const features = new Set(page.map((s) => suggestionFeatures[s.kind]));
  const enabled = new Map(
    await Promise.all(
      [...features].map(
        async (feature) => [feature, await aiEnabled(q, feature)] as const,
      ),
    ),
  );
  const items = await Promise.all(
    page.map((s) =>
      view(q, actor, s, !enabled.get(suggestionFeatures[s.kind])),
    ),
  );
  return {
    items,
    nextCursor: visible.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}

export const decisionSchema = z
  .object({
    id: z.uuid(),
    expectedVersion: z.number().int().positive(),
    action: z.enum(['accept', 'accept_adjusted', 'reject', 'defer']),
    reason: z.string().max(20000),
    adjusted: z.unknown().optional(),
    deferUntil: z.iso.date().optional(),
  })
  .strict();
type Decision = z.infer<typeof decisionSchema>;

function validateDecision(input: Decision) {
  if (input.action === 'reject' && !input.reason.trim())
    throw new AppError('VALIDATION', '拒绝建议必须填写原因');
  if (
    input.action === 'accept_adjusted' &&
    (input.adjusted === undefined || input.adjusted === null)
  )
    throw new AppError('VALIDATION', '调整后采纳必须提供调整内容');
  if (input.action !== 'accept_adjusted' && input.adjusted !== undefined)
    throw new AppError('VALIDATION', '只有调整后采纳可以提供调整内容');
  if (
    input.action === 'defer' &&
    (!input.deferUntil || input.deferUntil <= todayInShanghai())
  )
    throw new AppError('VALIDATION', '暂缓日期必须晚于今天');
  if (input.action !== 'defer' && input.deferUntil !== undefined)
    throw new AppError('VALIDATION', '只有暂缓可以提供复查日期');
}

export async function decide(
  db: Db,
  actor: Actor,
  input: Decision,
  key?: string,
) {
  // 服务也可能被非 tRPC 调用；在回执分支之前验证必填版本。
  input = decisionSchema.parse(input);
  // 包括回执重放在内，每次都重新校验当前权限。
  await authorizeSuggestion(db, actor, await load(db, input.id), 'decide');
  return runCommand(
    db,
    { name: 'suggestion.decide', actor, input, key },
    async (c) => {
      const before = await load(c.tx, input.id, true);
      const actingAs = await authorizeSuggestion(c.tx, actor, before, 'decide');
      checkVersion(before, input.expectedVersion);
      validateDecision(input);
      if (before.status !== 'pending' && before.status !== 'deferred')
        throw new AppError('INVALID_STATE', '建议已经处理或失效，请刷新');
      if (input.action === 'accept' || input.action === 'accept_adjusted') {
        const accept = suggestionHandlers(before.kind).accept;
        if (!accept)
          throw new AppError('INVALID_STATE', '该类建议尚未配置采纳处理');
        // 正式业务写入必须使用这个 CommandContext；异常由 runCommand 整体回滚。
        await accept(
          c,
          before,
          input.action === 'accept_adjusted' ? input.adjusted : null,
        );
      }
      const statuses = {
        accept: 'accepted',
        accept_adjusted: 'accepted_adjusted',
        reject: 'rejected',
        defer: 'deferred',
      } as const;
      const [after] = await c.tx
        .update(agentSuggestions)
        .set({
          version: before.version + 1,
          status: statuses[input.action],
          decidedBy: actor.userId,
          decidedAt: new Date(),
          reason: input.reason,
          adjustedContent:
            input.action === 'accept_adjusted' ? input.adjusted : null,
          deferUntil: input.action === 'defer' ? input.deferUntil : null,
        })
        .where(eq(agentSuggestions.id, input.id))
        .returning();
      if (!after) inaccessible();
      await c.audit({
        action: 'suggestion.decide',
        objectType: 'agent_suggestion',
        objectId: input.id,
        actingAs,
        before,
        after,
        reason: input.reason,
      });
      return { id: after.id, status: after.status };
    },
  );
}

export const memberNoteSchema = z
  .object({
    id: z.uuid(),
    expectedVersion: z.number().int().positive(),
    kind: z.enum(['confirm', 'correct']),
    text: z.string().trim().min(1).max(20000),
  })
  .strict();

export async function memberNote(
  db: Db,
  actor: Actor,
  input: z.infer<typeof memberNoteSchema>,
  key?: string,
) {
  input = memberNoteSchema.parse(input);
  const check = async (q: Queryable, s: SuggestionRow) => {
    await authorizeSuggestion(q, actor, s, 'read');
    // “本人意见”是业务语义，管理员可代办决定但不能冒充本人。
    if (!isSubject(actor, s)) inaccessible();
  };
  await check(db, await load(db, input.id));
  return runCommand(
    db,
    { name: 'suggestion.memberNote', actor, input, key },
    async (c) => {
      const before = await load(c.tx, input.id, true);
      await check(c.tx, before);
      checkVersion(before, input.expectedVersion);
      const [after] = await c.tx
        .update(agentSuggestions)
        .set({
          version: before.version + 1,
          memberNote: input.text,
          memberNoteKind: input.kind,
        })
        .where(eq(agentSuggestions.id, input.id))
        .returning();
      if (!after) inaccessible();
      const actingAs = await authorize(c.tx, actor, async () => 'self');
      await c.audit({
        action: 'suggestion.memberNote',
        objectType: 'agent_suggestion',
        objectId: input.id,
        actingAs,
        before,
        after,
      });
      return { id: after.id, version: after.version };
    },
  );
}

function checkVersion(s: SuggestionRow, expectedVersion: number) {
  if (s.version !== expectedVersion)
    throw new AppError('STALE_VERSION', '内容已被修改，请刷新后重试');
}
