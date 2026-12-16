import { sql } from 'drizzle-orm';
import { runCommand } from '../../core/command.js';
import type { Db } from '../../core/db.js';
import { notifications } from '../../core/schema.js';
import type { JobDef } from '../jobs/definitions.js';
import { systemActor } from '../jobs/reminders.js';
import { users } from '../org/schema.js';

export function aboutDataNoticeJob(version: number): JobDef {
  return {
    name: 'about_data_notice',
    dueRunKey: async () => (version >= 2 ? `v${version}` : null),
    run: (db, now) => sendAboutDataNotice(db, now, version),
  };
}

export async function rerunAboutDataNotice(
  db: Db,
  now: Date,
  runKey: string,
  currentVersion: number,
): Promise<string | null> {
  const version = Number(/^v([1-9]\d*)$/.exec(runKey)?.[1]);
  if (!Number.isSafeInteger(version) || version > currentVersion)
    return '无法确定这条记录对应的说明版本，未发送通知';
  if (version < currentVersion)
    return '说明已有更新的版本，旧版本的通知不再补发';
  return sendAboutDataNotice(db, now, currentVersion);
}

export async function sendAboutDataNotice(
  db: Db,
  now: Date,
  version: number,
): Promise<null> {
  if (version < 2) return null;
  return runCommand(
    db,
    {
      name: 'job.about_data_notice',
      actor: systemActor,
      actorType: 'system',
      input: { version },
    },
    async (c) => {
      const timestamp = now.toISOString();
      const inserted = await c.tx.execute(sql`
        insert into ${notifications}
          (recipient_id, kind, title, object_type, object_id, dedupe_key, created_at, updated_at)
        select ${users.id}, 'about_data_updated', ${`AI 与数据说明已更新（第 ${version} 版）`},
          'about_data', null, ${`about_data:v${version}`}, ${timestamp}, ${timestamp}
        from ${users}
        where ${users.status} = 'active'
        on conflict (recipient_id, dedupe_key) do nothing
      `);
      await c.audit({
        action: 'job.about_data_notice',
        objectType: 'about_data',
        // 说明页是全局单例，审计表要求对象有 UUID。
        objectId: '00000000-0000-0000-0000-000000000000',
        actingAs: 'self',
        before: null,
        after: { version, sent: inserted.rowCount },
      });
      return null;
    },
  );
}
