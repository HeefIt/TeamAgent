import { randomUUID } from 'node:crypto';
import { type APIRequestContext, expect, type Page } from '@playwright/test';
import { qa } from './qa-test.js';
import { recordSessions } from './seed.js';

async function create(request: APIRequestContext, path: string, data: object) {
  const response = await request.post(`/api/trpc/${path}`, {
    headers: {
      cookie: `teamhub_session=${recordSessions.admin}`,
      'x-teamhub-csrf': '1',
      'Idempotency-Key': randomUUID(),
    },
    data,
  });
  expect(response.ok(), path).toBe(true);
  return (await response.json()).result.data.id as string;
}
async function widths(page: Page, name: string) {
  for (const width of [1440, 768, 390, 320]) {
    await page.setViewportSize({ width, height: width > 760 ? 960 : 844 });
    for (const theme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme: theme });
      await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth),
      ).toBeLessThanOrEqual(width);
      const stage = process.env.TEAMHUB_CAPTURE;
      if (stage === 'F4' || stage === 'F6')
        await page.screenshot({
          path: `../../../devnote/style-b/${stage}/${name}-${width}-${theme}.png`,
        });
    }
  }
}
qa(
  'AI 暂停：今天填报与待办联动刷新、折叠及主题切换，历史和补填路径可达',
  async ({ page, member, fixture, request }) => {
    await fixture({ action: 'pause' });
    const risk = await create(request, 'risk.create', {
      kind: 'issue',
      title: '核对样机验收清单',
      handlerId: member.userId,
    });
    for (const title of ['样机联调', '整理验收记录'])
      await create(request, 'workItem.create', {
        scopeId: member.projectId,
        type: 'task',
        title,
        ownerId: member.userId,
      });
    await page.goto('/#/');
    const report = page.getByRole('region', { name: '当日日报' });
    const first = report.getByLabel('做了什么', { exact: true }).first();
    await expect(first).toBeEnabled();
    await expect(
      page
        .getByRole('region', { name: '我的待办' })
        .getByRole('link', { name: '核对样机验收清单' }),
    ).toHaveAttribute('href', `#/risks/${risk}`);
    await page.waitForLoadState('networkidle');
    await widths(page, 'today');
    await page.getByRole('button', { name: '写日报' }).click();
    await expect(first).toBeFocused();
    const text = '完成虚构接口联调，核对交付清单';
    await first.fill(text);
    const refresh = page.waitForResponse('**/trpc/center.my?*');
    await report.getByRole('button', { name: '保存本行' }).click();
    expect((await refresh).ok()).toBe(true);
    await expect(report.getByText('已保存', { exact: true })).toBeVisible();
    await expect(report.getByText('今日未填')).toHaveCount(0);
    await report.locator('.extra-row summary').click();
    const second = report
      .locator('.extra-row')
      .getByLabel('下一步', { exact: true });
    await expect(second).toBeVisible();
    await second.fill('尚未提交的虚构计划');
    await expect(second).toHaveValue('尚未提交的虚构计划');
    await report.locator('.extra-row summary').click();
    await page.getByRole('button', { name: '刷新工作中心' }).click();
    await page.getByRole('button', { name: /个人菜单/ }).click();
    await page.getByRole('button', { name: '浅色' }).click();
    await page.keyboard.press('Escape');
    await report.locator('.extra-row summary').click();
    await expect(second).toHaveValue('尚未提交的虚构计划');
    await expect(first).toHaveValue(text);
    await report.getByRole('link', { name: '记录列表' }).click();
    await expect(page.getByText(text, { exact: true })).toBeVisible();
    await page
      .getByRole('navigation', { name: '今天分区' })
      .getByText('工作记录')
      .click();
    await expect(
      page.getByLabel('做了什么', { exact: true }).first(),
    ).toHaveValue(text);
  },
);
qa(
  '我的任务跨两个项目真实分页、过滤和打开详情，不批量拉取项目',
  async ({ page, member, request, fixture }) => {
    await fixture({ action: 'pause' });
    const second = await create(request, 'scope.create', {
      kind: 'project',
      name: '虚构二期项目',
      rootOwnerId: member.userId,
    });
    const ids = [];
    for (let i = 0; i < 21; i++)
      ids.push(
        await create(request, 'workItem.create', {
          scopeId: i % 2 ? member.projectId : second,
          type: 'task',
          title: `虚构验证任务 ${i + 1}`,
          ownerId: member.userId,
          plannedDue: '2026-12-20',
        }),
      );
    const scopeReads: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('trpc/scope.get')) scopeReads.push(r.url());
    });
    await page.goto('/#/work');
    const rows = page.locator('.task-list li');
    await expect(rows).toHaveCount(20);
    await widths(page, 'tasks');
    const paths = async () =>
      rows
        .locator('div a')
        .evaluateAll((links) => links.map((a) => a.getAttribute('href')));
    const first = await paths();
    await page.getByRole('button', { name: '下一页' }).click();
    await expect(rows).toHaveCount(1);
    expect([...first, ...(await paths())].sort()).toEqual(
      ids.map((id) => `#/workitems/${id}`).sort(),
    );
    await page.getByLabel('任务状态').selectOption('done');
    await expect(page.getByText('没有符合条件的任务')).toBeVisible();
    await page.getByLabel('任务状态').selectOption('todo');
    await expect(rows).toHaveCount(20);
    await page.getByLabel('仅待重新确认').check();
    await expect(rows).toHaveCount(0);
    await page.getByLabel('仅待重新确认').uncheck();
    await expect(rows).toHaveCount(20);
    expect(scopeReads).toEqual([]);
    await rows.first().locator('div a').click();
    await expect(page).toHaveURL(/#\/workitems\//);
    await expect(page.getByRole('heading', { level: 1 })).toContainText(
      '虚构验证任务',
    );
    await page.goBack();
    await rows
      .first()
      .getByRole('link', { name: /查看所属项目或版本/ })
      .click();
    await expect(page).toHaveURL(/#\/scopes\//);
    await page.getByRole('button', { name: '更多工作' }).click();
    await page.getByRole('link', { name: '风险与问题', exact: true }).click();
    await expect(page).toHaveURL(/#\/risks$/);
  },
);
