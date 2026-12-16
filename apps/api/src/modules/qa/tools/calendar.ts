import { z } from 'zod';
import { aliasId, cursorPage, pageArgs, registerQaTool } from './registry.js';

export function registerCalendar() {
  registerQaTool({
    name: 'calendar',
    description:
      'listRange 用 from、to 查日期范围内的日程。查询成员请假请用 people.memberProfile 的 availability。' +
      'list 查备忘，可按 id、kind 或 weekStart 筛选；mentionsForMe 无需筛选参数，返回提到我的备忘；comments 用备忘别名 id 查留言。',
    args: z.discriminatedUnion('action', [
      z.strictObject({
        action: z.literal('listRange'),
        from: z.iso.date(),
        to: z.iso.date(),
        id: aliasId.optional(),
        ...pageArgs,
      }),
      z.strictObject({
        action: z.literal('list'),
        id: aliasId.optional(),
        kind: z.enum(['weekly', 'long_term']).optional(),
        weekStart: z.iso.date().optional(),
        ...pageArgs,
      }),
      z.strictObject({ action: z.literal('mentionsForMe'), ...pageArgs }),
      z.strictObject({
        action: z.literal('comments'),
        id: aliasId,
        ...pageArgs,
      }),
    ]),
    async run(caller, args) {
      if (args.action === 'listRange') {
        const { action, ...input } = args;
        const page = await caller.event.listRange(input);
        return cursorPage(
          page.items.map((r) => ({
            ...r,
            type: 'calendar_event',
            scopeIds: [],
          })),
          page.nextCursor,
        );
      }
      if (args.action === 'comments') {
        const page = await caller.memo.list({
          id: args.id,
          commentCursor: args.cursor,
          commentLimit: args.limit ?? 50,
        });
        const memo = page.items[0];
        return cursorPage(
          memo?.comments.map((r) => ({
            ...r,
            citation: { id: args.id, type: 'memo', scopeIds: [] },
            scopeIds: [],
          })) ?? [],
          memo?.nextCommentCursor ?? null,
        );
      }
      const { action, ...input } = args;
      const page =
        action === 'list'
          ? await caller.memo.list(input)
          : await caller.memo.mentionsForMe(input);
      return cursorPage(
        page.items.map(({ nextCommentCursor, completedBy, ...r }) => ({
          ...r,
          completedById: completedBy,
          type: 'memo',
          scopeIds: [],
          moreComments: !!nextCommentCursor,
        })),
        page.nextCursor,
      );
    },
  });
}
