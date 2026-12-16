import { z } from 'zod';

export function normalizeTitle(title: string) {
  return title.trim();
}
export const workItemTitle = z
  .string()
  .transform(normalizeTitle)
  .pipe(z.string().min(1).max(200));
