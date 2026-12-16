import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { planSessions } from './seed.js';

async function session(page: Page) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: planSessions.owner,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto(`/?calendar-session=${randomUUID()}#/calendar`);
  await expect(
    page.getByRole('heading', { name: '日程', exact: true }),
  ).toBeVisible();
}
async function command(page: Page, path: string, input: unknown) {
  const response = await page.request.post(`/api/trpc/${path}`, {
    headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
    data: input,
  });
  expect(response.ok()).toBe(true);
  return (await response.json()).result.data;
}
async function me(page: Page) {
  return (await (await page.request.get('/api/trpc/auth.me')).json()).result
    .data;
}
async function create(page: Page, startDate = '2026-11-15') {
  const user = await me(page);
  const event = await command(page, 'event.create', {
    title: `虚构日程-${randomUUID()}`,
    startDate,
    startTime: '09:00',
    endTime: '10:00',
    recurrence: 'weekly',
    recurrenceEnd: '2026-11-29',
    participantUserIds: [user.id],
  });
  await page.getByRole('button', { name: '刷新日程', exact: true }).click();
  return event;
}

test('create weekly event, include its last date and handle one occurrence only', async ({
  page,
}) => {
  await session(page);
  await page.getByLabel('查看日期').fill('2026-11-15');
  const form = page.getByRole('form', { name: '创建日程', exact: true });
  await expect(form.getByText('全团队可见，不要放保密资料')).toBeVisible();
  const title = `虚构会议-${randomUUID()}`;
  await form.getByLabel('标题', { exact: true }).fill(title);
  await form.getByLabel('日期', { exact: true }).fill('2026-11-15');
  await form.getByLabel('开始时间').fill('09:00');
  await form.getByLabel('结束时间').fill('10:00');
  await form.getByLabel('地点').fill('虚构会议室');
  await form.getByLabel('会议链接').fill('https://example.com/meeting');
  await form.getByLabel('说明').fill('<img src=x onerror="window.__xss=1">');
  await form.getByLabel('重复方式').selectOption('weekly');
  await form.getByLabel('重复结束日期').fill('2026-11-29');
  await form.getByLabel('搜索参与人').fill('fictional-plan-owner');
  await form.getByRole('checkbox', { name: /虚构计划成员/ }).check();
  await form.getByRole('button', { name: '创建日程', exact: true }).dblclick();
  const card = page.getByRole('article').filter({ hasText: title });
  await expect(card).toHaveCount(1);
  await expect(
    card.getByText('<img src=x onerror="window.__xss=1">', { exact: true }),
  ).toBeVisible();
  await expect(card.locator('img, script')).toHaveCount(0);
  await card.getByRole('button', { name: '已处理', exact: true }).click();
  await expect(card.getByText('已处理', { exact: true })).toBeVisible();
  await page.getByLabel('查看日期').fill('2026-11-22');
  await expect(card.getByText('待处理', { exact: true })).toBeVisible();
  await card.getByRole('button', { name: '忽略', exact: true }).click();
  await expect(card.getByText('已忽略', { exact: true })).toBeVisible();
  await page.getByLabel('查看日期').fill('2026-11-29');
  await expect(card.getByText('2026-11-29', { exact: true })).toBeVisible();
  await expect(card.getByText('待处理', { exact: true })).toBeVisible();
  await page.getByLabel('查看日期').fill('2026-12-06');
  await expect(card).toHaveCount(0);
});

test('work center shows my Shanghai-day events and supports handling', async ({
  page,
}) => {
  await session(page);
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const user = await me(page);
  const title = `虚构今日日程-${randomUUID()}`;
  const event = await command(page, 'event.create', {
    title,
    startDate: today,
    startTime: '10:00',
    endTime: '11:00',
    recurrence: 'none',
    participantUserIds: [user.id],
  });
  await page.getByRole('link', { name: '今天', exact: true }).click();
  const region = page.getByRole('region', { name: '今日日程', exact: true });
  const card = region.locator(`article[data-event-id="${event.id}"]`);
  await expect(card.getByText(title, { exact: true })).toBeVisible();
  await expect(card.getByText(today, { exact: true })).toBeVisible();
  await card.getByRole('button', { name: '已处理', exact: true }).click();
  await expect(card.getByText('已处理', { exact: true })).toBeVisible();
});

test('refresh retains editing-start version; stale save and network retry retain drafts', async ({
  page,
}) => {
  await session(page);
  const event = await create(page);
  await page.getByLabel('查看日期').fill('2026-11-15');
  const card = page.locator(`article[data-event-id="${event.id}"]`);
  await card.getByRole('button', { name: '编辑日程', exact: true }).click();
  const editor = card.getByLabel('标题', { exact: true });
  await editor.fill('虚构未保存修改');
  await command(page, 'event.update', {
    id: event.id,
    expectedVersion: 1,
    title: '虚构远端修改',
  });
  await page.getByRole('button', { name: '刷新日程', exact: true }).click();
  await expect(editor).toHaveValue('虚构未保存修改');
  await card.getByRole('button', { name: '保存日程', exact: true }).click();
  await expect(card.getByRole('alert')).toContainText('内容已被其他人修改');
  await expect(editor).toHaveValue('虚构未保存修改');
  await card.getByRole('button', { name: '重载日程', exact: true }).click();
  await expect(editor).toHaveValue('虚构远端修改');
  await editor.fill('虚构请求甲');
  const sent: { title: string; expectedVersion: number }[] = [];
  await page.route('**/api/trpc/event.update', async (route) => {
    sent.push(route.request().postDataJSON());
    if (sent.length === 1) await route.abort();
    else await route.continue();
  });
  await card.getByRole('button', { name: '保存日程', exact: true }).click();
  await expect(card.getByRole('alert')).toBeVisible();
  await editor.fill('虚构后续修改乙');
  await card.getByRole('button', { name: '重试', exact: true }).click();
  await expect(card.getByText('虚构请求甲', { exact: true })).toBeVisible();
  await expect(editor).toHaveValue('虚构后续修改乙');
  await card.getByRole('button', { name: '保存日程', exact: true }).click();
  await expect(card.getByText('虚构后续修改乙', { exact: true })).toBeVisible();
  expect(sent).toEqual([
    expect.objectContaining({ title: '虚构请求甲', expectedVersion: 2 }),
    expect.objectContaining({ title: '虚构请求甲', expectedVersion: 2 }),
    expect.objectContaining({ title: '虚构后续修改乙', expectedVersion: 3 }),
  ]);
  await card.getByRole('button', { name: '取消日程', exact: true }).click();
  await expect(card).toHaveCount(0);
});

test('polling and switching weeks retain independent event drafts outside the list', async ({
  page,
}) => {
  await page.clock.install();
  await session(page);
  const first = await create(page);
  const second = await create(page);
  await page.getByLabel('查看日期').fill('2026-11-15');
  const card = page.locator(`article[data-event-id="${first.id}"]`);
  const another = page.locator(`article[data-event-id="${second.id}"]`);
  await card.getByRole('button', { name: '编辑日程', exact: true }).click();
  await card.getByLabel('标题', { exact: true }).fill('虚构独立草稿甲');
  await another.getByRole('button', { name: '编辑日程', exact: true }).click();
  await another.getByLabel('标题', { exact: true }).fill('虚构独立草稿乙');
  await page
    .getByRole('form', { name: '创建日程', exact: true })
    .getByLabel('标题', { exact: true })
    .fill('虚构新建草稿');
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  await command(page, 'event.update', {
    id: first.id,
    expectedVersion: 1,
    title: '虚构轮询远端值',
  });
  await page.clock.runFor(61_000);
  await page.clock.resume();
  await expect(card.getByText('虚构轮询远端值', { exact: true })).toBeVisible();
  await expect(card.getByLabel('标题', { exact: true })).toHaveValue(
    '虚构独立草稿甲',
  );
  await another.getByRole('button', { name: '保存日程', exact: true }).click();
  await expect(
    another.getByText('虚构独立草稿乙', { exact: true }),
  ).toBeVisible();
  await expect(card.getByLabel('标题', { exact: true })).toHaveValue(
    '虚构独立草稿甲',
  );
  await page.getByLabel('查看日期').fill('2026-12-06');
  await expect(card).toHaveCount(0);
  await page.getByLabel('查看日期').fill('2026-11-15');
  await expect(card.getByLabel('标题', { exact: true })).toHaveValue(
    '虚构独立草稿甲',
  );
  await expect(
    page
      .getByRole('form', { name: '创建日程', exact: true })
      .getByLabel('标题', { exact: true }),
  ).toHaveValue('虚构新建草稿');
  await card.getByRole('button', { name: '保存日程', exact: true }).click();
  await expect(card.getByRole('alert')).toContainText('内容已被其他人修改');
});

for (const length of [100, 200]) {
  test(`390x844 wraps a ${length}-character unbroken title in the team calendar and work center`, async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await session(page);
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const user = await me(page);
    const title = 'W'.repeat(length);
    const event = await command(page, 'event.create', {
      title,
      startDate: today,
      startTime: '09:00',
      endTime: '10:00',
      recurrence: 'none',
      participantUserIds: [user.id],
    });
    await page.getByLabel('查看日期').fill(today);
    await page.getByRole('button', { name: '刷新日程', exact: true }).click();

    for (const view of ['团队周日程', '今日日程']) {
      await test.step(view, async () => {
        if (view === '今日日程') {
          await page.getByRole('button', { name: '打开主导航' }).click();
          await page.getByRole('link', { name: '今天', exact: true }).click();
          await page.getByRole('button', { name: '昨日计划/日程' }).click();
        }
        const heading = page
          .getByRole('region', { name: view, exact: true })
          .locator(`article[data-event-id="${event.id}"]`)
          .getByRole('heading', { name: title, exact: true });
        await expect(heading).toBeVisible();
        await expect(heading).toHaveText(title);
        const layout = await heading.evaluate((element) => {
          const range = document.createRange();
          range.selectNodeContents(element);
          return {
            pageWidth: document.documentElement.scrollWidth,
            viewportWidth: document.documentElement.clientWidth,
            titleScrollWidth: element.scrollWidth,
            titleWidth: element.clientWidth,
            lines: range.getClientRects().length,
          };
        });
        expect.soft(layout.pageWidth).toBeLessThanOrEqual(layout.viewportWidth);
        expect
          .soft(layout.titleScrollWidth)
          .toBeLessThanOrEqual(layout.titleWidth);
        expect.soft(layout.lines).toBeGreaterThan(1);
      });
    }
  });
}
