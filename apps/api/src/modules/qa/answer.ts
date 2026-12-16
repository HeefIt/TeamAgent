import { TRPCError } from '@trpc/server';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Actor } from '../../core/authz.js';
import type { Db, Queryable, Tx } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { normalizedUuid } from '../../core/uuid.js';
import { associatedScopes, currentActor } from '../aiSummary/shared.js';
import { assets } from '../assets/schema.js';
import { baselineVersions } from '../baselines/schema.js';
import { events } from '../calendar/schema.js';
import { canReadCapabilities } from '../capabilities/rules.js';
import { capabilities } from '../capabilities/schema.js';
import { changeRequestAccess, permits } from '../changes/access.js';
import { changeRequests } from '../changes/schema.js';
import { memos } from '../memos/schema.js';
import { users } from '../org/schema.js';
import { weeklyPlanItems } from '../plans/schema.js';
import { workRecords } from '../records/schema.js';
import {
  visibleOwnerWhere,
  visibleRecordsWhere,
} from '../records/visibility.js';
import { canReadRisk } from '../risks/rules.js';
import { riskItems } from '../risks/schema.js';
import {
  canReadBusiness,
  canReadScope,
  visibleScopesWhere,
} from '../scopes/rules.js';
import { scopes } from '../scopes/schema.js';
import { canReadItem } from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';
import { authorizedWorkloadMembers } from '../workload/service.js';
import {
  setQuestionStatementTimeout,
  withQuestionDeadline,
} from './deadline.js';
import type { qaAnswers } from './schema.js';
import {
  assetScopes,
  capabilityScopes,
  changeScopes,
  itemScopes,
} from './sourceScopes.js';

export const modelAnswerSchema = z.strictObject({
  kind: z.enum(['answer', 'refusal', 'cannot_determine']),
  segments: z.array(
    z.strictObject({ text: z.string(), citations: z.array(z.string()) }),
  ),
  unknowns: z.array(z.string()),
});

type Source = { type: string; title: string; scopeIds: string[] };
export type VisibleSegment =
  | { text: string; citations: { id: string; type: string; title: string }[] }
  | { hidden: true };
type Answer = Pick<
  typeof qaAnswers.$inferSelect,
  'kind' | 'sourceIds' | 'notices' | 'segments' | 'unknowns'
>;
type VisibleAnswer = {
  kind: string;
  segments: VisibleSegment[];
  unknowns: string[];
  notices: {
    excludedScopes: { id: string; name: string }[];
    excludedScopeCount: number;
    roundLimit: boolean;
  };
};

// 一次回看或追问使用同一个只读快照，包含来源页面内部的查询。
export function readSnapshot<T>(
  q: Queryable,
  read: (tx: Tx) => Promise<T>,
  deadline?: number,
  stop?: AbortSignal,
): Promise<T> {
  const boundedRead = async (tx: Tx) => {
    if (deadline !== undefined) await setQuestionStatementTimeout(tx, deadline);
    return read(tx);
  };
  return withQuestionDeadline(
    deadline,
    () =>
      '$client' in q
        ? q.transaction(boundedRead, {
            accessMode: 'read only',
            isolationLevel: 'repeatable read',
          })
        : boundedRead(q),
    stop,
  );
}

// 引用只存真实 ID。用各表的主键定位类型，再按该类型页面的现行权限取标题。
async function readSource(
  tx: Tx,
  actor: Actor,
  id: string,
): Promise<Source | null> {
  if (!normalizedUuid.safeParse(id).success) return null;
  const [row] = (
    await tx.execute<{ type: string; label: string }>(sql`
    select type, title as label from ${workItems} where id = ${id}
    union all select kind, name from ${scopes} where id = ${id}
    union all select 'record', work_date::text from ${workRecords} where id = ${id}
    union all select 'risk', title from ${riskItems} where id = ${id}
    union all select 'baseline_version', '' from ${baselineVersions} where id = ${id}
    union all select 'change_request', title from ${changeRequests} where id = ${id}
    union all select 'weekly_plan', week_start::text from ${weeklyPlanItems} where id = ${id}
    union all select 'calendar_event', start_date::text from ${events} where id = ${id}
    union all select 'memo', '' from ${memos} where id = ${id}
    union all select 'capability', user_id::text from ${capabilities} where id = ${id}
    union all select 'asset', '' from ${assets} where id = ${id}
    union all select 'member_profile', '' from ${users} where id = ${id}
    limit 1`)
  ).rows;
  if (!row) return null;
  const { type, label } = row;
  // 根路由也注册 qa，等到真正读取来源时再加载，服务可由 worker 独立导入。
  const { appRouter } = await import('../../router.js');
  const caller = appRouter.createCaller({ db: tx as unknown as Db, actor });
  try {
    switch (type) {
      case 'task':
      case 'work_package':
      case 'milestone':
      case 'deliverable': {
        if (!(await permits(tx, actor, canReadItem(id)))) return null;
        if (type === 'milestone')
          await caller.milestone.closeStatus({ milestoneId: id });
        if (type === 'deliverable')
          await caller.deliverable.get({ deliverableId: id });
        const [item] = await tx
          .select({ replacement: workItems.replacedById })
          .from(workItems)
          .where(eq(workItems.id, id));
        const ids = item?.replacement ? [id, item.replacement] : [id];
        const origins = await itemScopes(tx, ids);
        return {
          type: type === 'task' || type === 'work_package' ? 'work_item' : type,
          title: label,
          scopeIds: [
            ...new Set(ids.flatMap((itemId) => origins.get(itemId) ?? [])),
          ],
        };
      }
      case 'project':
      case 'release':
        return (await permits(tx, actor, canReadScope(id)))
          ? { type, title: label, scopeIds: [id] }
          : null;
      case 'record': {
        const [record] = await tx
          .select({
            date: workRecords.workDate,
            riskId: workRecords.riskItemId,
          })
          .from(workRecords)
          .where(
            and(eq(workRecords.id, id), await visibleRecordsWhere(tx, actor)),
          );
        if (!record) return null;
        const { records } = await associatedScopes(
          tx,
          [id],
          record.riskId ? [record.riskId] : [],
        );
        return {
          type,
          title: `${record.date} 日报`,
          scopeIds: [...(records.get(id) ?? [])],
        };
      }
      case 'risk': {
        if (!(await permits(tx, actor, canReadRisk(id)))) return null;
        const { risks } = await associatedScopes(tx, [], [id]);
        return { type, title: label, scopeIds: [...(risks.get(id) ?? [])] };
      }
      case 'baseline_version': {
        const version = await caller.baseline.version({ versionId: id });
        return {
          type,
          title: `第 ${version.versionNo} 版`,
          scopeIds: [version.scopeId],
        };
      }
      case 'change_request': {
        await changeRequestAccess(tx, actor, id);
        const origins = await changeScopes(tx, [id]);
        return { type, title: label, scopeIds: [...new Set(origins.get(id))] };
      }
      case 'weekly_plan': {
        const [plan] = await tx
          .select({
            weekStart: weeklyPlanItems.weekStart,
            itemId: weeklyPlanItems.workItemId,
          })
          .from(weeklyPlanItems)
          .where(
            and(
              eq(weeklyPlanItems.id, id),
              await visibleOwnerWhere(
                tx,
                actor,
                weeklyPlanItems.ownerId,
                weeklyPlanItems.workItemId,
              ),
            ),
          );
        if (!plan) return null;
        const scopeIds = plan.itemId
          ? ((await itemScopes(tx, [plan.itemId])).get(plan.itemId) ?? [])
          : [];
        return { type, title: `${plan.weekStart} 周计划`, scopeIds };
      }
      case 'calendar_event': {
        const { items } = await caller.event.listRange({
          id,
          from: label,
          to: label,
        });
        return items[0] ? { type, title: items[0].title, scopeIds: [] } : null;
      }
      case 'memo': {
        const { items } = await caller.memo.list({ id, commentLimit: 1 });
        return items[0] ? { type, title: items[0].text, scopeIds: [] } : null;
      }
      case 'capability': {
        if (!(await permits(tx, actor, canReadCapabilities(label))))
          return null;
        const [capability] = await tx
          .select({ title: capabilities.name })
          .from(capabilities)
          .where(eq(capabilities.id, id));
        const scopeIds = (await capabilityScopes(tx, [id])).get(id);
        return capability && scopeIds
          ? { type, title: capability.title, scopeIds }
          : null;
      }
      case 'asset': {
        const asset = await caller.asset.get({ id });
        const scopeIds = (await assetScopes(tx, [id])).get(id);
        return scopeIds ? { type, title: asset.name, scopeIds } : null;
      }
      case 'member_profile': {
        const { member } = await caller.org.memberProfile({ userId: id });
        return { type, title: member.name, scopeIds: [] };
      }
      default:
        return null;
    }
  } catch (error) {
    const cause = error instanceof TRPCError ? error.cause : error;
    if (cause instanceof AppError && cause.code === 'INACCESSIBLE') return null;
    throw error;
  }
}

export function canReadSource(
  q: Queryable,
  reader: Actor,
  id: string,
): Promise<Source | null> {
  return readSnapshot(q, async (tx) =>
    readSource(tx, await currentActor(tx, reader.userId), id),
  );
}

// 缓存仅属于调用方的只读快照，每轮回答的权限依据仍独立核对。
export function snapshotSources(tx: Tx) {
  const sources = new Map<string, Promise<Source | null>>();
  return (actor: Actor, id: string) => {
    const key = `${actor.userId}/${id}`;
    let result = sources.get(key);
    if (!result) {
      result = readSource(tx, actor, id);
      sources.set(key, result);
    }
    return result;
  };
}

async function reviewWorkload(
  tx: Tx,
  actor: Actor,
  answer: Answer,
  externalExcluded?: ReadonlySet<string>,
) {
  const reads = answer.notices.workloadReads ?? [];
  const deniedItems = new Set<string>();
  let allReadable = true;
  let inheritedReadable = true;
  // 占用日期按负荷权限可读。仅外发时复核工作项的原归属和现归属。
  const currentScopes = externalExcluded?.size
    ? await itemScopes(tx, [
        ...new Set(
          reads.flatMap((read) => Object.keys(read.occupiedItemScopes)),
        ),
      ])
    : undefined;
  for (const read of reads) {
    let allowed = true;
    try {
      await authorizedWorkloadMembers(tx, actor, read.userIds);
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'INACCESSIBLE'))
        throw error;
      allowed = false;
      for (const id of read.itemIds) deniedItems.add(id);
    }
    if (
      currentScopes &&
      Object.entries(read.occupiedItemScopes).some(([id, original]) => {
        const current = currentScopes.get(id);
        return (
          !current?.length ||
          [...original, ...current].some((scope) =>
            externalExcluded?.has(scope),
          )
        );
      })
    )
      allowed = false;
    if (!allowed) {
      allReadable = false;
      if (read.inherited) inheritedReadable = false;
    }
  }
  return { allReadable, inheritedReadable, deniedItems };
}

export function checkAnswer(
  q: Queryable,
  reader: Actor,
  answer: Answer,
  externalExcluded?: ReadonlySet<string>,
  cachedSource?: ReturnType<typeof snapshotSources>,
): Promise<{
  visible: VisibleAnswer;
  allReadable: boolean;
  checkedSourceIds: string[];
}> {
  return readSnapshot(q, async (tx) => {
    const actor = await currentActor(tx, reader.userId);
    const lookup = cachedSource ?? snapshotSources(tx);
    const workload = await reviewWorkload(tx, actor, answer, externalExcluded);
    const deniedBusiness = new Set<string>();
    for (const scopeId of new Set(answer.notices.businessScopeIds ?? [])) {
      if (!(await permits(tx, actor, canReadBusiness(scopeId))))
        deniedBusiness.add(scopeId);
    }
    const checked = new Map<string, Source | null>();
    const inherited = answer.notices.inheritedSourceIds ?? [];
    const refs = answer.notices.sourceScopeRefs ?? {};
    const refScopes = externalExcluded
      ? await itemScopes(tx, [...new Set(Object.values(refs).flat())])
      : undefined;
    for (const id of new Set([
      ...inherited,
      ...answer.sourceIds,
      ...answer.segments.flatMap((s) => s.citations),
    ])) {
      const source = await lookup(actor, id);
      const atQuery = answer.notices.sourceScopes?.[id];
      // 旧回答可能缺少这一项；遇到须核对的限制时，当前归属不能证明原资料可见。
      const blockedAtQuery = Array.isArray(atQuery)
        ? atQuery.some(
            (scope) =>
              deniedBusiness.has(scope) || externalExcluded?.has(scope),
          )
        : deniedBusiness.size > 0 || Boolean(externalExcluded?.size);
      const blockedNow = source?.scopeIds.some((scope) =>
        externalExcluded?.has(scope),
      );
      // 成员任务卡只按档案权限回看。外发还须证明每张卡当前的项目允许外发。
      // 旧档案快照有项目归属却没有内部任务依据时，无法排除任务已移入其他项目。
      const blockedCard =
        refScopes &&
        source?.type === 'member_profile' &&
        (refs[id]?.some((item) => {
          const scopes = refScopes.get(item);
          return (
            !scopes?.length ||
            scopes.some((scope) => externalExcluded?.has(scope))
          );
        }) ??
          (atQuery === undefined || atQuery.length > 0));
      checked.set(
        id,
        blockedAtQuery ||
          blockedNow ||
          blockedCard ||
          workload.deniedItems.has(id)
          ? null
          : source,
      );
    }
    const inheritedReadable =
      workload.inheritedReadable && inherited.every((id) => checked.get(id));
    const allReadable =
      inheritedReadable &&
      workload.allReadable &&
      !deniedBusiness.size &&
      answer.sourceIds.every((id) => checked.get(id)) &&
      !answer.notices.businessScopeIds?.some((id) => externalExcluded?.has(id));
    const segments = answer.segments.map((s): VisibleSegment => {
      if (!inheritedReadable || (!s.citations.length && !allReadable))
        return { hidden: true };
      const citations = [];
      for (const id of s.citations) {
        const source = checked.get(id);
        if (!source) return { hidden: true };
        citations.push({ id, type: source.type, title: source.title });
      }
      return { text: s.text, citations };
    });
    const excluded = [...new Set(answer.notices.excludedScopeIds)];
    const excludedScopes = excluded.length
      ? await tx
          .select({ id: scopes.id, name: scopes.name })
          .from(scopes)
          .where(
            and(
              inArray(scopes.id, excluded),
              await visibleScopesWhere(tx, actor),
            ),
          )
          .orderBy(scopes.id)
      : [];
    return {
      checkedSourceIds: [...checked.keys()],
      // 逐段核对还涵盖了未列入 sourceIds 的引用。
      allReadable: allReadable && segments.every((s) => 'text' in s),
      visible: {
        kind: answer.kind,
        segments,
        unknowns: allReadable ? answer.unknowns : [],
        notices: {
          excludedScopes,
          excludedScopeCount: excluded.length,
          roundLimit: answer.notices.roundLimit,
        },
      },
    };
  });
}

export async function visibleAnswer(
  q: Queryable,
  reader: Actor,
  answer: Answer,
  externalExcluded?: ReadonlySet<string>,
  cachedSource?: ReturnType<typeof snapshotSources>,
): Promise<VisibleAnswer> {
  const { visible } = await checkAnswer(
    q,
    reader,
    answer,
    externalExcluded,
    cachedSource,
  );
  return visible;
}
