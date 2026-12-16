import { expect, test } from 'vitest';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

test('admins set the qa quota and prices with validation', async () => {
  const db = testDb();
  const admin = callerFor(
    db,
    await makeUser(db, {
      roles: ['admin'],
      mustChangePassword: false,
      totpSecret: 'TESTONLY',
    }),
  ).admin.aiSettings;
  const member = callerFor(
    db,
    await makeUser(db, { mustChangePassword: false }),
  ).admin.aiSettings;
  const settings = await admin.get();
  for (const [key, defaultValue, accepted, rejected] of [
    [
      'qa_daily_token_quota',
      '15000000',
      ['1', '2000000'],
      ['0', '-1', '1.5', ''],
    ],
    [
      'ai_price_input_per_m',
      '',
      ['2.5', '0.0001', ''],
      ['abc', '-1', '0.00001'],
    ],
    ['ai_price_output_per_m', '', ['0', '2.5', ''], ['abc', '-1', '0.00001']],
    ['ai_feature_qa', 'false', ['true', 'false'], ['yes']],
  ] as const) {
    const current = settings.find((row) => row.key === key);
    expect(current?.value).toBe(defaultValue);
    if (!current) throw new Error(`缺少设置 ${key}`);
    let version = current.version;
    await expect(
      member.set({ key, value: accepted[0], version }),
    ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
    for (const value of rejected)
      await expect(admin.set({ key, value, version })).rejects.toMatchObject({
        cause: { code: 'VALIDATION' },
      });
    for (const value of accepted) {
      const result = await admin.set({ key, value, version });
      expect(result).toMatchObject({ key, value, version: version + 1 });
      version = result.version;
    }
  }
});
