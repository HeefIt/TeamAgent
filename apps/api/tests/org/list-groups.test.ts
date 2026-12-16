import { randomUUID } from 'node:crypto';
import type { Role } from '@teamhub/shared';
import { assert, expect, test } from 'vitest';
import { groups } from '../../src/modules/org/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

test.each([
  ['admin', true],
  ['team_manager', true],
  ['business', false],
  [undefined, false],
] as const)('listGroups authorizes %s', async (role, allowed) => {
  const db = testDb();
  const actor = await makeUser(db, {
    roles: role ? [role as Role] : [],
    mustChangePassword: false,
    totpSecret: role === 'admin' ? 'TESTONLY' : null,
  });
  const name = `虚构读取权限-${randomUUID()}`;
  const [group] = await db
    .insert(groups)
    .values({
      name,
      leaderId: actor.userId,
    })
    .returning();
  assert(group);
  const request = callerFor(db, actor).org.listGroups({ search: name });
  if (!allowed) {
    await expect(request).rejects.toMatchObject({
      code: 'FORBIDDEN',
      cause: { code: 'INACCESSIBLE' },
    });
    return;
  }
  await expect(request).resolves.toEqual({
    items: [
      {
        id: group.id,
        name,
        leaderId: actor.userId,
        version: 1,
        leader: {
          id: actor.userId,
          loginName: expect.any(String),
          displayName: '虚构成员',
          status: 'active',
        },
      },
    ],
    nextCursor: null,
  });
});

test('listGroups paginates, filters selected groups, and bounds each response', async () => {
  const db = testDb();
  const actor = await makeUser(db, {
    roles: ['team_manager'],
    mustChangePassword: false,
  });
  const prefix = `虚构分页小组-${randomUUID()}`;
  const created = await db
    .insert(groups)
    .values(
      Array.from({ length: 51 }, (_, index) => ({
        name: `${prefix}-${index}`,
      })),
    )
    .returning({ id: groups.id });
  const expectedIds = created.map(({ id }) => id).sort();
  const caller = callerFor(db, actor);
  const first = await caller.org.listGroups({ search: prefix });
  expect(first.items).toHaveLength(50);
  expect(first.items.map(({ id }) => id)).toEqual(expectedIds.slice(0, 50));
  expect(first.nextCursor).toBe(expectedIds[49]);
  const second = await caller.org.listGroups({
    search: prefix,
    cursor: first.nextCursor ?? undefined,
  });
  expect(second.items.map(({ id }) => id)).toEqual(expectedIds.slice(50));
  expect(second.nextCursor).toBeNull();
  expect(first.items[0]?.leader).toBeNull();
  const selected = await caller.org.listGroups({
    id: expectedIds[50],
    limit: 1,
  });
  expect(selected.items.map(({ id }) => id)).toEqual(expectedIds.slice(50));
  await expect(caller.org.listGroups({ id: randomUUID() })).resolves.toEqual({
    items: [],
    nextCursor: null,
  });
  for (const limit of [0, 101]) {
    await expect(caller.org.listGroups({ limit })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  }
});
