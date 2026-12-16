import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { calendarExceptions } from '../../src/core/schema.js';
import { workRecords } from '../../src/modules/records/schema.js';
import {
  canReadSources,
  workdaysAfter,
  workdaysBefore,
} from '../../src/modules/riskAssist/sources.js';
import { riskItems } from '../../src/modules/risks/schema.js';
import { testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

test('canReadSources is true only when every id is a readable record, risk or work item', async () => {
  const db = testDb();
  const root = await makeUser(db);
  const other = await makeUser(db);
  const admin = await makeUser(db, { roles: ['admin'] });
  const scope = await makeProject(db, { rootOwnerId: root.userId });
  const item = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: root.userId,
  });
  const [record] = await db
    .insert(workRecords)
    .values({
      scopeId: scope.id,
      ownerId: root.userId,
      createdBy: root.userId,
      updatedBy: root.userId,
      workDate: '2026-12-02',
      doneText: '虚构记录',
    })
    .returning();
  const [risk] = await db
    .insert(riskItems)
    .values({
      kind: 'issue',
      handlerId: root.userId,
      title: '虚构问题',
    })
    .returning();
  if (!record || !risk) throw new Error('未创建测试来源');
  const ids = [item.id, record.id, risk.id];
  expect(await canReadSources(db, root, [...ids, item.id])).toBe(true);
  for (const id of ids)
    expect(await canReadSources(db, other, [id])).toBe(false);
  expect(await canReadSources(db, admin, ids)).toBe(true);
  for (const id of [scope.id, randomUUID(), 'unknown']) {
    expect(await canReadSources(db, admin, [...ids, id])).toBe(false);
  }
  await db
    .update(riskItems)
    .set({ handlerId: other.userId })
    .where(eq(riskItems.id, risk.id));
  expect(await canReadSources(db, root, ids)).toBe(false);
});

test('workdaysBefore and workdaysAfter skip Friday and Saturday', async () => {
  const db = testDb();
  expect(await workdaysBefore(db, '2026-12-06', 1)).toBe('2026-12-03');
  expect(await workdaysAfter(db, '2026-12-03', 2)).toBe('2026-12-07');
  await db.insert(calendarExceptions).values([
    { date: '2026-12-04', isWorkday: true },
    { date: '2026-12-06', isWorkday: false },
  ]);
  expect(await workdaysBefore(db, '2026-12-07', 1)).toBe('2026-12-04');
  expect(await workdaysAfter(db, '2026-12-03', 1)).toBe('2026-12-04');
  expect(await workdaysBefore(db, '2026-12-05', 0)).toBe('2026-12-05');
});
