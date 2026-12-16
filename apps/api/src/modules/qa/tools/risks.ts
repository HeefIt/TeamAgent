import { z } from 'zod';
import { associatedScopes } from '../../aiSummary/shared.js';
import { aliasId, cursorPage, pageArgs, registerQaTool } from './registry.js';

export function registerRisks() {
  registerQaTool({
    name: 'risks',
    description:
      '按状态、级别、种类或归属查询风险、问题和阻塞，或用别名读取详情。',
    args: z.discriminatedUnion('action', [
      z.strictObject({
        action: z.literal('list'),
        ...pageArgs,
        status: z
          .enum(['open', 'in_progress', 'deferred', 'closed'])
          .optional(),
        kind: z.enum(['risk', 'issue', 'blocker']).optional(),
        level: z.enum(['L1', 'L2', 'L3']).optional(),
        scopeId: aliasId.optional(),
      }),
      z.strictObject({ action: z.literal('get'), id: aliasId }),
    ]),
    async run(caller, args, q) {
      let page: Awaited<ReturnType<typeof caller.risk.list>>;
      if (args.action === 'get') {
        // 来源和升级历史只供事项详情页展示。
        const {
          fromSuggestion: _suggestion,
          fromAlert: _alert,
          escalations: _escalations,
          ...risk
        } = await caller.risk.get({
          id: args.id,
        });
        page = { items: [risk], nextCursor: null };
      } else {
        page = await caller.risk.list({
          cursor: args.cursor,
          limit: args.limit,
          status: args.status,
          kind: args.kind,
          level: args.level,
          scopeId: args.scopeId,
        });
      }
      const { risks } = await associatedScopes(
        q,
        [],
        page.items.map((r) => r.id),
      );
      return cursorPage(
        page.items.map((row) => ({
          ...row,
          type: 'risk',
          scopeIds: [...(risks.get(row.id) ?? [])],
        })),
        page.nextCursor,
      );
    },
  });
}
