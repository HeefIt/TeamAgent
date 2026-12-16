import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { appSettings, auditEvents } from '../../src/core/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

async function adminSettings() {
  const db = testDb();
  const admin = await makeUser(db, {
    roles: ['admin'],
    mustChangePassword: false,
    totpSecret: 'TESTONLY',
  });
  return callerFor(db, admin).admin.aiSettings;
}

async function enabledSince() {
  const [row] = await testDb()
    .select()
    .from(appSettings)
    .where(eq(appSettings.key, 'alerts_enabled_since'));
  if (!row) throw new Error('缺少告警启用时间');
  return row;
}

test('migration seeds the alert settings with their defaults and the feature off', async () => {
  const api = await adminSettings();
  const values = Object.fromEntries(
    (await api.get()).map((s) => [s.key, s.value]),
  );
  expect(values).toMatchObject({
    ai_feature_alerts: 'false',
    alert_delivery: 'trial',
    alert_due_workdays: '3',
    alert_dependency_workdays: '3',
    alert_escalation_l1_workdays: '3',
    alert_escalation_l2_workdays: '2',
    alert_daily_limit_per_user: '5',
  });
  expect(values).not.toHaveProperty('alerts_enabled_since');
  expect((await enabledSince()).value).toBe('');
  await expect(
    api.set({ key: 'alerts_enabled_since', value: '1', version: 1 }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
});

test('alert_delivery accepts trial and normal only', async () => {
  const api = await adminSettings();
  const key = 'alert_delivery';
  await expect(
    api.set({ key, value: 'off', version: 1 }),
  ).rejects.toMatchObject({
    cause: { code: 'VALIDATION' },
    message: '配置项或配置值不正确',
  });
  const normal = await api.set({ key, value: 'normal', version: 1 });
  expect(normal.value).toBe('normal');
  expect(
    (await api.set({ key, value: 'trial', version: normal.version })).value,
  ).toBe('trial');
});

test('the five alert numbers accept positive integers only', async () => {
  const api = await adminSettings();
  for (const key of [
    'alert_due_workdays',
    'alert_dependency_workdays',
    'alert_escalation_l1_workdays',
    'alert_escalation_l2_workdays',
    'alert_daily_limit_per_user',
  ]) {
    for (const value of ['0', '-1', '1.5', '', '9007199254740992']) {
      await expect(api.set({ key, value, version: 1 })).rejects.toMatchObject({
        cause: { code: 'VALIDATION' },
      });
    }
    await expect(
      api.set({ key, value: '1', version: 1 }),
    ).resolves.toMatchObject({ value: '1' });
  }
});

test('turning ai_feature_alerts on stamps alerts_enabled_since; saving true again leaves it unchanged', async () => {
  const api = await adminSettings();
  const key = 'ai_feature_alerts';
  const before = await enabledSince();
  const start = Date.now();
  const flag = await api.set({ key, value: 'true', version: 1 });
  const first = await enabledSince();
  expect(new Date(first.value).toISOString()).toBe(first.value);
  expect(Date.parse(first.value)).toBeGreaterThanOrEqual(start);
  expect(Date.parse(first.value)).toBeLessThanOrEqual(Date.now());
  expect(first.version).toBe(before.version + 1);
  const repeated = await api.set({ key, value: 'true', version: flag.version });
  expect(await enabledSince()).toEqual(first);
  const off = await api.set({ key, value: 'false', version: repeated.version });
  expect(await enabledSince()).toEqual(first);
  await api.set({ key, value: 'true', version: off.version });
  const second = await enabledSince();
  expect(second.version).toBe(first.version + 1);
  expect(Date.parse(second.value)).toBeGreaterThan(Date.parse(first.value));

  const audits = await testDb()
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.objectId, before.id))
    .orderBy(auditEvents.createdAt);
  expect(audits).toMatchObject([
    {
      action: 'admin.aiSettings.set',
      before: { value: '', version: before.version },
      after: { value: first.value, version: first.version },
    },
    {
      action: 'admin.aiSettings.set',
      before: { value: first.value, version: first.version },
      after: { value: second.value, version: second.version },
    },
  ]);
});
