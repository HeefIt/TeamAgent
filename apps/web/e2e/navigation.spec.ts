import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { assetSessions } from './assets-fixture.js';
import { businessSession } from './intake-fixture.js';
import { qa } from './qa-test.js';
import { planSessions, recordSessions } from './seed.js';

async function open(page: Page, token: string, path: string) {
  await page
    .context()
    .addCookies([
      { name: 'teamhub_session', value: token, url: 'http://127.0.0.1:5174' },
    ]);
  await page.goto(`/#${path}`);
  return page.getByRole('navigation', { name: '主导航' });
}
test('普通成员深链、刷新与后退，工作和个人菜单可达', async ({ page }) => {
  const nav = await open(
    page,
    assetSessions.outsider,
    '/weekly?date=2026-12-14',
  );
  await page.waitForLoadState('networkidle');
  await expect(nav.getByRole('link')).toHaveText(['今天', '工作', '问答']);
  await expect(nav.locator('[aria-current]')).toHaveText('工作');
  await nav.getByText('问答').click();
  await expect(nav.locator('[aria-current]')).toHaveText('问答');
  await page.goBack();
  await page.reload();
  await expect(page).toHaveURL(/#\/weekly\?date=2026-12-14$/);
  await expect(nav.locator('[aria-current]')).toHaveText('工作');
  await nav.getByText('工作').click();
  await page.getByRole('button', { name: '更多工作' }).click();
  await page.getByRole('link', { name: '能力反查' }).click();
  await expect(page).toHaveURL(/#\/capabilities\/search$/);
  await page.getByRole('button', { name: /个人菜单/ }).click();
  await page.getByRole('link', { name: '我的经验' }).click();
  await expect(page).toHaveURL(/#\/capabilities$/);
});
test('组长和管理员按实际范围进入，不向组长开放系统设置', async ({ page }) => {
  for (const [token, entry] of [
    [planSessions.leader, '我的组'],
    [recordSessions.admin, '全公司'],
  ] as const) {
    const nav = await open(page, token, '/ask');
    await expect(nav.getByRole('link')).toHaveCount(4);
    await nav.getByText('管理').click();
    const areas = page.getByRole('navigation', { name: '管理分区' });
    await expect(
      page
        .getByRole('navigation', { name: '管理范围' })
        .locator('[aria-current]'),
    ).toHaveText(entry);
    await expect(areas.getByText('系统设置')).toHaveCount(
      entry === '全公司' ? 1 : 0,
    );
    await expect(areas.getByText('组员经验')).toBeVisible();
    await page.goto('/');
  }
});
test('铃铛分别呈现读取失败与未确认数，打开不写入', async ({ page }) => {
  await page.route('**/trpc/notification.unreadCount*', (r) => r.abort());
  await page.route('**/trpc/alert.unacknowledgedCount*', (r) =>
    r.fulfill({ json: { result: { data: 3 } } }),
  );
  const writes: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && /trpc\/(alert|notification)\./.test(r.url()))
      writes.push(r.url());
  });
  await open(page, recordSessions.other, '/ask');
  const bell = page.getByRole('button', {
    name: /通知，未读 读取失败；告警，未确认 3 条/,
  });
  await bell.click();
  await expect(page.locator('.bell-group > a')).toHaveText([
    '通知读取失败',
    '告警未确认 3',
  ]);
  await page.keyboard.press('Escape');
  await expect(bell).toBeFocused();
  expect(writes).toEqual([]);
});

test('商务只有承接评估，兼任团队管理者后仍不能进入管理员设置', async ({
  page,
}) => {
  const nav = await open(page, businessSession, '/work');
  await page.waitForLoadState('networkidle');
  await expect(nav.getByRole('link')).toHaveText(['今天', '工作', '问答']);
  await page.getByRole('button', { name: '更多工作' }).click();
  await page.getByRole('link', { name: '承接评估' }).click();
  await expect(page).toHaveURL(/#\/intake$/);
  await page.route('**/trpc/auth.me*', async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    json.result.data.roles = ['team_manager', 'business'];
    await route.fulfill({ response, json });
  });
  await page.reload();
  await nav.getByText('管理').click();
  await expect(page.getByRole('link', { name: '首次盘点' })).toBeVisible();
  await expect(page.getByRole('link', { name: '系统设置' })).toHaveCount(0);
  await page.goto('/#/admin');
  await expect(page.getByRole('alert')).toHaveText('无权访问或内容不存在');
});

qa(
  '项目负责人兼任组长后显示两个真实范围，不获得全公司权限',
  async ({ page, request, member }) => {
    await page.goto('/#/manage');
    const areas = page.getByRole('navigation', { name: '管理范围' });
    await expect(areas.getByRole('link')).toHaveText(['我的项目']);
    await expect(
      page.getByRole('heading', { name: '项目和版本负责人总览' }),
    ).toBeVisible();
    const response = await request.post('/api/trpc/org.upsertGroup', {
      headers: {
        cookie: `teamhub_session=${recordSessions.admin}`,
        'x-teamhub-csrf': '1',
        'Idempotency-Key': randomUUID(),
      },
      data: { name: `虚构兼职组-${randomUUID()}`, leaderId: member.userId },
    });
    expect(response.ok()).toBe(true);
    await page.reload();
    await expect(areas.getByRole('link')).toHaveText(['我的组', '我的项目']);
    await expect(
      page.getByRole('heading', { name: '直属负责人总览' }),
    ).toBeVisible();
    await areas.getByText('我的项目').click();
    await expect(
      page.getByRole('heading', { name: '项目和版本负责人总览' }),
    ).toBeVisible();
    await page.goto('/#/center/team');
    await expect(page.getByRole('alert')).toContainText('无权访问');
  },
);
