import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testAgentDb, testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

async function adminCaller() {
  const db = testDb();
  return callerFor(
    db,
    await makeUser(db, {
      roles: ['admin'],
      mustChangePassword: false,
      totpSecret: 'TESTONLY',
    }),
  );
}

const scanOrderMessage = '每日风险扫描时间必须晚于日汇总时间';

test('migration seeds risk assist settings with the feature off', async () => {
  const admin = (await adminCaller()).admin.aiSettings;
  const settings = await admin.get();
  const values = Object.fromEntries(settings.map((s) => [s.key, s.value]));
  const summary = new Date(`2000-01-01T${values.summary_time}:00Z`);
  const scan = new Date(
    Math.min(summary.getTime() + 15 * 60_000, Date.UTC(2000, 0, 1, 23, 59)),
  );
  expect(values).toMatchObject({
    ai_feature_risk_assist: 'false',
    risk_analysis_daily_limit: '20',
    risk_assist_daily_token_quota: '5000000',
    risk_scan_time: scan.toISOString().slice(11, 16),
  });
  const flag = settings.find((s) => s.key === 'ai_feature_risk_assist');
  if (!flag) throw new Error('缺少风险辅助开关');
  await expect(
    admin.set({ key: flag.key, value: 'true', version: flag.version }),
  ).resolves.toMatchObject({ value: 'true' });
});

test('risk_scan_time must be later than summary_time', async () => {
  const api = (await adminCaller()).admin.aiSettings;
  await expect(
    api.set({ key: 'risk_scan_time', value: '08:30', version: 1 }),
  ).rejects.toMatchObject({
    cause: { code: 'VALIDATION' },
    message: scanOrderMessage,
  });
});

test('moving summary_time past risk_scan_time is refused from both entry points', async () => {
  const api = await adminCaller();
  const input = { key: 'summary_time', value: '08:46', version: 1 };
  await expect(api.admin.aiSettings.set(input)).rejects.toMatchObject({
    cause: { code: 'VALIDATION' },
    message: scanOrderMessage,
  });
  await expect(api.org.setSetting(input)).rejects.toMatchObject({
    cause: { code: 'VALIDATION' },
    message: `${scanOrderMessage}，请在「管理 → AI 设置」中修改每日风险扫描时间`,
  });
});

test('concurrent scan and summary changes preserve their strict ordering', async () => {
  const api = await adminCaller();
  const results = await Promise.allSettled([
    api.admin.aiSettings.set({
      key: 'risk_scan_time',
      value: '08:34',
      version: 1,
    }),
    api.org.setSetting({ key: 'summary_time', value: '08:35', version: 1 }),
  ]);
  expect(results.filter((r) => r.status === 'rejected')).toMatchObject([
    {
      reason: {
        message: expect.stringContaining(scanOrderMessage),
        cause: { code: 'VALIDATION' },
      },
    },
  ]);
  const settings = await api.admin.aiSettings.get();
  expect(settings.find((s) => s.key === 'risk_scan_time')?.value).toBe(
    results[0]?.status === 'fulfilled' ? '08:34' : '08:45',
  );
  expect(settings.find((s) => s.key === 'summary_time')?.value).toBe(
    results[1]?.status === 'fulfilled' ? '08:35' : '08:30',
  );
});

test('risk assist integer settings accept positive integers only', async () => {
  const admin = (await adminCaller()).admin.aiSettings;
  for (const key of [
    'risk_analysis_daily_limit',
    'risk_assist_daily_token_quota',
  ]) {
    for (const value of ['0', '-1', '1.5', '', '9007199254740992'])
      await expect(admin.set({ key, value, version: 1 })).rejects.toMatchObject(
        { cause: { code: 'VALIDATION' } },
      );
    await expect(
      admin.set({ key, value: '1', version: 1 }),
    ).resolves.toMatchObject({ key, value: '1' });
  }
});

test('agent_suggestions accepts the risk_candidate kind', async () => {
  const [suggestion] = await testAgentDb()
    .insert(agentSuggestions)
    .values({
      kind: 'risk_candidate',
      subjectType: 'scope',
      subjectId: randomUUID(),
      content: {},
      evidenceIds: [],
    })
    .returning({ kind: agentSuggestions.kind });
  expect(suggestion?.kind).toBe('risk_candidate');
});

test.each([
  ['app', testDb, ['DELETE', 'SELECT'], ['SELECT']],
  ['agent', testAgentDb, ['INSERT', 'SELECT'], ['INSERT', 'SELECT', 'UPDATE']],
] as const)(
  '%s has only the intended risk table privileges',
  async (_role, connect, analyses, states) => {
    const { rows } = await connect().execute(sql`
    select table_name, array_agg(privilege_type::text order by privilege_type) as privileges
    from information_schema.role_table_grants
    where table_schema = 'public' and grantee = current_user
      and table_name in ('risk_analyses', 'risk_scan_states')
    group by table_name order by table_name`);
    expect(rows).toEqual([
      { table_name: 'risk_analyses', privileges: analyses },
      { table_name: 'risk_scan_states', privileges: states },
    ]);
  },
);

async function seedDailyTimes(link: string, summary: string, scan: string) {
  await testDb().execute(sql`
    update app_settings as s set value = fixture.value, version = 1
    from (values ('record_auto_link_time', ${link}), ('summary_time', ${summary}),
                 ('risk_scan_time', ${scan})) as fixture(key, value)
    where s.key = fixture.key
  `);
}

test('changing one daily time only checks the pairs that involve it', async () => {
  const admin = (await adminCaller()).admin.aiSettings;
  await seedDailyTimes('23:58', '23:59', '23:59');
  await expect(
    admin.set({ key: 'record_auto_link_time', value: '23:00', version: 1 }),
  ).resolves.toMatchObject({ value: '23:00' });
  await expect(
    admin.set({ key: 'risk_scan_time', value: '23:58', version: 1 }),
  ).rejects.toMatchObject({
    cause: { code: 'VALIDATION' },
    message: scanOrderMessage,
  });

  await seedDailyTimes('00:00', '00:00', '00:15');
  await expect(
    admin.set({ key: 'risk_scan_time', value: '00:30', version: 1 }),
  ).resolves.toMatchObject({ value: '00:30' });
});

test.each(['ai', 'org'] as const)(
  'a legacy 23:58 / 23:59 configuration can reach three increasing times (%s)',
  async (source) => {
    await seedDailyTimes('23:58', '23:59', '23:59');
    const api = await adminCaller();
    const set = source === 'ai' ? api.admin.aiSettings.set : api.org.setSetting;
    await set({ key: 'record_auto_link_time', value: '23:00', version: 1 });
    await set({ key: 'summary_time', value: '23:30', version: 1 });
    const settings = await api.admin.aiSettings.get();
    expect(
      Object.fromEntries(settings.map((s) => [s.key, s.value])),
    ).toMatchObject({
      record_auto_link_time: '23:00',
      summary_time: '23:30',
      risk_scan_time: '23:59',
    });
  },
);
