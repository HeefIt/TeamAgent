import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { authorize } from '../../src/core/authz.js';
import { userRoles } from '../../src/modules/auth/schema.js';
import { users } from '../../src/modules/org/schema.js';
import { testDb } from '../helpers/db.js';
import { expectAppError, makeUser } from '../helpers/factory.js';

test('authorize lets admin through and reports acting_as admin', async () => {
  const db = testDb();
  const admin = await makeUser(db, { roles: ['admin'] });
  expect(await authorize(db, admin, async () => null)).toBe('admin');
  expect(
    await authorize(db, admin, async () => {
      throw new Error('管理员不应调用权限规则');
    }),
  ).toBe('admin');
  expect(
    await db
      .select({ role: userRoles.role })
      .from(userRoles)
      .where(eq(userRoles.userId, admin.userId)),
  ).toEqual([{ role: 'admin' }]);
});

test('authorize rejects when the rule returns null', async () => {
  const db = testDb();
  const member = await makeUser(db);
  await expectAppError(
    authorize(db, member, async () => null),
    'INACCESSIBLE',
  );
});

test('authorize evaluates the rule with the supplied transaction and actor', async () => {
  const db = testDb();
  const member = await makeUser(db, { roles: ['team_manager', 'business'] });
  await db.transaction(async (tx) => {
    await tx
      .update(users)
      .set({ displayName: '事务内的虚构姓名' })
      .where(eq(users.id, member.userId));
    expect(
      await authorize(tx, member, async (q, actor) => {
        const [user] = await q
          .select()
          .from(users)
          .where(eq(users.id, actor.userId));
        return user?.displayName === '事务内的虚构姓名' ? 'self' : null;
      }),
    ).toBe('self');
  });
  await expectAppError(
    authorize(db, member, async () => null),
    'INACCESSIBLE',
  );
});
