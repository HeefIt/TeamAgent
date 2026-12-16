import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import type { Db } from '../../src/core/db.js';
import { workCalendar } from '../../src/core/schema.js';
import { ownerDb, testDb } from '../helpers/db.js';

async function insertAuditRow(db: Db) {
  await db.execute(sql`
    insert into audit_events (actor_type, action, object_type, object_id)
    values ('system', 'test.created', 'test', '00000000-0000-4000-8000-000000000001')
  `);
}

test('teamhub_app cannot update or delete audit_events', async () => {
  const db = testDb();
  await insertAuditRow(db);
  await expect(
    db.execute(sql`update audit_events set action='x'`),
  ).rejects.toThrow(/permission denied/);
  await expect(db.execute(sql`delete from audit_events`)).rejects.toThrow(
    /permission denied/,
  );
});

test('even the owner is stopped by the trigger', async () => {
  await expect(
    ownerDb().execute(sql`delete from audit_events`),
  ).rejects.toThrow(/append-only/);
});

test('work calendar defaults to Sunday through Thursday', async () => {
  const rows = await testDb().select().from(workCalendar);
  expect(rows.map((r) => r.weekday).sort()).toEqual([0, 1, 2, 3, 4]);
});
