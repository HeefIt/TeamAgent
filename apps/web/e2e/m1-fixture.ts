import { fileURLToPath } from 'node:url';
import { eq } from 'drizzle-orm';
import type { Db } from '../../api/src/core/db.js';
import { sessions } from '../../api/src/modules/auth/schema.js';
import { tokenHash } from '../../api/src/modules/auth/service.js';
import { runImport } from '../../api/src/modules/importer/run.js';
import { users } from '../../api/src/modules/org/schema.js';

export const importedSession = 'fictional-m1-imported-owner-session';

export async function seedM1(db: Db, adminId: string) {
  await runImport(db, {
    file: fileURLToPath(
      new URL('../../api/tests/fixtures/oa-sample.json', import.meta.url),
    ),
    mapping: { defaultRootOwner: adminId, isSynthetic: true, roots: {} },
    dryRun: false,
    synthetic: true,
    actor: { userId: adminId, roles: ['admin'] },
  });
  const [owner] = await db
    .select()
    .from(users)
    .where(eq(users.sourceId, 'u-a'));
  if (!owner) throw new Error('合成 OA 成员未导入');
  await db
    .update(users)
    .set({ mustChangePassword: false })
    .where(eq(users.id, owner.id));
  await db.insert(sessions).values({
    userId: owner.id,
    tokenHash: tokenHash(importedSession),
    expiresAt: new Date(Date.now() + 24 * 60 * 60_000),
  });
}
