import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { runAgentCommand } from '../../src/core/agent/command.js';
import { agentRuns } from '../../src/core/agent/schema.js';
import { auditEvents, notifications } from '../../src/core/schema.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

test.each(['password_hash', 'totp_secret', 'login_name'])(
  'the agent cannot read users.%s',
  async (column) => {
    await expect(
      testAgentDb().execute(
        sql`select ${sql.identifier(column)} from users limit 0`,
      ),
    ).rejects.toThrow(/permission denied/);
  },
);

test('the agent cannot read session tokens', async () => {
  await expect(
    testAgentDb().execute(sql`select token_hash from sessions limit 0`),
  ).rejects.toThrow(/permission denied/);
});

test.each([
  ['app', sql`insert into quadrant_suggestions default values`],
  ['app', sql`delete from quadrant_suggestions where false`],
  ['app', sql`update quadrant_suggestions set items = '[]' where false`],
  [
    'agent',
    sql`update quadrant_suggestions set response = 'accepted' where false`,
  ],
  [
    'agent',
    sql`insert into quadrant_suggestions (response) values ('accepted')`,
  ],
  [
    'agent',
    sql`insert into quadrant_suggestions (responded_at) values (now())`,
  ],
] as const)(
  '%s cannot write outside its quadrant suggestion columns (%#)',
  async (role, query) => {
    await expect(
      (role === 'app' ? testDb() : testAgentDb()).execute(query),
    ).rejects.toThrow(/permission denied|人工回应/);
  },
);

test('teamhub_agent cannot write business tables or update audit and notifications', async () => {
  const agent = testAgentDb();
  expect((await agent.execute(sql`select current_user`)).rows[0]).toEqual({
    current_user: 'teamhub_agent',
  });
  await expect(
    agent.execute(sql`insert into work_records default values`),
  ).rejects.toThrow(/permission denied/);
  await expect(
    agent.execute(sql`update work_records set version=version+1`),
  ).rejects.toThrow(/permission denied/);
  await expect(agent.execute(sql`delete from work_records`)).rejects.toThrow(
    /permission denied/,
  );
  await expect(
    agent.execute(sql`update audit_events set reason='x'`),
  ).rejects.toThrow(/permission denied/);
  await expect(
    agent.execute(sql`update notifications set title='x'`),
  ).rejects.toThrow(/permission denied/);
  await expect(agent.execute(sql`select * from audit_events`)).rejects.toThrow(
    /permission denied/,
  );
  await expect(agent.execute(sql`select * from notifications`)).rejects.toThrow(
    /permission denied/,
  );
  await expect(agent.execute(sql`delete from agent_runs`)).rejects.toThrow(
    /permission denied/,
  );
  await agent.execute(sql`select * from work_records`);
});

test('future business tables inherit SELECT only while AI tables allow explicit writes', async () => {
  const owner = ownerDb();
  await owner.execute(
    sql`create table agent_future_business_fixture (id integer)`,
  );
  try {
    await testAgentDb().execute(
      sql`select * from agent_future_business_fixture`,
    );
    await expect(
      testAgentDb().execute(
        sql`insert into agent_future_business_fixture values(1)`,
      ),
    ).rejects.toThrow(/permission denied/);
    await expect(
      testAgentDb().execute(sql`update agent_future_business_fixture set id=2`),
    ).rejects.toThrow(/permission denied/);
  } finally {
    await owner.execute(sql`drop table agent_future_business_fixture`);
  }
  await testAgentDb().insert(agentRuns).values({
    feature: 'intake',
    taskName: 'fixture',
    params: {},
    promptVersion: 'v1',
    status: 'failed',
  });
});

test('INSERT-only audit and deduplicated notifications work through runAgentCommand', async () => {
  const user = await makeUser(testDb());
  const runId = randomUUID();
  await runAgentCommand(
    testAgentDb(),
    { name: 'fixture', runId },
    async (c) => {
      await c.audit({
        action: 'fixture',
        objectType: 'agent_run',
        objectId: runId,
        after: { ok: true },
        reason: 'must be replaced',
      });
      const n = {
        recipientId: user.userId,
        kind: 'fixture',
        title: '虚构通知',
        objectType: 'agent_run',
        objectId: runId,
        dedupeKey: runId,
      };
      await c.notify([n]);
      await c.notify([n]);
    },
  );
  expect(await testDb().select().from(notifications)).toHaveLength(1);
  expect(await testDb().select().from(auditEvents)).toEqual([
    expect.objectContaining({
      actorType: 'agent',
      actorId: null,
      actingAs: null,
      reason: runId,
    }),
  ]);
});
