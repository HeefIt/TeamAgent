import { and, inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { Queryable } from '../../../core/db.js';
import { associatedScopes } from '../../aiSummary/shared.js';
import { visibleScopesWhere } from '../../scopes/rules.js';
import { scopes as scopeTable } from '../../scopes/schema.js';
import {
  type DailySummary,
  scopeMemberSources,
} from '../../summary/service.js';
import {
  aliasId,
  arrayPage,
  cursorArgs,
  registerQaTool,
  type ToolAccess,
  type ToolRow,
} from './registry.js';
import { readableItemScopes, revisionAccess } from './scopes.js';

async function summaryRows(
  q: Queryable,
  view: DailySummary,
  access: ToolAccess,
  scopeId?: string,
) {
  const rows: (Record<string, unknown> & ToolRow)[] = [];
  const records = view.records.flatMap((group) =>
    group.items.map((r) => ({ ...r, ownerName: group.ownerName })),
  );
  const itemIds = [
    ...records.flatMap((r) => (r.workItemId ? [r.workItemId] : [])),
    ...view.statusChanges.map((r) => r.workItemId),
    ...view.helpNeeds.resourceNeeds.map((r) => r.workItemId),
    ...view.dueAndOverdue.overdue.map((r) => r.id),
    ...view.dueAndOverdue.dueSoon.map((r) => r.id),
    ...[
      ...view.deliveries.submitted,
      ...view.deliveries.concluded,
      ...view.pending.acceptances,
    ].map((r) => r.deliverableId),
  ];
  const scopes = await readableItemScopes(q, access, itemIds);
  const originIds = new Set(
    [
      ...records,
      ...view.dueAndOverdue.overdue,
      ...view.dueAndOverdue.dueSoon,
      ...view.statusChanges,
      ...view.helpNeeds.resourceNeeds,
    ].flatMap((r) => (r.scopeId ? [r.scopeId] : [])),
  );
  const readableScopes = new Set(
    (
      await q
        .select({ id: scopeTable.id })
        .from(scopeTable)
        .where(
          and(
            inArray(scopeTable.id, [...originIds]),
            await visibleScopesWhere(q, access.actor),
          ),
        )
    ).map((r) => r.id),
  );
  const riskIds = [
    ...view.risks.opened,
    ...view.risks.closed,
    ...view.pending.risks,
  ].map((r) => r.id);
  const links = await associatedScopes(
    q,
    records.map((r) => r.id),
    [
      ...riskIds,
      ...records.flatMap((r) => (r.riskItemId ? [r.riskItemId] : [])),
    ],
  );
  function add(
    section: string,
    row: Record<string, unknown>,
    ids?: Iterable<string>,
  ) {
    const scopeIds = ids && [...ids];
    if (!scopeIds?.length) return;
    const { scopeId: origin, ...fields } = row;
    rows.push({
      ...fields,
      ...(typeof origin === 'string' &&
        readableScopes.has(origin) && { scopeId: origin }),
      section,
      date: view.date,
      scopeIds: scopeId ? [scopeId, ...scopeIds] : scopeIds,
    });
  }
  // 每条记录携带所属人员分组，整组只有关闭项目的记录时，组名也随之消失。
  for (const { workItemId, riskItemId: _risk, ...r } of records) {
    const owned = links.records.get(r.id);
    const item = workItemId && scopes.get(workItemId);
    const ids = [...(owned ?? []), ...(item || [])];
    const row = { ...r, type: 'record', ...(item && { workItemId }) };
    add('records', row, ids);
    if (r.helpText.trim()) add('helpNeeds.fromRecords', row, ids);
  }
  for (const section of ['dueSoon', 'overdue'] as const)
    for (const { type: itemType, ...r } of view.dueAndOverdue[section])
      add(
        `dueAndOverdue.${section}`,
        { ...r, type: 'work_item', itemType },
        scopes.get(r.id),
      );
  for (const [section, entries] of [
    ['statusChanges', view.statusChanges],
    ['helpNeeds.resourceNeeds', view.helpNeeds.resourceNeeds],
  ] as const)
    for (const r of entries) {
      const scopeIds = scopes.get(r.workItemId);
      add(
        section,
        { ...r, citation: { id: r.workItemId, type: 'work_item', scopeIds } },
        scopeIds,
      );
    }
  const revisionRows = [
    ['deliveries.submitted', view.deliveries.submitted],
    ['deliveries.concluded', view.deliveries.concluded],
    ['pending.acceptances', view.pending.acceptances],
  ] as const;
  function revisionOf(r: (typeof revisionRows)[number][1][number]) {
    return 'revisionId' in r
      ? r.revisionId
      : {
          deliverableId: r.deliverableId,
          label: 'revisionLabel' in r ? r.revisionLabel : r.label,
        };
  }
  const revisions = await revisionAccess(
    q,
    access,
    revisionRows.flatMap(([, entries]) => entries.map(revisionOf)),
  );
  for (const [section, entries] of revisionRows)
    for (const r of entries) {
      const parent = scopes.get(r.deliverableId);
      const source = revisions.sourceScopes(revisionOf(r));
      if (!parent || !source) continue;
      add(section, { ...r, id: r.deliverableId, type: 'deliverable' }, [
        ...parent,
        ...source,
      ]);
    }
  for (const [section, entries] of [
    ['risks.opened', view.risks.opened],
    ['risks.closed', view.risks.closed],
    ['pending.risks', view.pending.risks],
  ] as const)
    for (const r of entries)
      add(section, { ...r, type: 'risk' }, links.risks.get(r.id));
  if (scopeId && view.missing.length) {
    const sources = await scopeMemberSources(
      q,
      scopeId,
      view.missing.map((p) => p.userId),
    );
    const allowed = new Map(
      sources.direct.map((p) => [p.userId, new Set([scopeId])]),
    );
    const origins = await readableItemScopes(
      q,
      access,
      sources.items.map((s) => s.workItemId),
    );
    for (const { userId, workItemId } of sources.items) {
      const ids = origins.get(workItemId);
      if (ids?.length && access.allows(ids)) {
        const basis = allowed.get(userId) ?? new Set([scopeId]);
        for (const id of ids) basis.add(id);
        allowed.set(userId, basis);
      }
    }
    for (const person of view.missing) {
      const basis = allowed.get(person.userId);
      if (!basis) continue;
      add(
        'missing',
        {
          ...person,
          citation: { id: scopeId, type: 'scope', scopeIds: [scopeId] },
        },
        basis,
      );
    }
  }
  return rows;
}
export function registerSummary() {
  registerQaTool({
    name: 'summary',
    description:
      '按业务日期查询项目、小组或团队的结构化汇总，分项列出日报、临期和逾期任务、风险、资源需求及待决事项。',
    args: z.discriminatedUnion('action', [
      z.strictObject({
        action: z.literal('forScope'),
        scopeId: aliasId,
        date: z.iso.date(),
        ...cursorArgs,
      }),
      z.strictObject({
        action: z.literal('forGroup'),
        groupId: aliasId,
        date: z.iso.date(),
        ...cursorArgs,
      }),
      z.strictObject({
        action: z.literal('forTeam'),
        date: z.iso.date(),
        ...cursorArgs,
      }),
    ]),
    async run(caller, args, q, access) {
      const view =
        args.action === 'forScope'
          ? await caller.summary.forScope({
              scopeId: args.scopeId,
              date: args.date,
            })
          : args.action === 'forGroup'
            ? await caller.summary.forGroup({
                groupId: args.groupId,
                date: args.date,
              })
            : await caller.summary.forTeam({ date: args.date });
      return arrayPage(
        await summaryRows(
          q,
          view,
          access,
          args.action === 'forScope' ? args.scopeId : undefined,
        ),
        args.cursor,
      );
    },
  });
}
