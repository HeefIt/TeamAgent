import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { planSessions } from './seed.js';

async function session(page: Page, token = planSessions.owner) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: token,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto(`/?memo-session=${randomUUID()}#/memos`);
  await expect(
    page.getByRole('heading', { name: '备忘', exact: true }),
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
async function createMemo(page: Page, text: string) {
  await session(page);
  const form = page.getByRole('form', { name: '发布备忘', exact: true });
  await expect(
    form.getByText('全团队可见，不要放报价、合同和保密资料'),
  ).toBeVisible();
  await form.getByLabel('备忘内容', { exact: true }).fill(text);
  await form.getByRole('button', { name: '发布备忘', exact: true }).dblclick();
}

test('HTML in a memo is shown as text and never runs', async ({ page }) => {
  await createMemo(page, '<img src=x onerror="window.__xss=1">');
  await expect(page.getByText('<img src=x onerror=')).toBeVisible();
  expect(
    await page.evaluate(() => (window as Window & { __xss?: number }).__xss),
  ).toBeUndefined();
  const memo = page
    .getByRole('article')
    .filter({ hasText: '<img src=x onerror=' });
  const text = '<svg onload="window.__xss=2">虚构留言</svg>';
  await memo.getByLabel('留言内容', { exact: true }).fill(text);
  await memo.getByRole('button', { name: '发送留言', exact: true }).click();
  await expect(memo.getByText(text, { exact: true })).toBeVisible();
  await expect(memo.locator('img, svg, script')).toHaveCount(0);
  expect(
    await page.evaluate(() => (window as Window & { __xss?: number }).__xss),
  ).toBeUndefined();
});

test('a member handles a mention and the 60-second poll preserves drafts', async ({
  page,
  request,
}) => {
  await page.clock.install();
  await session(page);
  const meResponse = await page.request.get('/api/trpc/auth.me');
  const me = (await meResponse.json()).result.data;
  await page
    .getByRole('form', { name: '发布备忘', exact: true })
    .getByLabel('备忘内容', { exact: true })
    .fill('虚构发布草稿');
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  const text = `虚构提及-${randomUUID()}`;
  const response = await request.post('/api/trpc/memo.create', {
    headers: {
      Cookie: `teamhub_session=${planSessions.leader}`,
      'x-teamhub-csrf': '1',
      'Idempotency-Key': randomUUID(),
    },
    data: { kind: 'long_term', text, mentionUserIds: [me.id] },
  });
  expect(response.ok()).toBe(true);
  const mentions = page.getByRole('region', {
    name: '提及我的备忘',
    exact: true,
  });
  await expect(mentions.getByText(text)).toHaveCount(0);
  await page.clock.runFor(61_000);
  await page.clock.resume();
  await expect(mentions.getByText(text, { exact: true })).toBeVisible();
  await expect(
    page
      .getByRole('form', { name: '发布备忘', exact: true })
      .getByLabel('备忘内容', { exact: true }),
  ).toHaveValue('虚构发布草稿');
  await mentions
    .getByRole('article')
    .filter({ hasText: text })
    .getByRole('button', { name: '已处理', exact: true })
    .click();
  await expect(mentions.getByText(text, { exact: true })).toHaveCount(0);
});

test('refresh and failed saves retain drafts and save using the editing-start version', async ({
  page,
}) => {
  const text = `虚构编辑备忘-${randomUUID()}`;
  await createMemo(page, text);
  const initial = page.getByRole('article').filter({ hasText: text });
  await expect(initial).toHaveCount(1);
  const id = await initial.getAttribute('data-memo-id');
  const memo = page.locator(`article[data-memo-id="${id}"]`);
  await expect(memo).toHaveCount(1);
  await memo.getByRole('button', { name: '编辑备忘', exact: true }).click();
  const editor = memo.getByLabel('备忘内容', { exact: true });
  await editor.fill('虚构未保存修改');
  const listResponse = await page.request.get('/api/trpc/memo.list');
  const saved = (await listResponse.json()).result.data.items.find(
    (m: { text: string }) => m.text === text,
  );
  await command(page, 'memo.update', {
    id: saved.id,
    expectedVersion: saved.version,
    text: `${text}远端更新`,
  });
  await page.getByRole('button', { name: '刷新备忘', exact: true }).click();
  await expect(editor).toHaveValue('虚构未保存修改');
  await memo.getByRole('button', { name: '保存备忘', exact: true }).click();
  await expect(memo.getByRole('alert')).toContainText('内容已被其他人修改');
  await expect(editor).toHaveValue('虚构未保存修改');
  await memo.getByRole('button', { name: '重载备忘', exact: true }).click();
  await expect(editor).toHaveValue(`${text}远端更新`);
  await editor.fill('虚构失败后保留');
  await page.route('**/api/trpc/memo.update', (route) => route.abort());
  await memo.getByRole('button', { name: '保存备忘', exact: true }).click();
  await expect(memo.getByRole('alert')).toBeVisible();
  await expect(editor).toHaveValue('虚构失败后保留');
  await page.unroute('**/api/trpc/memo.update');
  await memo.getByRole('button', { name: '重试', exact: true }).click();
  await expect(memo.getByText('虚构失败后保留', { exact: true })).toBeVisible();
});

for (const refresh of ['manual', 'poll'] as const) {
  test(`${refresh}: edit and comment drafts survive being pushed off a full page`, async ({
    page,
    request,
  }) => {
    await page.clock.install();
    await session(page);
    // 避开其它用例默认写入的当前周，确保首页最后一条确实来自下方的 10 个初始版本。
    const weekStart = refresh === 'manual' ? '2024-11-03' : '2024-11-10';
    const createdIds: string[] = [];
    for (let index = 0; index < 10; index++) {
      const result = await command(page, 'memo.create', {
        kind: 'weekly',
        weekStart,
        text: `虚构满页备忘${index}`,
      });
      createdIds.push(result.id);
    }
    const pageInput = { kind: 'weekly', weekStart, limit: 10 };
    async function firstPage(): Promise<{ items: { id: string }[] }> {
      const response = await page.request.get('/api/trpc/memo.list', {
        params: { input: JSON.stringify(pageInput) },
      });
      expect(response.ok()).toBe(true);
      return (await response.json()).result.data;
    }
    // UUID 升序下选择首页最后一条；新增对象排在它之前时会把它挤出首页。
    const initial = await firstPage();
    expect(initial.items).toHaveLength(10);
    const target = initial.items[9];
    if (!target) throw new Error('未取得首页最后一条备忘');
    const id = target.id;
    expect(createdIds).toContain(id);
    await page.getByLabel('筛选备忘类型').selectOption('weekly');
    await page.getByLabel('筛选周起始日期（周日）').fill(weekStart);
    const card = page.locator(`article[data-memo-id="${id}"]`);
    await card.getByRole('button', { name: '编辑备忘', exact: true }).click();
    await card.getByLabel('备忘内容', { exact: true }).fill('虚构分页编辑草稿');
    await card.getByLabel('留言内容', { exact: true }).fill('虚构分页留言草稿');
    await command(page, 'memo.update', {
      id,
      expectedVersion: 1,
      text: '虚构远端已更新的原文',
    });
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await expect
      .poll(async () => {
        const response = await request.post('/api/trpc/memo.create', {
          headers: {
            Cookie: `teamhub_session=${planSessions.leader}`,
            'x-teamhub-csrf': '1',
            'Idempotency-Key': randomUUID(),
          },
          data: { kind: 'weekly', weekStart, text: '虚构其他成员新增备忘' },
        });
        expect(response.ok()).toBe(true);
        return (await firstPage()).items.some((memo) => memo.id === id);
      })
      .toBe(false);
    if (refresh === 'manual') {
      await page.clock.resume();
      await page.getByRole('button', { name: '刷新备忘', exact: true }).click();
    } else {
      await page.clock.runFor(61_000);
      await page.clock.resume();
    }
    await expect(card).toHaveCount(0);
    const another = page.locator('article[data-memo-id]').first();
    await expect(another.getByLabel('备忘内容', { exact: true })).toHaveCount(
      0,
    );
    await expect(another.getByLabel('留言内容', { exact: true })).toHaveValue(
      '',
    );
    await page
      .getByRole('button', { name: '备忘：下一页', exact: true })
      .click();
    await expect(card).toBeVisible();
    await expect
      .soft(card.getByLabel('备忘内容', { exact: true }))
      .toHaveValue('虚构分页编辑草稿');
    await expect
      .soft(card.getByLabel('留言内容', { exact: true }))
      .toHaveValue('虚构分页留言草稿');
    await expect(
      card.getByRole('button', { name: '保存备忘', exact: true }),
    ).toBeVisible();
    const submitted = page.waitForRequest((r) =>
      r.url().endsWith('/memo.update'),
    );
    await card.getByRole('button', { name: '保存备忘', exact: true }).click();
    expect((await submitted).postDataJSON()).toMatchObject({
      id,
      expectedVersion: 1,
    });
    await expect(card.getByRole('alert')).toContainText('内容已被其他人修改');
    await expect(card.getByLabel('备忘内容', { exact: true })).toHaveValue(
      '虚构分页编辑草稿',
    );
  });
}

test('retrying an earlier failed save preserves later edits and advances their version', async ({
  page,
}) => {
  await session(page);
  const saved = await command(page, 'memo.create', {
    kind: 'long_term',
    text: '虚构重试原文',
  });
  // 按 ID 读取目标，避免前面分页场景创建的备忘影响定位。
  await page.getByLabel('筛选备忘类型').selectOption('long_term');
  await page.getByRole('button', { name: '刷新备忘', exact: true }).click();
  const card = page.locator(`article[data-memo-id="${saved.id}"]`);
  await card.getByRole('button', { name: '编辑备忘', exact: true }).click();
  const editor = card.getByLabel('备忘内容', { exact: true });
  await editor.fill('虚构请求 A');
  const sent: { text: string; expectedVersion: number }[] = [];
  await page.route('**/api/trpc/memo.update', async (route) => {
    sent.push(route.request().postDataJSON());
    if (sent.length === 1) await route.abort();
    else await route.continue();
  });
  await card.getByRole('button', { name: '保存备忘', exact: true }).click();
  await expect(card.getByRole('alert')).toBeVisible();
  await editor.fill('虚构后续修改 B');
  const retried = page.waitForResponse(
    (r) => r.url().endsWith('/memo.update') && r.ok(),
  );
  await card.getByRole('button', { name: '重试', exact: true }).click();
  await retried;
  await expect(card.getByText('虚构请求 A', { exact: true })).toBeVisible();
  await expect(card.getByRole('alert')).toHaveCount(0);
  expect(sent).toEqual([
    expect.objectContaining({ text: '虚构请求 A', expectedVersion: 1 }),
    expect.objectContaining({ text: '虚构请求 A', expectedVersion: 1 }),
  ]);
  await expect(editor).toHaveValue('虚构后续修改 B');
  await card.getByRole('button', { name: '保存备忘', exact: true }).click();
  await expect(card.getByText('虚构后续修改 B', { exact: true })).toBeVisible();
  expect(sent[2]).toMatchObject({ text: '虚构后续修改 B', expectedVersion: 2 });
});
