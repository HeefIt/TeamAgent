import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  expect,
  type Page,
  test,
} from '@playwright/test';
import { assetSessions } from './assets-fixture.js';
import { recordSessions } from './seed.js';

async function open(page: Page, token: string) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: token,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto('/#/inventory');
  await page.reload();
}

async function setting(request: APIRequestContext, key: string, value: string) {
  const headers = {
    Cookie: `teamhub_session=${recordSessions.admin}`,
    'x-teamhub-csrf': '1',
    'Idempotency-Key': randomUUID(),
  };
  const response = await request.get('/api/trpc/admin.aiSettings.get', {
    headers,
  });
  expect(response.ok()).toBe(true);
  const values = (await response.json()).result.data as {
    key: string;
    value: string;
    version: number;
  }[];
  const before = values.find((s) => s.key === key);
  if (!before) throw new Error('缺少设置');
  const saved = await request.post('/api/trpc/admin.aiSettings.set', {
    headers,
    data: { key, value, version: before.version },
  });
  expect(saved.ok()).toBe(true);
  return before.value;
}

test('inventory is in the management navigation, shows progress and permits only admins to queue', async ({
  page,
  request,
}) => {
  const previous = await setting(request, 'ai_enabled', 'true');
  try {
    await open(page, recordSessions.admin);
    await expect(
      page.getByRole('heading', { name: '首次盘点', exact: true }),
    ).toBeVisible();
    await expect(
      page
        .getByRole('navigation', { name: '管理分区' })
        .getByRole('link', { name: '首次盘点' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(
      page.getByText('截止日期：未设置', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('region', { name: '成员确认进度' }),
    ).toBeVisible();
    await expect(page.getByRole('region', { name: '审核进度' })).toBeVisible();
    const start = page.getByRole('button', {
      name: '开始全量盘点',
      exact: true,
    });
    await expect(start).toBeEnabled();
    await start.click();
    await expect(
      page.getByRole('status').filter({ hasText: '已排入' }),
    ).toBeVisible();
    await expect(page.getByText('尚未开始', { exact: true })).toHaveCount(0);
    const tasks = page.getByRole('region', { name: '本次挖掘任务' });
    await expect(tasks).toContainText(/排队中\s*[1-9]\d*/);
    await expect(tasks).toContainText(/失败\s*0/);

    await open(page, assetSessions.reviewer);
    await expect(
      page.getByRole('heading', { name: '首次盘点', exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: '开始全量盘点' }),
    ).toHaveCount(0);
    await page.setViewportSize({ width: 390, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);

    await open(page, assetSessions.member);
    await expect(
      page
        .getByRole('navigation', { name: '管理分区' })
        .getByRole('link', { name: '首次盘点' }),
    ).toHaveCount(0);
    await expect(page.getByRole('alert')).toContainText('无权访问');
  } finally {
    await setting(request, 'ai_enabled', previous);
  }
});

test('admin edits inventory settings and a manager reads the saved values', async ({
  page,
}) => {
  await open(page, recordSessions.admin);
  await page
    .getByLabel('盘点负责人', { exact: true })
    .selectOption({ label: '虚构资产成员' });
  await page.getByRole('button', { name: '保存负责人' }).click();
  await expect(
    page.getByText('盘点负责人：虚构资产成员', { exact: true }),
  ).toBeVisible();
  await page.getByLabel('盘点截止日期', { exact: true }).fill('2028-02-29');
  await page.getByRole('button', { name: '保存截止日期' }).click();
  await expect(
    page.getByText('截止日期：2028-02-29', { exact: true }),
  ).toBeVisible();
  await open(page, assetSessions.reviewer);
  await expect(
    page.getByText('盘点负责人：虚构资产成员', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('截止日期：2028-02-29', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: '保存截止日期' })).toHaveCount(
    0,
  );
  await open(page, recordSessions.admin);
  await page.getByLabel('盘点截止日期', { exact: true }).fill('');
  await page.getByRole('button', { name: '保存截止日期' }).click();
  await expect(
    page.getByText('截止日期：未设置', { exact: true }),
  ).toBeVisible();
});

test('skipped members and projects show the missing reviewer and configuration guidance', async ({
  page,
}) => {
  await page.route('**/api/trpc/inventory.progress*', async (route) => {
    const resp = await route.fetch();
    const json = await resp.json();
    Object.assign(json.result.data, {
      noReviewer: [
        { kind: 'member', id: 'member', name: '虚构小林' },
        { kind: 'project', id: 'project', name: '虚构样机' },
        { kind: 'release', id: 'release', name: '虚构试制版' },
      ],
    });
    await route.fulfill({ response: resp, json });
  });
  await open(page, recordSessions.admin);
  const skipped = page.getByRole('region', { name: '没有审核人，未挖掘' });
  await expect(skipped).toContainText('成员：虚构小林');
  await expect(skipped).toContainText('项目：虚构样机');
  await expect(skipped).toContainText('版本：虚构试制版');
  await expect(skipped).toContainText('小组和组长或团队管理者');
});
