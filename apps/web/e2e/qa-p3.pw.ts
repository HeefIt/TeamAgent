import { writeFile } from 'node:fs/promises';
import { expect, test } from '@playwright/test';
import {
  type QaSeed,
  qaAnswerText,
  qaExcludedName,
  qaItemTitle,
} from './qa-fixture.js';

const modelOrigin = process.env.P3_BROWSER_MODEL_ORIGIN;

test.afterEach(async ({ request }, info) => {
  if (info.status === info.expectedStatus) return;
  const response = await request.get(`${modelOrigin}/evidence`);
  if (response.ok()) {
    await info.attach('queue-sse-at-failure', {
      body: JSON.stringify(await response.json(), null, 2),
      contentType: 'application/json',
    });
  }
});

test('project QA through the production worker and PI SSE: progress, citation and permission revocation', async ({
  page,
  request,
  context,
  baseURL,
}, info) => {
  const session = await request.get(`${modelOrigin}/session`);
  expect(session.ok()).toBe(true);
  const member = (await session.json()) as QaSeed;
  await context.addCookies([
    {
      name: 'teamhub_session',
      value: member.token,
      url: baseURL,
      httpOnly: true,
    },
  ]);
  await context.route('**/*', (route) =>
    new URL(route.request().url()).origin === baseURL
      ? route.continue()
      : route.abort(),
  );
  const trpc = new Set<string>();
  page.on('request', (req) => trpc.add(new URL(req.url()).pathname));

  await page.goto(`/#/scopes/${member.projectId}`);
  await page.getByRole('link', { name: '就这个项目提问' }).click();
  await expect(page).toHaveURL(
    new RegExp(`#/ask\\?scope=${member.projectId}$`),
  );
  const question = `虚构验收：${qaItemTitle}现在怎样？`;
  const askRequest = page.waitForRequest('**/api/trpc/qa.ask');
  await page.getByRole('textbox', { name: '输入问题' }).fill(question);
  await page.getByRole('button', { name: '提问', exact: true }).click();
  expect((await askRequest).postDataJSON()).toEqual({
    text: question,
    hintScopeId: member.projectId,
  });
  await expect(page).toHaveURL(/#\/ask\/[a-f0-9-]+$/);
  const conversation = page.url();
  const status = page.getByRole('status');
  await expect(status).toContainText(
    '正在查：查找（1 条） → 工作项（1 条） → 项目和版本（1 条）',
    { timeout: 20_000 },
  );
  expect(trpc.has('/api/trpc/qa.status')).toBe(true);
  await page.screenshot({ path: info.outputPath('01-qa-progress.png') });

  expect((await request.post(`${modelOrigin}/release`)).ok()).toBe(true);
  const body = page.getByText(qaAnswerText, { exact: true });
  await expect(body).toHaveJSProperty('textContent', qaAnswerText);
  await expect(body).toHaveCSS('white-space', 'pre-wrap');
  await expect(body.locator('em, strong')).toHaveCount(0);
  await expect(page.getByRole('note')).toContainText(
    '有 2 个项目关闭了 AI 外发，没有交给 AI',
  );
  await expect(page.getByRole('note')).toContainText(qaExcludedName);
  await expect(page.getByRole('note')).not.toContainText('虚构结论');
  expect(trpc.has('/api/trpc/qa.conversation')).toBe(true);
  await page.screenshot({ path: info.outputPath('02-qa-answer.png') });

  await page.getByRole('link', { name: '[1]', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`#/workitems/${member.itemId}$`));
  await expect(page.getByRole('heading', { name: qaItemTitle })).toBeVisible();
  await page.screenshot({ path: info.outputPath('03-qa-citation.png') });

  expect((await request.post(`${modelOrigin}/revoke`)).ok()).toBe(true);
  const historyRead = page.waitForResponse('**/api/trpc/qa.conversation?*');
  await page.goto(conversation);
  await expect(
    page.getByText('这段引用的资料你现在无权查看，已隐去', { exact: true }),
  ).toBeVisible();
  await expect(body).toHaveCount(0);
  await expect(
    page.getByRole('link', { name: '[1]', exact: true }),
  ).toHaveCount(0);
  const history = await historyRead;
  expect(history.ok()).toBe(true);
  expect(await history.text()).not.toContain('虚构结论');
  await page.screenshot({ path: info.outputPath('04-qa-history-hidden.png') });

  const evidence = await request.get(`${modelOrigin}/evidence`);
  expect(evidence.ok()).toBe(true);
  const data = await evidence.json();
  expect(data).toMatchObject({
    requests: 3,
    completed: 3,
    rejected: false,
    rows: [
      {
        projectHintMatched: true,
        jobKind: 'qa_answer',
        jobStatus: 'done',
        runStatus: 'succeeded',
        reason: null,
        model: 'fictional-p3-qa-model',
        inputTokens: 60,
        outputTokens: 6,
        answerKind: 'answer',
        citationMatched: true,
        steps: [
          { tool: 'search', count: 1 },
          { tool: 'work_item', count: 1 },
          { tool: 'scope', count: 1 },
        ],
      },
    ],
  });
  await writeFile(
    info.outputPath('queue-sse.json'),
    JSON.stringify(data, null, 2),
  );
});
