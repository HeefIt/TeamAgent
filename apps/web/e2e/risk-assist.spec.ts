import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  expect,
  type Page,
  test,
} from '@playwright/test';
import { todayInShanghai } from '../../api/src/core/calendar.js';
import {
  type AnalysisStep,
  riskAnalysisConclusion,
  riskAssistItems,
  riskAssistRisks,
  riskAssistScopes,
  riskAssistSessions,
  riskCandidateTitles,
} from './risk-assist-fixture.js';
import { recordSessions } from './seed.js';
import { suggestionSessions } from './suggestions-fixture.js';

const adminHeaders = {
  Cookie: `teamhub_session=${recordSessions.admin}`,
  'x-teamhub-csrf': '1',
};

test('the shared service starts without risk-assist fixture scopes', async ({
  request,
}) => {
  const scope = await request.get('/api/trpc/scope.get', {
    headers: { Cookie: `teamhub_session=${recordSessions.admin}` },
    params: { input: JSON.stringify({ id: riskAssistScopes.project }) },
  });
  expect(scope.status()).toBe(403);
  const seeded = await request.post('/api/__e2e/risk-assist', {
    headers: adminHeaders,
  });
  await expect(seeded).toBeOK();
  expect(await seeded.json()).toEqual({ riskJobs: 0 });
});

const testWithRiskAssist = test.extend<{ riskAssistSeed: undefined }>({
  riskAssistSeed: [
    async ({ request }, use) => {
      const seeded = await request.post('/api/__e2e/risk-assist', {
        headers: adminHeaders,
      });
      await expect(seeded).toBeOK();
      await use(undefined);
    },
    { auto: true },
  ],
});

testWithRiskAssist(
  'risk-assist fixtures do not grant capability search to the suggestion member',
  async ({ request }) => {
    const search = await request.get('/api/trpc/capability.search', {
      headers: { Cookie: `teamhub_session=${suggestionSessions.owner}` },
      params: { input: JSON.stringify({ q: '虚构已确认能力' }) },
    });
    expect(search.status()).toBe(403);
  },
);

async function signIn(page: Page, token = riskAssistSessions.root) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: token,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
}

function candidate(page: Page, title: string) {
  return page.getByRole('article').filter({ hasText: title });
}

const decisionUrl = '**/api/trpc/suggestion.decide';

testWithRiskAssist(
  'the root owner sees a risk candidate card with the AI badge, facts, affected objects and suggested level',
  async ({ page }) => {
    await signIn(page);
    await page.goto('/#/ai/suggestions');
    const card = candidate(page, riskCandidateTitles.display);
    await expect(
      card.getByText('AI 候选 · 未经确认', { exact: true }),
    ).toBeVisible();
    await expect(card.getByText('风险候选', { exact: true })).toBeVisible();
    await expect(card.getByText('建议等级 L3', { exact: true })).toBeVisible();
    const facts = card.getByRole('region', { name: '相关事实' });
    await expect(facts.getByText('虚构电源板重复烧毁')).toBeVisible();
    await expect(facts.getByRole('link')).toHaveAttribute(
      'href',
      `#/workitems/${riskAssistItems.local}`,
    );
    const affected = card.getByRole('region', {
      name: '受影响对象（系统查得）',
    });
    const local = affected
      .getByRole('listitem')
      .filter({ hasText: '虚构样机联调' });
    await expect(
      local.getByRole('link', { name: '虚构样机联调' }),
    ).toBeVisible();
    await expect(local).toContainText('虚构风险项目负责人');
    await expect(local).toContainText('2099-12-12');
    await expect(local).toContainText('进行中');
    await expect(local).toContainText('虚构样机项目');
    await expect(affected).not.toContainText('虚构联调可能延期');
    await expect(
      card.getByText('虚构联调可能延期', { exact: true }),
    ).toBeVisible();
    for (const text of [
      '虚构关键节点受到影响',
      '虚构先确认替换安排',
      '虚构供应商结论未知',
    ]) {
      await expect(card.getByText(text, { exact: true })).toBeVisible();
    }
  },
);

testWithRiskAssist(
  'registering a candidate with edits creates the risk and the risk page says it came from the AI candidate',
  async ({ page }) => {
    await signIn(page);
    await page.goto('/#/ai/suggestions');
    const card = candidate(page, riskCandidateTitles.adjusted);
    await card.getByRole('button', { name: '登记为事项' }).click();
    const form = page.getByRole('dialog', { name: '登记为事项' });
    await expect(
      form.getByRole('combobox', { name: '类型', exact: true }),
    ).toHaveValue('blocker');
    await expect(form.getByLabel('标题')).toHaveValue(
      riskCandidateTitles.adjusted,
    );
    await expect(form.getByLabel('影响描述')).toHaveValue('虚构联调可能延期');
    const level = form.getByRole('combobox', { name: '等级', exact: true });
    await expect(level).toHaveValue('L3');
    await expect(form.getByLabel('应对措施')).toHaveValue('虚构先确认替换安排');
    const handler = form.getByLabel('处理人', { exact: true });
    await expect(handler.locator('option:checked')).toContainText(
      '虚构风险项目负责人',
    );
    const submit = form.getByRole('button', { name: '登记', exact: true });
    const links = form.getByRole('list', { name: '已选关联对象' });
    await expect(links.getByRole('listitem')).toHaveCount(2);
    for (const name of ['虚构样机联调', '虚构样机项目']) {
      await links
        .getByRole('listitem')
        .filter({ hasText: name })
        .getByRole('button', { name: '移除待登记关联' })
        .click();
    }
    await expect(submit).toBeDisabled();
    await form.getByLabel('搜索关联项目或版本').fill('虚构样机版本');
    await form
      .getByLabel('关联项目或版本', { exact: true })
      .selectOption(riskAssistScopes.release);
    await form.getByRole('button', { name: '添加关联' }).click();
    await expect(links.getByRole('listitem')).toHaveText(/虚构样机版本/);
    await form.getByLabel('标题').fill('虚构人工调整后的事项');
    await form
      .getByRole('combobox', { name: '类型', exact: true })
      .selectOption('issue');
    await form.getByLabel('影响描述').fill('虚构人工确认的影响');
    await form.getByLabel('应对措施').fill('虚构人工确认的应对');
    await level.selectOption('L2');
    await form
      .getByRole('searchbox', { name: '搜索处理人' })
      .fill('虚构风险项目成员');
    await handler.selectOption({
      label: '虚构风险项目成员（fictional-risk-assist-member）',
    });
    const handlerId = await handler.inputValue();
    const [request] = await Promise.all([
      page.waitForRequest(decisionUrl),
      submit.click(),
    ]);
    expect(request.postDataJSON()).toMatchObject({
      action: 'accept_adjusted',
      adjusted: {
        kind: 'issue',
        title: '虚构人工调整后的事项',
        impact: '虚构人工确认的影响',
        level: 'L2',
        handlerId,
        response: '虚构人工确认的应对',
        links: [{ scopeId: riskAssistScopes.release }],
      },
    });
    await expect(card).toHaveCount(0);
    await page.goto('/#/risks');
    await page.getByRole('link', { name: '虚构人工调整后的事项' }).click();
    await expect(
      page.getByRole('heading', { name: '虚构人工调整后的事项' }),
    ).toBeVisible();
    await page
      .getByRole('link', { name: '由 AI 候选登记，经 虚构风险项目负责人 确认' })
      .click();
    await expect(card.getByText('建议等级 L3', { exact: true })).toBeVisible();
    const confirmed = card.getByRole('region', { name: '调整后内容' });
    for (const value of [
      '问题',
      '虚构人工调整后的事项',
      '虚构人工确认的影响',
      'L2',
      '虚构风险项目成员',
      '虚构人工确认的应对',
      '虚构样机版本',
    ]) {
      await expect(confirmed.getByText(value, { exact: true })).toBeVisible();
    }
  },
);

testWithRiskAssist(
  'rejecting needs a reason and deferring needs a later date',
  async ({ page }) => {
    await signIn(page);
    await page.goto('/#/ai/suggestions');
    const rejected = candidate(page, riskCandidateTitles.reject);
    await rejected.getByRole('button', { name: '驳回', exact: true }).click();
    const rejectForm = page.getByRole('form', { name: '驳回风险候选' });
    const reason = rejectForm.getByLabel('决定原因');
    await rejectForm.getByRole('button', { name: '驳回' }).click();
    await expect(reason).toHaveJSProperty('value', '');
    expect(
      await reason.evaluate(
        (field: HTMLTextAreaElement) => field.validity.valueMissing,
      ),
    ).toBe(true);
    await reason.fill('虚构依据不足');
    await rejectForm.getByRole('button', { name: '驳回' }).click();
    await expect(rejected).toHaveCount(0);

    const deferred = candidate(page, riskCandidateTitles.defer);
    await deferred.getByRole('button', { name: '暂缓', exact: true }).click();
    const deferForm = page.getByRole('form', { name: '暂缓风险候选' });
    const date = deferForm.getByLabel('复查日期');
    await deferForm.getByRole('button', { name: '暂缓' }).click();
    expect(
      await date.evaluate(
        (field: HTMLInputElement) => field.validity.valueMissing,
      ),
    ).toBe(true);
    await date.fill(todayInShanghai());
    await deferForm.getByRole('button', { name: '暂缓' }).click();
    expect(
      await date.evaluate(
        (field: HTMLInputElement) => field.validity.rangeUnderflow,
      ),
    ).toBe(true);
    await date.fill('2099-12-31');
    await deferForm.getByRole('button', { name: '暂缓' }).click();
    await expect(deferred).toHaveCount(0);
  },
);

testWithRiskAssist(
  'the scope page shows AI 风险候选（N） to the root owner only and opens the filtered list',
  async ({ page }) => {
    await signIn(page);
    await page.goto(`/#/scopes/${riskAssistScopes.project}`);
    const entry = page.getByRole('link', { name: /^AI 风险候选（[1-9]\d*）$/ });
    await expect(entry).toBeVisible();
    await entry.click();
    await expect(page).toHaveURL(
      new RegExp(`scopeId=${riskAssistScopes.project}$`),
    );
    await expect(candidate(page, riskCandidateTitles.display)).toBeVisible();
    await expect(candidate(page, riskCandidateTitles.release)).toHaveCount(0);
    await expect(page.getByRole('link', { name: '能力候选' })).toHaveCount(0);

    await page.goto(`/#/scopes/${riskAssistScopes.release}`);
    await page.getByRole('link', { name: 'AI 风险候选（1）' }).click();
    const releaseCard = candidate(page, riskCandidateTitles.release);
    await expect(
      releaseCard
        .getByRole('region', { name: '相关事实' })
        .getByRole('link', { name: '依据 1' }),
    ).toHaveAttribute('href', `#/workitems/${riskAssistItems.release}`);
    await expect(candidate(page, riskCandidateTitles.display)).toHaveCount(0);

    await page.goto(`/#/scopes/${riskAssistScopes.empty}`);
    await expect(
      page.getByRole('heading', { name: '虚构无候选项目' }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: /^AI 风险候选/ })).toHaveCount(
      0,
    );

    await signIn(page, riskAssistSessions.member);
    await page.goto(`/#/scopes/${riskAssistScopes.project}`);
    await page.reload();
    await expect(
      page.getByRole('heading', { name: '虚构样机项目' }),
    ).toBeVisible();
    await expect(page.getByRole('link', { name: /^AI 风险候选/ })).toHaveCount(
      0,
    );
    await page.goto(`/#/ai/suggestions?scopeId=${riskAssistScopes.project}`);
    await expect(page.getByText('暂无待处理建议')).toBeVisible();
  },
);

testWithRiskAssist(
  'an unreadable cross-project affected item shows title, owner and status without a link',
  async ({ page }) => {
    await signIn(page);
    await page.goto('/#/ai/suggestions');
    const card = candidate(page, riskCandidateTitles.display);
    const affected = card.getByRole('region', {
      name: '受影响对象（系统查得）',
    });
    const downstream = affected
      .getByRole('listitem')
      .filter({ hasText: '虚构整机测试' });
    await expect(downstream).toContainText('虚构风险项目成员');
    await expect(downstream).toContainText('进行中（其他项目，依赖）');
    await expect(downstream.getByRole('link')).toHaveCount(0);
    await expect(affected).not.toContainText(
      /2099-12-13|虚构对端保密项目|虚构不可见工作标题/,
    );
    const disconnected = affected
      .getByRole('listitem')
      .filter({ hasText: '无权查看的工作项' });
    await expect(disconnected).toHaveText('无权查看的工作项');
    await expect(disconnected.getByRole('link')).toHaveCount(0);
  },
);

testWithRiskAssist(
  'registering without edits retries the same accept once after a lost response',
  async ({ page }) => {
    await signIn(page);
    await page.goto('/#/ai/suggestions');
    const card = candidate(page, riskCandidateTitles.unchanged);
    await card.getByRole('button', { name: '登记为事项' }).click();
    const dialog = page.getByRole('dialog', { name: '登记为事项' });
    let firstStatus: number | undefined;
    await page.route(
      decisionUrl,
      async (route) => {
        firstStatus = (await route.fetch()).status();
        await route.abort();
      },
      { times: 1 },
    );
    const [first] = await Promise.all([
      page.waitForRequest(decisionUrl),
      dialog.getByRole('button', { name: '登记', exact: true }).click(),
    ]);
    const input = first.postDataJSON();
    expect(input.action).toBe('accept');
    expect(input).not.toHaveProperty('adjusted');
    const retry = dialog.getByRole('button', { name: '重试', exact: true });
    await expect(retry).toBeVisible();
    expect(firstStatus).toBe(200);
    const title = dialog.getByLabel('标题');
    await title.fill('虚构改写后不得重试旧输入');
    await expect(retry).toHaveCount(0);
    await title.fill(riskCandidateTitles.unchanged);
    const [second] = await Promise.all([
      page.waitForRequest(decisionUrl),
      retry.click(),
    ]);
    expect(second.postDataJSON()).toEqual(input);
    const key = await first.headerValue('idempotency-key');
    expect(key).toMatch(/^[0-9a-f-]{36}$/i);
    expect(await second.headerValue('idempotency-key')).toBe(key);
    await expect(card).toHaveCount(0);
    await page.goto('/#/risks');
    await expect(
      page.getByRole('link', { name: riskCandidateTitles.unchanged }),
    ).toHaveCount(1);
    await page
      .getByRole('link', { name: riskCandidateTitles.unchanged })
      .click();
    await page.getByRole('link', { name: /由 AI 候选登记/ }).click();
    await expect(card.getByText('已采纳', { exact: true })).toBeVisible();
    await expect(card.getByRole('region', { name: '调整后内容' })).toHaveCount(
      0,
    );
  },
);

for (const view of ['列表', '详情']) {
  testWithRiskAssist(
    `根负责人打开登记表单后交接版本，提交后${view}收回候选`,
    async ({ page, request }) => {
      await signIn(page);
      const id = riskAssistScopes.release;
      await page.goto(`/#/ai/suggestions?scopeId=${id}`);
      const card = candidate(page, riskCandidateTitles.release);
      if (view === '详情')
        await card.getByRole('link', { name: '风险候选' }).click();
      await card.getByRole('button', { name: '登记为事项' }).click();
      const dialog = page.getByRole('dialog', { name: '登记为事项' });
      await expect(dialog).toBeVisible();

      const scope = await page.request.get('/api/trpc/scope.get', {
        params: { input: JSON.stringify({ id }) },
      });
      await expect(scope).toBeOK();
      const { rootOwnerId, version } = (await scope.json()).result.data;
      const member = await request.get('/api/trpc/auth.me', {
        headers: { Cookie: `teamhub_session=${riskAssistSessions.member}` },
      });
      await expect(member).toBeOK();
      async function handoff(
        token: string,
        newOwnerId: string,
        expectedVersion: number,
      ) {
        const response = await request.post('/api/trpc/scope.changeRootOwner', {
          headers: {
            Cookie: `teamhub_session=${token}`,
            'x-teamhub-csrf': '1',
            'idempotency-key': randomUUID(),
          },
          data: {
            id,
            newOwnerId,
            expectedVersion,
            reason: '虚构版本负责人交接',
          },
        });
        await expect(response).toBeOK();
      }
      await handoff(
        riskAssistSessions.root,
        (await member.json()).result.data.id,
        version,
      );
      try {
        const [denied] = await Promise.all([
          page.waitForResponse(decisionUrl),
          dialog.getByRole('button', { name: '登记', exact: true }).click(),
        ]);
        expect((await denied.json()).error.data.appCode).toBe('INACCESSIBLE');
        await expect(dialog).toHaveCount(0);
        await expect(card).toHaveCount(0);
        await expect(
          view === '详情'
            ? page.getByRole('alert')
            : page.getByText('暂无待处理建议'),
        ).toBeVisible();
      } finally {
        await handoff(riskAssistSessions.member, rootOwnerId, version + 1);
      }
    },
  );
}

type AiSetting = { key: string; value: string; version: number };

async function readAiSettings(
  request: APIRequestContext,
): Promise<AiSetting[]> {
  const response = await request.get('/api/trpc/admin.aiSettings.get', {
    headers: adminHeaders,
  });
  await expect(response).toBeOK();
  return (await response.json()).result.data;
}

function findSetting(settings: AiSetting[], key: string) {
  const setting = settings.find((row) => row.key === key);
  if (!setting) throw new Error(`缺少 AI 设置 ${key}`);
  return setting;
}

async function setAiSetting(
  request: APIRequestContext,
  key: string,
  value: string,
) {
  const setting = findSetting(await readAiSettings(request), key);
  if (setting.value === value) return;
  const response = await request.post('/api/trpc/admin.aiSettings.set', {
    headers: { ...adminHeaders, 'idempotency-key': randomUUID() },
    data: { key, value, version: setting.version },
  });
  await expect(response).toBeOK();
}

const analysisSettings = [
  'ai_enabled',
  'ai_feature_risk_assist',
  'risk_analysis_daily_limit',
  'risk_assist_daily_token_quota',
] as const;

const testWithAnalysis = testWithRiskAssist.extend<{
  enableAnalysis: undefined;
}>({
  enableAnalysis: [
    async ({ request, riskAssistSeed: _riskAssistSeed }, use) => {
      const settings = await readAiSettings(request);
      try {
        // 专用测试服务不启动调度器，只有用例自己发起的分析会入队。
        await setAiSetting(request, 'ai_enabled', 'true');
        await setAiSetting(request, 'ai_feature_risk_assist', 'true');
        await use(undefined);
      } finally {
        for (const key of analysisSettings)
          await setAiSetting(request, key, findSetting(settings, key).value);
      }
    },
    { auto: true },
  ],
});

async function riskStep(request: APIRequestContext, data: AnalysisStep) {
  const response = await request.post('/api/__e2e/risk-assist', {
    headers: adminHeaders,
    data,
  });
  await expect(response).toBeOK();
}

const analysisUrl = '**/api/trpc/riskAssist.analysis?*';

function waitForAnalysis(page: Page, riskItemId: string) {
  return page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === '/api/trpc/riskAssist.analysis' &&
      JSON.parse(url.searchParams.get('input') ?? '{}').riskItemId ===
        riskItemId
    );
  });
}

function analysisButton(page: Page) {
  return page.getByRole('button', { name: 'AI 分析影响', exact: true });
}

async function clickAnalysis(page: Page): Promise<string> {
  const [response] = await Promise.all([
    page.waitForResponse('**/api/trpc/riskAssist.requestAnalysis'),
    analysisButton(page).click(),
  ]);
  expect(response.ok()).toBe(true);
  return (await response.json()).result.data.jobId;
}

async function enqueueAnalysis(
  page: Page,
  riskItemId: string,
): Promise<string> {
  const response = await page.request.post(
    '/api/trpc/riskAssist.requestAnalysis',
    {
      headers: { 'x-teamhub-csrf': '1', 'idempotency-key': randomUUID() },
      data: { riskItemId },
    },
  );
  await expect(response).toBeOK();
  return (await response.json()).result.data.jobId;
}

testWithAnalysis(
  'a reader requests an analysis, sees it queued, then the result marked visible only to them',
  async ({ page, request }) => {
    await signIn(page);
    await page.goto(`/#/risks/${riskAssistRisks.analysis}`);
    await expect(analysisButton(page)).toBeEnabled();
    const jobId = await clickAnalysis(page);
    await expect(page.getByText('排队中', { exact: true })).toBeVisible();
    await expect(analysisButton(page)).toBeDisabled();
    await page.reload();
    await expect(page.getByText('排队中', { exact: true })).toBeVisible();
    await riskStep(request, { action: 'run', jobId, mode: 'hold' });
    try {
      await expect(page.getByText('分析中', { exact: true })).toBeVisible();
    } finally {
      await riskStep(request, { action: 'finish', jobId });
    }
    await expect(
      page.getByRole('heading', {
        name: /^AI 影响分析（仅你可见 · .+ · 未经确认）$/,
      }),
    ).toBeVisible();
    await expect(
      page.getByText(riskAnalysisConclusion, { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText('这次没有生成新的分析', { exact: false }),
    ).toHaveCount(0);
    await expect(
      page.getByText('虚构复核联调安排（需验收负责人确认）'),
    ).toBeVisible();
    await expect(
      page.getByText('有 1 个项目关闭了外发，未纳入分析。'),
    ).toBeVisible();
    const affected = page.getByRole('region', {
      name: '受影响对象（系统查得）',
    });
    const local = affected
      .getByRole('listitem')
      .filter({ hasText: '虚构样机联调' });
    await expect(
      local.getByRole('link', { name: '虚构样机联调' }),
    ).toHaveAttribute('href', `#/workitems/${riskAssistItems.local}`);
    await expect(local).toContainText('2099-12-12');
    await expect(local).toContainText('虚构样机项目');
    const downstream = affected
      .getByRole('listitem')
      .filter({ hasText: '虚构整机测试' });
    await expect(downstream).toContainText('虚构风险项目成员');
    await expect(downstream).toContainText('进行中（其他项目，依赖）');
    await expect(downstream).not.toContainText(/2099-12-13|虚构对端保密项目/);
    await expect(downstream.getByRole('link')).toHaveCount(0);
    await expect(affected).not.toContainText('虚构不可见工作标题');
    await expect(affected).not.toContainText('虚构整机工作依赖联调');
    await expect(
      page.getByText('虚构整机工作依赖联调', { exact: true }),
    ).toBeVisible();

    const failedId = await clickAnalysis(page);
    await riskStep(request, { action: 'run', jobId: failedId, mode: 'failed' });
    await expect(page.getByText('这次没有分析出来，可以重试')).toBeVisible();
    const retryId = await clickAnalysis(page);
    expect(retryId).not.toBe(failedId);
    await riskStep(request, { action: 'run', jobId: retryId });
    await expect(analysisButton(page)).toBeEnabled();
    await expect(page.getByText('这次没有分析出来，可以重试')).toHaveCount(0);
  },
);

testWithAnalysis(
  'a saved analysis is hidden after its initiator loses access to the cited work item',
  async ({ page, request }) => {
    await signIn(page, riskAssistSessions.member);
    const riskItemId = riskAssistRisks.analysis;
    const scopeId = riskAssistScopes.project;
    const jobId = await enqueueAnalysis(page, riskItemId);
    await riskStep(request, { action: 'run', jobId });
    const initial = waitForAnalysis(page, riskItemId);
    await page.goto(`/#/risks/${riskItemId}`);
    const initialResponse = await initial;
    expect(initialResponse.ok()).toBe(true);
    const saved = (await initialResponse.json()).result.data;
    expect(saved).toMatchObject({
      state: 'ready',
      content: { facts: [{ citations: [{ id: riskAssistItems.local }] }] },
    });
    const conclusion = page.getByText(riskAnalysisConclusion, { exact: true });
    await expect(conclusion).toBeVisible();

    const me = await page.request.get('/api/trpc/auth.me');
    await expect(me).toBeOK();
    const { id: userId } = (await me.json()).result.data;
    const members = await request.get('/api/trpc/scope.members', {
      headers: adminHeaders,
      params: { input: JSON.stringify({ scopeId }) },
    });
    await expect(members).toBeOK();
    const membership = (await members.json()).result.data.items.find(
      (member: { userId: string }) => member.userId === userId,
    );
    expect(membership).toBeDefined();
    async function changeMembership(
      action: 'addMember' | 'removeMember',
      data: object,
    ) {
      const response = await request.post(`/api/trpc/scope.${action}`, {
        headers: { ...adminHeaders, 'idempotency-key': randomUUID() },
        data: { scopeId, userId, ...data },
      });
      await expect(response).toBeOK();
    }
    await changeMembership('removeMember', {
      id: membership.id,
      expectedVersion: membership.version,
    });
    try {
      const inaccessible = await page.request.get('/api/trpc/workItem.get', {
        params: { input: JSON.stringify({ id: riskAssistItems.local }) },
      });
      expect(inaccessible.status()).toBe(403);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(
        analysisUrl,
        async (route) => {
          await held;
          await route.continue();
        },
        { times: 1 },
      );
      const requested = page.waitForRequest(analysisUrl);
      const revalidation = waitForAnalysis(page, riskItemId);
      try {
        await page
          .getByRole('button', { name: '刷新事项', exact: true })
          .click();
        await requested;
        await expect(conclusion).toHaveCount(0);
      } finally {
        release();
      }
      const response = await revalidation;
      expect(response.ok()).toBe(true);
      expect((await response.json()).result.data).toEqual({
        state: 'hidden',
        createdAt: saved.createdAt,
      });
      await expect(page.getByText('资料权限已变化，请重新分析')).toBeVisible();
      await expect(conclusion).toHaveCount(0);
    } finally {
      await changeMembership('addMember', {});
    }
  },
);

testWithAnalysis(
  'a skipped first analysis explains that AI is temporarily unavailable',
  async ({ page, request }) => {
    await signIn(page, riskAssistSessions.member);
    await page.goto(`/#/risks/${riskAssistRisks.skipped}`);
    const jobId = await clickAnalysis(page);
    await setAiSetting(request, 'ai_feature_risk_assist', 'false');
    await riskStep(request, { action: 'run', jobId });
    await expect(
      page.getByText('这次没有生成新的分析（AI 暂时不可用）', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('heading', { name: /^AI 影响分析/ }),
    ).toHaveCount(0);
  },
);

testWithAnalysis(
  'a skipped analysis explains the limit and keeps the previous result',
  async ({ page, request }) => {
    await signIn(page);
    const riskItemId = riskAssistRisks.skipped;
    const firstJob = await enqueueAnalysis(page, riskItemId);
    await riskStep(request, { action: 'run', jobId: firstJob });
    await page.goto(`/#/risks/${riskItemId}`);
    const conclusion = page.getByText(riskAnalysisConclusion, { exact: true });
    await expect(conclusion).toBeVisible();

    const nextJob = await clickAnalysis(page);
    await setAiSetting(request, 'risk_assist_daily_token_quota', '1');
    await riskStep(request, { action: 'run', jobId: nextJob });
    await expect(
      page.getByText('这次没有生成新的分析（今日额度已用完）', { exact: true }),
    ).toBeVisible();
    await expect(conclusion).toBeVisible();

    await setAiSetting(request, 'risk_assist_daily_token_quota', '5000000');
    await page.getByRole('button', { name: '刷新事项', exact: true }).click();
    const finalJob = await clickAnalysis(page);
    // 旧服务可能只返回 done。仍需根据重新读取的分析识别没有新结果。
    await page.route('**/api/trpc/agent.jobStatus?*', async (route) => {
      const result = await route.fetch();
      const body = await result.json();
      if (body.result?.data.id === finalJob) body.result.data.reason = null;
      await route.fulfill({ response: result, json: body });
    });
    await setAiSetting(request, 'risk_analysis_daily_limit', '1');
    await riskStep(request, { action: 'run', jobId: finalJob });
    await expect(
      page.getByText('这次没有生成新的分析（可以稍后重试）', { exact: true }),
    ).toBeVisible();
    await expect(conclusion).toBeVisible();
  },
);

testWithAnalysis(
  'the analysis button is disabled with the reason when every linked project disallows outbound AI or the daily limit is reached',
  async ({ page, request }) => {
    await signIn(page);
    await page.goto(`/#/risks/${riskAssistRisks.blocked}`);
    await expect(
      page.getByText('关联的项目都关闭了外发，不能分析'),
    ).toBeVisible();
    await expect(analysisButton(page)).toBeDisabled();

    await signIn(page, riskAssistSessions.member);
    await page.goto(`/#/risks/${riskAssistRisks.analysis}`);
    await page.reload();
    const jobId = await enqueueAnalysis(page, riskAssistRisks.analysis);
    await riskStep(request, { action: 'run', jobId });
    await setAiSetting(request, 'risk_analysis_daily_limit', '1');
    await page.reload();
    await expect(page.getByText('今天的分析次数已用完')).toBeVisible();
    await expect(analysisButton(page)).toBeDisabled();

    await setAiSetting(request, 'risk_analysis_daily_limit', '20');
    await setAiSetting(request, 'risk_assist_daily_token_quota', '1');
    await page.reload();
    await expect(page.getByText('今天的风险辅助额度已用完')).toBeVisible();
    await expect(analysisButton(page)).toBeDisabled();

    await setAiSetting(request, 'ai_feature_risk_assist', 'false');
    await page.reload();
    await expect(page.getByText('风险辅助已暂停')).toBeVisible();
    await expect(analysisButton(page)).toBeDisabled();
    await expect(
      page.getByText(riskAnalysisConclusion, { exact: true }),
    ).toBeVisible();
  },
);

testWithAnalysis(
  "another member does not see someone else's analysis",
  async ({ page, request, browser }) => {
    await signIn(page);
    const path = `/#/risks/${riskAssistRisks.private}`;
    const jobId = await enqueueAnalysis(page, riskAssistRisks.private);
    await riskStep(request, { action: 'run', jobId });
    await page.goto(path);
    await expect(
      page.getByText(riskAnalysisConclusion, { exact: true }),
    ).toBeVisible();

    const context = await browser.newContext({
      storageState: await page.context().storageState(),
    });
    try {
      const reader = await context.newPage();
      await signIn(reader, riskAssistSessions.member);
      const analysis = waitForAnalysis(reader, riskAssistRisks.private);
      await reader.goto(new URL(path, page.url()).href);
      const response = await analysis;
      expect(response.ok()).toBe(true);
      expect((await response.json()).result.data).toBeNull();
      await expect(
        reader.getByRole('heading', { name: '虚构隐私分析事项' }),
      ).toBeVisible();
      await expect(analysisButton(reader)).toBeEnabled();
      await expect(
        reader.getByRole('heading', { name: /^AI 影响分析/ }),
      ).toHaveCount(0);
      await expect(
        reader.getByText(riskAnalysisConclusion, { exact: true }),
      ).toHaveCount(0);
    } finally {
      await context.close();
    }
  },
);

test('AI settings show and save the risk assist switch, scan time, per-person limit and daily quota', async ({
  page,
  request,
}) => {
  const settings = await readAiSettings(request);
  const key = 'ai_feature_risk_assist';
  const switchValue = findSetting(settings, key).value;
  const summaryTime = findSetting(settings, 'summary_time').value;
  const scanTime = summaryTime === '23:58' ? '23:59' : '23:58';
  const fields = [
    ['risk_scan_time', '每日风险扫描时间', '保存每日风险扫描时间', scanTime],
    [
      'risk_analysis_daily_limit',
      '每人每天风险分析次数',
      '保存每人每天风险分析次数',
      '21',
    ],
    [
      'risk_assist_daily_token_quota',
      '风险辅助每日额度（token）',
      '保存风险辅助每日额度',
      '5000001',
    ],
  ] as const;
  try {
    // 验证开关保存时保持总开关关闭。
    await setAiSetting(request, 'ai_enabled', 'false');
    await signIn(page, recordSessions.admin);
    await page.goto('/#/admin/ai');
    const toggle = page.getByRole('checkbox', {
      name: '风险辅助',
      exact: true,
    });
    await expect(toggle).toBeEnabled();
    await toggle.click();
    await expect
      .poll(async () => findSetting(await readAiSettings(request), key).value)
      .toBe(String(switchValue !== 'true'));

    const time = page.getByLabel('每日风险扫描时间', { exact: true });
    await expect(time).toHaveValue(
      findSetting(settings, 'risk_scan_time').value,
    );
    await time.fill(summaryTime);
    await page.getByRole('button', { name: '保存每日风险扫描时间' }).click();
    await expect(page.getByRole('alert')).toHaveText(
      '每日风险扫描时间必须晚于日汇总时间',
    );
    for (const [field, label, save, value] of fields) {
      const input = page.getByLabel(label, { exact: true });
      if (field !== 'risk_scan_time')
        await expect(input).toHaveValue(findSetting(settings, field).value);
      await input.fill(value);
      await page.getByRole('button', { name: save, exact: true }).click();
      await expect
        .poll(
          async () => findSetting(await readAiSettings(request), field).value,
        )
        .toBe(value);
    }
    await page.reload();
    if (switchValue === 'true') await expect(toggle).not.toBeChecked();
    else await expect(toggle).toBeChecked();
    for (const [, label, , value] of fields)
      await expect(page.getByLabel(label, { exact: true })).toHaveValue(value);
  } finally {
    for (const setting of [key, ...fields.map(([name]) => name), 'ai_enabled'])
      await setAiSetting(
        request,
        setting,
        findSetting(settings, setting).value,
      );
  }
});

test('the job runs page names ai_risk_scan and ai_risk_analysis runs and their skip reasons', async ({
  page,
  request,
}) => {
  await riskStep(request, { action: 'runs' });
  await signIn(page, recordSessions.admin);
  await page.goto('/#/admin/jobs');
  await page.getByRole('button', { name: 'AI 运行记录', exact: true }).click();
  await page.getByLabel('AI 运行状态').selectOption('skipped');
  const scan = page.getByRole('article').filter({
    has: page.getByRole('heading', { name: 'AI 风险扫描', exact: true }),
  });
  for (const reason of [
    '无新资料',
    '今日额度已用完',
    '项目关闭了外发',
    '项目不在进行中',
  ])
    await expect(scan.getByText(reason, { exact: true })).toBeVisible();
  const analysis = page.getByRole('article').filter({
    has: page.getByRole('heading', { name: 'AI 风险影响分析', exact: true }),
  });
  await expect(
    analysis.getByText('今天的分析次数已用完', { exact: true }).first(),
  ).toBeVisible();
});
