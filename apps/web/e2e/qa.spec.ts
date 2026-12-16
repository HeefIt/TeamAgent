import { expect, type Page, test } from '@playwright/test';
import {
  qaAnswerText,
  qaExcludedName,
  qaHiddenExcludedName,
  qaItemTitle,
} from './qa-fixture.js';
import { qa, signIn } from './qa-test.js';
import { recordSessions } from './seed.js';

async function submitQuestion(page: Page, text: string) {
  await page.getByRole('textbox', { name: '输入问题' }).fill(text);
  await page.getByRole('button', { name: '提问', exact: true }).click();
}

async function ask(page: Page, text: string) {
  await submitQuestion(page, text);
  await expect(page.getByText('正在查：', { exact: false })).toBeVisible();
  await expect(page).toHaveURL(/#\/ask\/[a-f0-9-]+$/);
}

test('the Q&A page links to the AI and data notice', async ({ page }) => {
  await signIn(page, recordSessions.other);
  await page.goto('/#/ask');
  await page
    .getByRole('region', { name: '对话内容' })
    .getByRole('link', { name: 'AI 与数据说明', exact: true })
    .click();
  await expect(page).toHaveURL(/#\/about-data$/);
  await expect(
    page.getByRole('heading', { level: 1, name: 'AI 与数据说明' }),
  ).toBeVisible();
});

qa(
  'a member asks, sees progress, then a cited answer with a separate notice',
  async ({ page, member, fixture }) => {
    await page.goto('/');
    await page
      .getByRole('navigation', { name: '主导航' })
      .getByRole('link', { name: '问答', exact: true })
      .click();
    await ask(page, '虚构梧桐制样现在怎么样？');
    let fullReads = 0,
      statusReads = 0;
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (path === '/api/trpc/qa.conversation') fullReads++;
      if (path === '/api/trpc/qa.status') statusReads++;
    });
    await fixture({ action: 'run', mode: 'progress' });
    try {
      await expect(page.getByRole('status')).toContainText(
        '正在查：项目和版本（1 条）',
      );
      await page.getByText('查询步骤', { exact: true }).click();
      await expect(page.locator('.qa-steps')).toContainText(
        '查找（1 条） → 工作项（1 条） → 项目和版本（1 条）',
      );
      expect(statusReads).toBeGreaterThan(0);
      expect(fullReads).toBe(0);
      await fixture({
        action: 'remove',
        userId: member.userId,
        scopeId: member.hiddenExcludedId,
      });
    } finally {
      await fixture({ action: 'finish' });
    }
    const body = page.getByText(qaAnswerText, { exact: true });
    await expect(body).toHaveJSProperty('textContent', qaAnswerText);
    expect(fullReads).toBe(1);
    await expect(body).toHaveCSS('white-space', 'pre-wrap');
    await expect(body.locator('em, strong')).toHaveCount(0);
    const notices = page.getByRole('note');
    await expect(notices).toContainText(
      '有 2 个项目关闭了 AI 外发，没有交给 AI',
    );
    await expect(notices).toContainText(qaExcludedName);
    await expect(notices).not.toContainText(qaHiddenExcludedName);
    await expect(notices).not.toContainText('虚构结论');
    await page.getByRole('link', { name: '[1]', exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`#/workitems/${member.itemId}$`));
    await expect(
      page.getByRole('heading', { name: qaItemTitle }),
    ).toBeVisible();
    await page
      .getByRole('navigation', { name: '主导航' })
      .getByRole('link', { name: '问答', exact: true })
      .click();
    await page.getByRole('button', { name: '历史' }).click();
    await page
      .getByRole('link', { name: '虚构梧桐制样现在怎么样？', exact: true })
      .click();
    await expect(page.getByText(qaAnswerText, { exact: true })).toBeVisible();
  },
);

qa(
  'asking from a project page carries the scope hint',
  async ({ page, member, fixture }) => {
    await page.goto(`/#/scopes/${member.projectId}`);
    await page.getByRole('link', { name: '就这个项目提问' }).click();
    await expect(page).toHaveURL(
      new RegExp(`#/ask\\?scope=${member.projectId}$`),
    );
    const text = '这个虚构项目的情况怎样？';
    const firstAsk = page.waitForRequest('**/api/trpc/qa.ask');
    await ask(page, text);
    const firstInput = (await firstAsk).postDataJSON();
    expect(firstInput).toEqual({ text, hintScopeId: member.projectId });
    expect(await fixture({ action: 'hint', userId: member.userId })).toEqual({
      hintScopeId: member.projectId,
    });
    expect(await fixture({ action: 'run', mode: 'failed' })).toEqual({
      processed: 1,
    });
    await expect(page.getByRole('note')).toContainText(
      '这次没有答出来，可以重试',
    );
    const conversationId = new URL(page.url()).hash.split('/').at(-1);
    const retry = page.waitForRequest('**/api/trpc/qa.ask');
    await page.getByRole('button', { name: '重试', exact: true }).click();
    const retryRequest = await retry;
    const response = await retryRequest.response();
    expect(response?.ok()).toBe(true);
    expect(await fixture({ action: 'run' })).toEqual({ processed: 1 });
    expect(retryRequest.postDataJSON()).toEqual({
      ...firstInput,
      conversationId,
    });
    await expect(page.getByText(qaAnswerText, { exact: true })).toBeVisible();
  },
);

qa(
  'a status poll rejected for auth hides the conversation already on screen',
  async ({ page, fixture, member }) => {
    const question = '虚构历史问题';
    const thread = page.getByRole('region', { name: '对话内容' });
    const desktopTitle = page.getByRole('link', {
      name: question,
      exact: true,
    });
    const mobileList = page.getByRole('dialog', { name: '历史' });
    const mobileTitle = mobileList.getByRole('link', {
      name: question,
      exact: true,
    });
    await page.goto('/#/ask');
    await ask(page, question);
    await fixture({ action: 'run' });
    await expect(thread.getByText(qaAnswerText, { exact: true })).toBeVisible();
    await ask(page, '虚构追问');
    await expect(thread.getByText(question, { exact: true })).toBeVisible();
    await expect(thread.getByText(qaAnswerText, { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '历史' }).click();
    await expect(desktopTitle).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(mobileList).toBeVisible();
    await expect(mobileTitle).toHaveCount(1);
    await page.setViewportSize({ width: 1280, height: 720 });

    let rechecked = false;
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(/\/api\/trpc\/qa\.conversation\?/, async (route) => {
      rechecked = true;
      await wait;
      await route.continue();
    });
    try {
      const denied = page.waitForResponse(
        (response) =>
          new URL(response.url()).pathname === '/api/trpc/qa.status' &&
          response.status() === 401,
      );
      await page.context().clearCookies({ name: 'teamhub_session' });
      await denied;
      await expect(thread.getByText(question, { exact: true })).toHaveCount(0);
      await expect(thread.getByText(qaAnswerText, { exact: true })).toHaveCount(
        0,
      );
      await expect.poll(() => rechecked).toBe(true);
      await expect.soft(desktopTitle).toHaveCount(0);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(mobileList).toBeVisible();
      await expect.soft(mobileTitle).toHaveCount(0);
      await signIn(page, member.token);
      release();
      await expect(thread.getByText(question, { exact: true })).toBeVisible();
      await expect(mobileTitle).toHaveCount(1);
      await page.setViewportSize({ width: 1280, height: 720 });
      await expect(desktopTitle).toBeVisible();
    } finally {
      release();
      await fixture({ action: 'run' });
    }
    await expect(thread.getByText(qaAnswerText, { exact: true })).toHaveCount(
      2,
    );
    await expect(thread.getByRole('alert')).toHaveCount(0);
  },
);

qa(
  'an accepted question recovers from a failed first conversation read without another submission',
  async ({ page, fixture }) => {
    let submissions = 0;
    page.on('request', (request) => {
      if (new URL(request.url()).pathname === '/api/trpc/qa.ask') submissions++;
    });
    await page.route(
      /\/api\/trpc\/qa\.conversation\?/,
      (route) =>
        route.fulfill({
          status: 500,
          json: {
            error: {
              message: '服务器内部错误',
              code: -32603,
              data: {
                code: 'INTERNAL_SERVER_ERROR',
                httpStatus: 500,
                path: 'qa.conversation',
              },
            },
          },
        }),
      { times: 1 },
    );
    await page.goto('/#/ask');
    const text = '虚构首次读取失败后的问题';
    await submitQuestion(page, text);
    await expect(page).toHaveURL(/#\/ask\/[a-f0-9-]+$/);
    await expect(page.getByRole('alert')).toHaveText('服务器内部错误');
    expect(await fixture({ action: 'run' })).toEqual({ processed: 1 });
    await expect(page.getByText(qaAnswerText, { exact: true })).toBeVisible();
    await expect(
      page
        .getByRole('region', { name: '对话内容' })
        .getByText(text, { exact: true }),
    ).toHaveCount(1);
    expect(submissions).toBe(1);
  },
);

qa(
  'a hidden segment shows the fixed text',
  async ({ page, member, fixture }) => {
    await page.goto('/#/ask');
    await ask(page, '虚构工作项的制样情况？');
    expect(await fixture({ action: 'run' })).toEqual({ processed: 1 });
    await expect(page.getByText(qaAnswerText, { exact: true })).toBeVisible();
    await fixture({
      action: 'remove',
      userId: member.userId,
      scopeId: member.projectId,
    });
    await page.reload();
    await expect(
      page.getByText('这段引用的资料你现在无权查看，已隐去', { exact: true }),
    ).toBeVisible();
    await expect(page.getByText(qaAnswerText, { exact: true })).toHaveCount(0);
    await expect(page.getByText(qaItemTitle, { exact: false })).toHaveCount(0);
  },
);

qa(
  'sharing with admins and the admin feedback page',
  async ({ page, browser, baseURL, fixture }) => {
    const question = '虚构问答反馈验证';
    await page.goto('/#/ask');
    await ask(page, question);
    expect(await fixture({ action: 'run' })).toEqual({ processed: 1 });
    const dialog = page.getByRole('dialog');
    await page.getByText('反馈', { exact: true }).click();
    const share = page.getByRole('button', { name: '答得不对，交给管理员看' });
    await share.click();
    await expect(dialog).toBeVisible();
    if (process.env.TEAMHUB_CAPTURE === 'F3') {
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await expect(dialog).toHaveCSS('color-scheme', theme);
        await page.screenshot({
          path: `../../../devnote/style-b/F3/feedback-${theme}.png`,
        });
      }
    }
    await dialog
      .getByRole('textbox', { name: '说明（可选）' })
      .fill('虚构说明');
    await dialog
      .getByRole('button', { name: '交给管理员看', exact: true })
      .click();
    const withdraw = page.getByRole('button', { name: '撤回', exact: true });
    await withdraw.click();
    await share.click();
    await expect(dialog).toBeVisible();
    await dialog
      .getByRole('textbox', { name: '说明（可选）' })
      .fill('虚构补充说明');
    await dialog
      .getByRole('button', { name: '交给管理员看', exact: true })
      .click();
    await expect(withdraw).toBeVisible();
    await page.goto('/#/admin/qa-feedback');
    await expect(page.getByRole('alert')).toHaveText('无权访问或内容不存在');

    const admin = await browser.newPage({ baseURL });
    try {
      await signIn(admin, recordSessions.admin);
      await admin.goto('/#/admin');
      await admin.getByRole('link', { name: '问答反馈' }).click();
      await expect(
        admin.getByRole('heading', { name: '问答反馈' }),
      ).toBeVisible();
      await admin.getByRole('button', { name: /虚构问答成员.*未看过/ }).click();
      await expect(admin.getByText(question, { exact: true })).toBeVisible();
      await expect(
        admin.getByText(qaAnswerText, { exact: true }),
      ).toBeVisible();
      await expect(
        admin.getByText('虚构补充说明', { exact: true }),
      ).toBeVisible();
      await admin.getByRole('button', { name: '已看过', exact: true }).click();
      await expect(
        admin.getByRole('button', { name: /虚构问答成员.*已看过/ }),
      ).toBeVisible();
    } finally {
      await admin.close();
    }
  },
);

qa('paused and quota-exhausted states', async ({ page, fixture }) => {
  await page.goto('/#/ask');
  await ask(page, '虚构额度用完前的问题');
  expect(await fixture({ action: 'run', mode: 'quota' })).toEqual({
    processed: 1,
  });
  await expect(page.getByRole('note')).toContainText(
    '今天的问答额度已用完，明天恢复',
  );
  await expect(
    page.getByRole('button', { name: '答得不对，交给管理员看' }),
  ).toHaveCount(0);

  await fixture({ action: 'pause' });
  const input = page.getByRole('textbox', { name: '输入问题' });
  const submit = page.getByRole('button', { name: '提问', exact: true });
  await input.fill('虚构暂停期间的问题');
  await submit.click();
  await expect(page.getByText('问答已暂停', { exact: true })).toBeVisible();
  await expect(
    page
      .getByRole('region', { name: '对话内容' })
      .getByText('虚构额度用完前的问题', { exact: true }),
  ).toBeVisible();
  await fixture({ action: 'enable' });
  await expect(input).toHaveValue('虚构暂停期间的问题');
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByText('正在查：', { exact: false })).toBeVisible();
  expect(await fixture({ action: 'run' })).toEqual({ processed: 1 });
  await expect(page.getByText(qaAnswerText, { exact: true })).toBeVisible();
  await expect(page.getByText('问答已暂停', { exact: true })).toHaveCount(0);
});

qa(
  'starting a new conversation clears the pause message',
  async ({ page, fixture }) => {
    await fixture({ action: 'pause' });
    await page.goto('/#/ask');
    await submitQuestion(page, '虚构问答暂停验证');
    const paused = page.getByText('问答已暂停', { exact: true });
    await expect(paused).toBeVisible();
    await page.getByRole('link', { name: '新对话' }).click();
    await expect(paused).toHaveCount(0);
  },
);

qa(
  'an administrator can refresh the settings to resume asking on the same page',
  async ({ page, fixture }) => {
    await fixture({ action: 'pause' });
    await signIn(page, recordSessions.admin);
    await page.goto('/#/ask');
    const input = page.getByRole('textbox', { name: '输入问题' });
    await expect(page.getByText('问答已暂停', { exact: true })).toBeVisible();
    await expect(input).toBeDisabled();
    await fixture({ action: 'enable' });
    const refresh = page.getByRole('button', { name: '刷新问答状态' });
    await expect(refresh).toBeVisible();
    await refresh.click();
    await expect(input).toBeEnabled();
    await expect(page.getByText('问答已暂停', { exact: true })).toHaveCount(0);
  },
);

qa(
  'the ask page works on a phone-sized viewport',
  async ({ page, fixture }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto('/#/ask');
    const history = page.getByRole('button', { name: '历史' });
    await history.click();
    await expect(page.getByRole('dialog', { name: '历史' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(history).toBeFocused();
    await ask(page, '虚构手机上的问题');
    expect(await fixture({ action: 'run', mode: 'failed' })).toEqual({
      processed: 1,
    });
    await expect(page.getByRole('note')).toContainText(
      '这次没有答出来，可以重试',
    );
    await expect(
      page.getByRole('button', { name: '答得不对，交给管理员看' }),
    ).toHaveCount(0);
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await expect(page.getByRole('status')).toContainText('正在查：');
    expect(await fixture({ action: 'run' })).toEqual({ processed: 1 });
    await expect(page.getByText(qaAnswerText, { exact: true })).toBeVisible();
    await expect(
      page
        .getByRole('region', { name: '对话内容' })
        .getByText('虚构手机上的问题', { exact: true }),
    ).toHaveCount(2);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
  },
);
