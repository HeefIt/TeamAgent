import type { Tx } from './db.js';
import { notifications } from './schema.js';

export type NotificationInput = {
  recipientId: string;
  kind: string;
  title: string;
  objectType: string;
  objectId: string;
  dedupeKey: string;
};

export async function notify(tx: Tx, n: NotificationInput[]): Promise<void> {
  if (n.length === 0) return;
  await tx
    .insert(notifications)
    .values(n)
    // 不显式读取冲突列，允许 INSERT-only 的 agent 账号发送通知。
    // id 由数据库生成；业务唯一约束仍是 recipient_id + dedupe_key。
    .onConflictDoNothing();
}
