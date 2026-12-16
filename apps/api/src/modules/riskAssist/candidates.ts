import { and, asc, eq, exists, inArray, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { type Actor, authorize } from '../../core/authz.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { normalizedUuid } from '../../core/uuid.js';
import { dependencies } from '../dependencies/schema.js';
import { refFields } from '../dependencies/service.js';
import { users } from '../org/schema.js';
import { visibleRisksWhere } from '../risks/rules.js';
import { riskItems } from '../risks/schema.js';
import { createRiskItem } from '../risks/service.js';
import { scopes } from '../scopes/schema.js';
import {
  registerDeciderResolver,
  registerEvidenceAccess,
  registerSuggestionAcceptor,
  registerSuggestionView,
} from '../suggestions/registry.js';
import { readableItems } from '../summary/service.js';
import { canReadItem } from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';
import type { RiskCandidateContent } from './scan.js';
import { canReadSources, OPAQUE_COUNTERPART } from './sources.js';

export const riskCandidateAdjustedSchema = z
  .object({
    kind: z.enum(['risk', 'issue', 'blocker']),
    title: z.string().trim().min(1).max(200),
    impact: z.string().max(20000),
    level: z.enum(['L1', 'L2', 'L3']),
    handlerId: normalizedUuid,
    response: z.string().max(20000),
    links: z
      .array(
        z.union([
          z.object({ scopeId: normalizedUuid }).strict(),
          z.object({ workItemId: normalizedUuid }).strict(),
        ]),
      )
      .min(1)
      .max(100),
  })
  .strict();

export type RiskCandidateView = {
  scope: { id: string; kind: 'project' | 'release'; name: string };
  affected: {
    id: string;
    title: string;
    ownerName: string | null;
    status: string | null;
    crossProject: boolean;
    canOpen: boolean;
    plannedDue: string | null;
    scopeName: string | null;
  }[];
  targets: { type: 'scope' | 'work_item'; id: string; title: string }[];
};

function inaccessible(): never {
  throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
}

registerDeciderResolver('risk_candidate', async (q, s) => {
  if (s.subjectType !== 'scope') return [];
  const [scope] = await q
    .select({ root: scopes.rootOwnerId })
    .from(scopes)
    .where(eq(scopes.id, s.subjectId));
  return scope ? [scope.root] : [];
});
registerEvidenceAccess('risk_candidate', canReadSources);

registerSuggestionAcceptor('risk_candidate', async (c, s, adjusted) => {
  if (s.subjectType !== 'scope') inaccessible();
  const parsed =
    adjusted === null ? null : riskCandidateAdjustedSchema.safeParse(adjusted);
  const links = parsed?.success ? parsed.data.links : [];
  const itemIds = [
    ...new Set(
      links.flatMap((link) => ('workItemId' in link ? [link.workItemId] : [])),
    ),
  ];
  const items = itemIds.length
    ? await c.tx
        .select({ id: workItems.id, scopeId: workItems.scopeId })
        .from(workItems)
        .where(
          and(
            inArray(workItems.id, itemIds),
            await readableItems(c.tx, c.actor),
          ),
        )
    : [];

  // createRiskItem 也会锁关联范围；与交接使用同一把行锁，跨范围按统一顺序一次取得。
  const scopeIds = [
    s.subjectId,
    ...links.flatMap((link) => ('scopeId' in link ? [link.scopeId] : [])),
    ...items.map((item) => item.scopeId),
  ];
  const locked = await c.tx
    .select({
      id: scopes.id,
      name: scopes.name,
      rootOwnerId: scopes.rootOwnerId,
      status: scopes.status,
    })
    .from(scopes)
    .where(inArray(scopes.id, scopeIds))
    .orderBy(asc(scopes.id))
    .for('update');
  const subject = locked.find((row) => row.id === s.subjectId);
  if (!subject) inaccessible();
  await authorize(c.tx, c.actor, async (_q, actor) =>
    subject.rootOwnerId === actor.userId ? 'root_owner' : null,
  );
  if (subject.status !== 'active')
    throw new AppError('INVALID_STATE', '项目或版本已不在进行中');

  const source = { source: 'agent_suggestion', sourceId: s.id };
  if (parsed === null) {
    const content = s.content as RiskCandidateContent;
    const readable = await readableSourceItems(
      c.tx,
      c.actor,
      content.targetIds,
    );
    const targets = candidateTargets(subject, content.targetIds, readable);
    await createRiskItem(c, {
      ...source,
      kind: content.kind,
      title: content.title,
      impact: content.impact,
      level: content.suggestedLevel,
      handlerId: c.actor.userId,
      response: content.suggestedResponse,
      links: targets.map(({ type, id }) =>
        type === 'scope'
          ? { scopeId: id }
          : { workItemId: id, scopeId: subject.id },
      ),
    });
    return;
  }
  if (!parsed.success)
    throw new AppError('VALIDATION', '调整后的事项信息不符合要求');
  for (const id of itemIds) await authorize(c.tx, c.actor, canReadItem(id));
  const scopeByItem = new Map(items.map((item) => [item.id, item.scopeId]));
  await createRiskItem(c, {
    ...source,
    ...parsed.data,
    links: links.map((link) =>
      'scopeId' in link
        ? link
        : {
            ...link,
            scopeId: scopeByItem.get(link.workItemId) ?? inaccessible(),
          },
    ),
  });
});

// readableItems 是 canReadItem 的批量读权条件，包括项目对版本节点的精确引用。
export async function affectedItems(
  q: Queryable,
  actor: Actor,
  scope: string | ReadonlySet<string>,
  ids: string[],
  view: 'candidate' | 'analysis' = 'candidate',
): Promise<RiskCandidateView['affected']> {
  if (!ids.length) return [];
  const scopeIds = typeof scope === 'string' ? new Set([scope]) : scope;
  const readable = await readableItems(q, actor);
  const readableIds = q
    .select({ id: workItems.id })
    .from(workItems)
    .where(readable);
  const connected = exists(
    q
      .select({ id: dependencies.id })
      .from(dependencies)
      .where(
        and(
          ne(dependencies.state, 'cancelled'),
          or(
            and(
              eq(dependencies.downstreamId, workItems.id),
              inArray(dependencies.upstreamId, readableIds),
            ),
            and(
              eq(dependencies.upstreamId, workItems.id),
              inArray(dependencies.downstreamId, readableIds),
            ),
          ),
        ),
      ),
  );
  const rows = await q
    .select({
      ...refFields,
      canOpen: sql<boolean>`${readable}`,
      connected: sql<boolean>`${connected}`,
      scopeId: scopes.id,
      scopeName: scopes.name,
      externalAiAllowed: scopes.externalAiAllowed,
      plannedDue: workItems.plannedDue,
    })
    .from(workItems)
    .innerJoin(users, eq(users.id, workItems.ownerId))
    .innerJoin(scopes, eq(scopes.id, workItems.scopeId))
    .where(inArray(workItems.id, ids));
  const byId = new Map(rows.map((row) => [row.id, row]));
  return [...new Set(ids)].flatMap<RiskCandidateView['affected'][number]>(
    (id) => {
      const row = byId.get(id);
      if (!row) return [];
      const crossProject = !scopeIds.has(row.scopeId);
      if (!row.canOpen && !row.connected)
        return [
          {
            id,
            crossProject,
            canOpen: false,
            title: '无权查看的工作项',
            ownerName: null,
            status: null,
            scopeName: null,
            plannedDue: null,
          },
        ];
      const opaque =
        !row.externalAiAllowed &&
        (view === 'candidate' ? crossProject : !row.canOpen);
      const showDetails = row.canOpen && !opaque;
      return [
        {
          id,
          crossProject,
          canOpen: row.canOpen,
          title: opaque ? OPAQUE_COUNTERPART : row.title,
          ownerName: opaque ? '' : row.ownerName,
          status: opaque ? '' : row.status,
          scopeName: showDetails ? row.scopeName : null,
          plannedDue: showDetails ? row.plannedDue : null,
        },
      ];
    },
  );
}

async function readableSourceItems(q: Queryable, actor: Actor, ids: string[]) {
  return q
    .select({
      id: workItems.id,
      title: workItems.title,
      scopeId: workItems.scopeId,
    })
    .from(workItems)
    .where(and(inArray(workItems.id, ids), await readableItems(q, actor)));
}

export async function riskSourceLinks(
  q: Queryable,
  actor: Actor,
  evidenceIds: string[],
  targetIds: string[] = [],
) {
  const items = await readableSourceItems(q, actor, [
    ...targetIds,
    ...evidenceIds,
  ]);
  const risks = await q
    .select({ id: riskItems.id })
    .from(riskItems)
    .where(
      and(
        inArray(riskItems.id, evidenceIds),
        await visibleRisksWhere(q, actor),
      ),
    );
  const links = new Map<string, string>();
  for (const risk of risks) links.set(risk.id, `#/risks/${risk.id}`);
  for (const item of items) links.set(item.id, `#/workitems/${item.id}`);
  return { items, links };
}

function candidateTargets(
  scope: { id: string; name: string },
  targetIds: string[],
  items: Awaited<ReturnType<typeof readableSourceItems>>,
): RiskCandidateView['targets'] {
  const titles = new Map(
    items
      .filter((item) => item.scopeId === scope.id)
      .map((item) => [item.id, item.title]),
  );
  const targets: RiskCandidateView['targets'] = [];
  for (const id of new Set(targetIds)) {
    if (id === scope.id) targets.push({ type: 'scope', id, title: scope.name });
    else {
      const title = titles.get(id);
      if (title !== undefined) targets.push({ type: 'work_item', id, title });
    }
  }
  if (!targets.length)
    targets.push({ type: 'scope', id: scope.id, title: scope.name });
  return targets;
}

registerSuggestionView('risk_candidate', async (q, actor, s) => {
  if (s.subjectType !== 'scope') inaccessible();
  const [scope] = await q
    .select({ id: scopes.id, name: scopes.name, kind: scopes.kind })
    .from(scopes)
    .where(eq(scopes.id, s.subjectId));
  if (!scope) inaccessible();
  const content = s.content as RiskCandidateContent;
  const affected = await affectedItems(q, actor, scope.id, content.affectedIds);
  const { items, links } = await riskSourceLinks(
    q,
    actor,
    s.evidenceIds,
    content.targetIds,
  );
  const targets = candidateTargets(scope, content.targetIds, items);
  const riskCandidate: RiskCandidateView = { scope, affected, targets };
  return { links, extra: { riskCandidate } };
});
