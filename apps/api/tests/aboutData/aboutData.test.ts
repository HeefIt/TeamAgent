import { createHash } from 'node:crypto';
import { eq, inArray, sql } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { appSettings } from '../../src/core/schema.js';
import { ABOUT_DATA } from '../../src/modules/aboutData/content.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

async function memberCaller() {
  const db = testDb();
  const member = await makeUser(db, { roles: [], mustChangePassword: false });
  return callerFor(db, member);
}

test('aboutData.get returns version 3 with the risk assist and alerts sections', async () => {
  const caller = await memberCaller();
  const notice = await caller.aboutData.get();

  expect(notice).toMatchObject({
    version: 3,
    date: '2026-12-05',
    title: 'AI 与数据说明',
  });
  expect(notice.sections.map((section) => section.title)).toEqual([
    '你的记录谁能看到',
    '哪些 AI 功能会读你的资料',
    '资料发到哪里',
    'AI 的结论不是对你的评价',
    '能力信息怎么查看和更正',
    '有疑问找谁',
  ]);
  expect(
    notice.sections.map((section) => section.listsEnabledFeatures),
  ).toEqual([undefined, true, undefined, undefined, undefined, undefined]);
  expect(
    notice.sections[1]?.blocks
      .filter((block) => block.kind === 'feature')
      .map((block) => block.feature),
  ).toEqual([
    'daily_summary',
    'weekly_summary',
    'record_assist',
    'record_auto_link',
    'next_day',
    'capability_mining',
    'intake',
    'qa',
    'risk_assist',
    'alerts',
    null,
  ]);
});

test('enabled features follow the AI settings', async () => {
  const caller = await memberCaller();
  const db = testDb();
  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(
      inArray(appSettings.key, [
        'ai_feature_daily_summary',
        'ai_feature_weekly_summary',
        'ai_feature_record_assist',
        'ai_feature_record_auto_link',
        'ai_feature_qa',
      ]),
    );
  await db
    .update(appSettings)
    .set({ value: 'false' })
    .where(
      inArray(appSettings.key, [
        'ai_enabled',
        'ai_feature_next_day',
        'ai_feature_capability_mining',
        'ai_feature_intake',
      ]),
    );
  expect((await caller.aboutData.get()).ai).toEqual({
    enabled: false,
    features: [],
  });

  await db
    .update(appSettings)
    .set({ value: 'true' })
    .where(eq(appSettings.key, 'ai_enabled'));
  expect((await caller.aboutData.get()).ai).toEqual({
    enabled: true,
    features: [
      'daily_summary',
      'weekly_summary',
      'record_assist',
      'record_auto_link',
      'qa',
    ],
  });

  await db
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_feature_qa'));
  expect((await caller.aboutData.get()).ai).toEqual({
    enabled: true,
    features: [
      'daily_summary',
      'weekly_summary',
      'record_assist',
      'record_auto_link',
    ],
  });

  await db
    .update(appSettings)
    .set({ value: 'false' })
    .where(eq(appSettings.key, 'ai_feature_record_assist'));
  expect((await caller.aboutData.get()).ai).toEqual({
    enabled: true,
    features: ['daily_summary', 'weekly_summary'],
  });
});

test.each(['risk_assist', 'alerts'] as const)(
  '%s is listed among enabled features only when its switch is on',
  async (feature) => {
    const db = testDb();
    const caller = await memberCaller();
    await db
      .update(appSettings)
      .set({ value: 'true' })
      .where(eq(appSettings.key, 'ai_enabled'));
    for (const value of ['false', 'true', 'false']) {
      await db
        .update(appSettings)
        .set({ value })
        .where(eq(appSettings.key, `ai_feature_${feature}`));
      const { ai } = await caller.aboutData.get();
      expect(ai.features.includes(feature)).toBe(value === 'true');
    }
  },
);

test('every AI feature setting has a keyed section in the notice', async () => {
  const prefix = 'ai_feature_';
  const settings = await testDb()
    .select({ key: appSettings.key })
    .from(appSettings)
    .where(sql`starts_with(${appSettings.key}, ${prefix})`);
  const settingKeys = new Set(
    settings.map(({ key }) => key.slice(prefix.length)),
  );
  const documentedKeys = new Set(
    ABOUT_DATA.sections
      .flatMap(({ blocks }) => blocks)
      .flatMap((block) =>
        block.kind === 'feature' && block.feature ? [block.feature] : [],
      ),
  );
  expect(
    documentedKeys,
    '系统加了新的 AI 功能开关，『AI 与数据说明』要补上这项功能的说明（带功能键的一节），并升版本号和日期',
  ).toEqual(settingKeys);
});

test('the notice text and date match the recorded version', async () => {
  const caller = await memberCaller();
  const { version, title, intro, sections } = await caller.aboutData.get();
  const digests: Record<number, { date: string; digest: string }> = {
    1: {
      date: '2026-11-29',
      digest:
        '66575d2a419c828240b24127f78fe51bbfec2ddb38c227b323c39004983b1662',
    },
    2: {
      date: '2026-11-29',
      digest:
        '073e544e6a75e2de073d0b8d69acbf631e3ad1911236d299bc1591a6b2083b83',
    },
    3: {
      date: '2026-12-05',
      digest:
        '6efe41c1ea79eaa4e1131f70926f8e233cb9d87cea9924c18642d0310b1c4e0f',
    },
  };
  const entry = digests[version];
  const digest = createHash('sha256')
    .update(JSON.stringify({ title, intro, sections }))
    .digest('hex');
  const message =
    '已经上线的版本，这里记下的值不要改；改正文就升版本号和日期，并为新版本记一条';
  expect(version, message).toBe(Math.max(...Object.keys(digests).map(Number)));
  expect(ABOUT_DATA.date, message).toBe(entry?.date);
  expect(digest, message).toBe(entry?.digest);
});
