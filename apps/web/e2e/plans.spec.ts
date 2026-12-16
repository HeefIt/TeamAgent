import { randomUUID } from 'node:crypto';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { introStorageState } from './intro.js';
import { webOrigin } from './origin.js';
import { planSessions, recordSessions } from './seed.js';

const sessions = { ...recordSessions, ...planSessions };
async function session(page: Page, user: keyof typeof sessions) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: sessions[user],
      url: webOrigin,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
}
async function command(page: Page, path: string, input: unknown) {
  const response = await page.request.post(`/api/trpc/${path}`, {
    headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
    data: input,
  });
  expect(response.ok(), path).toBe(true);
  return (await response.json()).result.data;
}
async function query(page: Page, path: string, input?: unknown) {
  const response = await page.request.get(`/api/trpc/${path}`, {
    params: input === undefined ? {} : { input: JSON.stringify(input) },
  });
  expect(response.ok(), path).toBe(true);
  return (await response.json()).result.data;
}
async function open(page: Page) {
  await page.goto('/#/weekly');
  await expect(
    page.getByRole('heading', { name: '周计划', exact: true }),
  ).toBeVisible();
  await page.getByLabel('所在周日期', { exact: true }).fill('2026-11-08');
}
const rowFor = (page: Page, text: string) =>
  page
    .getByRole('article')
    .filter({ has: page.getByText(text, { exact: true }) });

test('AT-26.1: carry unfinished plans, write this week, direct lead reviews, outsiders see nothing', async ({
  page,
  context,
}) => {
  await session(page, 'owner');
  const owner = await query(page, 'auth.me');
  await command(page, 'plan.create', {
    weekStart: '2026-11-01',
    detail: '上周未完成',
  });
  const done = await command(page, 'plan.create', {
    weekStart: '2026-11-01',
    detail: '上周已完成',
  });
  await command(page, 'plan.complete', {
    id: done.id,
    expectedVersion: done.version,
  });
  const cancelled = await command(page, 'plan.create', {
    weekStart: '2026-11-01',
    detail: '上周已取消',
  });
  await command(page, 'plan.cancel', {
    id: cancelled.id,
    expectedVersion: cancelled.version,
  });
  await open(page);
  await expect(rowFor(page, '上周未完成')).toBeVisible();
  await expect(page.getByText('上周已完成', { exact: true })).toHaveCount(0);
  await expect(page.getByText('上周已取消', { exact: true })).toHaveCount(0);
  await page.getByLabel('计划内容', { exact: true }).fill('本周新增');
  await page.getByRole('button', { name: '添加计划', exact: true }).dblclick();
  await expect(rowFor(page, '本周新增')).toHaveCount(1);
  const leadContext = await context.browser()?.newContext({
    baseURL: webOrigin,
    storageState: introStorageState,
  });
  if (!leadContext) throw new Error('无法创建测试会话');
  const leadPage = await leadContext.newPage();
  try {
    await session(leadPage, 'leader');
    await open(leadPage);
    await leadPage
      .getByLabel('查看范围', { exact: true })
      .selectOption('visible');
    const row = rowFor(leadPage, '上周未完成');
    await expect(row).toBeVisible();
    await row.getByLabel('批注', { exact: true }).fill('先处理接口');
    await row.getByLabel('已看过并确认', { exact: true }).check();
    await row
      .getByRole('button', { name: '保存批注与确认', exact: true })
      .click();
    await expect(row.getByText('已确认', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '刷新计划', exact: true }).click();
    await expect(
      rowFor(page, '上周未完成').getByText('先处理接口', { exact: true }),
    ).toBeVisible();
    await rowFor(page, '本周新增')
      .getByRole('button', { name: '标记完成', exact: true })
      .click();
    await expect(
      rowFor(page, '本周新增').getByText('已完成', { exact: true }),
    ).toBeVisible();
    await rowFor(page, '上周未完成')
      .getByRole('button', { name: '取消计划', exact: true })
      .click();
    await expect(rowFor(page, '上周未完成')).toHaveCount(0);
    await session(leadPage, 'other');
    await leadPage.reload();
    await leadPage.getByLabel('所在周日期', { exact: true }).fill('2026-11-08');
    await leadPage
      .getByLabel('查看范围', { exact: true })
      .selectOption('visible');
    await expect(leadPage.getByText('本周新增', { exact: true })).toHaveCount(
      0,
    );
    expect(
      (
        await query(leadPage, 'plan.listWeek', {
          weekStart: '2026-11-08',
          ownerId: owner.id,
        })
      ).items,
    ).toEqual([]);
  } finally {
    await leadContext.close();
  }
});

test('drafts survive refresh and another row saving, retain the starting version and reload explicitly', async ({
  page,
  context,
}) => {
  await session(page, 'other');
  const text = `虚构并发计划-${randomUUID()}`;
  const item = await command(page, 'plan.create', {
    weekStart: '2026-11-08',
    detail: text,
  });
  const secondText = `虚构另一计划-${randomUUID()}`;
  await command(page, 'plan.create', {
    weekStart: '2026-11-08',
    detail: secondText,
  });
  await open(page);
  const row = rowFor(page, text);
  await row.getByRole('button', { name: '编辑计划', exact: true }).click();
  await row.getByLabel('修改计划内容', { exact: true }).fill('本页未保存草稿');
  await page.getByLabel('计划内容', { exact: true }).fill('未提交的新计划');
  await command(page, 'plan.update', {
    id: item.id,
    expectedVersion: item.version,
    detail: '另一端已保存',
  });
  await rowFor(page, secondText)
    .getByRole('button', { name: '标记完成', exact: true })
    .click();
  await page.getByRole('button', { name: '刷新计划', exact: true }).click();
  await expect(row.getByLabel('修改计划内容', { exact: true })).toHaveValue(
    '本页未保存草稿',
  );
  await expect(page.getByLabel('计划内容', { exact: true })).toHaveValue(
    '未提交的新计划',
  );
  const save = page.waitForRequest((r) => r.url().endsWith('/plan.update'));
  await row.getByRole('button', { name: '保存修改', exact: true }).click();
  expect((await save).postDataJSON()).toMatchObject({
    expectedVersion: item.version,
  });
  await expect(row.getByRole('alert')).toContainText(
    '内容已被其他人修改，请刷新后重试',
  );
  await page.route('**/api/trpc/plan.list**', (route) => route.abort('failed'));
  await row.getByRole('button', { name: '重载本条', exact: true }).click();
  await expect(row.getByLabel('修改计划内容', { exact: true })).toHaveValue(
    '本页未保存草稿',
  );
  await page.unroute('**/api/trpc/plan.list**');
  await row.getByRole('button', { name: '重载本条', exact: true }).click();
  const reloaded = rowFor(page, '另一端已保存');
  await expect(
    reloaded.getByLabel('修改计划内容', { exact: true }),
  ).toHaveValue('另一端已保存');
  await reloaded.getByLabel('修改计划内容', { exact: true }).fill('重载后保存');
  await reloaded.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect(rowFor(page, '重载后保存')).toBeVisible();
  // 独立标签页读到持久化结果。
  const second = await context.newPage();
  await open(second);
  await expect(rowFor(second, '重载后保存')).toBeVisible();
});

test('390x844 supports linked plans, completion and cancellation without horizontal scroll', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await session(page, 'admin');
  const me = await query(page, 'auth.me');
  const project = await command(page, 'scope.create', {
    kind: 'project',
    name: `虚构手机计划项目-${randomUUID()}`,
    rootOwnerId: me.id,
  });
  const item = await command(page, 'workItem.create', {
    scopeId: project.id,
    type: 'task',
    title: '虚构手机任务',
    ownerId: me.id,
  });
  await open(page);
  const text = `虚构手机计划-${randomUUID()}`;
  await page.getByLabel('计划内容', { exact: true }).fill(text);
  await page
    .getByRole('button', { name: '关联项目或版本', exact: true })
    .first()
    .click();
  await page
    .getByRole('combobox', { name: '搜索关联项目或版本' })
    .fill(project.name);
  await page.getByRole('option', { name: project.name }).click();
  await page
    .getByRole('button', { name: '关联工作项', exact: true })
    .first()
    .click();
  await page.getByRole('option', { name: new RegExp(item.title) }).click();
  await page.getByRole('button', { name: '添加计划', exact: true }).click();
  const row = rowFor(page, text);
  await expect(
    row.getByRole('link', { name: '虚构手机任务', exact: true }),
  ).toBeVisible();
  await row.getByRole('button', { name: '取消计划', exact: true }).click();
  await expect(row.getByText('已取消', { exact: true })).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test('saving temporarily locks the submitted fields so later typing cannot be discarded', async ({
  page,
}) => {
  await session(page, 'admin');
  await open(page);
  for (const action of ['create', 'update', 'review'] as const) {
    const text = `虚构保存中-${action}-${randomUUID()}`;
    const row = rowFor(page, text);
    let field: Locator;
    let button: Locator;
    if (action === 'create') {
      field = page.getByLabel('计划内容', { exact: true });
      button = page.getByRole('button', { name: '添加计划', exact: true });
    } else {
      await command(page, 'plan.create', {
        weekStart: '2026-11-08',
        detail: text,
      });
      await page.getByRole('button', { name: '刷新计划', exact: true }).click();
      if (action === 'update') {
        await row
          .getByRole('button', { name: '编辑计划', exact: true })
          .click();
        field = row.getByLabel('修改计划内容', { exact: true });
        button = row.getByRole('button', { name: '保存修改', exact: true });
      } else {
        field = row.getByLabel('批注', { exact: true });
        button = row.getByRole('button', {
          name: '保存批注与确认',
          exact: true,
        });
      }
    }
    await field.fill(text);
    let release = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const response = page.waitForResponse((r) =>
      r.url().endsWith(`/plan.${action}`),
    );
    await page.route(`**/api/trpc/plan.${action}`, async (route) => {
      await gate;
      await route.continue();
    });
    try {
      const request = page.waitForRequest((r) =>
        r.url().endsWith(`/plan.${action}`),
      );
      await button.click();
      await request;
      await expect(field).toBeDisabled();
    } finally {
      release();
      await response;
      await page.unroute(`**/api/trpc/plan.${action}`);
    }
    if (action === 'create') await expect(rowFor(page, text)).toBeVisible();
    else if (action === 'review')
      await expect(
        rowFor(page, text).getByText(text, { exact: true }),
      ).toHaveCount(2);
    else
      await expect(
        row.getByRole('button', { name: '编辑计划', exact: true }),
      ).toBeVisible();
  }
});
