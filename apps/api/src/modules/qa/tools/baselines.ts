import { z } from 'zod';
import type { Queryable } from '../../../core/db.js';
import type { BaselineDraft } from '../../baselines/content.js';
import { changeScopes } from '../sourceScopes.js';
import {
  aliasId,
  arrayPage,
  businessScopes,
  cursorArgs,
  cursorPage,
  fieldScopes,
  type QaCaller,
  registerQaTool,
  type ToolAccess,
} from './registry.js';
import { readableItemScopes } from './scopes.js';

export function changePage<T>(
  page: { items: T[]; nextCursor?: string | null },
  rows: Parameters<typeof cursorPage>[0],
) {
  return {
    rows,
    hasMore: !!page.nextCursor,
    nextPage: page.nextCursor ? { changeCursor: page.nextCursor } : undefined,
  };
}
function itemIds(content: BaselineDraft | null) {
  if (!content) return [];
  return [
    ...content.resources,
    ...content.deliverables,
    ...content.milestones,
    ...content.milestones.flatMap((m) => m.deliverables),
  ].flatMap((row) => (row.workItemId ? [row.workItemId] : []));
}
function scopedItem<T extends { workItemId: string }>(
  item: T,
  scopes: Map<string, string[]>,
) {
  const scopeIds = scopes.get(item.workItemId);
  return scopeIds?.length
    ? [
        {
          ...item,
          scopeIds,
          citation: { type: 'work_item', id: item.workItemId, scopeIds },
        },
      ]
    : [];
}
function contentView(
  content: BaselineDraft | null,
  scopes: Map<string, string[]>,
  scopeId: string,
) {
  if (!content) return null;
  return {
    ...content,
    milestones: content.milestones.flatMap((m) =>
      scopedItem(
        {
          ...m,
          deliverables: m.deliverables.flatMap((d) => scopedItem(d, scopes)),
        },
        scopes,
      ),
    ),
    deliverables: content.deliverables.flatMap((d) => scopedItem(d, scopes)),
    resources: content.resources.flatMap((r) =>
      r.workItemId
        ? scopedItem({ ...r, workItemId: r.workItemId }, scopes)
        : [{ ...r, scopeIds: [scopeId] }],
    ),
  };
}
async function changeView(
  caller: QaCaller,
  q: Queryable,
  access: ToolAccess,
  id: string,
) {
  const change = await caller.changeRequest.get({ id });
  const revision = change.currentRevision;
  const sides = [...revision.targets, ...change.affected];
  const visible = new Set<string>();
  for (const { scope } of sides)
    if (access.allows([scope.id])) visible.add(scope.id);
  // get 已按申请当事人权限裁剪每个目标；diff 为 null 表示该目标的内容不可读。
  const targets = revision.targets.filter(
    (t) => visible.has(t.scope.id) && t.diff !== null,
  );
  const affected = change.affected.filter(
    (t) => visible.has(t.scope.id) && t.scope.canOpen,
  );
  const whole = sides.length > 0 && sides.every((t) => visible.has(t.scope.id));
  if (!whole && !targets.length && !affected.length) return [];
  const scopes = await readableItemScopes(q, access, [
    ...targets.flatMap((t) => [...itemIds(t.base), ...itemIds(t.draft)]),
    ...change.affected.flatMap((s) => s.items.map((i) => i.id)),
    ...revision.moves.flatMap((m) =>
      m.toParentId ? [m.workItemId, m.toParentId] : [m.workItemId],
    ),
  ]);
  return [
    {
      id,
      type: 'change_request',
      scopeIds: [],
      state: change.state,
      ...(whole && {
        [fieldScopes]: visible,
        title: change.title,
        reason: revision.reason,
        impact: revision.impact,
        ...(change.externalConfirmations && {
          [businessScopes]: revision.targets.map((t) => t.scope.id),
          externalConfirmations: change.externalConfirmations.map(
            ({ recordedBy, ...confirmation }) => ({
              ...confirmation,
              recordedById: recordedBy,
            }),
          ),
        }),
      }),
      targets: targets.map((t) => ({
        scopeIds: [t.scope.id],
        [businessScopes]:
          t.diff && 'externalCommitments' in t.diff ? [t.scope.id] : [],
        scope: {
          ...t.scope,
          ...(t.scope.canOpen && { type: 'scope' }),
          scopeIds: [t.scope.id],
        },
        baseVersionId: t.baseVersionId,
        base: contentView(t.base, scopes, t.scope.id),
        draft: contentView(t.draft, scopes, t.scope.id),
        diff: t.diff && {
          scopeFields: t.diff.scopeFields,
          added: t.diff.added.flatMap((workItemId) =>
            scopedItem({ workItemId }, scopes),
          ),
          removed: t.diff.removed.flatMap((workItemId) =>
            scopedItem({ workItemId }, scopes),
          ),
          changed: t.diff.changed.flatMap((item) => scopedItem(item, scopes)),
          releaseConditions: t.diff.releaseConditions,
          ...('externalCommitments' in t.diff && {
            externalCommitments: t.diff.externalCommitments,
          }),
        },
        outstandingRemovals: t.outstandingRemovals,
        decision: change.status.targets.find((s) => s.scopeId === t.scope.id)
          ?.decision,
      })),
      decisions: change.decisions
        .filter((d) => visible.has(d.scopeId))
        .map((d) => ({ ...d, scopeIds: [d.scopeId] })),
      moves: (whole ? revision.moves : [])
        .filter((m) => visible.has(m.toScopeId))
        .flatMap(({ toParentId, ...move }) => {
          const parent = toParentId && scopes.get(toParentId);
          const showParent = Boolean(parent?.length && access.allows(parent));
          return scopedItem(
            {
              ...move,
              ...(toParentId === null || showParent ? { toParentId } : {}),
            },
            scopes,
          ).map((row) => ({
            ...row,
            scopeIds: [
              ...row.scopeIds,
              move.toScopeId,
              ...(parent && showParent ? parent : []),
            ],
          }));
        }),
      affected: affected.map((t) => ({
        ...t,
        scopeIds: [t.scope.id],
        items: t.items.flatMap((i) =>
          i.canOpen
            ? scopedItem(
                { workItemId: i.id, title: i.title, status: i.status },
                scopes,
              )
            : [],
        ),
      })),
    },
  ];
}
export function registerBaselines() {
  registerQaTool({
    name: 'baseline',
    description:
      '查询当前或历史基线、原定与实际的比较，以及范围变更列表和申请详情。get 用于变更申请。',
    args: z.discriminatedUnion('action', [
      z.strictObject({ action: z.literal('current'), scopeId: aliasId }),
      z.strictObject({
        action: z.enum(['versions', 'compare', 'listForScope']),
        scopeId: aliasId,
        ...cursorArgs,
      }),
      z.strictObject({ action: z.literal('get'), id: aliasId }),
    ]),
    async run(caller, args, q, access) {
      if (args.action === 'get')
        return cursorPage(await changeView(caller, q, access, args.id), null);
      if (args.action === 'listForScope') {
        const page = await caller.changeRequest.listForScope({
          scopeId: args.scopeId,
          cursor: args.cursor,
        });
        const scopes = await changeScopes(
          q,
          page.items.map((r) => r.id),
        );
        return changePage(
          page,
          page.items.flatMap((r) => {
            const ids = scopes.get(r.id);
            return ids
              ? [
                  {
                    ...r,
                    type: 'change_request',
                    scopeIds: [args.scopeId, ...ids],
                  },
                ]
              : [];
          }),
        );
      }
      if (args.action === 'compare') {
        const result = await caller.baseline.compare({ scopeId: args.scopeId });
        if (!result) return cursorPage([], null);
        const scopeIds = [args.scopeId];
        const items = [...result.milestones, ...result.deliverables];
        const scopes = await readableItemScopes(
          q,
          access,
          items.map((i) => i.workItemId),
        );
        const changes = await changeScopes(
          q,
          result.versions.flatMap((v) =>
            v.changeRequest ? [v.changeRequest.id] : [],
          ),
        );
        const versions = result.versions.map(
          ({ changeRequest, reason, ...v }) => {
            const ids = changeRequest && changes.get(changeRequest.id);
            const canSend =
              changeRequest === null ||
              (ids && access.allows(ids) && changeRequest.canOpen);
            return {
              ...v,
              type: 'baseline_version',
              scopeIds,
              ...(canSend && {
                reason,
                changeRequest: changeRequest && {
                  ...changeRequest,
                  type: 'change_request',
                  scopeIds: ids,
                },
              }),
            };
          },
        );
        const citation = { id: args.scopeId, type: 'scope', scopeIds };
        return arrayPage(
          [
            { section: 'scopeText', ...result.scopeText, citation, scopeIds },
            ...versions,
            ...items.flatMap((i) =>
              i.actual.canOpen
                ? scopedItem(i, scopes).map((r) => ({
                    ...r,
                    scopeIds: [args.scopeId, ...r.scopeIds],
                  }))
                : [],
            ),
          ],
          args.cursor,
        );
      }
      if (args.action === 'versions') {
        const versions = await caller.baseline.versions({
          scopeId: args.scopeId,
        });
        return arrayPage(
          versions.map((v) => ({
            id: v.id,
            type: 'baseline_version',
            versionNo: v.versionNo,
            kind: v.kind,
            effectiveAt: v.effectiveAt,
            scopeIds: [args.scopeId],
          })),
          args.cursor,
        );
      }
      const v = await caller.baseline.current({ scopeId: args.scopeId });
      if (!v) return cursorPage([], null);
      const scopes = await readableItemScopes(q, access, itemIds(v.content));
      return cursorPage(
        [
          {
            id: v.id,
            type: 'baseline_version',
            scopeIds: [v.scopeId],
            [businessScopes]:
              'externalCommitments' in v.content ? [v.scopeId] : [],
            scopeId: v.scopeId,
            versionNo: v.versionNo,
            kind: v.kind,
            effectiveAt: v.effectiveAt,
            content: contentView(v.content, scopes, v.scopeId),
          },
        ],
        null,
      );
    },
  });
}
