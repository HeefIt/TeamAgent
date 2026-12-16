import { randomUUID } from 'node:crypto';
import { expect } from '@playwright/test';
import { qa, signIn } from './qa-test.js';
import { recordSessions } from './seed.js';

qa(
  '原型核对 · 真实项目筛选、详情切换、手机抽屉、关联键盘与问答依据',
  async ({ page, member, request, fixture }) => {
    qa.setTimeout(150000);
    const { projectId, userId } = member;
    await fixture({ action: 'skills', count: 5 });
    await fixture({ action: 'sources', userId, projectId });
    async function create(title: string, type = 'task') {
      const result = await request.post('/api/trpc/workItem.create', {
        headers: {
          cookie: `teamhub_session=${recordSessions.admin}`,
          'x-teamhub-csrf': '1',
          'Idempotency-Key': randomUUID(),
        },
        data: {
          scopeId: projectId,
          ownerId: userId,
          title,
          type,
          acceptanceOwnerId: type === 'milestone' ? userId : undefined,
        },
      });
      expect(result.ok(), await result.text()).toBeTruthy();
    }
    await create('联调与交付验收', 'milestone');
    await create('复核发布清单');
    await create('核对接口变更');
    async function capture(
      name: string,
      width: number,
      height: number,
      theme: 'light' | 'dark' = 'light',
    ) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme: theme });
      await page.waitForLoadState('networkidle');
      expect
        .soft(
          await page.evaluate(() => document.documentElement.scrollWidth),
          name,
        )
        .toBeLessThanOrEqual(width);
      if (process.env.TEAMHUB_STITCH_SHOTS)
        await page.screenshot({ path: `review/${name}-${width}-${theme}.png` });
    }
    async function compare(name: string) {
      await capture(name, 1440, 1024);
      await capture(name, 390, 884);
      await capture(name, 840, 920, 'dark');
      await capture(name, 1440, 1024, 'dark');
      await capture(name, 390, 884, 'dark');
    }
    await page.goto('/#/');
    await expect(page.getByRole('heading', { name: '工作中心' })).toBeVisible();
    await page.getByLabel('核对接口变更的位置').selectOption('important');
    await expect(
      page.getByRole('region', { name: '重要不紧急', exact: true }),
    ).toContainText('核对接口变更');
    await page
      .getByLabel('复核发布清单的位置')
      .selectOption('important_urgent');
    await expect(
      page.getByRole('region', { name: '重要且紧急', exact: true }),
    ).toContainText('复核发布清单');
    await compare('01-today');
    await page.getByRole('button', { name: '昨日计划/日程' }).click();
    await expect(
      page.getByRole('dialog', { name: '昨日计划与日程' }),
    ).toBeVisible();
    await capture('07-plans', 390, 884);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '打开主导航' }).click();
    await capture('07-nav', 390, 884);
    await page
      .getByRole('dialog')
      .getByRole('link', { name: '工作', exact: true })
      .click();
    await page.getByLabel('搜索项目或版本').fill('梧桐');
    await page.getByLabel('筛选类型').selectOption('project');
    await expect(
      page.locator(`tbody a[href="#/scopes/${projectId}"]`).first(),
    ).toBeVisible();
    await expect(page.locator('.scope-index tbody')).not.toContainText(
      '正在读取成员',
    );
    await page.getByLabel('搜索项目或版本').blur();
    await compare('03-scopes');
    await page.locator(`tbody a[href="#/scopes/${projectId}"]`).first().click();
    for (const title of ['核对接口变更', '复核发布清单']) {
      await page.getByRole('button', { name: title, exact: true }).click();
      await expect(page.locator('.item-preview h3').first()).toContainText(
        title,
      );
    }
    await page.evaluate(() => window.scrollTo(0, 0));
    await compare('04-scope-detail');
    await page.goto('/#/records');
    await page.getByRole('button', { name: '新增', exact: true }).click();
    await compare('02-records');
    const row = page
      .getByRole('group', { name: '工作记录行', exact: true })
      .last();
    const trigger = row.getByRole('button', {
      name: '关联项目、版本或工作项',
      exact: true,
    });
    await page.setViewportSize({ width: 420, height: 494 });
    await trigger.click();
    const box = page.getByRole('combobox', {
      name: '搜索关联项目、版本或工作项',
    });
    await expect(box).toBeFocused();
    await box.fill('完全无匹配条目');
    await expect(page.getByText('没有匹配项', { exact: false })).toBeVisible();
    await box.fill('');
    await expect(
      page.getByRole('listbox').getByRole('option', { name: /复核发布清单/ }),
    ).toBeVisible();
    await box.press('ArrowDown');
    await capture('09-picker', 420, 494);
    await capture('09-picker', 420, 494, 'dark');
    await box.press('Escape');
    await expect(trigger).toBeFocused();
    await trigger.click();
    await box.fill('复核发布清单');
    await expect(
      page.getByRole('listbox').getByRole('option', { name: /复核发布清单/ }),
    ).toBeVisible();
    await box.press('Enter');
    await expect(trigger).toHaveText('复核发布清单');
    await page.setViewportSize({ width: 1440, height: 1024 });
    await page.goto('/#/ask');
    await page
      .getByRole('button', { name: '项目周会提纲', exact: true })
      .click();
    await page.getByLabel('输入问题').fill('整理虚构梧桐项目本周的周会提纲');
    await page.getByRole('button', { name: '提问', exact: true }).click();
    await expect(page.getByText('正在查：', { exact: false })).toBeVisible();
    await fixture({ action: 'run', mode: 'records' });
    await expect(page.locator('.qa-sources')).toBeVisible();
    await compare('05-ask');
    await page.getByRole('button', { name: '查看依据' }).first().click();
    await expect(
      page.getByRole('dialog').getByRole('link', { name: '查看记录反馈' }),
    ).toBeVisible();
    await capture('08-sources', 390, 884);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '历史' }).click();
    await expect(
      page.locator('.qa-history a[aria-current="page"]'),
    ).toBeVisible();
    await capture('08-history', 390, 884);
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: '技能', exact: true }).click();
    await expect(
      page.getByRole('dialog').getByText('项目周会提纲', { exact: true }),
    ).toBeVisible();
    await capture('08-skills', 390, 884);
    await signIn(page, recordSessions.admin);
    await page.goto('/?admin#/manage');
    await expect(page.getByRole('heading', { name: '管理总览' })).toBeVisible();
    await expect(
      page.getByRole('region', { name: '成员任务', exact: true }),
    ).toBeVisible();
    await compare('06-manage');
  },
);
