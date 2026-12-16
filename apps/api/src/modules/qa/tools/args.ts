import { z } from 'zod';

export const aliasId = z.string().min(1);
export const pageArgs = {
  cursor: aliasId.optional(),
  limit: z.number().int().min(1).max(50).optional(),
};
export const cursorArgs = { cursor: aliasId.optional() };
