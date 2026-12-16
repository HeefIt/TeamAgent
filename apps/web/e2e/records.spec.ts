import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { recordSessions } from './seed.js';

const shanghaiDate = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Shanghai',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});
const today = () => shanghaiDate.format(new Date());

async function session(page: Page, user: keyof typeof recordSessions) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions[user],
      url: 'http://127.0.0.1:5174',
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
async function query(page: Page, path: string, input: unknown) {
  const response = await page.request.get(`/api/trpc/${path}`, {
    params: input === undefined ? {} : { input: JSON.stringify(input) },
  });
  expect(response.ok(), path).toBe(true);
  return (await response.json()).result.data;
}
async function recordRow(page: Page, text: string) {
  const field = page.locator('textarea').filter({ hasText: text });
  await expect(field).toHaveValue(text);
  const id = await field.getAttribute('id');
  return page.getByRole('group', { name: '工作记录行', exact: true }).filter({
    has: page.locator(`[id="${id}"]`),
  });
}
async function fixture(page: Page) {
  await session(page, 'other');
  const actor = await query(page, 'auth.me', undefined);
  await page.goto('/#/records');
  await expect(
    page.getByRole('heading', { name: '工作记录', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: '新增', exact: true }),
  ).toBeVisible();
  return actor;
}
async function newRow(page: Page) {
  await page.getByRole('button', { name: '新增', exact: true }).click();
  const field = page
    .getByRole('group', { name: '工作记录行', exact: true })
    .last()
    .getByLabel('做了什么', { exact: true });
  const id = await field.getAttribute('id');
  return page.getByRole('group', { name: '工作记录行', exact: true }).filter({
    has: page.locator(`[id="${id}"]`),
  });
}
async function saveOnBlur(page: Page, text: string) {
  const row = await newRow(page);
  await row.getByLabel('做了什么', { exact: true }).fill(text);
  await row.getByLabel('做了什么', { exact: true }).blur();
  await expect(row.getByRole('status')).toHaveText('已保存');
  return row;
}

test('today offers previous workday plans for explicit adoption alongside my tasks', async ({
  page,
}) => {
  // 固定服务端返回的业务边界：上海周日 00:30，前一工作日是周四。
  // 工作日历计算本身由 API 的 records/calendar 测试覆盖；这里验证页面消费结果。
  await session(page, 'admin');
  const actor = await query(page, 'auth.me', undefined);
  const project = await command(page, 'scope.create', {
    kind: 'project',
    name: `虚构记录项目-${randomUUID()}`,
    rootOwnerId: actor.id,
  });
  const task = await command(page, 'workItem.create', {
    scopeId: project.id,
    type: 'task',
    title: `虚构记录任务-${randomUUID()}`,
    ownerId: actor.id,
  });
  await command(page, 'record.create', {
    workDate: '2026-11-05',
    workItemId: task.id,
    doneText: '周四完成的工作',
    nextText: '周日应预填的下一步',
  });
  await command(page, 'record.create', {
    workDate: '2026-11-07',
    doneText: '周六临时工作',
    nextText: '不应取日历昨天的计划',
  });
  const tasks = await query(page, 'workItem.mine', { limit: 100 });
  const previousRecords = await query(page, 'record.listDay', {
    ownerId: actor.id,
    workDate: '2026-11-05',
    limit: 100,
  });
  await page.clock.setFixedTime(new Date('2026-11-07T16:30:00Z'));
  await page.route('**/api/trpc/record.todaySuggestions**', (route) =>
    route.fulfill({
      json: {
        result: {
          data: {
            previousWorkDate: '2026-11-05',
            tasks,
            previousRecords,
          },
        },
      },
    }),
  );
  await page.goto('/#/records');
  await expect(page.getByLabel('工作日期', { exact: true })).toHaveValue(
    '2026-11-08',
  );
  await page.getByRole('button', { name: '带入前一工作日计划' }).click();
  const row = page
    .getByRole('group', { name: '工作记录行', exact: true })
    .filter({
      has: page.getByRole('link', { name: task.title, exact: true }),
    });
  await expect(row.getByLabel('做了什么', { exact: true })).toHaveValue(
    '周日应预填的下一步',
  );
  await expect(
    page.getByText('前一工作日：2026-11-05', { exact: true }),
  ).toBeVisible();
  await expect(
    page.locator('textarea').filter({ hasText: '不应取日历昨天的计划' }),
  ).toHaveCount(0);
});

test('a row saves on blur with only 做了什么 filled', async ({ page }) => {
  await fixture(page);
  const text = `虚构只填工作-${randomUUID()}`;
  await saveOnBlur(page, text);
  await page.reload();
  await expect(page.locator('textarea').filter({ hasText: text })).toHaveValue(
    text,
  );
});

test('更多 reveals 进展, 成果 and 所需协助', async ({ page }) => {
  await fixture(page);
  const row = await newRow(page);
  for (const label of ['进展', '成果', '所需协助']) {
    await expect(row.getByLabel(label, { exact: true })).toHaveCount(0);
  }
  await row.getByRole('button', { name: '更多', exact: true }).click();
  for (const label of ['进展', '成果', '所需协助']) {
    await expect(row.getByLabel(label, { exact: true })).toBeVisible();
    await row.getByLabel(label, { exact: true }).fill(`虚构${label}`);
  }
  await row.getByLabel('做了什么', { exact: true }).fill('虚构完整工作');
  await row.getByLabel('做了什么', { exact: true }).blur();
  await expect(row.getByRole('status')).toHaveText('已保存');
  await page.reload();
  const saved = page
    .getByRole('group', { name: '工作记录行', exact: true })
    .filter({
      has: page.locator('textarea').filter({ hasText: '虚构完整工作' }),
    });
  await saved.getByRole('button', { name: '更多', exact: true }).click();
  for (const label of ['进展', '成果', '所需协助']) {
    await expect(saved.getByLabel(label, { exact: true })).toHaveValue(
      `虚构${label}`,
    );
  }
});

test('the 问题 field says its content becomes an issue visible to project members', async ({
  page,
}) => {
  await fixture(page);
  const row = await newRow(page);
  await expect(
    row.getByText('填写的内容会登记为问题，项目成员可见', { exact: true }),
  ).toBeVisible();
  await expect(
    row.getByLabel('问题', { exact: true }),
  ).toHaveAccessibleDescription('填写的内容会登记为问题，项目成员可见');
});

test('two tabs editing one record: the later save shows the conflict message', async ({
  context,
}) => {
  const first = await context.newPage();
  await fixture(first);
  const text = `虚构并发记录-${randomUUID()}`;
  await saveOnBlur(first, text);
  const second = await context.newPage();
  await second.goto('/#/records');
  const firstRow = await recordRow(first, text);
  const secondRow = await recordRow(second, text);
  const firstField = firstRow.getByLabel('做了什么', { exact: true });
  const secondField = secondRow.getByLabel('做了什么', { exact: true });
  await secondField.fill('第二页的未保存草稿');
  await firstField.fill('第一页先保存的内容');
  await firstField.blur();
  await expect(firstRow.getByRole('status')).toHaveText('已保存');
  await secondField.blur();
  await expect(second.getByRole('alert')).toContainText(
    '内容已被其他人修改，请刷新后重试',
  );
  await expect(secondField).toHaveValue('第二页的未保存草稿');
  await first.reload();
  await expect(
    first.locator('textarea').filter({ hasText: '第一页先保存的内容' }),
  ).toHaveValue('第一页先保存的内容');
  await expect(
    first.locator('textarea').filter({ hasText: '第二页的未保存草稿' }),
  ).toHaveCount(0);
  // 第二页不先刷新，直接重载必须取到服务器的新版及版本号。
  await secondRow
    .getByRole('button', { name: '重载本行', exact: true })
    .click();
  await expect(secondField).toHaveValue('第一页先保存的内容');
  await secondField.fill('第二页重载后保存');
  const resave = second.waitForRequest((r) =>
    r.url().endsWith('/record.update'),
  );
  await secondField.blur();
  expect((await resave).postDataJSON()).toMatchObject({ expectedVersion: 2 });
  await expect(secondRow.getByRole('status')).toHaveText('已保存');
  await second.reload();
  await expect(
    second.locator('textarea').filter({ hasText: '第二页重载后保存' }),
  ).toHaveValue('第二页重载后保存');
});

test('backfill can link permitted tasks and projects and create two records for one task', async ({
  page,
}) => {
  const actor = await fixture(page);
  await session(page, 'admin');
  const admin = await query(page, 'auth.me', undefined);
  const project = await command(page, 'scope.create', {
    kind: 'project',
    name: `虚构可关联项目-${randomUUID()}`,
    rootOwnerId: actor.id,
  });
  const mine = await command(page, 'workItem.create', {
    scopeId: project.id,
    type: 'task',
    title: `虚构可补填任务-${randomUUID()}`,
    ownerId: actor.id,
  });
  const shared = await command(page, 'workItem.create', {
    scopeId: project.id,
    type: 'task',
    title: `虚构项目内其他任务-${randomUUID()}`,
    ownerId: admin.id,
  });
  const hidden = await command(page, 'scope.create', {
    kind: 'project',
    name: `虚构不可见项目-${randomUUID()}`,
    rootOwnerId: admin.id,
  });
  await session(page, 'other');
  await page.reload();
  await page.getByLabel('工作日期', { exact: true }).fill('2026-10-27');
  const texts = [0, 1].map((i) => `虚构同任务补填-${i}-${randomUUID()}`);
  for (const text of texts) {
    const row = await newRow(page);
    await row.getByText('按项目逐级选择').click();
    await row.getByLabel('关联我的任务', { exact: true }).selectOption(mine.id);
    await row.getByLabel('做了什么', { exact: true }).fill(text);
    const save = page.waitForRequest((r) => r.url().endsWith('/record.create'));
    await row.getByRole('button', { name: '保存本行', exact: true }).click();
    expect((await save).postDataJSON()).toMatchObject({
      workDate: '2026-10-27',
      workItemId: mine.id,
      scopeId: null,
    });
    await expect(row.getByRole('status')).toHaveText('已保存');
  }
  for (const [workItemId, text] of [
    [shared.id, '虚构关联项目内可见任务'],
    ['', '虚构仅关联项目'],
  ]) {
    const row = await newRow(page);
    await row.getByText('按项目逐级选择').click();
    await row
      .getByLabel('搜索关联项目或版本', { exact: true })
      .fill(hidden.name);
    await expect(
      row
        .getByLabel('关联项目或版本', { exact: true })
        .getByRole('option', { name: hidden.name, exact: true }),
    ).toHaveCount(0);
    await row
      .getByLabel('搜索关联项目或版本', { exact: true })
      .fill(project.name);
    await row
      .getByLabel('关联项目或版本', { exact: true })
      .selectOption(project.id);
    if (workItemId)
      await row
        .getByLabel('关联任务', { exact: true })
        .selectOption(workItemId);
    await row.getByLabel('做了什么', { exact: true }).fill(text as string);
    await row.getByRole('button', { name: '保存本行', exact: true }).click();
    await expect(row.getByRole('status')).toHaveText('已保存');
  }
  const day = await query(page, 'record.listDay', {
    ownerId: actor.id,
    workDate: '2026-10-27',
    limit: 100,
  });
  expect(
    day.items.filter((r: { workItemId: string }) => r.workItemId === mine.id),
  ).toHaveLength(2);
  expect(day.items).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        doneText: texts[0],
        workItemId: mine.id,
        scopeId: project.id,
      }),
      expect.objectContaining({
        doneText: texts[1],
        workItemId: mine.id,
        scopeId: project.id,
      }),
      expect.objectContaining({
        doneText: '虚构关联项目内可见任务',
        workItemId: shared.id,
        scopeId: project.id,
      }),
      expect.objectContaining({
        doneText: '虚构仅关联项目',
        workItemId: null,
        scopeId: project.id,
      }),
    ]),
  );
  await page.reload();
  await page.getByLabel('工作日期', { exact: true }).fill('2026-10-27');
  for (const text of texts) {
    const row = await recordRow(page, text);
    await expect(
      row.getByRole('link', { name: mine.title, exact: true }),
    ).toBeVisible();
  }
});

test('a failed direct row reload retains the draft until a fresh read succeeds', async ({
  page,
}) => {
  await fixture(page);
  const text = `虚构重载原文-${randomUUID()}`;
  const row = await saveOnBlur(page, text);
  await row
    .getByLabel('做了什么', { exact: true })
    .fill('重载失败要保留的草稿');
  await page.route('**/api/trpc/record.listDay**', (route) =>
    route.abort('failed'),
  );
  await row.getByRole('button', { name: '重载本行', exact: true }).click();
  await expect(row.getByRole('alert')).toContainText('请求失败，请重试');
  await expect(row.getByLabel('做了什么', { exact: true })).toHaveValue(
    '重载失败要保留的草稿',
  );
  await page.unroute('**/api/trpc/record.listDay**');
  await row.getByRole('button', { name: '重载本行', exact: true }).click();
  await expect(row.getByLabel('做了什么', { exact: true })).toHaveValue(text);
});

test('list displays server lateness across the workday deadline and calendar exceptions', async ({
  page,
}) => {
  await session(page, 'admin');
  const dates = ['2026-11-13', '2026-11-15'];
  const calendar = await query(page, 'org.getCalendar', {
    startDate: dates[0],
    endDate: dates[1],
  });
  const versions = new Map<string, { id: string; version: number }>();
  try {
    const friday = calendar.exceptions.find(
      (r: { date: string }) => r.date === dates[0],
    );
    const result = await command(page, 'org.setCalendar', {
      date: dates[0],
      isWorkday: false,
      id: friday?.id,
      version: friday?.version ?? null,
    });
    versions.set(dates[0] as string, {
      id: result.id,
      version: result.version,
    });
    await fixture(page);
    await page.getByRole('link', { name: '记录列表', exact: true }).click();
    await page.getByLabel('开始日期', { exact: true }).fill('2026-11-12');
    await page.getByLabel('结束日期', { exact: true }).fill('2026-11-12');
    for (const text of ['虚构截止前周五记录', '虚构截止时刻记录']) {
      const article = page
        .getByRole('article')
        .filter({ has: page.getByText(text, { exact: true }) });
      await expect(article).toBeVisible();
      await expect(article.getByText('补交', { exact: true })).toHaveCount(0);
    }
    const late = page
      .getByRole('article')
      .filter({ has: page.getByText('虚构截止后周日记录', { exact: true }) });
    await expect(late.getByText('补交', { exact: true })).toBeVisible();
    await session(page, 'admin');
    const sunday = calendar.exceptions.find(
      (r: { date: string }) => r.date === dates[1],
    );
    const exception = await command(page, 'org.setCalendar', {
      date: dates[1],
      isWorkday: false,
      id: sunday?.id,
      version: sunday?.version ?? null,
    });
    versions.set(dates[1] as string, {
      id: exception.id,
      version: exception.version,
    });
    await session(page, 'other');
    const response = page.waitForResponse((r) =>
      r.url().includes('/record.list'),
    );
    await page.getByRole('button', { name: '刷新列表', exact: true }).click();
    await response;
    await expect(late.getByText('补交', { exact: true })).toHaveCount(0);
  } finally {
    await session(page, 'admin');
    for (const [date, versioned] of versions) {
      const original = calendar.exceptions.find(
        (r: { date: string }) => r.date === date,
      );
      await command(page, 'org.setCalendar', {
        date,
        isWorkday: original?.isWorkday ?? null,
        reason: original?.reason ?? undefined,
        ...versioned,
      });
    }
  }
});

test('double click on 新增 creates one row', async ({ page }) => {
  const actor = await fixture(page);
  const rows = page.getByRole('group', { name: '工作记录行', exact: true });
  const before = await rows.count();
  await page.getByRole('button', { name: '新增', exact: true }).dblclick();
  await expect(rows).toHaveCount(before + 1);
  const row = rows.last();
  const text = `虚构双击-${randomUUID()}`;
  await row.getByLabel('做了什么', { exact: true }).fill(text);
  await row.getByRole('button', { name: '保存本行', exact: true }).dblclick();
  await expect(row.getByRole('status')).toHaveText('已保存');
  const saved = await query(page, 'record.listDay', {
    ownerId: actor.id,
    workDate: today(),
    limit: 100,
  });
  expect(
    saved.items.filter((item: { doneText: string }) => item.doneText === text),
  ).toHaveLength(1);
});

test('works at 390x844 without horizontal scroll', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await fixture(page);
  const row = await newRow(page);
  await row.getByRole('button', { name: '更多', exact: true }).click();
  await row.getByLabel('问题', { exact: true }).fill('虚构手机问题'.repeat(30));
  await row
    .getByLabel('做了什么', { exact: true })
    .fill('虚构手机工作'.repeat(30));
  await row.getByLabel('做了什么', { exact: true }).blur();
  await expect(row.getByRole('status')).toHaveText('已保存');
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test('refresh and another row saving preserve drafts and their starting versions', async ({
  page,
}) => {
  await fixture(page);
  const firstText = `虚构草稿原文-${randomUUID()}`;
  const first = await saveOnBlur(page, firstText);
  const second = await newRow(page);
  // 必填内容为空时不保存，把选填草稿留在第二行。
  await second
    .getByLabel('下一步', { exact: true })
    .fill('其他行未保存的下一步');
  const input = first.getByLabel('做了什么', { exact: true });
  await input.fill('本行未保存内容');
  const actor = await query(page, 'auth.me', undefined);
  const day = await query(page, 'record.listDay', {
    ownerId: actor.id,
    workDate: today(),
    limit: 100,
  });
  const record = day.items.find(
    (r: { doneText: string }) => r.doneText === firstText,
  );
  await command(page, 'record.update', {
    id: record.id,
    expectedVersion: record.version,
    doneText: '另一端已保存内容',
  });
  // 用程序点击触发读取，避免因点击按钮先触发输入失焦保存。
  const refresh = page.waitForResponse((r) =>
    r.url().includes('/record.listDay'),
  );
  await page
    .getByRole('button', { name: '刷新记录', exact: true })
    .evaluate((button: HTMLButtonElement) => button.click());
  await refresh;
  await expect(input).toHaveValue('本行未保存内容');
  const request = page.waitForRequest((r) =>
    r.url().endsWith('/record.update'),
  );
  await input.blur();
  expect((await request).postDataJSON()).toMatchObject({
    expectedVersion: record.version,
  });
  await expect(first.getByRole('alert')).toContainText(
    '内容已被其他人修改，请刷新后重试',
  );
  await first.getByRole('button', { name: '重载本行', exact: true }).click();
  await expect(input).toHaveValue('另一端已保存内容');
  await expect(second.getByLabel('下一步', { exact: true })).toHaveValue(
    '其他行未保存的下一步',
  );
  await input.fill('重载后再次保存');
  await input.blur();
  await expect(first.getByRole('status')).toHaveText('已保存');
  await expect(second.getByLabel('下一步', { exact: true })).toHaveValue(
    '其他行未保存的下一步',
  );
});

test('leaving a row for another row action saves it without clearing the other draft', async ({
  page,
}) => {
  await fixture(page);
  const first = await saveOnBlur(page, `虚构切行原文-${randomUUID()}`);
  const second = await newRow(page);
  await second.getByLabel('下一步', { exact: true }).fill('另一行待补充的计划');
  const text = `虚构切行保存-${randomUUID()}`;
  await first.getByLabel('做了什么', { exact: true }).fill(text);
  await second.getByRole('button', { name: '更多', exact: true }).click();
  await expect(first.getByRole('status')).toHaveText('已保存');
  await expect(second.getByLabel('下一步', { exact: true })).toHaveValue(
    '另一行待补充的计划',
  );
  await page.reload();
  await expect(page.locator('textarea').filter({ hasText: text })).toHaveValue(
    text,
  );
});

test('records list supports dated backfill and pagination', async ({
  page,
}) => {
  await fixture(page);
  await page.getByLabel('工作日期', { exact: true }).fill('2026-10-30');
  const text = `虚构休息日补填-${randomUUID()}`;
  await saveOnBlur(page, text);
  await page.getByRole('link', { name: '记录列表', exact: true }).click();
  await page.getByLabel('开始日期', { exact: true }).fill('2026-10-30');
  await page.getByLabel('结束日期', { exact: true }).fill('2026-10-30');
  await expect(page.getByText(text, { exact: true })).toBeVisible();
  await expect(page.getByText('补交', { exact: true })).toBeVisible();
  for (let i = 0; i < 21; i++) {
    await command(page, 'record.create', {
      workDate: '2026-10-30',
      doneText: `虚构分页记录-${i}`,
    });
  }
  await page.getByRole('button', { name: '刷新列表', exact: true }).click();
  await expect(page.getByRole('article')).toHaveCount(20);
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(page.getByRole('article')).toHaveCount(2);
  await expect(
    page.getByRole('button', { name: '下一页', exact: true }),
  ).toHaveCount(0);
  await page.reload();
  await expect(
    page.getByRole('heading', { name: '记录列表', exact: true }),
  ).toBeVisible();
});

test('切换日期后保留草稿，保存响应丢失后沿用幂等键且只写入一条记录', async ({
  page,
}) => {
  const actor = await fixture(page);
  const row = await newRow(page);
  const next = row.getByLabel('下一步', { exact: true });
  await next.fill('暂未提交的下一步');
  await page.getByRole('button', { name: '前一天' }).click();
  await expect(page.getByText('补填工作记录', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '回到今天' }).click();
  await expect(next).toHaveValue('暂未提交的下一步');
  const keys: string[] = [];
  await page.route('**/trpc/record.create', async (route) => {
    keys.push(route.request().headers()['idempotency-key'] ?? '');
    const response = await route.fetch();
    expect(response.ok()).toBeTruthy();
    if (keys.length === 1) await route.abort();
    else await route.fulfill({ response });
  });
  const text = `重试验证-${randomUUID()}`;
  await row.getByLabel('做了什么', { exact: true }).fill(text);
  await row.getByRole('button', { name: '保存本行' }).click();
  await expect(row.getByRole('alert')).toContainText('请求失败');
  await row.getByRole('button', { name: '重试', exact: true }).click();
  await expect(row.getByRole('status')).toHaveText('已保存');
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  const matches = [];
  let cursor: string | undefined;
  do {
    const day = await query(page, 'record.listDay', {
      ownerId: actor.id,
      workDate: today(),
      limit: 100,
      cursor,
    });
    for (const item of day.items)
      if (item.doneText === text) matches.push(item);
    cursor = day.nextCursor;
  } while (cursor);
  expect(matches).toHaveLength(1);
  expect(matches[0].nextText).toBe('暂未提交的下一步');
});
