import { expect, type Page, test } from '@playwright/test';
import { assetSessions } from './assets-fixture.js';
import { introStorageState } from './intro.js';

async function open(page: Page, token: string, path: string) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: token,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto(`/#${path}`);
  await page.reload();
}

test('suggestion pagination distinguishes asset cards in the list and uses plain text in detail', async ({
  page,
  request,
}) => {
  const candidates = [];
  for (const pageTitle of [
    '虚构分页资产一',
    '虚构分页资产二',
    '虚构分页资产三',
  ]) {
    const proposed = await request.post('/api/trpc/asset.propose', {
      headers: {
        Cookie: `teamhub_session=${assetSessions.member}`,
        'x-teamhub-csrf': '1',
        'Idempotency-Key': crypto.randomUUID(),
      },
      data: {
        name: '同名虚构资产',
        category: '软件模块',
        purpose: pageTitle,
        scenarios: '虚构分页场景',
      },
    });
    expect(proposed.ok()).toBe(true);
    const { id } = (await proposed.json()).result.data;
    const response = await request.get('/api/trpc/suggestion.get', {
      headers: { Cookie: `teamhub_session=${assetSessions.reviewer}` },
      params: { input: JSON.stringify({ id }) },
    });
    expect(response.ok()).toBe(true);
    candidates.push((await response.json()).result.data);
  }
  const [first, second, third] = candidates;
  await page.route('**/trpc/suggestion.listForMe?*', (route) => {
    const { cursor } = JSON.parse(
      new URL(route.request().url()).searchParams.get('input') ?? '{}',
    );
    return route.fulfill({
      json: {
        result: {
          data: {
            items: cursor === second.id ? [third] : [first, second],
            nextCursor: cursor === second.id ? null : second.id,
          },
        },
      },
    });
  });
  const firstProduct = { id: crypto.randomUUID(), name: '虚构第一页产品' };
  const secondProduct = { id: crypto.randomUUID(), name: '虚构第二页产品' };
  await page.route('**/trpc/product.list?*', (route) => {
    const { cursor } = JSON.parse(
      new URL(route.request().url()).searchParams.get('input') ?? '{}',
    );
    return route.fulfill({
      json: {
        result: {
          data: {
            items:
              cursor === firstProduct.id ? [secondProduct] : [firstProduct],
            nextCursor: cursor === firstProduct.id ? null : firstProduct.id,
          },
        },
      },
    });
  });
  await open(page, assetSessions.reviewer, '/ai/suggestions');
  const firstCard = page.getByRole('article').filter({
    hasText: '虚构分页资产一',
  });
  const secondCard = page.getByRole('article').filter({
    hasText: '虚构分页资产二',
  });
  const listNext = page.getByRole('button', {
    name: '待我处理：下一页',
    exact: true,
  });
  const productNext = '第 1 条建议的所属产品：下一页';
  await expect(listNext).toHaveText('下一页');
  await expect(
    firstCard.getByRole('button', { name: productNext, exact: true }),
  ).toHaveText('下一页');
  await expect(
    secondCard.getByRole('button', {
      name: '第 2 条建议的所属产品：下一页',
      exact: true,
    }),
  ).toHaveText('下一页');
  await expect(
    page.getByRole('button', { name: '下一页', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: productNext, exact: true }).click();
  await firstCard
    .getByRole('combobox', { name: '所属产品', exact: true })
    .selectOption(secondProduct.id);
  await expect(secondCard).toBeVisible();
  await listNext.click();
  await expect(
    page.getByRole('article').filter({ hasText: '虚构分页资产三' }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: '待我处理：回到第一页', exact: true })
    .click();
  await firstCard.getByRole('link', { name: '资产候选', exact: true }).click();
  await page.reload();
  await expect(page.getByRole('heading', { name: '建议详情' })).toBeVisible();
  const detailNext = page.getByRole('button', { name: '下一页', exact: true });
  await expect(detailNext).toHaveText('下一页');
  await detailNext.click();
  await page
    .getByRole('combobox', { name: '所属产品', exact: true })
    .selectOption(secondProduct.id);
});

test('a member proposes an asset, sees duplicates, and a reviewer confirms its status and privacy', async ({
  page,
}) => {
  await open(page, assetSessions.member, '/assets');
  await page.getByRole('button', { name: '提议资产', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('资产名称', { exact: true }).fill('虚构已有资产');
  await dialog.getByLabel('类别', { exact: true }).fill('软件模块');
  await dialog.getByLabel('用途', { exact: true }).fill('虚构原始描述');
  await dialog.getByLabel('下一个项目拿它做什么').fill('下个虚构项目接入设备');
  await dialog
    .getByLabel('来源项目或版本')
    .selectOption({ label: '虚构资产来源项目' });
  await dialog
    .getByLabel('来源工作项')
    .selectOption({ label: '虚构资产来源工作项' });
  await dialog.getByRole('button', { name: '提交候选' }).click();
  await expect(
    dialog.getByText('候选已提交，待审核后进入正式资产库'),
  ).toBeVisible();
  await expect(
    dialog.getByRole('link', { name: '虚构已有资产', exact: true }),
  ).toBeVisible();
  await dialog.getByRole('button', { name: '关闭' }).click();
  await open(page, assetSessions.reviewer, '/ai/suggestions');
  const card = page.getByRole('article').filter({ hasText: '虚构原始描述' });
  const accept = card.getByRole('button', { name: '采纳', exact: true });
  await expect(accept).toBeDisabled();
  await card.getByLabel('资产状态', { exact: true }).selectOption('restricted');
  await card.getByLabel('已检查描述中没有客户名称、报价和受限项目细节').check();
  await expect(accept).toBeDisabled();
  await card.getByLabel('限制原因').fill('仅限虚构内部项目');
  await card.getByLabel('审核后的用途').fill('人工脱敏后的虚构用途');
  await card.getByLabel('成果位置').fill('人工填写的虚构位置');
  await card
    .getByRole('combobox', { name: '所属产品', exact: true })
    .selectOption({ label: '虚构资产产品' });
  await accept.click();
  await expect(card).toHaveCount(0);
  await page.getByRole('button', { name: '更多工作' }).click();
  await page.getByRole('link', { name: '产品与资产', exact: true }).click();
  const restricted = page
    .getByRole('article')
    .filter({ hasText: '仅限虚构内部项目' });
  await expect(restricted).toContainText('受限使用');
  await restricted
    .getByRole('link', { name: '虚构已有资产', exact: true })
    .click();
  await expect(
    page.getByText('人工脱敏后的虚构用途', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('人工填写的虚构位置', { exact: true }),
  ).toBeVisible();
});

test('confirmed assets are grouped by product and hide source links from unrelated members', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, assetSessions.outsider, '/assets');
  await expect(
    page.getByRole('heading', { name: '虚构资产产品', exact: true }),
  ).toBeVisible();
  await page.getByLabel('资产关键词').fill('虚构已有资产');
  await page.getByRole('button', { name: '查找资产', exact: true }).click();
  const article = page.getByRole('article').filter({ hasText: '状态：可复用' });
  await article
    .getByRole('link', { name: '虚构已有资产', exact: true })
    .click();
  await expect(
    page.getByText('依据来自一条你无权查看的记录', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', { name: '虚构资产来源项目' }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: '虚构资产来源工作项' }),
  ).toHaveCount(0);
  await expect(page.getByRole('button', { name: '保存审核' })).toHaveCount(0);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
});

test('asset review keeps the editing version and replacement links lead both ways', async ({
  page,
  browser,
}) => {
  await open(page, assetSessions.reviewer, '/assets');
  await page.getByRole('link', { name: '虚构待复核资产', exact: true }).click();
  await page.getByLabel('资产状态', { exact: true }).selectOption('reusable');
  await page.getByLabel('审核说明').fill('旧端审核草稿');
  await page.getByLabel('已检查描述中没有客户名称、报价和受限项目细节').check();
  const context = await browser.newContext({ storageState: introStorageState });
  const other = await context.newPage();
  try {
    await open(other, assetSessions.reviewer, windowPath(page.url()));
    await other
      .getByLabel('资产状态', { exact: true })
      .selectOption('pending_verification');
    await other.getByLabel('审核说明').fill('另一端先保存');
    await other
      .getByLabel('已检查描述中没有客户名称、报价和受限项目细节')
      .check();
    await other.getByRole('button', { name: '保存审核' }).click();
    await expect(
      other.getByText('状态：待验证', { exact: true }),
    ).toBeVisible();
    await page.getByRole('button', { name: '刷新资产' }).click();
    await page.getByRole('button', { name: '保存审核' }).click();
    await expect(page.getByRole('alert')).toContainText('内容已被其他人修改');
    await page
      .getByRole('button', { name: '重载当前内容（清除草稿）' })
      .click();
    await page.getByLabel('替代资产关键词').fill('虚构已有资产');
    await page
      .getByLabel('替代为')
      .selectOption({ label: '虚构已有资产（可复用）' });
    await page.getByRole('button', { name: '建立替代关系' }).click();
    const replacement = page.getByRole('link', {
      name: '虚构已有资产',
      exact: true,
    });
    await expect(replacement).toBeVisible();
    await replacement.click();
    await expect(
      page.getByRole('link', { name: '虚构待复核资产', exact: true }),
    ).toBeVisible();
  } finally {
    await context.close();
  }
});
function windowPath(url: string) {
  return new URL(url).hash.slice(1);
}

test('a delayed review response preserves later edits and advances their version', async ({
  page,
}) => {
  await open(page, assetSessions.reviewer, '/assets');
  await page
    .getByRole('article')
    .filter({ hasText: '状态：可复用' })
    .getByRole('link', { name: '虚构已有资产', exact: true })
    .click();
  const note = page.getByLabel('审核说明');
  const status = page.getByLabel('资产状态', { exact: true });
  const restrictions = page.getByLabel('限制原因');
  const checked = page.getByLabel(
    '已检查描述中没有客户名称、报价和受限项目细节',
  );
  const save = page.getByRole('button', { name: '保存审核', exact: true });
  await note.fill('虚构已提交说明 A');
  await status.selectOption('pending_verification');
  await checked.check();

  const sent: {
    note: string;
    expectedVersion: number;
    toStatus: string;
    restrictions: string;
  }[] = [];
  let releaseResponse = () => {};
  const responseGate = new Promise<void>((resolve) => {
    releaseResponse = resolve;
  });
  let serverSaved = () => {};
  const savedOnServer = new Promise<void>((resolve) => {
    serverSaved = resolve;
  });
  await page.route('**/api/trpc/asset.review', async (route) => {
    sent.push(route.request().postDataJSON());
    const response = await route.fetch();
    if (sent.length === 1) {
      serverSaved();
      await responseGate;
    }
    await route.fulfill({ response });
  });
  try {
    await save.click();
    await savedOnServer;
    await expect(save).toBeDisabled();
    await note.fill('虚构响应期间的新说明 B');
    await status.selectOption('restricted');
    await restrictions.fill('虚构响应期间的新限制');
  } finally {
    releaseResponse();
  }

  await expect(
    page.getByText('虚构已提交说明 A', { exact: true }),
  ).toBeVisible();
  await expect(note).toHaveValue('虚构响应期间的新说明 B');
  await expect(status).toHaveValue('restricted');
  await expect(restrictions).toHaveValue('虚构响应期间的新限制');
  await expect(checked).toBeChecked();
  await save.click();
  await expect(
    page.getByText('虚构响应期间的新说明 B', { exact: true }),
  ).toBeVisible();
  await expect(note).toHaveValue('');
  await expect(checked).not.toBeChecked();
  await expect(page.getByRole('alert')).toHaveCount(0);
  expect(sent).toEqual([
    expect.objectContaining({
      note: '虚构已提交说明 A',
      expectedVersion: 1,
      toStatus: 'pending_verification',
      restrictions: '',
    }),
    expect.objectContaining({
      note: '虚构响应期间的新说明 B',
      expectedVersion: 2,
      toStatus: 'restricted',
      restrictions: '虚构响应期间的新限制',
    }),
  ]);
  await page.reload();
  await expect(
    page.getByText('虚构已提交说明 A', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByText('虚构响应期间的新说明 B', { exact: true }),
  ).toBeVisible();
});
