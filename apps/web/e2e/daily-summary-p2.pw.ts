import { writeFile } from 'node:fs/promises';
import { expect, type Response, test } from '@playwright/test';
import { aiSummaryFixture } from './ai-summary-fixture.js';

function isProcedure(response: Response, name: string) {
  return new URL(response.url()).pathname === `/api/trpc/${name}`;
}

async function isJobStatus(response: Response, status: string) {
  return (
    isProcedure(response, 'agent.jobStatus') &&
    response.ok() &&
    (await response.json()).result.data.status === status
  );
}

test('P2: regenerate a daily summary through PI, then open its history and evidence', async ({
  page,
  request,
  baseURL,
}, testInfo) => {
  const modelOrigin = process.env.P2_BROWSER_MODEL_ORIGIN;
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: aiSummaryFixture.session,
      url: baseURL,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto(
    `/#/summaries/${aiSummaryFixture.date}?view=scope&id=${aiSummaryFixture.scopeId}`,
  );
  await expect(
    page.getByRole('heading', { name: '每日汇总', exact: true }),
  ).toBeVisible();
  const panel = page.getByRole('region', { name: 'AI 摘要' });
  await expect(panel.getByText(/^第 2 版 · 生成于/)).toBeVisible();
  const regenerate = panel.getByRole('button', {
    name: '重新生成',
    exact: true,
  });
  const mutation = page.waitForResponse((response) =>
    isProcedure(response, 'aiSummary.regenerate'),
  );
  const running = page.waitForResponse((response) =>
    isJobStatus(response, 'running'),
  );
  await regenerate.click();
  const queued = await mutation;
  expect(queued.request().method()).toBe('POST');
  expect(queued.ok()).toBe(true);
  const { jobId } = (await queued.json()).result.data;
  expect((await (await running).json()).result.data.id).toBe(jobId);
  await expect(
    panel.getByRole('status').filter({ hasText: /^已排队，正在生成$/ }),
  ).toBeVisible();
  await expect(regenerate).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath('01-running.png') });

  const done = page.waitForResponse((response) =>
    isJobStatus(response, 'done'),
  );
  const release = await request.post(`${modelOrigin}/release`, {
    timeout: 10_000,
  });
  await expect(release).toBeOK();
  expect(await release.json()).toEqual({ requests: 1, streamed: true });
  expect((await (await done).json()).result.data.id).toBe(jobId);
  const highlight = panel.getByRole('region', { name: '要点' });
  await expect(
    highlight.getByText('虚构 PI 验收新摘要', { exact: true }),
  ).toBeVisible();
  await expect(panel.getByText(/^第 3 版 · 生成于/)).toBeVisible();
  await expect(regenerate).toBeEnabled();
  const evidence = await request.get(`${modelOrigin}/evidence`);
  await expect(evidence).toBeOK();
  const audit = await evidence.json();
  expect(audit).toEqual([
    {
      jobId,
      kind: 'ai_daily_summary',
      status: 'done',
      runStatus: 'succeeded',
      reason: null,
      model: 'fictional-p2-daily-model',
      inputTokens: 123,
      outputTokens: 45,
      version: 3,
    },
  ]);
  await writeFile(
    testInfo.outputPath('queue-run.json'),
    `${JSON.stringify(audit, null, 2)}\n`,
  );

  await page.reload();
  await expect(
    highlight.getByText('虚构 PI 验收新摘要', { exact: true }),
  ).toBeVisible();
  const version = panel.getByLabel('AI 摘要版本');
  await version.selectOption('1');
  await expect(
    panel.getByText('虚构 AI 第 1 版摘要 <img onerror=alert(1)>', {
      exact: true,
    }),
  ).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath('02-history.png') });
  await version.selectOption('3');
  await highlight.getByText('虚构 PI 验收新摘要', { exact: true }).click();
  const link = highlight.getByRole('link', { name: /查看依据 1/ });
  await expect(link).toBeVisible();
  await page.screenshot({
    path: testInfo.outputPath('03-generated-with-citation.png'),
  });
  await link.click();
  await expect(
    page.getByRole('heading', { name: '工作记录反馈', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('region', { name: '记录反馈', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '查看当天全部反馈' }).click();
  const source = page.getByText('虚构摘要的原始依据', { exact: true });
  await expect(source).toBeVisible();
  await source.scrollIntoViewIfNeeded();
  await page.screenshot({ path: testInfo.outputPath('04-cited-record.png') });
  expect(pageErrors).toEqual([]);
});
