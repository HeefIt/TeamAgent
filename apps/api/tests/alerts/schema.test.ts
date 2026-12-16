import { eq, sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import {
  alerts,
  clampLevel,
  maxLevel,
  riskItems,
} from '../../src/db/schema.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeProject, makeUser, makeWorkItem } from '../helpers/factory.js';

async function fixture() {
  const db = testDb();
  const { userId } = await makeUser(db);
  const scope = await makeProject(db, { rootOwnerId: userId });
  const item = await makeWorkItem(db, { scopeId: scope.id, ownerId: userId });
  const values = {
    scopeId: scope.id,
    objectId: item.id,
    scenario: 'dependency_stalled',
    origin: 'rule',
    baseLevel: 'L2',
    level: 'L2',
    state: 'open',
  } as const;
  return { userId, values };
}

test('teamhub_agent can select, insert and update alerts but cannot touch alert_receipts or risk_escalations', async () => {
  const grants = sql`
    select table_name, array_agg(privilege_type::text order by privilege_type) as privileges
    from information_schema.role_table_grants
    where grantee = current_user and table_schema = 'public'
      and table_name in ('alerts', 'alert_receipts', 'risk_escalations')
    group by table_name order by table_name`;
  const privileges = ['INSERT', 'SELECT', 'UPDATE'];
  expect((await testDb().execute(grants)).rows).toEqual([
    { table_name: 'alert_receipts', privileges },
    { table_name: 'alerts', privileges },
    { table_name: 'risk_escalations', privileges },
  ]);
  const agent = testAgentDb();
  expect((await agent.execute(grants)).rows).toEqual([
    { table_name: 'alerts', privileges },
  ]);
  const { values } = await fixture();
  const [row] = await agent.insert(alerts).values(values).returning();
  if (!row) throw new Error('未创建告警');
  await agent.update(alerts).set({ level: 'L3' }).where(eq(alerts.id, row.id));
  expect(
    await agent.select().from(alerts).where(eq(alerts.id, row.id)),
  ).toMatchObject([
    { level: 'L3', ruleFacts: {}, evidenceIds: [], aiSourceIds: [] },
  ]);
});

test('only one open or registered alert may exist per scenario and object', async () => {
  const db = testDb();
  const { userId, values } = await fixture();
  const [risk] = await db
    .insert(riskItems)
    .values({ title: '虚构风险', kind: 'risk', handlerId: userId })
    .returning();
  if (!risk) throw new Error('未创建风险事项');
  const registered = {
    ...values,
    state: 'registered',
    riskItemId: risk.id,
  } as const;
  await db.insert(alerts).values(registered);
  await expect(db.insert(alerts).values(values)).rejects.toMatchObject({
    cause: { constraint: 'alerts_active_key_unique' },
  });
  await db
    .update(alerts)
    .set({ state: 'resolved' })
    .where(eq(alerts.objectId, values.objectId));
  await db.insert(alerts).values(values);
  await expect(db.insert(alerts).values(registered)).rejects.toMatchObject({
    cause: { constraint: 'alerts_active_key_unique' },
  });
});

test('a registered alert needs a risk item and a false alarm needs its four fields', async () => {
  const { userId, values } = await fixture();
  const insert = (fields: Partial<typeof alerts.$inferInsert>) =>
    testDb()
      .insert(alerts)
      .values({ ...values, ...fields });
  const violation = { cause: { code: '23514' } };
  await expect(insert({ state: 'registered' })).rejects.toMatchObject(
    violation,
  );
  const details = {
    falseAlarmBy: userId,
    falseAlarmReason: '虚构原因',
    falseAlarmLevel: 'L2',
    falseAlarmAt: new Date(),
  } as const;
  for (const field of Object.keys(details)) {
    await expect(
      insert({ ...details, state: 'false_alarm', [field]: null }),
    ).rejects.toMatchObject(violation);
    await expect(
      insert({ [field]: details[field as keyof typeof details] }),
    ).rejects.toMatchObject(violation);
  }
  await insert({ ...details, state: 'false_alarm' });
});

test('the schedule scenario requires a stage and levels cannot fall below the base', async () => {
  const db = testDb();
  const { values } = await fixture();
  for (const fields of [
    { scenario: 'key_node_schedule' },
    { stage: 'due' },
    { level: 'L1' },
  ] as const) {
    await expect(
      db.insert(alerts).values({ ...values, ...fields }),
    ).rejects.toMatchObject({ cause: { code: '23514' } });
  }
  await db
    .insert(alerts)
    .values({ ...values, scenario: 'key_node_schedule', stage: 'due' });
});

test('clampLevel and maxLevel order L1 < L2 < L3', () => {
  expect(maxLevel('L1', 'L2')).toBe('L2');
  expect(maxLevel('L3', 'L2')).toBe('L3');
  expect(clampLevel('L1', 'L2', 'L3')).toBe('L2');
  expect(clampLevel('L2', 'L1', 'L3')).toBe('L2');
  expect(clampLevel('L3', 'L1', 'L2')).toBe('L2');
});
