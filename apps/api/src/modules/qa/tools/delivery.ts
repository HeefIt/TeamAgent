import { z } from 'zod';
import type { Queryable } from '../../../core/db.js';
import { associatedScopes } from '../../aiSummary/shared.js';
import {
  aliasId,
  arrayPage,
  cursorArgs,
  type QaCaller,
  registerQaTool,
  type ToolAccess,
} from './registry.js';
import { readableItemScopes, revisionAccess } from './scopes.js';

async function milestoneStatus(
  caller: QaCaller,
  q: Queryable,
  access: ToolAccess,
  id: string,
  cursor?: string,
) {
  const view = await caller.milestone.closeStatus({ milestoneId: id });
  const { snapshot, history } = view;
  const items = await readableItemScopes(q, access, [
    id,
    ...snapshot.deliverables.flatMap((d) => (d ? [d.id] : [])),
    ...history.flatMap((h) =>
      h.basis.flatMap((b) => (b ? [b.deliverableId] : [])),
    ),
  ]);
  const scopeIds = items.get(id);
  if (!scopeIds) return arrayPage([]);
  const revisions = await revisionAccess(q, access, [
    ...snapshot.deliverables.map((d) => d?.revisionId ?? null),
    ...history.flatMap((h) => h.basis.map((b) => b?.revisionId ?? null)),
  ]);
  const riskIds = [
    ...snapshot.risks.flatMap((r) => (r ? [r.id] : [])),
    ...history.flatMap((h) => h.linkedRisks.map((r) => r.id)),
  ];
  const { risks } = await associatedScopes(q, [], riskIds);
  const riskRows = <T extends { id: string }>(rows: (T | null)[]) =>
    rows.flatMap((r) => {
      const ids = r && risks.get(r.id);
      return r && ids?.size ? [{ ...r, type: 'risk', scopeIds: [...ids] }] : [];
    });
  const entries = [
    ...snapshot.conditions.map((r) => ({
      ...r,
      section: 'condition',
      scopeIds,
    })),
    ...snapshot.deliverables.flatMap((r) => {
      const ids = r && items.get(r.id);
      if (!r || !ids) return [];
      const { id, title, ...fields } = r;
      return [
        {
          id,
          title,
          ...revisions.fields(r.revisionId, fields),
          type: 'deliverable',
          scopeIds: ids,
        },
      ];
    }),
    ...riskRows(snapshot.risks),
    ...history.map((h) => ({
      section: 'history',
      closedAt: h.closedAt,
      reopenedAt: h.reopenedAt,
      scopeIds,
      basis: h.basis.flatMap((b) => {
        const ids = b && items.get(b.deliverableId);
        if (!b || !ids) return [];
        const { deliverableId, ...fields } = b;
        return [
          {
            deliverableId,
            id: deliverableId,
            type: 'deliverable',
            scopeIds: ids,
            ...revisions.fields(b.revisionId, fields),
          },
        ];
      }),
      linkedRisks: riskRows(h.linkedRisks),
    })),
  ];
  const page = arrayPage(entries, cursor);
  return {
    ...page,
    rows: [
      {
        id,
        type: 'milestone',
        scopeIds,
        closureState: view.closureState,
        requestState: view.request?.state,
        canRequest: view.canRequest,
        canDecideAs: view.canDecideAs,
        canReopen: view.canReopen,
        limited: view.limited,
        entries: page.rows,
      },
    ],
  };
}
export function registerDelivery() {
  registerQaTool({
    name: 'delivery',
    description:
      '查询里程碑关闭状态与依据、交付物修订及验收结论、项目交付记录、版本发布记录。',
    args: z.discriminatedUnion('action', [
      z.strictObject({
        action: z.literal('closeStatus'),
        milestoneId: aliasId,
        ...cursorArgs,
      }),
      z.strictObject({
        action: z.literal('get'),
        deliverableId: aliasId,
        ...cursorArgs,
      }),
      z.strictObject({
        action: z.literal('listForProject'),
        projectId: aliasId,
        ...cursorArgs,
      }),
      z.strictObject({
        action: z.literal('publications'),
        releaseId: aliasId,
        ...cursorArgs,
      }),
    ]),
    async run(caller, args, q, access) {
      if (args.action === 'closeStatus')
        return milestoneStatus(
          caller,
          q,
          access,
          args.milestoneId,
          args.cursor,
        );
      if (args.action === 'get') {
        const id = args.deliverableId;
        const view = await caller.deliverable.get({ deliverableId: id });
        const page = arrayPage(view.revisions, args.cursor);
        const scopes = await readableItemScopes(q, access, [id]);
        const scopeIds = scopes.get(id);
        if (!scopeIds) return arrayPage([]);
        const revisions = await revisionAccess(
          q,
          access,
          page.rows.map((r) => r.id),
        );
        const history = page.rows.flatMap((r) => {
          const source = revisions.sourceScopes(r.id);
          if (!source) return [];
          return [
            {
              id: r.id,
              label: r.label,
              kind: r.kind,
              submittedAt: r.submittedAt,
              verifyState: r.verifyState,
              records: r.records,
              scopeIds: [...scopeIds, ...source],
            },
          ];
        });
        return {
          ...page,
          rows: [
            {
              id,
              type: 'deliverable',
              scopeIds,
              state: view.state,
              acceptanceOwner: view.acceptanceOwner,
              revisions: history,
            },
          ],
        };
      }
      if (args.action === 'publications') {
        const rows = await caller.delivery.publications({
          releaseId: args.releaseId,
        });
        const scopeIds = [args.releaseId];
        const citation = { type: 'release', id: args.releaseId, scopeIds };
        return arrayPage(
          rows.map(({ linkedRisks: _risks, ...r }) => ({
            ...r,
            citation,
            scopeIds,
          })),
          args.cursor,
        );
      }
      const { deliveries, outstanding } = await caller.delivery.listForProject({
        projectId: args.projectId,
      });
      const scopeIds = [args.projectId],
        citation = { type: 'project', id: args.projectId, scopeIds };
      const items = await readableItemScopes(
        q,
        access,
        deliveries.flatMap((r) => r.deliveredItems.map((i) => i.deliverableId)),
      );
      const revisions = await revisionAccess(
        q,
        access,
        deliveries.flatMap((r) => r.deliveredItems.map((i) => i.revisionId)),
      );
      return arrayPage(
        [
          ...deliveries.map((r) => ({
            section: 'delivery',
            kind: r.kind,
            createdAt: r.createdAt,
            actorName: r.actorName,
            scopeIds,
            citation,
            deliveredItems: r.deliveredItems.flatMap(
              ({ revisionId, revisionLabel, ...i }) => {
                const ids = items.get(i.deliverableId);
                return ids
                  ? [
                      {
                        ...i,
                        ...revisions.fields(revisionId, {
                          revisionId,
                          revisionLabel,
                        }),
                        id: i.deliverableId,
                        type: 'deliverable',
                        scopeIds: ids,
                      },
                    ]
                  : [];
              },
            ),
          })),
          ...outstanding.map((r) => ({
            section: 'outstanding',
            text: r.text,
            plan: r.plan,
            state: r.state,
            ownerName: r.ownerName,
            scopeIds,
            citation,
          })),
        ],
        args.cursor,
      );
    },
  });
}
