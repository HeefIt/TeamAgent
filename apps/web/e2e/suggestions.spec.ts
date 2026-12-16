import { expect, type Page, test } from '@playwright/test';
import { suggestionSessions } from './suggestions-fixture.js';

test('long suggestion content wraps on a 390x844 screen', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, suggestionSessions.owner);
  await expect(
    page.getByRole('article').filter({ hasText: '虚构长内容' }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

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
  await page.goto('/#/ai/suggestions');
  await expect(
    page.getByRole('heading', { name: '待我处理', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '更多工作' }).click();
  await expect(
    page
      .getByRole('navigation', { name: '工作分区' })
      .getByRole('link', { name: '建议与候选' }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
}

test('suggestion page accepts, requires rejection reason and defers to a chosen date', async ({
  page,
}) => {
  await open(page, suggestionSessions.leader);
  const accepted = page.getByRole('article').filter({ hasText: '虚构待采纳' });
  await expect(accepted.getByRole('link', { name: '依据 1' })).toHaveAttribute(
    'href',
    /#\/records\/feedback\//,
  );
  await accepted.getByLabel('能力状态').selectOption('collaborative');
  await accepted
    .getByLabel('已检查描述中没有客户名称、报价和受限项目细节')
    .check();
  await accepted.getByRole('button', { name: '采纳', exact: true }).dblclick();
  await expect(accepted).toHaveCount(0);
  const rejected = page.getByRole('article').filter({ hasText: '虚构待拒绝' });
  await rejected.getByLabel('处理方式').selectOption('reject');
  await rejected.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(rejected).toHaveCount(1);
  expect(
    await rejected
      .getByLabel('决定原因')
      .evaluate(
        (element: HTMLTextAreaElement) => element.validity.valueMissing,
      ),
  ).toBe(true);
  await rejected.getByLabel('决定原因').fill('虚构依据不足');
  await rejected.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(rejected).toHaveCount(0);
  const deferred = page.getByRole('article').filter({ hasText: '虚构待暂缓' });
  await deferred.getByLabel('处理方式').selectOption('defer');
  await deferred.getByLabel('复查日期').fill('2099-12-31');
  await deferred.getByRole('button', { name: '暂缓', exact: true }).click();
  await expect(deferred).toHaveCount(0);
});

test('a subject can leave a correction but cannot decide; HTML stays text', async ({
  page,
}) => {
  await open(page, suggestionSessions.owner);
  const card = page.getByRole('article').filter({ hasText: '虚构本人留言' });
  await expect(card.getByLabel('处理方式')).toHaveCount(0);
  await card.getByLabel('意见类型').selectOption('correct');
  await card
    .getByLabel('本人留言')
    .fill('<img src=x onerror="window.__suggestionXss=1">');
  await card.getByRole('button', { name: '保存留言' }).click();
  await expect(
    card.getByText('需更正：<img src=x onerror="window.__suggestionXss=1">', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(card.locator('img, script')).toHaveCount(0);
  await page.reload();
  await expect(
    card.getByText('需更正：<img src=x onerror="window.__suggestionXss=1">', {
      exact: true,
    }),
  ).toBeVisible();

  const href = await card
    .getByRole('link', { name: '能力候选' })
    .getAttribute('href');
  const id = href?.split('/').at(-1);
  if (!id) throw new Error('未取得虚构候选 ID');
  await card.getByLabel('本人留言').fill('虚构本地旧版本草稿');
  const current = await page.request.get('/api/trpc/suggestion.get', {
    params: { input: JSON.stringify({ id }) },
  });
  expect(current.ok()).toBe(true);
  const expectedVersion = (await current.json()).result.data.version;
  const response = await page.request.post('/api/trpc/suggestion.memberNote', {
    headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': crypto.randomUUID() },
    data: {
      id,
      expectedVersion,
      kind: 'correct',
      text: '虚构另一台设备的新意见',
    },
  });
  expect(response.ok()).toBe(true);
  await page.getByRole('button', { name: '刷新建议' }).click();
  await expect(card.getByLabel('本人留言')).toHaveValue('虚构本地旧版本草稿');
  await card.getByRole('button', { name: '保存留言' }).click();
  await expect(card.getByRole('alert')).toContainText('内容已被其他人修改');
  await card.getByRole('button', { name: '重载当前内容（清除草稿）' }).click();
  await expect(card.getByLabel('本人留言')).toHaveValue(
    '虚构另一台设备的新意见',
  );
});
