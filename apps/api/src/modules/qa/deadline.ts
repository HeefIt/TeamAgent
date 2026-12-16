import { sql } from 'drizzle-orm';
import type { Tx } from '../../core/db.js';

class QuestionTimeout extends Error {}

export async function withQuestionDeadline<T>(
  deadline: number | undefined,
  read: () => Promise<T>,
  stop?: AbortSignal,
): Promise<T> {
  stop?.throwIfAborted();
  if (deadline === undefined && !stop) return read();
  const remaining = deadline === undefined ? undefined : deadline - Date.now();
  if (remaining !== undefined && remaining <= 0) throw new QuestionTimeout();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onStop: (() => void) | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      if (stop) {
        onStop = () => reject(stop.reason);
        stop.addEventListener('abort', onStop, { once: true });
      }
      if (remaining !== undefined)
        timer = setTimeout(() => reject(new QuestionTimeout()), remaining);
    });
    return await Promise.race([timeout, read()]);
  } finally {
    clearTimeout(timer);
    if (onStop) stop?.removeEventListener('abort', onStop);
  }
}

export async function setQuestionStatementTimeout(tx: Tx, deadline: number) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new QuestionTimeout();
  const milliseconds = Math.max(1000, remaining);
  // set_config 的第三个参数等价于 SET LOCAL，只影响当前事务。
  await tx.execute(
    sql`select set_config('statement_timeout', ${String(milliseconds)}, true)`,
  );
}

export function isQuestionTimeout(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error instanceof QuestionTimeout ||
      ('code' in error && error.code === '57014') ||
      isQuestionTimeout(error.cause))
  );
}
