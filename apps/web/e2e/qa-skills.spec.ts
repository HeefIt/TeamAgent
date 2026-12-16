import { expect, type Page } from '@playwright/test';
import { qa } from './qa-test.js';

const input = (page: Page) => page.getByRole('textbox', { name: '输入问题' });
const submit = (page: Page) =>
  page.getByRole('button', { name: '提问', exact: true });
const picker = (page: Page) => page.locator('.qa-skills button');
const skill = (page: Page, name: string) =>
  page.getByRole('button', { name, exact: true });
async function send(page: Page, text: string) {
  await input(page).fill(text);
  const response = page.waitForResponse('**/trpc/qa.ask');
  await submit(page).click();
  const result = await response;
  expect(result.ok()).toBe(true);
  await expect(page.getByText('正在查：', { exact: false })).toBeVisible();
  return result.request();
}
qa(
  '同会话按钮、命令、普通追问及另三项，逐题核对请求、快照与可见引用',
  async ({ page, member, fixture }) => {
    const sources = (await fixture({
      action: 'sources',
      userId: member.userId,
      projectId: member.projectId,
    })) as Record<string, string>;
    await fixture({ action: 'skills', count: 5 });
    await page.goto(`/#/ask?scope=${member.projectId}`);
    await expect(picker(page)).toHaveText([
      '项目周会提纲',
      '项目进展回顾',
      '风险线索汇总',
      '能力反查',
      '资产查找',
    ]);
    let asks = 0;
    page.on('request', (r) => {
      if (r.url().endsWith('/qa.ask')) asks++;
    });
    let conversationId: string | undefined;
    const cases = [
      [
        '项目周会提纲',
        'weekly-meeting',
        '整理虚构梧桐项目周会',
        'records',
        'record',
      ],
      [
        '',
        'project-progress',
        '/skill project-progress 回顾项目进展',
        'records',
        'record',
      ],
      ['', '', '梧桐制样情况？', undefined, 'work_item'],
      ['风险线索汇总', 'risk-clues', '有哪些风险线索？', 'records', 'record'],
      [
        '能力反查',
        'capability-lookup',
        '谁会虚构梧桐调试？',
        'capability',
        'capability',
      ],
      ['资产查找', 'asset-lookup', '查找虚构梧桐检查单', 'asset', 'asset'],
    ] as const;
    for (const [i, [label, id, text, mode, sourceType]] of cases.entries()) {
      if (label) await skill(page, label).click();
      expect(asks).toBe(i);
      const request = await send(page, text);
      expect(request.postDataJSON()).toEqual({
        text,
        ...(conversationId
          ? { conversationId }
          : { hintScopeId: member.projectId }),
        ...(label ? { skillId: id } : {}),
      });
      conversationId = page.url().split('/').at(-1);
      await expect(input(page)).toBeDisabled();
      await expect(picker(page).first()).toBeDisabled();
      await expect(page.getByText('普通问答', { exact: true })).toBeVisible();
      expect(await fixture({ action: 'run', mode })).toEqual({ processed: 1 });
      await expect(input(page)).toBeEnabled({ timeout: 8000 });
      const turn = page.locator('.qa-turn').last();
      await expect(turn.locator('.qa-sources')).toBeVisible();
      const full = await page.request.get('/api/trpc/qa.conversation', {
        params: { input: JSON.stringify({ id: conversationId }) },
      });
      const questions = (await full.json()).result.data.questions;
      expect(questions).toHaveLength(i + 1);
      expect(questions[i]).toMatchObject({
        text,
        skill: id ? { id, version: `${id}-v1` } : null,
        answer: {
          kind: 'answer',
          segments: [
            {
              citations: [
                {
                  type: sourceType,
                  id:
                    sourceType === 'work_item'
                      ? member.itemId
                      : sources[sourceType],
                },
              ],
            },
          ],
        },
      });
      if (id) {
        await turn.locator('.qa-stamp summary').click();
        await expect(turn.locator('.qa-stamp')).toContainText(`${id}-v1`);
      } else await expect(turn.locator('.qa-stamp')).toHaveCount(0);
    }
    expect(asks).toBe(6);
    await fixture({ action: 'skills', count: 0 });
    await page.reload();
    await expect(page.locator('.qa-stamp summary')).toHaveText(
      cases.map((c) => c[1]).filter(Boolean),
    );
    await expect(page.locator('.qa-skills')).toHaveCount(0);
    await expect(
      page
        .locator('.qa-turn')
        .last()
        .getByRole('link', { name: '[1]', exact: true }),
    ).toHaveAttribute('href', `#/assets/${sources.asset}`);
  },
);

qa(
  '目录失败只局部重试，单项与空目录均可普通问答',
  async ({ page, fixture }) => {
    await fixture({ action: 'skills', count: 1 });
    await page.route('**/trpc/qa.skills*', (r) => r.abort(), { times: 1 });
    await page.goto('/#/ask');
    await expect(skill(page, '重试读取技能')).toBeVisible();
    const req = await send(page, '虚构普通问答');
    expect(req.postDataJSON()).toEqual({ text: '虚构普通问答' });
    await fixture({ action: 'run', mode: 'unknown' });
    await expect(page.getByText('现有资料不足，无法判断')).toBeVisible();
    await skill(page, '重试读取技能').click();
    await expect(picker(page)).toHaveCount(1);
    await fixture({ action: 'skills', count: 0 });
    await page.reload();
    await expect(input(page)).toBeEnabled();
    await expect(page.locator('.qa-skills')).toHaveCount(0);
    const plain = await send(page, '/weekly-meeting 虚构旧文本');
    expect(plain.postDataJSON()).not.toHaveProperty('skillId');
    await fixture({ action: 'run' });
    await expect(input(page)).toBeEnabled();
    await expect(page.locator('.qa-stamp')).toHaveCount(0);
  },
);

qa(
  '命令冲突不清空；未获回执重试复用请求体和幂等键，失败答案新键重提，停用不降级',
  async ({ page, member, fixture }) => {
    await fixture({ action: 'skills', count: 5 });
    await page.goto(`/#/ask?scope=${member.projectId}`);
    const command = '/skill project-progress 虚构复盘';
    await input(page).fill(command);
    await skill(page, '项目周会提纲').click();
    await submit(page).click();
    await expect(page.getByRole('alert')).toContainText('命令与所选技能不同');
    await expect(input(page)).toHaveValue(command);
    await skill(page, '项目周会提纲 ×').click();
    await skill(page, '项目进展回顾').click();
    await page.route(
      '**/trpc/qa.ask',
      async (r) => {
        await r.fetch();
        await r.abort();
      },
      { times: 1 },
    );
    const attempts: { key: string | undefined; body: unknown }[] = [];
    page.on('request', (r) => {
      if (r.url().endsWith('/qa.ask'))
        attempts.push({
          key: r.headers()['idempotency-key'],
          body: r.postDataJSON(),
        });
    });
    await submit(page).click();
    await expect(page.getByRole('alert')).toContainText('请求失败');
    await expect(input(page)).toHaveValue(command);
    await input(page).fill('不同的虚构草稿');
    await page.getByRole('alert').getByRole('button', { name: '重试' }).click();
    await expect(page.getByText('正在查：', { exact: false })).toBeVisible();
    await expect(input(page)).toHaveValue('不同的虚构草稿');
    expect(attempts).toHaveLength(2);
    expect(attempts[0]?.key).toBeTruthy();
    expect(attempts[1]).toEqual(attempts[0]);
    expect(attempts[0]?.body).toEqual({
      text: command,
      skillId: 'project-progress',
      hintScopeId: member.projectId,
    });
    await fixture({ action: 'run', mode: 'failed' });
    await expect(page.getByRole('note')).toContainText('这次没有答出来');
    await fixture({ action: 'skills', count: 0 });
    await skill(page, '重试').click();
    await expect(page.getByRole('alert')).toContainText('该技能不可用');
    expect(attempts[2]?.body).toEqual({
      text: command,
      skillId: 'project-progress',
      hintScopeId: member.projectId,
      conversationId: page.url().split('/').at(-1),
    });
    expect(attempts[2]?.key).not.toBe(attempts[0]?.key);
    await expect(page.locator('.qa-turn')).toHaveCount(1);
  },
);

qa(
  '键盘补全保留正文和中文组合输入，长度计入前缀，切题不继承草稿',
  async ({ page, fixture }) => {
    await fixture({ action: 'skills', count: 5 });
    await page.goto('/#/ask');
    const field = input(page);
    await expect(picker(page)).toHaveCount(5);
    await field.fill('/');
    await field.press('Escape');
    await expect(page.getByRole('listbox')).toHaveCount(0);
    await field.fill('/skill 整理梧桐进展');
    await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    await expect(field).toHaveValue('/skill 整理梧桐进展');
    await field.press('ArrowDown');
    await field.press('Enter');
    await expect(field).toHaveValue('/skill project-progress 整理梧桐进展');
    await field.press('End');
    await field.press('Enter');
    await expect(field).toHaveValue('/skill project-progress 整理梧桐进展\n');
    await field.fill('😀'.repeat(2000));
    await expect(submit(page)).toBeEnabled();
    await field.fill(`/skill project-progress ${'😀'.repeat(2000)}`);
    await expect(submit(page)).toBeDisabled();
    await expect(page.getByRole('alert')).toContainText('2000');
    await field.fill('虚构未提交');
    await skill(page, '资产查找').click();
    await skill(page, '历史').click();
    await page.keyboard.press('Escape');
    await expect(skill(page, '资产查找 ×')).toBeVisible();
    await expect(field).toHaveValue('虚构未提交');
    await page.getByRole('link', { name: '新对话' }).click();
    await expect(field).toHaveValue('');
    await expect(page.getByText('普通问答')).toBeVisible();
  },
);
qa(
  '跨会话冲突不重复入队，切换历史后仍锁住正在执行的题',
  async ({ page, fixture }) => {
    await fixture({ action: 'skills', count: 1 });
    await page.goto('/#/ask');
    await skill(page, '项目周会提纲').click();
    await send(page, '虚构问题甲');
    await page.getByRole('link', { name: '新对话' }).click();
    await input(page).fill('虚构问题乙');
    await submit(page).click();
    await expect(page.getByRole('alert')).toContainText('已有问题正在处理');
    await expect(input(page)).toHaveValue('虚构问题乙');
    await skill(page, '历史').click();
    await page.getByRole('link', { name: '虚构问题甲' }).click();
    await expect(page.getByText('正在查：', { exact: false })).toBeVisible();
    await expect(picker(page).first()).toBeDisabled();
    await expect(input(page)).toHaveValue('');
    expect(await fixture({ action: 'run', mode: 'unknown' })).toEqual({
      processed: 1,
    });
    await expect(input(page)).toBeEnabled();
    expect(await fixture({ action: 'run' })).toEqual({ processed: 0 });
  },
);
qa(
  '双主题窄屏抽屉、长内容与技能草稿；宽屏固定技能栏',
  async ({ page, fixture, member }) => {
    await fixture({ action: 'skills', count: 5 });
    await fixture({
      action: 'sources',
      userId: member.userId,
      projectId: member.projectId,
    });
    await page.goto('/#/ask');
    await skill(page, '项目周会提纲').click();
    await send(page, '整理虚构梧桐项目 12 月 6 日至 12 日的周会提纲');
    await fixture({ action: 'run', mode: 'records' });
    await expect(page.locator('.qa-sources')).toBeVisible();
    const draft = '再看一下本周的风险线索';
    await input(page).fill(draft);
    await skill(page, '风险线索汇总').click();
    for (const width of [1440, 768, 720, 390, 320]) {
      await page.setViewportSize({ width, height: width > 760 ? 900 : 844 });
      for (const theme of ['light', 'dark']) {
        const personal = page.getByRole('button', { name: /个人菜单/ });
        await personal.click();
        await skill(page, theme === 'light' ? '浅色' : '深色').click();
        await page.keyboard.press('Escape');
        await expect(input(page)).toHaveValue(draft);
        await expect(skill(page, '风险线索汇总 ×')).toBeVisible();
        await expect(page.locator('html')).toHaveCSS('color-scheme', theme);
        await expect(submit(page)).toBeInViewport();
        expect(
          await page.evaluate(() => document.documentElement.scrollWidth),
        ).toBeLessThanOrEqual(width);
        if (process.env.TEAMHUB_CAPTURE === 'F3')
          await page.screenshot({
            path: `../../../devnote/style-b/F3/skills-${width}-${theme}.png`,
          });
        if (width < 1024) {
          const trigger = skill(page, '技能');
          await trigger.click();
          await expect(
            page
              .getByRole('dialog', { name: '技能' })
              .getByRole('button', { name: '风险线索汇总' }),
          ).toHaveAttribute('aria-pressed', 'true');
          await page.keyboard.press('Escape');
          await expect(trigger).toBeFocused();
        } else await expect(page.locator('.qa-skills')).toBeVisible();
      }
    }
    await skill(page, '技能').click();
    await skill(page, '项目进展回顾').click();
    await expect(input(page)).toHaveValue(draft);
    await expect(skill(page, '项目进展回顾 ×')).toBeVisible();
    await input(page).fill(
      `${'虚构'.repeat(500)}https://example.invalid/${'x'.repeat(400)}`,
    );
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBe(320);
  },
);

qa(
  '动态目录改名、后台请求失败与停用不丢当前选择',
  async ({ page, fixture }) => {
    await fixture({ action: 'skills', count: 1 });
    let reads = 0;
    await page.route('**/trpc/qa.skills*', async (r) => {
      if (++reads === 2) return r.abort();
      const response = await r.fetch();
      const json = await response.json();
      if (json.result.data.items.length)
        json.result.data.items[0].label = '虚构自定义目录名';
      await r.fulfill({ response, json });
    });
    await page.goto('/#/ask');
    await skill(page, '虚构自定义目录名').click();
    await input(page).fill('虚构动态目录问题');
    await page.evaluate(() =>
      window.dispatchEvent(new Event('visibilitychange')),
    );
    await expect(skill(page, '重试读取技能')).toBeVisible();
    await fixture({ action: 'skills', count: 0 });
    await skill(page, '重试读取技能').click();
    await expect(picker(page)).toHaveCount(0);
    await expect(skill(page, 'weekly-meeting ×')).toBeVisible();
    const req = page.waitForRequest('**/trpc/qa.ask');
    await submit(page).click();
    expect((await req).postDataJSON()).toEqual({
      text: '虚构动态目录问题',
      skillId: 'weekly-meeting',
    });
    await expect(page.getByRole('alert')).toContainText('该技能不可用');
    await expect(input(page)).toHaveValue('虚构动态目录问题');
  },
);

qa(
  '按需读取历史，加载第 51 条，收起保留草稿，进入另一对话清空选择',
  async ({ page, member, fixture }) => {
    await fixture({ action: 'history', userId: member.userId });
    await fixture({ action: 'skills', count: 5 });
    const reads: string[] = [];
    page.on('request', (r) => {
      if (r.url().includes('trpc/qa.conversations')) reads.push(r.url());
    });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#/ask');
    await input(page).fill('虚构历史测试草稿');
    await skill(page, '技能').click();
    if (process.env.TEAMHUB_CAPTURE === 'F3')
      await page.screenshot({
        path: '../../../devnote/style-b/F3/skill-drawer.png',
      });
    await skill(page, '资产查找').click();
    expect(reads).toHaveLength(0);
    await skill(page, '历史').click();
    const history = page.getByRole('dialog', { name: '历史' });
    await expect(history.getByRole('link')).toHaveCount(50);
    await skill(page, '更多对话').click();
    await expect(history.getByRole('link')).toHaveCount(51);
    expect(reads).toHaveLength(2);
    await history.getByRole('link', { name: '虚构历史第51题' }).click();
    await expect(input(page)).toHaveValue('');
    await expect(page.getByText('普通问答')).toBeVisible();
    await input(page).fill('/skill ');
    await expect(page.getByRole('option')).toHaveCount(5);
    await page.getByRole('option', { name: /风险线索汇总/ }).click();
    await expect(input(page)).toHaveValue('/skill risk-clues ');
  },
);
