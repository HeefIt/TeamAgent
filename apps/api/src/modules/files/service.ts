import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { type Actor, authorize } from '../../core/authz.js';
import type { Db } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { attachments } from './schema.js';

export function attachmentDirectory() {
  return resolve(process.env.ATTACHMENTS_DIR ?? 'data/attachments');
}
export function sha256(value: string | Buffer) {
  return createHash('sha256').update(value).digest('hex');
}
// 文件 IO 在事务外；数据库失败或重复批次时只移除本次创建的文件。
export async function stageArchive(raw: Buffer, file: string, actor: Actor) {
  const storageKey = randomUUID();
  const path = join(attachmentDirectory(), storageKey);
  await mkdir(attachmentDirectory(), { recursive: true });
  await writeFile(path, raw, { flag: 'wx', mode: 0o600 });
  return {
    values: {
      storageKey,
      filename: basename(file),
      mime: 'application/json',
      size: raw.length,
      sha256: sha256(raw),
      uploadedBy: actor.userId,
    },
    discard: () => unlink(path),
  };
}
export async function download(db: Db, actor: Actor, id: string) {
  await authorize(db, actor, async () => null);
  const [row] = await db
    .select()
    .from(attachments)
    .where(eq(attachments.id, id));
  if (!row || !/^[0-9a-f-]{36}$/.test(row.storageKey))
    throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  try {
    const data = await readFile(join(attachmentDirectory(), row.storageKey));
    return { data, filename: row.filename, mime: row.mime };
  } catch {
    throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  }
}
