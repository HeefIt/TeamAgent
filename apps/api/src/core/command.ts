import { createHash } from 'node:crypto';
import { and, eq, sql } from 'drizzle-orm';
import { withTransaction } from './agent/txContext.js';
import { type AuditInput, audit } from './audit.js';
import type { Actor } from './authz.js';
import type { Db, Tx } from './db.js';
import { AppError } from './errors.js';
import { type NotificationInput, notify } from './notify.js';
import { commandReceipts } from './schema.js';

export type CommandContext = {
  tx: Tx;
  actor: Actor;
  actorType: 'user' | 'system';
  audit(e: AuditInput): Promise<void>;
  notify(n: NotificationInput[]): Promise<void>;
};

export function requestHash(input: unknown): string {
  // 先按 JSON 语义归一化，再递归排序对象键；数组顺序保持不变。
  const json: unknown = JSON.parse(JSON.stringify(input));
  const canonical = JSON.stringify(json, (_key, value: unknown) => {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      return Object.fromEntries(
        Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
      );
    }
    return value;
  });
  return createHash('sha256').update(canonical).digest('hex');
}

export async function runCommand<T>(
  db: Db,
  o: {
    name: string;
    actor: Actor;
    key?: string;
    input: unknown;
    actorType?: 'user' | 'system';
    // 命令可在未就绪时提交通知，只有成功的业务结果才应重放。
    shouldRecordReceipt?: (result: T) => boolean;
    authorizeReplay?: (tx: Tx, response: T) => Promise<void>;
  },
  fn: (c: CommandContext) => Promise<T>,
): Promise<T> {
  try {
    return await db.transaction((tx) =>
      withTransaction(async () => {
        const scope = `${o.name}:${o.actorType === 'system' ? 'system' : o.actor.userId}`;
        let hash: string | undefined;
        if (o.key !== undefined) {
          // 事务级锁必须先于回执读取；业务、审计、通知和回执共用此事务。
          await tx.execute(
            sql`select pg_advisory_xact_lock(hashtext(${scope + o.key}))`,
          );
          hash = requestHash(o.input);
          const [receipt] = await tx
            .select()
            .from(commandReceipts)
            .where(
              and(
                eq(commandReceipts.scope, scope),
                eq(commandReceipts.key, o.key),
              ),
            );
          if (receipt) {
            if (receipt.requestHash !== hash) {
              throw new AppError(
                'IDEMPOTENCY_CONFLICT',
                '同一幂等键不能用于不同请求',
              );
            }
            const response = receipt.response as T;
            await o.authorizeReplay?.(tx, response);
            return response;
          }
        }

        const result = await fn({
          tx,
          actor: o.actor,
          actorType: o.actorType ?? 'user',
          audit: (e) => audit(tx, o.actor, e, o.actorType),
          notify: (n) => notify(tx, n),
        });
        if (
          o.key !== undefined &&
          hash !== undefined &&
          (o.shouldRecordReceipt?.(result) ?? true)
        ) {
          await tx.insert(commandReceipts).values({
            scope,
            key: o.key,
            requestHash: hash,
            statusCode: 200,
            // 显式编码 JSON，避免 JSON null 被作为 SQL NULL 绑定。
            response: sql`${JSON.stringify(result)}::jsonb`,
          });
        }
        return result;
      }),
    );
  } catch (error) {
    // 在事务外转换，确保业务、审计、通知和回执均已回滚。
    // 同时处理 pg 原始错误、Drizzle 包装及提交阶段失败；不自动重跑命令。
    let cause: unknown = error;
    const seen = new Set<unknown>();
    while (typeof cause === 'object' && cause !== null && !seen.has(cause)) {
      seen.add(cause);
      if (
        'code' in cause &&
        (cause.code === '40P01' || cause.code === '40001')
      ) {
        throw Object.assign(
          new AppError('OPERATION_CONFLICT', '操作冲突，请重试'),
          {
            sqlState: cause.code,
          },
        );
      }
      cause = 'cause' in cause ? cause.cause : undefined;
    }
    throw error;
  }
}
