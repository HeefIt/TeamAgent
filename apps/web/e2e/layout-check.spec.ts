import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, expect, type Page, test } from '@playwright/test';
import { introKey } from './intro.js';
import { webOrigin } from './origin.js';
import { planSessions, recordSessions } from './seed.js';

const capture = process.env.TEAMHUB_CAPTURE;
async function session(page: Page, token: string) {
  await page
    .context()
    .addCookies([{ name: 'teamhub_session', value: token, url: webOrigin }]);
}
async function check(page: Page, view: string) {
  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
    const metrics = await page.evaluate(() => ({
      width: innerWidth,
      document: document.documentElement.scrollWidth,
      navRows: new Set(
        [...document.querySelectorAll('header nav a')].map(
          (a) => a.getBoundingClientRect().top,
        ),
      ).size,
    }));
    expect
      .soft(metrics.document, `${view} ${theme}`)
      .toBeLessThanOrEqual(metrics.width);
    expect.soft(metrics.navRows, view).toBeLessThanOrEqual(1);
    if (
      process.env.TEAMHUB_STITCH_SHOTS &&
      (view.endsWith('-390') || view.endsWith('-1440'))
    ) {
      await page.screenshot({ path: `review/secondary/${view}-${theme}.png` });
    }
    if (capture === 'F5' || capture === 'F6') {
      const dir = `../../../devnote/style-b/${capture}`;
      const path = `${dir}/${view}-${theme}.png`;
      if (view.endsWith('-zoom')) {
        // 原生缩放下 Playwright 按 CSS 宽度裁图，改用 Chrome 的完整视口。
        await mkdir(dir, { recursive: true });
        const session = await page.context().newCDPSession(page);
        try {
          const result = await session.send('Page.captureScreenshot', {
            format: 'png',
          });
          await writeFile(path, Buffer.from(result.data, 'base64'));
        } finally {
          await session.detach();
        }
      } else await page.screenshot({ path });
    }
  }
}

test('桌面和窄屏：管理、通知、告警、表格、成员、资产、反馈与移交', async ({
  page,
}) => {
  test.setTimeout(120000);
  await session(page, recordSessions.admin);
  const me = (await (await page.request.get('/api/trpc/auth.me')).json()).result
    .data;
  const views = {
    manage: '/manage',
    groups: '/center/groups',
    projects: '/center/scopes',
    profile: `/members/${me.id}`,
    accounts: '/admin',
    jobs: '/admin/jobs',
    settingsGroups: '/admin/groups',
    settingsCalendar: '/admin/calendar',
    settingsAi: '/admin/ai',
    settingsQa: '/admin/qa-feedback',
    settingsImports: '/admin/imports',
    tasks: '/work',
    recordsList: '/records/list',
    risks: '/risks',
    calendar: '/calendar',
    memos: '/memos',
    summaries: '/summaries',
    experience: '/capabilities',
    search: '/capabilities/search',
    suggestions: '/ai/suggestions',
    intake: '/intake',
    inventory: '/inventory',
    alerts: '/alerts',
    assets: '/assets',
    departures: '/departures',
    feedback: '/records/feedback',
    notice: '/about-data',
    scopes: '/scopes',
    weekly: '/weekly',
    notifications: '/notifications',
  };
  for (const [name, path] of Object.entries(views)) {
    if (name === 'notifications') await session(page, recordSessions.other);
    await page.goto(`/?visual=${name}#${path}`);
    await page.locator('main h1').first().waitFor();
    await page.waitForLoadState('networkidle');
    await expect.soft(page.getByRole('alert'), name).toHaveCount(0);
    if (name === 'groups') {
      const selector = page.getByLabel('负责的小组');
      if ((await selector.locator('option').count()) > 1) {
        await expect(page.getByText('暂无可查看的小组')).toHaveCount(0);
        await selector.selectOption({ index: 1 });
        await expect(
          page.getByRole('link', { name: '小组日汇总' }),
        ).toBeVisible();
      }
    }
    for (const width of [1440, 768, 390, 320]) {
      await page.setViewportSize({ width, height: width >= 768 ? 900 : 844 });
      await check(page, `${name}-${width}`);
    }
  }
});

test('系统设置不预取无权页面，管理范围切换时不复用已失效的数据', async ({
  page,
}) => {
  const requests: string[] = [];
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (path.includes('trpc/')) requests.push(path);
  });
  await session(page, planSessions.leader);
  await page.goto('/#/manage');
  // 其他用例也可能把此账号设为组长，多组时须明确选择。
  const groups = page.getByLabel('负责的小组');
  await groups.selectOption({ label: '虚构计划小组' });
  await expect(
    page.getByRole('heading', { name: '虚构计划小组' }),
  ).toBeVisible();
  expect(
    requests.some(
      (path) =>
        path.endsWith('center.teamManager') ||
        path.endsWith('center.scopeOwner'),
    ),
  ).toBe(false);
  const groupUrl = page.url();
  await page.goto('/#/admin/jobs');
  await expect(page.getByRole('alert')).toHaveText('无权访问或内容不存在');
  await expect(page.getByRole('navigation', { name: '系统设置' })).toHaveCount(
    0,
  );
  expect(requests.some((path) => path.endsWith('job.list'))).toBe(false);
  await page.route('**/trpc/center.groupLead?*', (r) =>
    r.fulfill({
      status: 403,
      json: {
        error: {
          message: '无权访问或内容不存在',
          code: -32003,
          data: { code: 'FORBIDDEN', appCode: 'INACCESSIBLE' },
        },
      },
    }),
  );
  await page.goto(groupUrl);
  await expect(page.getByRole('alert')).toContainText('无权访问');
  await expect(page.getByRole('region', { name: '本组成员' })).toHaveCount(0);
});

test('Chrome 原生 200% 页面缩放：四个入口与登录保持可操作', async ({
  baseURL,
}) => {
  test.setTimeout(90000);
  test.skip(
    process.env.TEAMHUB_E2E_CHROME !== '1',
    '仅在本机 Chrome 预览环境抽查原生缩放',
  );
  const dir = await mkdtemp(join(tmpdir(), 'teamhub-zoom-'));
  try {
    await mkdir(join(dir, 'Default'));
    // Chromium 以 1.2 为倍率基数，配置仅写入此测试独占的临时空配置目录。
    await writeFile(
      join(dir, 'Default', 'Preferences'),
      JSON.stringify({
        partition: { default_zoom_level: { x: Math.log(2) / Math.log(1.2) } },
      }),
    );
    const context = await chromium.launchPersistentContext(dir, {
      channel: 'chrome',
      baseURL,
      viewport: null,
      headless: true,
      args: ['--window-size=1440,960', '--force-device-scale-factor=1'],
    });
    try {
      const page = context.pages()[0] ?? (await context.newPage());
      await page.addInitScript(
        (key) => localStorage.setItem(key, '1'),
        introKey,
      );
      await page.goto('/');
      await expect(page.getByLabel('登录名')).toBeVisible();
      expect(await page.evaluate(() => devicePixelRatio)).toBe(2);
      expect(await page.evaluate(() => innerWidth)).toBeLessThanOrEqual(720);
      await check(page, 'login-zoom');
      await session(page, recordSessions.admin);
      for (const [view, path] of Object.entries({
        today: '/',
        work: '/work',
        ask: '/ask',
        manage: '/manage',
      })) {
        await page.goto(`/?zoom=${view}#${path}`);
        await page.locator('main h1').first().waitFor();
        await page.waitForLoadState('networkidle');
        await check(page, `${view}-zoom`);
        const trigger = page.getByRole('button', { name: /个人菜单/ });
        await trigger.click();
        await expect(
          page.getByRole('button', { name: '退出登录' }),
        ).toBeInViewport();
        await page.keyboard.press('Escape');
        await expect(trigger).toBeFocused();
      }
    } finally {
      await context.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
});
