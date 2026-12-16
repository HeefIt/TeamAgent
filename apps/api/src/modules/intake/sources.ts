import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { externalExcludedScopeIds } from '../../core/agent/flags.js';
import { type Actor, authorize, type Rule } from '../../core/authz.js';
import { todayInShanghai } from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { associatedScopes, workItemProjectRefs } from '../aiSummary/shared.js';
import type { AssetStatus } from '../assets/schema.js';
import { assets } from '../assets/schema.js';
import { assetsForIntake } from '../assets/service.js';
import { canReadCapabilities } from '../capabilities/rules.js';
import { capabilities, capabilityEvidence } from '../capabilities/schema.js';
import {
  confirmedCapabilitySummariesOf,
  singlePointCapabilities,
} from '../capabilities/service.js';
import { users } from '../org/schema.js';
import { workRecords } from '../records/schema.js';
import { visibleRecordsWhere } from '../records/visibility.js';
import { workItems } from '../workitems/schema.js';
import {
  availableWorkdays,
  type Commitment,
  commitmentsUntil,
  historicalHours,
  redactFor,
  timeConflicts,
} from '../workload/service.js';
import { readableScopeNames } from './access.js';
import { type IntakeDraftContent, intakeAssessments } from './schema.js';

export const canAssess: Rule = async (_q, a) =>
  a.roles.includes('team_manager')
    ? 'team_manager'
    : a.roles.includes('business')
      ? 'business'
      : null;
export async function allowed(q: Queryable, actor: Actor, rule: Rule) {
  try {
    await authorize(q, actor, rule);
    return true;
  } catch (e) {
    if (e instanceof AppError && e.code === 'INACCESSIBLE') return false;
    throw e;
  }
}

export function checkedAsset(
  row: IntakeDraftContent['reusableAssets'][number],
  asset: { status: AssetStatus },
) {
  if (asset.status === 'restricted' || asset.status === 'deprecated')
    return {
      ...row,
      how: 'cannot' as const,
    };
  if (asset.status !== 'reusable' && row.how === 'direct')
    return {
      ...row,
      how: 'pending' as const,
    };
  return row;
}

async function evidenceScopes(
  q: Queryable,
  itemIds: string[],
  recordIds: string[],
) {
  const items = await q
    .select({ id: workItems.id, scope: workItems.scopeId })
    .from(workItems)
    .where(inArray(workItems.id, itemIds));
  const records = await q
    .select({ id: workRecords.id, risk: workRecords.riskItemId })
    .from(workRecords)
    .where(inArray(workRecords.id, recordIds));
  const links = await associatedScopes(
    q,
    records.map((r) => r.id),
    records.flatMap((r) => (r.risk ? [r.risk] : [])),
  );
  const itemScopes = new Map(items.map((i) => [i.id, new Set([i.scope])]));
  for (const ref of await workItemProjectRefs(q, itemIds))
    itemScopes.get(ref.item_id)?.add(ref.scope_id);
  return { work_item: itemScopes, work_record: links.records };
}

export async function excludedIntakeCapabilities(
  q: Queryable,
  excluded: Set<string>,
) {
  const evidence = await q
    .select({
      id: capabilities.id,
      name: capabilities.name,
      kind: capabilityEvidence.sourceKind,
      source: capabilityEvidence.sourceId,
    })
    .from(capabilityEvidence)
    .innerJoin(
      capabilities,
      eq(capabilities.id, capabilityEvidence.capabilityId),
    )
    .innerJoin(users, eq(users.id, capabilities.userId))
    .where(eq(users.status, 'active'));
  const refs = await evidenceScopes(
    q,
    evidence.filter((e) => e.kind === 'work_item').map((e) => e.source),
    evidence.filter((e) => e.kind === 'work_record').map((e) => e.source),
  );
  const provenance = new Map<
    string,
    { name: string; scopes: Set<string>; unresolved: boolean }
  >();
  for (const e of evidence) {
    const cap = provenance.get(e.id) ?? {
      name: e.name,
      scopes: new Set<string>(),
      unresolved: false,
    };
    const scopes = refs[e.kind].get(e.source);
    if (!scopes) cap.unresolved = true;
    else for (const id of scopes) cap.scopes.add(id);
    provenance.set(e.id, cap);
  }
  return new Map(
    [...provenance].filter(
      ([, cap]) =>
        cap.unresolved || [...cap.scopes].some((id) => excluded.has(id)),
    ),
  );
}

// 正式资产可以反查；外发开关独立覆盖资产的直接来源和来源工作项关联的项目。
export async function intakeAssetCatalog(
  q: Queryable,
  scopeNames: Map<string, string>,
  excluded: Set<string>,
) {
  const provenance = await q
    .select({
      id: assets.id,
      scope: assets.sourceScopeId,
      item: assets.sourceWorkItemId,
      evidence: assets.evidenceIds,
      itemScope: workItems.scopeId,
    })
    .from(assets)
    .leftJoin(workItems, eq(workItems.id, assets.sourceWorkItemId));
  const evidenceIds = [...new Set(provenance.flatMap((p) => p.evidence))];
  const sources = await evidenceScopes(
    q,
    [
      ...new Set([
        ...evidenceIds,
        ...provenance.flatMap((p) => (p.item ? [p.item] : [])),
      ]),
    ],
    evidenceIds,
  );
  const blocked = (ids: Set<string> | undefined) =>
    !ids || [...ids].some((id) => excluded.has(id));
  const byAsset = new Map(provenance.map((p) => [p.id, p]));
  return (await assetsForIntake(q)).map(({ productId: _product, ...facts }) => {
    const p = byAsset.get(facts.id);
    const scope = p?.scope ?? p?.itemScope;
    const name = scope ? scopeNames.get(scope) : undefined;
    return {
      facts,
      sourceScope: scope && name !== undefined ? { id: scope, name } : null,
      externalAllowed:
        !!p &&
        !(
          (p.scope && excluded.has(p.scope)) ||
          (p.itemScope && excluded.has(p.itemScope)) ||
          (p.item && blocked(sources.work_item.get(p.item))) ||
          p.evidence.some((id) =>
            blocked(sources.work_item.get(id) ?? sources.work_record.get(id)),
          )
        ),
    };
  });
}

export async function intakeSources(q: Queryable, actor: Actor) {
  await authorize(q, actor, canAssess);
  const excluded = await externalExcludedScopeIds(q);
  const scopeNames = await readableScopeNames(q, actor);
  const readableScopes = new Map(
    [...scopeNames].filter(([id]) => !excluded.has(id)),
  );
  const items = await q
    .select({
      id: workItems.id,
      scopeId: workItems.scopeId,
      parentId: workItems.parentId,
      title: workItems.title,
    })
    .from(workItems)
    .where(inArray(workItems.scopeId, [...readableScopes.keys()]));
  const refs = await workItemProjectRefs(
    q,
    items.map((i) => i.id),
  );
  const externallyBlocked = new Set(
    refs.filter((r) => excluded.has(r.scope_id)).map((r) => r.item_id),
  );
  const visibleItems = items.filter((i) => !externallyBlocked.has(i.id));
  const itemIds = new Set(visibleItems.map((i) => i.id));
  const hourRecords = await q
    .select({
      id: workRecords.id,
      itemId: workRecords.workItemId,
      riskId: workRecords.riskItemId,
    })
    .from(workRecords)
    .where(
      and(
        inArray(workRecords.workItemId, [...itemIds]),
        isNotNull(workRecords.hours),
      ),
    );
  const visibleRecords = await q
    .select({ id: workRecords.id })
    .from(workRecords)
    .where(
      and(
        inArray(
          workRecords.id,
          hourRecords.map((r) => r.id),
        ),
        await visibleRecordsWhere(q, actor),
      ),
    );
  const readableRecords = new Set(visibleRecords.map((r) => r.id));
  const associations = await associatedScopes(
    q,
    hourRecords.map((r) => r.id),
    hourRecords.flatMap((r) => (r.riskId ? [r.riskId] : [])),
  );
  const excludedHours = new Set(
    hourRecords
      .filter(
        (r) =>
          !readableRecords.has(r.id) ||
          [...(associations.records.get(r.id) ?? [])].some(
            (s) => !readableScopes.has(s),
          ),
      )
      .map((r) => r.itemId),
  );
  const hours = await historicalHours(
    q,
    [...itemIds].filter((id) => !excludedHours.has(id)),
  );
  const members = await q
    .select({ id: users.id, name: users.displayName })
    .from(users)
    .where(eq(users.status, 'active'));
  const confirmed = await confirmedCapabilitySummariesOf(
    q,
    members.map((m) => m.id),
  );
  const excludedCapabilities = await excludedIntakeCapabilities(q, excluded);
  const excludedProjects = new Set(
    [...scopeNames.keys()].filter((id) => excluded.has(id)),
  );
  for (const cap of excludedCapabilities.values())
    for (const id of cap.scopes) if (excluded.has(id)) excludedProjects.add(id);
  const profiles = new Set<string>();
  for (const member of members)
    if (await allowed(q, actor, canReadCapabilities(member.id)))
      profiles.add(member.id);
  const assetRows = (await intakeAssetCatalog(q, scopeNames, excluded))
    .filter((a) => a.externalAllowed)
    .map((a) => a.facts);
  const hourSources = new Map<string, string[]>();
  for (const r of hourRecords) {
    if (!r.itemId || excludedHours.has(r.itemId)) continue;
    const ids = hourSources.get(r.itemId) ?? [];
    ids.push(r.id);
    hourSources.set(r.itemId, ids);
  }
  const history = visibleItems.map((i) => ({
    ...i,
    scopeName: readableScopes.get(i.scopeId),
    parentId: i.parentId && itemIds.has(i.parentId) ? i.parentId : null,
    historicalHours: hours.get(i.id) ?? null,
    hourRecordIds: hourSources.get(i.id) ?? [],
  }));
  const evidenceByUser = new Map(members.map((m) => [m.id, new Set<string>()]));
  type ModelCapability = Omit<(typeof confirmed)[number], 'userId'>;
  const byMember = new Map<string, ModelCapability[]>();
  for (const { userId, id, ...summary } of confirmed) {
    if (excludedCapabilities.has(id)) continue;
    evidenceByUser.get(userId)?.add(id);
    const list = byMember.get(userId) ?? [];
    list.push({ ...summary, id });
    byMember.set(userId, list);
  }
  const people = members.map((m) => ({
    ...m,
    capabilities: byMember.get(m.id) ?? [],
  }));
  const sourceIds = new Set([
    ...members.map((m) => m.id),
    ...history.flatMap((i) => [i.id, i.scopeId, ...i.hourRecordIds]),
    ...assetRows.map((a) => a.id),
    ...[...evidenceByUser.values()].flatMap((ids) => [...ids]),
  ]);
  return {
    people,
    profiles,
    evidenceByUser,
    itemIds,
    history,
    assets: assetRows,
    sourceIds,
    excludedScopeCount: excludedProjects.size,
  };
}

export async function loadIntake(
  q: Queryable,
  actor: Actor,
  assessmentId: string,
) {
  const [assessment] = await q
    .select({
      title: intakeAssessments.title,
      requirementsText: intakeAssessments.requirementsText,
      customerText: intakeAssessments.customerText,
      deadline: intakeAssessments.deadline,
    })
    .from(intakeAssessments)
    .where(eq(intakeAssessments.id, assessmentId));
  if (!assessment) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  const sources = await intakeSources(q, actor);
  const from = todayInShanghai();
  const until = assessment.deadline ?? from;
  const commitments = await commitmentsUntil(
    q,
    sources.people.map((p) => p.id),
    until,
  );
  async function project(rows: Commitment[]) {
    return (await redactFor(q, actor, rows)).map((r) =>
      'occupied' in r || sources.itemIds.has(r.workItemId)
        ? r
        : { occupied: true as const, start: r.start, due: r.due },
    );
  }
  const people = [];
  for (const person of sources.people) {
    const rows = commitments.get(person.id) ?? [];
    const views = await project(rows);
    const conflicts = new Set(
      timeConflicts(rows, { from, to: until }).map((c) => c.workItemId),
    );
    people.push({
      ...person,
      commitments: views,
      conflicts: views.filter((_v, i) =>
        conflicts.has(rows[i]?.workItemId ?? ''),
      ),
      availableWorkdays: assessment.deadline
        ? await availableWorkdays(q, person.id, from, until)
        : null,
    });
  }
  const singlePoints = (
    await singlePointCapabilities(
      q,
      [...sources.evidenceByUser.values()].flatMap((ids) => [...ids]),
    )
  )
    .filter((c) => sources.profiles.has(c.userId))
    .map(({ capability, userId }) => ({ capability, userId }));
  return {
    data: {
      assessment,
      people,
      history: sources.history,
      assets: sources.assets,
      singlePoints,
    },
    sourceIds: [...sources.sourceIds],
    excludedScopeCount: sources.excludedScopeCount,
  };
}
export type IntakeInput = Awaited<ReturnType<typeof loadIntake>>['data'];
