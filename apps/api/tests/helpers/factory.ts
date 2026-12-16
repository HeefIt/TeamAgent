import { randomUUID } from 'node:crypto';
import type { ErrorCode, Role } from '@teamhub/shared';
import { expect } from 'vitest';
import type { Actor } from '../../src/core/authz.js';
import type { Db } from '../../src/core/db.js';
import { AppError } from '../../src/core/errors.js';
import { userRoles } from '../../src/modules/auth/schema.js';
import { users } from '../../src/modules/org/schema.js';
import { products, scopes } from '../../src/modules/scopes/schema.js';
import { workItems } from '../../src/modules/workitems/schema.js';

export async function expectAppError(p: Promise<unknown>, code: ErrorCode) {
  await expect(p).rejects.toBeInstanceOf(AppError);
  await expect(p).rejects.toMatchObject({ code });
}

export async function makeUser(
  db: Db,
  opts: Partial<typeof users.$inferInsert> & { roles?: Role[] } = {},
): Promise<Actor> {
  const { roles = [], ...values } = opts;
  return db.transaction(async (tx) => {
    const [user] = await tx
      .insert(users)
      .values({
        loginName: `fixture-${randomUUID()}`,
        displayName: '虚构成员',
        ...values,
      })
      .returning({ id: users.id });
    if (!user) throw new Error('未创建测试用户');
    if (roles.length > 0) {
      await tx
        .insert(userRoles)
        .values(roles.map((role) => ({ userId: user.id, role })));
    }
    return { userId: user.id, roles };
  });
}

type ScopeOptions = Partial<typeof scopes.$inferInsert> & {
  rootOwnerId: string;
};

export async function makeProject(db: Db, opts: ScopeOptions) {
  const [project] = await db
    .insert(scopes)
    .values({
      name: `虚构项目-${randomUUID()}`,
      ...opts,
      kind: 'project',
      productId: null,
    })
    .returning();
  if (!project) throw new Error('未创建测试项目');
  return project;
}

export async function makeRelease(db: Db, opts: ScopeOptions) {
  let productId = opts.productId;
  if (!productId) {
    const [product] = await db
      .insert(products)
      .values({ name: '虚构产品' })
      .returning();
    if (!product) throw new Error('未创建测试产品');
    productId = product.id;
  }
  const [release] = await db
    .insert(scopes)
    .values({
      name: `虚构版本-${randomUUID()}`,
      ...opts,
      kind: 'release',
      productId,
    })
    .returning();
  if (!release) throw new Error('未创建测试版本');
  return release;
}

export async function makeWorkItem(
  db: Db,
  opts: Partial<typeof workItems.$inferInsert> & {
    scopeId: string;
    ownerId: string;
  },
) {
  const [item] = await db
    .insert(workItems)
    .values({
      type: 'task',
      title: `虚构工作项-${randomUUID()}`,
      closureState: opts.type === 'milestone' ? 'open' : null,
      ...opts,
    })
    .returning();
  if (!item) throw new Error('未创建测试工作项');
  return item;
}
