import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  expect,
  type Page,
  test,
} from '@playwright/test';
import { aiSummaryFixture } from './ai-summary-fixture.js';
import { planSessions, recordSessions } from './seed.js';

async function session(page: Page, token: string, path = '/summaries') {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: token,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto(`/?summary-test=${randomUUID()}#${path}`);
}
async function query(
  request: APIRequestContext,
  token: string,
  name: string,
  input?: unknown,
) {
  const response = await request.get(`/api/trpc/${name}`, {
    headers: { Cookie: `teamhub_session=${token}` },
    params: input ? { input: JSON.stringify(input) } : undefined,
  });
  expect(response.ok()).toBe(true);
  return (await response.json()).result.data;
}
async function command(
  request: APIRequestContext,
  token: string,
  name: string,
  data: unknown,
) {
  const response = await request.post(`/api/trpc/${name}`, {
    headers: {
      Cookie: `teamhub_session=${token}`,
      'x-teamhub-csrf': '1',
      'Idempotency-Key': randomUUID(),
    },
    data,
  });
  expect(response.ok()).toBe(true);
  return (await response.json()).result.data;
}

let restDay:
  | {
      id: string;
      version: number;
      isWorkday: boolean | null;
      reason?: string;
    }
  | undefined;
test.beforeEach(async ({ request }) => {
  // 全套回归会编辑每周工作日；本场景独立设置并恢复自己的日期例外。
  restDay = undefined;
  const calendar = await query(
    request,
    recordSessions.admin,
    'org.getCalendar',
    {
      startDate: '2026-11-06',
      endDate: '2026-11-06',
    },
  );
  const previous = calendar.exceptions.find(
    (row: { date: string }) => row.date === '2026-11-06',
  );
  const saved = await command(
    request,
    recordSessions.admin,
    'org.setCalendar',
    {
      date: '2026-11-06',
      isWorkday: false,
      id: previous?.id,
      version: previous?.version ?? null,
    },
  );
  restDay = {
    id: saved.id,
    version: saved.version,
    isWorkday: previous?.isWorkday ?? null,
    reason: previous?.reason ?? undefined,
  };
});
test.afterEach(async ({ request }) => {
  if (restDay)
    await command(request, recordSessions.admin, 'org.setCalendar', {
      date: '2026-11-06',
      ...restDay,
    });
});

test('summary switches views, shows incomplete information and expands the underlying record', async ({
  page,
  request,
}) => {
  const owner = await query(request, planSessions.owner, 'auth.me');
  const leader = await query(request, planSessions.leader, 'auth.me');
  const name = `虚构汇总项目-${randomUUID()}`;
  const scope = await command(request, recordSessions.admin, 'scope.create', {
    kind: 'project',
    name,
    rootOwnerId: leader.id,
  });
  await command(request, recordSessions.admin, 'scope.addMember', {
    scopeId: scope.id,
    userId: owner.id,
  });
  const text = `<img src=x onerror=alert(1)>虚构汇总依据-${randomUUID()}`;
  await command(request, planSessions.owner, 'record.create', {
    workDate: '2026-11-05',
    scopeId: scope.id,
    doneText: text,
    outputText: '虚构成果说明',
    helpText: '虚构协助需求',
  });
  await session(page, recordSessions.admin);
  await expect(
    page.getByRole('heading', { name: '每日汇总', exact: true }),
  ).toBeVisible();
  await page.getByLabel('汇总日期').fill('2026-11-05');
  await page.getByLabel('汇总视角').selectOption('team');
  await expect(page.getByText('信息不完整', { exact: true })).toBeVisible();
  const record = page
    .getByRole('region', { name: '工作记录' })
    .locator('details')
    .filter({ hasText: text });
  await record.locator('summary').click();
  await expect(record.getByText(text, { exact: true })).toBeVisible();
  await expect(record.getByText('补交', { exact: true })).toBeVisible();
  await expect(record.getByText('虚构成果说明', { exact: true })).toBeVisible();
  await expect(page.locator('main img')).toHaveCount(0);
  await page.getByLabel('汇总视角').selectOption('scope');
  await page.getByLabel('搜索汇总对象').fill(name);
  await page.getByLabel('汇总对象', { exact: true }).selectOption(scope.id);
  await expect(
    page
      .getByRole('region', { name: '工作记录' })
      .getByText(text, { exact: true }),
  ).toHaveCount(1);
  await page.getByLabel('汇总视角').selectOption('group');
  await page.getByLabel('搜索汇总对象').fill('虚构计划小组');
  await page
    .getByLabel('汇总对象', { exact: true })
    .selectOption({ label: '虚构计划小组' });
  await expect(
    page
      .getByRole('region', { name: '工作记录' })
      .getByText(text, { exact: true }),
  ).toHaveCount(1);
  await page.getByLabel('汇总日期').fill('2026-11-06');
  await expect(
    page.getByText('当日记录完整或无需填写', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(text, { exact: true })).toHaveCount(0);
});

test('group lead can choose their group without organization management permissions', async ({
  page,
}) => {
  await session(page, planSessions.leader);
  await page.getByLabel('汇总视角').selectOption('group');
  await page
    .getByLabel('汇总对象', { exact: true })
    .selectOption({ label: '虚构计划小组' });
  await page.getByLabel('汇总日期').fill('2026-11-06');
  await expect(
    page.getByText('当日记录完整或无需填写', { exact: true }),
  ).toBeVisible();
  await page.getByLabel('汇总视角').selectOption('team');
  await expect(page.getByRole('alert')).toContainText('无权访问');
});

test('ordinary members cannot load a project summary by a direct URL', async ({
  page,
  request,
}) => {
  const owner = await query(request, planSessions.owner, 'auth.me');
  const leader = await query(request, planSessions.leader, 'auth.me');
  const scope = await command(request, recordSessions.admin, 'scope.create', {
    kind: 'project',
    name: `虚构成员可读项目-${randomUUID()}`,
    rootOwnerId: leader.id,
  });
  await command(request, recordSessions.admin, 'scope.addMember', {
    scopeId: scope.id,
    userId: owner.id,
  });
  await session(
    page,
    planSessions.owner,
    `/summaries/2026-11-05?view=scope&id=${scope.id}`,
  );
  await expect(page.getByRole('alert')).toContainText('无权访问');
  await expect(page.getByRole('region', { name: '工作记录' })).toHaveCount(0);
});

test('summary notification opens its original business date', async ({
  page,
}) => {
  // 通知日期来自服务端的结构化字段；通知标题与生成时间不能代替业务日期。
  await page.route('**/api/trpc/notification.list*', async (route) => {
    await route.fulfill({
      json: {
        result: {
          data: {
            items: [
              {
                id: '00000000-0000-4000-8000-000000000018',
                kind: 'summary_ready',
                title: '虚构历史汇总已就绪',
                objectType: 'daily_summary',
                objectId: '00000000-0000-4000-8000-000000000019',
                readAt: null,
                version: 1,
                createdAt: '2026-11-16T01:00:00Z',
                feedbackTarget: null,
                summaryDate: '2026-11-05',
              },
            ],
            nextCursor: null,
          },
        },
      },
    });
  });
  await session(page, planSessions.leader, '/notifications');
  await page.getByRole('link', { name: '虚构历史汇总已就绪' }).click();
  await expect(
    page.getByRole('heading', { name: '每日汇总', exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('汇总日期')).toHaveValue('2026-11-05');
});

test('AI summary preserves paused content, stale badges, older versions and clickable evidence', async ({
  page,
}) => {
  await session(
    page,
    aiSummaryFixture.session,
    `/summaries/${aiSummaryFixture.date}?view=scope&id=${aiSummaryFixture.scopeId}`,
  );
  const panel = page.getByRole('region', { name: 'AI 摘要' });
  await expect(panel).toBeVisible();
  await expect(panel.getByText('AI 已暂停', { exact: true })).toBeVisible();
  await expect(panel.getByText('生成后有更新', { exact: true })).toBeVisible();
  await expect(
    panel.getByText('虚构 AI 第 2 版摘要 <img onerror=alert(1)>', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    panel.getByText('有 1 个项目未纳入', { exact: true }),
  ).toBeVisible();
  const details = panel
    .locator('details')
    .filter({ has: page.locator('summary', { hasText: /^明细$/ }) });
  await expect(panel.getByRole('heading', { name: '要点' })).toBeVisible();
  await expect(details).toHaveJSProperty('open', false);
  const highlight = panel
    .locator('details')
    .filter({ hasText: '虚构交付原因' });
  expect(
    await highlight.evaluate(
      (el, other) =>
        Boolean(
          el.compareDocumentPosition(other as Node) &
            Node.DOCUMENT_POSITION_FOLLOWING,
        ),
      await details.elementHandle(),
    ),
  ).toBe(true);
  await highlight.locator('summary').click();
  await expect(highlight.getByRole('link')).toBeVisible();
  await details.locator('summary').first().click();
  for (const title of ['虚构摘要项目 · 校验', '虚构摘要项目 · 联调'])
    await expect(
      details.getByRole('heading', { name: title, exact: true }),
    ).toBeVisible();
  await expect(details.getByText('虚构分组进展')).toBeVisible();
  await expect(panel.getByText('已登记 10 天', { exact: true })).toBeVisible();
  await expect(panel.getByRole('button', { name: '重新生成' })).toBeDisabled();
  await expect(panel.locator('img')).toHaveCount(0);
  await panel.getByLabel('AI 摘要版本').selectOption('1');
  await expect(
    panel.getByText('虚构 AI 第 1 版摘要 <img onerror=alert(1)>', {
      exact: true,
    }),
  ).toBeVisible();
  await panel.getByRole('link', { name: '查看依据 1' }).first().click();
  await expect(
    page.getByRole('heading', { name: '工作记录反馈', exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '查看当天全部反馈' }).click();
  await expect(
    page.getByText('虚构摘要的原始依据', { exact: true }),
  ).toBeVisible();
});

test('restricted viewer sees approved themes with placeholder text and no evidence links', async ({
  page,
}) => {
  await session(
    page,
    aiSummaryFixture.leaderSession,
    `/summaries/${aiSummaryFixture.date}?view=group&id=${aiSummaryFixture.groupId}`,
  );
  const panel = page.getByRole('region', { name: 'AI 摘要' });
  const details = panel
    .locator('details')
    .filter({ has: page.locator('summary', { hasText: /^明细$/ }) });
  await details.locator('summary').first().click();
  await expect(
    details.getByText('依据来自一条你无权查看的记录', { exact: true }),
  ).toHaveCount(2);
  for (const title of ['校验', '联调'])
    await expect(
      details.getByRole('heading', { name: title, exact: true }),
    ).toBeVisible();
  await expect(details.getByRole('link')).toHaveCount(0);
  await expect(details).not.toContainText('虚构摘要项目');
  await expect(details).not.toContainText('正文仅项目成员可见');
});

test('AI summary displays the selected version missing list and marks only late record citations', async ({
  page,
}) => {
  await session(
    page,
    aiSummaryFixture.session,
    `/summaries/${aiSummaryFixture.date}?view=scope&id=${aiSummaryFixture.scopeId}`,
  );
  const panel = page.getByRole('region', { name: 'AI 摘要' });
  await expect(
    panel.getByText('虚构历史缺失成员', { exact: true }),
  ).toHaveCount(0);
  await panel.getByLabel('AI 摘要版本').selectOption('1');
  await expect(
    panel
      .getByRole('region', { name: '生成时缺失记录' })
      .getByText('虚构历史缺失成员', { exact: true }),
  ).toBeVisible();
  const recordItem = panel
    .getByRole('listitem')
    .filter({ hasText: '虚构 AI 第 1 版摘要' });
  await expect(
    recordItem.getByRole('link', { name: '查看依据 1（补交）', exact: true }),
  ).toBeVisible();
  const riskItem = panel
    .getByRole('listitem')
    .filter({ hasText: '虚构问题尚未标记解决' });
  await expect(
    riskItem.getByRole('link', { name: '查看依据 1', exact: true }),
  ).toBeVisible();
  // 实时汇总已不缺失，不能把它当成历史 AI 版本的元数据。
  await expect(
    page.getByRole('region', { name: '缺失记录', exact: true }),
  ).toHaveCount(0);
  await panel.getByLabel('AI 摘要版本').selectOption('2');
  await expect(
    panel.getByRole('region', { name: '生成时缺失记录' }),
  ).toHaveCount(0);
});

test('weekly AI view shows its full week, code-owned plan checks and next-week narratives', async ({
  page,
}) => {
  await session(
    page,
    aiSummaryFixture.session,
    `/summaries/2026-11-03?view=scope&id=${aiSummaryFixture.scopeId}`,
  );
  await page.getByLabel('汇总周期', { exact: true }).selectOption('weekly');
  await expect(
    page.getByRole('heading', { name: '每周汇总', exact: true }),
  ).toBeVisible();
  const panel = page.getByRole('region', { name: 'AI 摘要' });
  await expect(
    panel.getByText('2026-11-01 至 2026-11-07', { exact: true }),
  ).toBeVisible();
  await expect(
    panel
      .getByRole('region', { name: '要点' })
      .getByText('计划完成情况以代码核对为准', { exact: true }),
  ).toBeVisible();
  await expect(panel.getByText('虚构本周摘要', { exact: true })).toBeVisible();
  await expect(
    panel
      .getByRole('region', { name: '要点' })
      .getByText('周计划：未完成', { exact: true }),
  ).toBeVisible();
  await panel.getByText('明细', { exact: true }).click();
  const group = panel
    .locator('section')
    .filter({
      has: page.getByRole('heading', { name: '虚构交付', exact: true }),
    })
    .last();
  await expect(
    group.getByText('交付计划已完成 100%。', { exact: true }),
  ).toBeVisible();
  await expect(
    group.getByText('周计划：未完成', { exact: true }),
  ).toBeVisible();
  await expect(panel.getByText('虚构下周安排', { exact: true })).toBeVisible();
  await expect(panel.getByRole('region', { name: '周计划说明' })).toContainText(
    '虚构计划叙述',
  );
  await expect(
    panel.getByRole('region', { name: '周计划完成核对' }),
  ).toContainText('虚构周计划完成核对 · 未完成');
  await expect(
    page.getByRole('region', { name: '工作记录', exact: true }),
  ).toHaveCount(0);
  await panel
    .getByRole('listitem')
    .filter({ hasText: '虚构下周安排' })
    .getByRole('link', { name: '查看依据 1' })
    .click();
  await expect(
    page.getByRole('heading', { name: '周计划', exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('所在周日期')).toHaveValue('2026-11-01');
  await page.goBack();
  await page.getByLabel('汇总周期', { exact: true }).selectOption('daily');
  await expect(
    page.getByRole('heading', { name: '每日汇总', exact: true }),
  ).toBeVisible();
});
