import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { quadrantFixture } from './quadrant-fixture.js';
import { planSessions, recordSessions } from './seed.js';

test('mobile quadrant menu saves a member placement while AI is paused', async ({
  page,
  request,
}) => {
  const me = await request.get('/api/trpc/auth.me', {
    headers: { Cookie: `teamhub_session=${planSessions.owner}` },
  });
  expect(me.ok()).toBe(true);
  const ownerId = (await me.json()).result.data.id;
  async function create(path: string, data: unknown) {
    const response = await request.post(`/api/trpc/${path}`, {
      headers: {
        Cookie: `teamhub_session=${recordSessions.admin}`,
        'x-teamhub-csrf': '1',
        'Idempotency-Key': randomUUID(),
      },
      data,
    });
    expect(response.ok()).toBe(true);
    return (await response.json()).result.data;
  }
  const scope = await create('scope.create', {
    kind: 'project',
    name: `虚构四象限项目-${randomUUID()}`,
    rootOwnerId: ownerId,
  });
  const title = `虚构四象限任务-${randomUUID()}`;
  await create('workItem.create', {
    scopeId: scope.id,
    type: 'task',
    title,
    ownerId,
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: planSessions.owner,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto(`/?quadrant-test=${randomUUID()}#/`);
  const board = page.getByRole('region', { name: '四象限', exact: true });
  await expect(board.getByText('AI 已暂停', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '昨日计划/日程' }).click();
  await expect(
    page.getByRole('region', { name: '今日计划', exact: true }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await board.getByLabel(`${title}的位置`).selectOption('important');
  const cell = board.getByRole('region', { name: '重要不紧急', exact: true });
  await expect(cell.getByText(title, { exact: true })).toBeVisible();
  await page.reload();
  await expect(cell.getByText(title, { exact: true })).toBeVisible();
  await expect(
    cell
      .getByRole('listitem')
      .filter({ hasText: title })
      .getByText('本人安排', { exact: true }),
  ).toBeVisible();
});

test.describe('touchscreen quadrant', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

  test('confirms the suggested cell directly and keeps the member placement after reload', async ({
    page,
  }) => {
    const { date, title, session } = quadrantFixture;
    await page.context().addCookies([
      {
        name: 'teamhub_session',
        value: session,
        url: 'http://127.0.0.1:5174',
      },
    ]);
    // 固定工作中心的日期，让用例在休息日也能读取同一份 FakeLlm 建议。
    await page.route('**/api/trpc/center.my?*', async (route) => {
      const response = await route.fetch();
      const json = await response.json();
      await route.fulfill({
        response,
        json: { result: { data: { ...json.result.data, date } } },
      });
    });
    await page.goto('/#/');
    const cell = page.getByRole('region', { name: '重要不紧急', exact: true });
    const card = cell.getByRole('listitem').filter({ hasText: title });
    await expect(card.getByLabel(`${title}的位置`)).toHaveValue('important');
    await expect(card.getByText('本人安排', { exact: true })).toHaveCount(0);
    await card.getByRole('button', { name: '确认当前位置', exact: true }).tap();
    await expect(card.getByText('本人安排', { exact: true })).toBeVisible();
    await page.reload();
    await expect(card.getByText('本人安排', { exact: true })).toBeVisible();
    await expect(card.getByLabel(`${title}的位置`)).toHaveValue('important');
  });
});
