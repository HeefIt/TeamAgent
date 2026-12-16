import { z } from 'zod';
import { assetStatuses } from '../../assets/schema.js';
import { aliasId, cursorArgs, pageArgs } from './args.js';

// 普通问答与两个受限 Skill 共用同一批参数定义。
export const capabilitySearch = z.strictObject({
  action: z.literal('search'),
  q: z.string().trim().min(1).max(200),
  ...pageArgs,
});
export const assetLookup = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('list'),
    q: z.string().trim().max(200).optional(),
    productId: aliasId.optional(),
    status: z.enum(assetStatuses).optional(),
    ...pageArgs,
  }),
  z.strictObject({ action: z.literal('get'), id: aliasId, ...cursorArgs }),
]);
