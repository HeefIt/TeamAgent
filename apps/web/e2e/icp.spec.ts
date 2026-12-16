import { fileURLToPath } from 'node:url';
import { test as base, expect, type Page } from '@playwright/test';
import { createServer } from 'vite';
import { icpSessions, recordSessions } from './seed.js';

const icpRecord = '示例ICP备00000000号-1';

const test = base.extend<{ configuredUrl: string }>({
  configuredUrl: async ({ baseURL }, use) => {
    if (!baseURL) throw new Error('缺少普通 E2E 服务地址');
    const vite = await createServer({
      configFile: fileURLToPath(new URL('../vite.config.ts', import.meta.url)),
      cacheDir: 'node_modules/.vite-icp-e2e',
      define: { 'import.meta.env.VITE_ICP_RECORD': JSON.stringify(icpRecord) },
      server: {
        port: 0,
        proxy: { '/api': baseURL },
      },
    });
    try {
      await vite.listen();
      const url = vite.resolvedUrls?.local[0];
      if (!url) throw new Error('无法获取备案测试服务地址');
      await use(url);
    } finally {
      await vite.close();
    }
  },
});

function icpLink(page: Page) {
  return page
    .getByRole('contentinfo')
    .getByRole('link', { name: icpRecord, exact: true });
}

async function openWithSession(page: Page, url: string, session: string) {
  const context = page.context();
  await context.addCookies([{ name: 'teamhub_session', value: session, url }]);
  await page.goto(url);
}

test('login shows the configured ICP record and links to MIIT on mobile', async ({
  page,
  configuredUrl,
}) => {
  await page.setViewportSize({ width: 390, height: 600 });
  await page.goto(configuredUrl);

  const form = page.locator('form');
  await expect(form.getByRole('button', { name: '登录' })).toBeVisible();
  const footer = page.getByRole('contentinfo');
  const link = icpLink(page);
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', 'https://beian.miit.gov.cn/');
  await expect(link).toHaveAttribute('target', '_blank');
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer');

  const [formBox, footerBox] = await Promise.all([
    form.boundingBox(),
    footer.boundingBox(),
  ]);
  expect(
    formBox && footerBox && footerBox.y >= formBox.y + formBox.height,
  ).toBe(true);
});

test('login renders no footer when the ICP record is empty', async ({
  page,
}) => {
  await page.goto('/');
  await expect(page.getByRole('heading', { name: '登录' })).toBeVisible();
  await expect(page.locator('footer')).toHaveCount(0);
});

test('authenticated layout shows the same ICP record', async ({
  page,
  configuredUrl,
}) => {
  await openWithSession(page, configuredUrl, recordSessions.other);
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await expect(icpLink(page)).toHaveAttribute(
    'href',
    'https://beian.miit.gov.cn/',
  );
});

for (const { heading, session } of [
  {
    heading: '修改密码',
    session: icpSessions.icpMember,
  },
  {
    heading: '启用两步验证',
    session: icpSessions.icpSetupAdmin,
  },
]) {
  test(`${heading} shows the configured ICP record`, async ({
    page,
    configuredUrl,
  }) => {
    await openWithSession(page, configuredUrl, session);
    await expect(page.getByRole('heading', { name: heading })).toBeVisible();
    await expect(icpLink(page)).toBeVisible();
    await expect(icpLink(page)).toHaveAttribute(
      'href',
      'https://beian.miit.gov.cn/',
    );
  });
}
