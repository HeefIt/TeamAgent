import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  expect,
  type Page,
  test,
} from '@playwright/test';
import type { inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../api/src/router.js';
import { introKey } from './intro.js';
import { recordSessions } from './seed.js';

test.use({ storageState: { cookies: [], origins: [] } });

type Outputs = inferRouterOutputs<AppRouter>;
const noticeTitle = 'AI 与数据说明';
const noticeVersion = '第 3 版 · 2026-12-05';
const adminCookie = { Cookie: `teamhub_session=${recordSessions.admin}` };

async function openAsMember(page: Page, path = '/') {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.other,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
    },
  ]);
  await page.goto(path);
}

async function setAiSetting(
  request: APIRequestContext,
  key:
    | 'ai_enabled'
    | 'ai_feature_daily_summary'
    | 'ai_feature_weekly_summary'
    | 'ai_feature_qa'
    | 'ai_feature_risk_assist'
    | 'ai_feature_alerts',
  value: string,
) {
  const response = await request.get('/api/trpc/admin.aiSettings.get', {
    headers: adminCookie,
  });
  await expect(response).toBeOK();
  const settings: Outputs['admin']['aiSettings']['get'] = (
    await response.json()
  ).result.data;
  const setting = settings.find((row) => row.key === key);
  if (!setting) throw new Error(`缺少 AI 设置 ${key}`);
  if (value !== setting.value) {
    const saved = await request.post('/api/trpc/admin.aiSettings.set', {
      headers: {
        ...adminCookie,
        'x-teamhub-csrf': '1',
        'Idempotency-Key': randomUUID(),
      },
      data: { key, version: setting.version, value },
    });
    await expect(saved).toBeOK();
  }
  return setting.value;
}

test('the footer link opens the notice with its version and the enabled AI features', async ({
  page,
  request,
}) => {
  await page.goto('/');
  await page.evaluate((key) => localStorage.setItem(key, '1'), introKey);
  const footerLink = page.getByRole('link', { name: noticeTitle, exact: true });
  await expect(footerLink).toHaveCount(0);
  await openAsMember(page);
  await expect(footerLink).toBeVisible();

  const restore: (() => Promise<string>)[] = [];
  try {
    for (const key of [
      'ai_feature_daily_summary',
      'ai_feature_weekly_summary',
      'ai_feature_qa',
      'ai_feature_risk_assist',
      'ai_feature_alerts',
      'ai_enabled',
    ] as const) {
      const previous = await setAiSetting(request, key, 'true');
      restore.unshift(() => setAiSetting(request, key, previous));
    }

    await footerLink.click();
    await expect(page).toHaveURL(/#\/about-data$/);
    await expect(
      page.getByRole('heading', { level: 1, name: noticeTitle }),
    ).toBeVisible();
    await expect(page.getByText(noticeVersion, { exact: true })).toBeVisible();
    await expect(page.getByRole('heading', { level: 2 })).toHaveText([
      '你的记录谁能看到',
      '哪些 AI 功能会读你的资料',
      '资料发到哪里',
      'AI 的结论不是对你的评价',
      '能力信息怎么查看和更正',
      '有疑问找谁',
    ]);
    await expect(page.locator('main strong')).toHaveText([
      '日报',
      '周计划',
      '留言和表情',
      '遇到的问题',
      '能力记录',
      '备忘和日程',
      '问答记录',
      '目前开着的 AI 功能',
      '每日汇总',
      '每周汇总',
      'AI 提醒员',
      '日报默认绑定',
      '下一步工作建议',
      '能力和资产挖掘',
      '承接评估',
      '问答',
      '风险辅助',
      'AI 告警',
      '填写辅助',
    ]);

    const qaDescription = page.getByText(/^问答：你在「问答」页/);
    await expect(qaDescription).toContainText(
      '回答会标出依据的记录，没标出依据的部分请自己核对；',
    );
    await expect(qaDescription).toContainText(
      '管理员看不到你的问题和回答，只能看到每次提问的时间、处理结果、查了几次资料和用了多少额度。',
    );
    await expect(
      page.getByText(/^AI 生成的摘要、建议、候选和告警保存在 TeamHub 里/),
    ).toContainText(
      '系统里的 AI 运行记录只记读了哪些记录的编号、处理结果和用量，不另存一份正文。',
    );

    const enabled = page.getByRole('region', { name: '目前开着的 AI 功能' });
    const response = await page.request.get('/api/trpc/aboutData.get');
    await expect(response).toBeOK();
    const notice: Outputs['aboutData']['get'] = (await response.json()).result
      .data;
    const labels = notice.sections
      .flatMap(({ blocks }) => blocks)
      .filter((block) => block.kind === 'feature')
      .filter(
        (block) =>
          block.feature !== null && notice.ai.features.includes(block.feature),
      )
      .map((block) => block.title);
    await expect(enabled.getByRole('button')).toHaveText(labels);
    await expect(
      enabled.getByRole('button', { name: '问答', exact: true }),
    ).toBeVisible();
    const risk = enabled.getByRole('button', { name: '风险辅助', exact: true });
    await expect(risk).toBeVisible();
    const alerts = enabled.getByRole('button', {
      name: 'AI 告警',
      exact: true,
    });
    await expect(alerts).toBeVisible();
    const day = enabled.getByRole('button', { name: '每日汇总', exact: true });
    const dayDescription = page.getByText(/^每日汇总：每个工作日早上/);
    await expect(
      enabled.getByRole('button', { name: '每周汇总' }),
    ).toBeVisible();
    await page.setViewportSize({ width: 900, height: 440 });
    await day.evaluate((button) => {
      window.scrollBy(
        0,
        button.getBoundingClientRect().bottom - innerHeight + 12,
      );
    });
    await expect(day).toBeInViewport({ ratio: 1 });
    await expect(dayDescription).not.toBeInViewport();
    await day.click();
    await expect(dayDescription).toBeInViewport();
    await expect(page).toHaveURL(/#\/about-data$/);

    await setAiSetting(request, 'ai_feature_weekly_summary', 'false');
    await setAiSetting(request, 'ai_feature_risk_assist', 'false');
    await setAiSetting(request, 'ai_feature_alerts', 'false');
    await page.reload();
    await expect(
      enabled.getByRole('button', { name: '每日汇总' }),
    ).toBeVisible();
    await expect(enabled.getByRole('button', { name: '每周汇总' })).toHaveCount(
      0,
    );
    await expect(risk).toHaveCount(0);
    await expect(alerts).toHaveCount(0);

    await setAiSetting(request, 'ai_enabled', 'false');
    await page.reload();
    await expect(
      enabled.getByText('AI 目前整体暂停，下面各项都不会生成新内容。'),
    ).toBeVisible();
    await expect(enabled.getByRole('button')).toHaveCount(0);
  } finally {
    for (const reset of restore) await reset();
  }
});

test('returning through the footer opens the notice at the top', async ({
  page,
}) => {
  await page.setViewportSize({ width: 900, height: 540 });
  // 同一标签页二次打开时，查询缓存会直接渲染说明正文。
  await openAsMember(page, '/#/about-data');
  const heading = page.getByRole('heading', { level: 1, name: noticeTitle });
  await expect(heading).toBeInViewport();
  await page
    .getByRole('navigation', { name: '主导航' })
    .getByRole('link', { name: '今天', exact: true })
    .click();
  await expect(
    page
      .getByRole('region', { name: '当日日报' })
      .getByLabel('做了什么', { exact: true })
      .first(),
  ).toBeVisible();
  // 待办、工作记录和四象限分别加载，等页面高度稳定再滚到页尾。
  await page.waitForLoadState('networkidle');

  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  const footerLink = page.getByRole('link', { name: noticeTitle, exact: true });
  await expect(footerLink).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(300);
  await footerLink.click();

  await expect(page).toHaveURL(/#\/about-data$/);
  await expect(heading).toBeInViewport();
  await expect(page.getByText(noticeVersion, { exact: true })).toBeInViewport();
});

test('the intro appears once per browser', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openAsMember(page);
  const intro = page.getByRole('dialog', { name: noticeTitle });
  await expect(
    intro.getByText(
      '这一页说明：你在 TeamHub 里写的工作记录谁能看到，哪些 AI 功能会读它们、读了做什么，资料会发到哪里。内容有变化时会更新这一页，并发站内通知告诉你。这一页只是告知，不需要你确认。',
      { exact: true },
    ),
  ).toBeVisible();
  await expect(intro.getByRole('link', { name: '查看说明' })).toHaveAttribute(
    'href',
    '#/about-data',
  );
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), introKey))
    .toBe('1');
  await page.getByRole('button', { name: '刷新工作中心' }).click();
  await expect(intro).toBeVisible();
  await page.waitForLoadState('networkidle');
  await page.evaluate(() =>
    window.scrollTo(0, document.documentElement.scrollHeight),
  );
  const footerLink = page.getByRole('link', { name: noticeTitle, exact: true });
  await expect(footerLink).toBeInViewport();
  expect(
    await footerLink.evaluate((link) => link.getBoundingClientRect().bottom),
  ).toBeLessThanOrEqual(
    await intro.evaluate((dialog) => dialog.getBoundingClientRect().top),
  );
  await intro.getByRole('button', { name: '关闭提示' }).click();
  await expect(intro).toHaveCount(0);
  await expect(footerLink).toBeInViewport();
  await page.reload();
  await expect(
    page.getByRole('heading', { name: '工作中心', level: 1 }),
  ).toBeVisible();
  await expect(intro).toHaveCount(0);
  await page
    .getByRole('navigation', { name: '今天分区' })
    .getByRole('link', { name: '工作记录' })
    .click();
  await expect(page).toHaveURL(/#\/records$/);
  await expect(intro).toHaveCount(0);
});

test('closing the intro preserves the reading position', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openAsMember(page);
  const intro = page.getByRole('dialog', { name: noticeTitle });
  await expect(intro).toBeVisible();
  await page.waitForLoadState('networkidle');
  const reading = page
    .getByRole('region', { name: '当日日报' })
    .getByLabel('问题', { exact: true })
    .first();
  await reading.evaluate((heading) =>
    heading.scrollIntoView({ block: 'center' }),
  );
  await expect(reading).toBeInViewport();
  const top = await reading.evaluate(
    (heading) => heading.getBoundingClientRect().top,
  );

  await intro.getByRole('button', { name: '关闭提示' }).click();
  await expect(intro).toHaveCount(0);
  await expect(reading).toBeInViewport();
  expect(
    await reading.evaluate((heading) => heading.getBoundingClientRect().top),
  ).toBe(top);
});

test('opening the notice directly marks the intro as shown', async ({
  page,
}) => {
  await openAsMember(page, '/#/about-data');
  const intro = page.getByRole('dialog', { name: noticeTitle });
  await expect(
    page.getByRole('heading', { level: 1, name: noticeTitle }),
  ).toBeVisible();
  await expect(intro).toHaveCount(0);
  await expect
    .poll(() => page.evaluate((key) => localStorage.getItem(key), introKey))
    .toBe('1');
  await page.getByRole('link', { name: '今天', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: '工作中心', level: 1 }),
  ).toBeVisible();
  await expect(intro).toHaveCount(0);
});

test('no intro when browser storage is unavailable', async ({ page }) => {
  await page.addInitScript(() => {
    const unavailable = () => {
      throw new DOMException('Storage unavailable', 'SecurityError');
    };
    Storage.prototype.getItem = unavailable;
    Storage.prototype.setItem = unavailable;
  });
  await openAsMember(page);
  await expect(
    page.getByRole('heading', { name: '工作中心', level: 1 }),
  ).toBeVisible();
  const intro = page.getByRole('dialog', { name: noticeTitle });
  await expect(intro).toHaveCount(0);
  const footerLink = page.getByRole('link', { name: noticeTitle, exact: true });
  await expect(footerLink).toBeVisible();
  await footerLink.click();
  await expect(
    page.getByRole('heading', { level: 1, name: noticeTitle }),
  ).toBeVisible();
  await expect(intro).toHaveCount(0);
});
