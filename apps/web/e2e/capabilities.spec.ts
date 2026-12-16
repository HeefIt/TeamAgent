import { expect, type Page, test } from '@playwright/test';
import { suggestionSessions } from './suggestions-fixture.js';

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
  // 切换合成会话后重载，模拟实际重新登录时清空客户端查询缓存。
  await page.reload();
}

test('capability approval requires a human status and privacy check, and allows redaction', async ({
  page,
}) => {
  await open(page, suggestionSessions.leader, '/ai/suggestions');
  const card = page.getByRole('article').filter({ hasText: '虚构新增审核' });
  await expect(card.getByLabel('独立承担范围')).toHaveValue('虚构独立承担范围');
  await expect(card.getByLabel('限制与未验证事项')).toHaveValue(
    '虚构未验证事项',
  );
  await expect(
    card.getByLabel('能力状态').locator('option[value="needs_recheck"]'),
  ).toHaveCount(0);
  await expect(
    card.getByRole('button', { name: '采纳', exact: true }),
  ).toBeDisabled();
  await card.getByLabel('能力状态').selectOption('collaborative');
  await expect(
    card.getByRole('button', { name: '采纳', exact: true }),
  ).toBeDisabled();
  await card.getByLabel('审核后的经验描述').fill('人工脱敏后的虚构描述');
  await card.getByLabel('已检查描述中没有客户名称、报价和受限项目细节').check();
  await card.getByRole('button', { name: '采纳', exact: true }).click();
  await expect(card).toHaveCount(0);
  await page.getByRole('link', { name: '管理', exact: true }).click();
  await page.getByRole('link', { name: '组员经验', exact: true }).click();
  await page.getByLabel('查看小组').selectOption({ label: '虚构建议小组' });
  await expect(
    page.getByRole('article').filter({ hasText: '虚构新增审核' }),
  ).toContainText('人工脱敏后的虚构描述');
});

test('my experience hides restricted evidence, requests corrections and keeps the handling history', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page, suggestionSessions.owner, '/capabilities');
  await expect(
    page.getByRole('heading', { name: '我的经验', exact: true }),
  ).toBeVisible();
  const card = page.getByRole('article').filter({ hasText: '虚构已确认能力' });
  await expect(
    card.getByText('依据来自一条你无权查看的记录', { exact: true }),
  ).toBeVisible();
  await expect(
    card.getByRole('link', { name: '2026-11-17 工作记录' }),
  ).toHaveAttribute('href', /#\/records\/feedback\//);
  await expect(card).not.toContainText('虚构来源保密正文');
  await card.getByLabel('更正说明').fill('虚构更正：应说明协作范围');
  await card.getByRole('button', { name: '申请更正' }).click();
  await expect(
    card.getByText('虚构更正：应说明协作范围', { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await open(page, suggestionSessions.leader, '/capabilities/groups');
  await page.getByLabel('查看小组').selectOption({ label: '虚构建议小组' });
  const review = page
    .getByRole('article')
    .filter({ hasText: '虚构已确认能力' });
  await review.getByLabel('更正处理结果').fill('已核对，虚构协作范围正确');
  await review.getByRole('button', { name: '处理更正' }).click();
  await expect(
    review.getByText('已核对，虚构协作范围正确', { exact: true }),
  ).toBeVisible();
  await review.getByRole('button', { name: '更新能力', exact: true }).click();
  await review.getByLabel('能力状态').selectOption('independent');
  await review.getByLabel('独立承担范围').fill('已核实的虚构独立范围');
  await expect(review.getByRole('button', { name: '保存能力' })).toBeDisabled();
  await review
    .getByLabel('已检查描述中没有客户名称、报价和受限项目细节')
    .check();
  await review.getByRole('button', { name: '保存能力' }).click();
  await expect(
    review.getByRole('button', { name: '更新能力', exact: true }),
  ).toBeVisible();
  await expect(
    review.getByText('状态：已有独立交付证据', { exact: true }),
  ).toBeVisible();
  await open(page, suggestionSessions.owner, '/capabilities');
  await expect(
    card.getByText('已核实的虚构独立范围', { exact: true }),
  ).toBeVisible();
  await expect(
    card.getByText('已核对，虚构协作范围正确', { exact: true }),
  ).toBeVisible();
});

test('search returns confirmed descriptions and evidence statistics without granting source access', async ({
  page,
}) => {
  await open(page, suggestionSessions.leader, '/capabilities/search');
  await page.getByLabel('能力关键词').fill('虚构已确认能力');
  await page.getByRole('button', { name: '反查', exact: true }).click();
  const hit = page.getByRole('article').filter({ hasText: '虚构已确认能力' });
  await expect(hit).toContainText('经审核的虚构经验');
  await expect(hit).toContainText('依据：2 条');
  await expect(hit).not.toContainText('虚构来源保密正文');
  await expect(hit.getByRole('link')).toHaveCount(0);
  await open(page, suggestionSessions.owner, '/capabilities/search');
  await page.getByLabel('能力关键词').fill('虚构已确认能力');
  await page.getByRole('button', { name: '反查', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('无权访问');
});
