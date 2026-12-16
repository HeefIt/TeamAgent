import { inArray } from 'drizzle-orm';
import { z } from 'zod';
import type { Queryable } from '../../../core/db.js';
import { canReadCapabilities } from '../../capabilities/rules.js';
import { capabilities } from '../../capabilities/schema.js';
import { permits } from '../../changes/access.js';
import { assetScopes, capabilityScopes } from '../sourceScopes.js';
import { assetLookup, capabilitySearch } from './knowledgeArgs.js';
import {
  aliasId,
  cursorPage,
  pageArgs,
  type QaCaller,
  registerQaTool,
  reviewSourceId,
} from './registry.js';

type Asset = Awaited<ReturnType<QaCaller['asset']['list']>>['items'][number];
async function assetRows(q: Queryable, rows: Asset[]) {
  const scopes = await assetScopes(
    q,
    rows.map((r) => r.id),
  );
  return rows.flatMap((r) => {
    const scopeIds = scopes.get(r.id);
    if (!scopeIds) return [];
    return [
      {
        id: r.id,
        type: 'asset',
        scopeIds,
        name: r.name,
        category: r.category,
        purpose: r.purpose,
        scenarios: r.scenarios,
        productName: r.productName,
        ownerId: r.ownerId,
        locationText: r.locationText,
        status: r.status,
        verificationText: r.verificationText,
        maturity: r.maturity,
        restrictionsText: r.restrictionsText,
        reuseText: r.reuseText,
        sourceScope: r.sourceScope,
        sourceWorkItem: r.sourceWorkItem,
      },
    ];
  });
}
export function registerKnowledge() {
  registerQaTool({
    name: 'knowledge',
    description:
      '查某人的已确认能力用 forUser，userId 填 search 或 people.listUsers 找到的人员别名；查一组成员的能力用 forGroup，groupId 填小组别名。' +
      '按技能找人用 search，q 填能力关键词（如「驱动」），返回匹配的成员和已确认能力。' +
      '找可复用的资产用 list，可按 q、productId、status 筛选；用 get 的 id 传入资产别名可读详情及评审记录。',
    args: z.discriminatedUnion('action', [
      capabilitySearch,
      z.strictObject({
        action: z.literal('forUser'),
        userId: aliasId,
        ...pageArgs,
      }),
      z.strictObject({
        action: z.literal('forGroup'),
        groupId: aliasId,
        ...pageArgs,
      }),
      ...assetLookup.options,
    ]),
    async run(caller, args, q, access) {
      if (args.action === 'get') {
        const asset = await caller.asset.get({ id: args.id });
        const [row] = await assetRows(q, [asset]);
        const offset = Number(args.cursor ?? 0);
        const reviews = asset.reviews.slice(offset, offset + 50);
        const hasMore = !!row && asset.reviews.length > offset + 50;
        return {
          rows: row ? [{ ...row, ownerName: asset.ownerName, reviews }] : [],
          hasMore,
          nextPage: hasMore ? { offset: offset + 50 } : undefined,
        };
      }
      if (args.action === 'list') {
        const { action, ...input } = args;
        const page = await caller.asset.list(input);
        return cursorPage(await assetRows(q, page.items), page.nextCursor);
      }
      if (args.action === 'search') {
        const offset = Number(args.cursor ?? 0),
          limit = args.limit ?? 50;
        const hits = await caller.capability.search({
          q: args.q,
          offset,
          limit: limit + 1,
        });
        const page = hits.slice(0, limit);
        // 反查投影没有能力 ID。按唯一的人员和正式名称对应，当前能看档案才提供引用。
        const matches = await q
          .select({
            id: capabilities.id,
            userId: capabilities.userId,
            name: capabilities.name,
          })
          .from(capabilities)
          .where(
            inArray(
              capabilities.userId,
              page.map((h) => h.userId),
            ),
          );
        const byName = new Map(
          matches.map((m) => [`${m.userId}/${m.name}`, m.id]),
        );
        const ids = page.map((h) => byName.get(`${h.userId}/${h.capability}`));
        const scopes = await capabilityScopes(
          q,
          ids.filter((id) => id !== undefined),
        );
        const rows = [];
        for (const [i, h] of page.entries()) {
          const id = ids[i],
            scopeIds = id && scopes.get(id);
          if (!id || !scopeIds) continue;
          const readable = await permits(
            q,
            access.actor,
            canReadCapabilities(h.userId),
          );
          rows.push({
            ...h,
            scopeIds,
            ...(readable
              ? { type: 'capability', id }
              : { [reviewSourceId]: id }),
          });
        }
        return {
          rows,
          hasMore: hits.length > limit,
          nextPage: { offset: offset + limit },
        };
      }
      const page =
        args.action === 'forUser'
          ? await caller.capability.forUser({
              userId: args.userId,
              limit: args.limit,
              cursor: args.cursor,
            })
          : await caller.capability.forGroup({
              groupId: args.groupId,
              limit: args.limit,
              cursor: args.cursor,
            });
      const scopes = await capabilityScopes(
        q,
        page.items.map((r) => r.id),
      );
      return cursorPage(
        page.items.flatMap(
          ({
            evidenceLinks: _links,
            corrections: _corrections,
            confirmedBy,
            ...r
          }) => {
            const scopeIds = scopes.get(r.id);
            return scopeIds
              ? [
                  {
                    ...r,
                    confirmedById: confirmedBy,
                    type: 'capability',
                    scopeIds,
                  },
                ]
              : [];
          },
        ),
        page.nextCursor,
      );
    },
  });
}
