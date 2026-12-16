import { expect, type Page, test } from '@playwright/test';
import { recordSessions } from './seed.js';

async function member(page: Page) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.other,
      url: 'http://127.0.0.1:5174',
    },
  ]);
}
async function change(page: Page, name: string) {
  const trigger = page.getByRole('button', { name: /个人菜单/ });
  await trigger.click();
  const choice = page.getByRole('button', { name });
  await choice.click();
  await expect(choice).toHaveAttribute('aria-pressed', 'true');
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
}
test('首帧、系统变化、显式偏好及刷新；外观不重置问答', async ({ page }) => {
  await member(page);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => {
    if (!localStorage.getItem('teamhub.theme'))
      localStorage.setItem('teamhub.theme', 'unknown');
  });
  // 浏览器的预加载扫描器可能先请求模块。以实际执行入口之前的主题为准。
  await page.route('**/src/main.tsx*', async (route) => {
    const response = await route.fetch();
    await route.fulfill({
      response,
      body: `document.documentElement.dataset.beforeReact = document.documentElement.dataset.theme;\n${await response.text()}`,
    });
  });
  await page.goto('/#/ask');
  const root = page.locator('html');
  await expect(root).toHaveAttribute('data-before-react', 'dark');
  await expect(root).toHaveCSS('color-scheme', 'dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(root).toHaveCSS('color-scheme', 'light');
  const input = page.getByRole('textbox', { name: '输入问题' });
  await input.fill('虚构草稿');
  let asks = 0;
  page.on('request', (r) => {
    if (r.url().endsWith('/qa.ask')) asks++;
  });
  await change(page, '深色');
  await expect(input).toHaveValue('虚构草稿');
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(root).toHaveCSS('color-scheme', 'dark');
  await page.reload();
  await expect(root).toHaveAttribute('data-before-react', 'dark');
  await expect(root).toHaveCSS('color-scheme', 'dark');
  expect(asks).toBe(0);
});
test('禁用偏好存储也能切换，填报正文不丢失', async ({ page }) => {
  await member(page);
  await page.addInitScript(() => {
    const save = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === 'teamhub.theme') throw new Error('不可写');
      save.call(this, key, value);
    };
  });
  await page.goto('/#/records');
  await page.getByRole('button', { name: '新增', exact: true }).click();
  const field = page.getByLabel('做了什么', { exact: true }).last();
  await field.fill('虚构日报输入');
  await change(page, '深色');
  await expect(field).toHaveValue('虚构日报输入');
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
});
