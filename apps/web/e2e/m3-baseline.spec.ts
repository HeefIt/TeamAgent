import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { assetSessions } from './assets-fixture.js';
import { webOrigin } from './origin.js';
import { planSessions, recordSessions, seed } from './seed.js';

async function setup(page: Page) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.admin,
      url: webOrigin,
    },
  ]);
  const owner = (await (await page.request.get('/api/trpc/auth.me')).json())
    .result.data.id;
  async function create(path: string, data: object) {
    const res = await page.request.post(`/api/trpc/${path}`, {
      data,
      headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
    });
    expect(res.ok(), path).toBe(true);
    return (await res.json()).result.data.id as string;
  }
  return { owner, create };
}

test('批准人保留意见草稿，各按钮独立重试，商务登记后申请生效', async ({
  page,
}) => {
  const { owner, create } = await setup(page);
  const scopeId = await create('scope.create', {
    name: '虚构交期项目',
    kind: 'project',
    rootOwnerId: owner,
  });
  await create('baseline.confirm', {
    scopeId,
    expectedVersion: 1,
    externalItemIds: [],
    externalCommitments: [],
    resources: [],
  });
  const deliverableId = await create('workItem.create', {
    scopeId,
    ownerId: owner,
    type: 'deliverable',
    title: '试制样件',
  });
  const revisionId = await create('deliverable.submitRevision', {
    deliverableId,
    kind: 'physical',
    label: '第一版',
  });
  await create('deliverable.recordAcceptance', {
    revisionId,
    conclusion: 'pass',
    conditionResults: [],
  });
  await create('delivery.recordDelivery', {
    projectId: scopeId,
    kind: 'partial',
    items: [{ deliverableId, revisionId }],
    acknowledgedWarnings: [],
    customerConclusion: '已签收',
    expectedVersion: 2,
    outstanding: [{ text: '现场培训', ownerId: owner, plan: '下周' }],
  });
  const history = await page.request.get('/api/trpc/delivery.listForProject', {
    params: { input: JSON.stringify({ projectId: scopeId }) },
  });
  expect(history.ok()).toBe(true);
  const outstanding = (await history.json()).result.data.outstanding[0].id;
  const draft = {
    goal: '分批交付',
    scopeText: '',
    acceptanceRequirements: '',
    resources: [],
    milestones: [],
    deliverables: [],
    releaseConditions: [],
  };
  const id = await create('changeRequest.submit', {
    title: '调整交期',
    reason: '试制',
    impact: '延后',
    marksExternal: true,
    payload: {
      targets: [{ scopeId, draft }],
      moves: [],
      outstandingRemovals: [outstanding],
    },
  });
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto('/#/');
  const approval = page
    .getByRole('region', { name: '我的待办' })
    .getByRole('listitem')
    .filter({ hasText: '待批准变更' })
    .getByRole('link', { name: '调整交期', exact: true });
  await expect(approval).toHaveAttribute('href', `#/change-requests/${id}`);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await approval.click();
  await page.setViewportSize({ width: 1280, height: 720 });
  await expect(page.getByText(/还差：/)).toContainText('对外确认');
  await page
    .getByRole('textbox', { name: '意见', exact: true })
    .fill('同意延后');
  await page.getByLabel('确认人', { exact: true }).fill('虚构代表');
  const tries: { key: string | undefined; body: string | null }[] = [];
  await page.route('**/api/trpc/changeRequest.decide*', async (route) => {
    tries.push({
      key: route.request().headers()['idempotency-key'],
      body: route.request().postData(),
    });
    if (tries.length <= 2) await route.abort();
    else await route.continue();
  });
  await page.getByRole('button', { name: '拒绝', exact: true }).click();
  await expect(
    page
      .getByRole('group', { name: '拒绝操作' })
      .getByRole('button', { name: '重试' }),
  ).toBeVisible();
  await page.getByRole('button', { name: '批准', exact: true }).click();
  const retryApprove = page
    .getByRole('group', { name: '批准操作' })
    .getByRole('button', { name: '重试' });
  await expect(retryApprove).toBeVisible();
  const query = '**/api/trpc/changeRequest.get?*';
  await page.route(query, (r) => r.fulfill({ status: 503, body: '读取失败' }), {
    times: 1,
  });
  await page.evaluate(() =>
    window.dispatchEvent(new Event('visibilitychange')),
  );
  await page.getByRole('button', { name: '重新读取申请' }).click();
  await expect(
    page.getByRole('textbox', { name: '意见', exact: true }),
  ).toHaveValue('同意延后');
  await page
    .getByRole('textbox', { name: '意见', exact: true })
    .fill('另一个意见');
  await retryApprove.click();
  await expect(page.getByText('申请人自批', { exact: false })).toBeVisible();
  expect(tries).toHaveLength(3);
  expect(tries[0]?.key).toBeTruthy();
  expect(tries[1]?.key).toBeTruthy();
  expect(tries[1]?.key).not.toBe(tries[0]?.key);
  expect(tries[2]).toEqual(tries[1]);
  await expect(page.getByLabel('确认人', { exact: true })).toHaveValue(
    '虚构代表',
  );
  await page.getByLabel('确认日期').fill('2026-11-27');
  await page
    .getByRole('textbox', { name: '内容', exact: true })
    .fill('第三封邮件已确认');
  const records: { key: string | undefined; body: string | null }[] = [];
  await page.route(
    '**/api/trpc/changeRequest.recordExternalConfirmation*',
    async (r) => {
      records.push({
        key: r.request().headers()['idempotency-key'],
        body: r.request().postData(),
      });
      if (records.length === 1) {
        const response = await r.fetch();
        expect(response.ok()).toBe(true);
        await r.abort();
      } else await r.continue();
    },
  );
  await page.getByRole('button', { name: '登记对外确认', exact: true }).click();
  await page
    .getByRole('textbox', { name: '内容', exact: true })
    .fill('重试时另写的草稿');
  await page.getByRole('button', { name: '重试', exact: true }).click();
  expect(records).toHaveLength(2);
  expect(records[0]?.key).toBeTruthy();
  expect(records[1]).toEqual(records[0]);
  await expect(page.getByText('已生效', { exact: true })).toBeVisible();
  await expect(
    page.getByText('第三封邮件已确认', { exact: false }),
  ).toBeVisible();
  for (const path of ['/center/scopes', '/center/team']) {
    await page.goto(`/#${path}`);
    const change = page
      .getByRole('region', { name: '延期及变更' })
      .getByRole('listitem')
      .filter({ has: page.locator(`a[href="#/change-requests/${id}"]`) });
    await expect(change).toContainText('调整交期');
    await expect(change).toContainText('已生效');
  }
  await page.goto(`/#/scopes/${scopeId}`);
  const comparison = page.getByRole('region', { name: '原计划与实际对比' });
  await expect(
    comparison.getByRole('columnheader', { name: '原定（第 1 版）' }),
  ).toBeVisible();
  await expect(comparison.getByRole('row', { name: /目标/ })).toContainText(
    '分批交付',
  );
  await expect(comparison.getByText(/申请人自批/)).toBeVisible();
  await expect(
    comparison.getByRole('link', { name: '调整交期' }),
  ).toHaveAttribute('href', `#/change-requests/${id}`);
  const scopeHistory = page.getByRole('region', { name: '项目历史' });
  await expect(
    scopeHistory
      .getByRole('listitem')
      .filter({ hasText: '正式变更（第 2 版）' }),
  ).toContainText('原因：试制');
  await expect(
    scopeHistory.getByText('创建项目或版本', { exact: false }),
  ).toBeVisible();
  await page.route(
    '**/api/trpc/baseline.compare?*',
    (r) => r.fulfill({ status: 503, body: '读取失败' }),
    { times: 1 },
  );
  await page.getByRole('button', { name: '刷新工作项' }).click();
  await expect(comparison.getByRole('alert')).toBeVisible();
  await expect(
    scopeHistory.getByText('创建项目或版本', { exact: false }),
  ).toBeVisible();
  await comparison.getByRole('button', { name: '重新读取对比' }).click();
  await expect(
    comparison.getByRole('columnheader', { name: '实际', exact: true }),
  ).toBeVisible();
  await page.route(
    '**/api/trpc/scope.history?*',
    (r) => r.fulfill({ status: 503, body: '读取失败' }),
    { times: 1 },
  );
  await page.getByRole('button', { name: '刷新工作项' }).click();
  await expect(scopeHistory.getByRole('alert')).toBeVisible();
  await expect(comparison.getByText(/申请人自批/)).toBeVisible();
  await scopeHistory.getByRole('button', { name: '重新读取历史' }).click();
  await expect(scopeHistory.getByText('创建项目或版本')).toBeVisible();
  const removed = page.getByRole('link', { name: '已调出基线' });
  await expect(removed).toHaveAttribute('href', `#/change-requests/${id}`);
  const delivery = page.getByRole('region', { name: '项目交付' });
  await delivery.getByLabel('交付类型').selectOption('complete');
  await delivery.getByRole('button', { name: '预览交付' }).click();
  await expect(
    delivery.getByRole('heading', { name: '未覆盖的交付物（按当前基线）' }),
  ).toBeVisible();
  await expect(delivery.getByText('全部交付物已覆盖')).toBeVisible();
  await removed.click();
  await expect(page.getByText('已生效', { exact: true })).toBeVisible();
});

test('下游取消后保留本修订的决定，退出还差和操作列表', async ({ page }) => {
  const { owner, create } = await setup(page);
  const get = async (path: string, input: object) => {
    const response = await page.request.get(`/api/trpc/${path}`, {
      params: { input: JSON.stringify(input) },
    });
    expect(response.ok(), path).toBe(true);
    return (await response.json()).result.data;
  };
  const target = await create('scope.create', {
    kind: 'project',
    name: '试制计划',
    rootOwnerId: owner,
  });
  const downstream = await create('scope.create', {
    kind: 'project',
    name: '样件复核',
    rootOwnerId: owner,
  });
  const upstreamId = await create('workItem.create', {
    scopeId: target,
    type: 'deliverable',
    title: '试制样件',
    ownerId: owner,
  });
  const downstreamId = await create('workItem.create', {
    scopeId: downstream,
    type: 'task',
    title: '复核样件',
    ownerId: owner,
  });
  await create('dependency.create', { upstreamId, downstreamId });
  await create('baseline.confirm', {
    scopeId: target,
    expectedVersion: 1,
    externalItemIds: [],
    externalCommitments: [],
    resources: [],
  });
  const { content: draft } = await get('baseline.current', { scopeId: target });
  draft.deliverables[0].title = '调整后的试制样件';
  const id = await create('changeRequest.submit', {
    title: '调整试制样件',
    reason: '调整计划',
    impact: '复核样件',
    marksExternal: false,
    payload: {
      targets: [{ scopeId: target, draft }],
      moves: [],
      outstandingRemovals: [],
    },
  });
  const { currentRevisionId } = await get('changeRequest.get', { id });
  await create('changeRequest.decide', {
    id,
    revisionId: currentRevisionId,
    scopeId: downstream,
    kind: 'require_inclusion',
    comment: '请将复核样件纳入',
  });
  await create('scope.cancel', {
    id: downstream,
    expectedVersion: (await get('scope.get', { id: downstream })).version,
    reason: '取消复核计划',
  });
  const { decisions } = await get('changeRequest.get', { id });
  const [decision] = decisions;
  await page.goto(`/#/change-requests/${id}`);
  await expect(page.getByText(/^还差：/)).toHaveText('还差：试制计划批准');
  const history = page
    .getByRole('listitem')
    .filter({ hasText: '请将复核样件纳入' });
  await expect(history).toHaveCount(1);
  await expect(history).toContainText('要求纳入');
  await expect(history).toContainText(`${decision.actorName}（管理员）`);
  await expect(history.locator('time')).toHaveAttribute(
    'datetime',
    decision.createdAt,
  );
  await expect(
    page.getByRole('button', { name: /^(不受影响|要求纳入)$/ }),
  ).toHaveCount(0);
});

async function openPendingRecheck(page: Page) {
  const { owner, create } = await setup(page);
  const scopeId = await create('scope.create', {
    name: '虚构重验项目',
    kind: 'project',
    rootOwnerId: owner,
  });
  const deliverableId = await create('workItem.create', {
    scopeId,
    ownerId: owner,
    type: 'deliverable',
    title: '重验样件',
  });
  const revisionId = await create('deliverable.submitRevision', {
    deliverableId,
    kind: 'physical',
    label: '初版',
  });
  await create('deliverable.recordAcceptance', {
    revisionId,
    conclusion: 'pass',
    conditionResults: [],
  });
  await create('baseline.confirm', {
    scopeId,
    expectedVersion: 1,
    externalItemIds: [],
    externalCommitments: [],
    resources: [],
  });
  const get = async (path: string, input: object) =>
    (
      await (
        await page.request.get(`/api/trpc/${path}`, {
          params: { input: JSON.stringify(input) },
        })
      ).json()
    ).result.data;
  const { content: draft } = await get('baseline.current', { scopeId });
  draft.deliverables[0].conditions.push({ text: '包装完整' });
  const id = await create('changeRequest.submit', {
    title: '增补包装要求',
    reason: '防护',
    impact: '核对样件',
    marksExternal: false,
    payload: {
      targets: [{ scopeId, draft }],
      moves: [],
      outstandingRemovals: [],
    },
  });
  const request = await get('changeRequest.get', { id });
  await create('changeRequest.decide', {
    id,
    revisionId: request.currentRevisionId,
    scopeId,
    kind: 'approve',
  });
  await page.goto(`/#/workitems/${deliverableId}`);
  const panel = page.getByRole('region', { name: '交付物验收' });
  await expect(
    panel.getByText('验收条件已变更，待验收负责人决定是否重验'),
  ).toBeVisible();
  return panel;
}

test('刷新验收记录时工作项读取失败，可在原页重试并恢复维持原因', async ({
  page,
}) => {
  const panel = await openPendingRecheck(page);
  const reason = panel.getByLabel('维持原结论的原因');
  await reason.fill('试验报告中已有包装检查记录');
  await page.route(
    '**/api/trpc/workItem.get?*',
    (r) => r.fulfill({ status: 503, body: '读取失败' }),
    { times: 1 },
  );
  await panel.getByRole('button', { name: '刷新验收记录' }).click();
  const retry = page.getByRole('button', {
    name: '重新读取工作项',
    exact: true,
  });
  await expect(retry).toBeVisible();
  await retry.click();
  await expect(reason).toHaveValue('试验报告中已有包装检查记录');
});

test('重验读取失败后保留原因，两个决定独立重试并显示修订历史', async ({
  page,
}) => {
  const panel = await openPendingRecheck(page);
  const reason = panel.getByLabel('维持原结论的原因');
  await reason.fill('原报告已覆盖包装检查');
  await page.route(
    '**/api/trpc/deliverable.get?*',
    (r) => r.fulfill({ status: 503, body: '读取失败' }),
    { times: 1 },
  );
  const refresh = panel.getByRole('button', { name: '刷新验收记录' });
  await refresh.click();
  await expect(panel.getByRole('alert')).toBeVisible();
  await refresh.click();
  await expect(reason).toHaveValue('原报告已覆盖包装检查');
  const attempts: { key: string | undefined; body: string | null }[] = [];
  for (const path of ['keepConclusion', 'recordAcceptance']) {
    await page.route(`**/api/trpc/deliverable.${path}*`, async (r) => {
      attempts.push({
        key: r.request().headers()['idempotency-key'],
        body: r.request().postData(),
      });
      if (attempts.length <= 2) await r.abort();
      else await r.continue();
    });
  }
  await panel.getByRole('button', { name: '维持原结论', exact: true }).click();
  const keep = panel.getByRole('group', { name: '维持原结论' });
  await expect(keep.getByRole('button', { name: '重试' })).toBeVisible();
  await panel.getByRole('button', { name: '按新条件重验' }).click();
  await panel.getByLabel(/包装完整/).selectOption('met');
  await panel
    .getByRole('combobox', { name: '验收结论', exact: true })
    .selectOption('pass');
  await panel.getByRole('button', { name: '保存验收结论' }).click();
  await expect(panel.getByRole('button', { name: '重试' })).toHaveCount(2);
  await reason.fill('另一个原因草稿');
  await keep.getByRole('button', { name: '重试' }).click();
  await expect(
    panel.getByText(/维持原结论.*原报告已覆盖包装检查/),
  ).toBeVisible();
  expect(attempts).toHaveLength(3);
  expect(attempts[0]?.key).toBeTruthy();
  expect(attempts[1]?.key).toBeTruthy();
  expect(attempts[1]?.key).not.toBe(attempts[0]?.key);
  expect(attempts[2]).toEqual(attempts[0]);
});

test('AT-19 关闭 AI 时从建立项目走到里程碑关闭及对比', async ({
  page,
  baseURL,
}) => {
  // 完整建项、切换多名办理人、关闭和版本对比，保留每一步的原断言时限。
  test.slow();
  if (!baseURL) throw new Error('缺少 E2E 服务地址');
  await page.setViewportSize({ width: 1440, height: 960 });
  async function asMember(token: string, url: string) {
    await page
      .context()
      .addCookies([{ name: 'teamhub_session', value: token, url: baseURL }]);
    await page.goto(url);
    await page.reload();
  }
  async function query(path: string, input?: object) {
    const response = await page.request.get(`/api/trpc/${path}`, {
      params: input ? { input: JSON.stringify(input) } : {},
    });
    expect(response.ok(), path).toBe(true);
    return (await response.json()).result.data;
  }
  async function command(path: string, data: object) {
    const response = await page.request.post(`/api/trpc/${path}`, {
      data,
      headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
    });
    expect(response.ok(), path).toBe(true);
    return (await response.json()).result.data;
  }
  async function expectAiOff() {
    expect(await query('admin.aiSettings.get')).toContainEqual(
      expect.objectContaining({ key: 'ai_enabled', value: 'false' }),
    );
  }
  async function expectNoNetworkGraph() {
    for (const role of [
      'heading',
      'link',
      'button',
      'tab',
      'menuitem',
    ] as const)
      await expect(page.getByRole(role, { name: /依赖网络图/ })).toHaveCount(0);
  }

  const suffix = randomUUID().slice(0, 8);
  const projectTitle = `虚构 P0 验收项目-${suffix}`;
  const releaseTitle = `虚构试制版本-${suffix}`;
  const milestoneTitle = '样机验证里程碑';
  const goal = '验证试制样机';
  const scopeText = '覆盖台架试验';
  const acceptanceRequirements = '完成台架试验\n复核样机接线';
  const originalDate = '2027-04-01';
  const delayedDate = '2027-05-01';
  const rootSession = assetSessions.reviewer;
  const ownerLogin = 'fictional-plan-owner';
  const handlerLogin = 'fictional-plan-leader';
  const reviewerLogin = seed.other.login;

  await asMember(recordSessions.admin, '/#/scopes');
  await expectAiOff();
  await asMember(planSessions.owner, '/#/');
  const owner = await query('auth.me');
  await asMember(planSessions.leader, '/#/');
  const handler = await query('auth.me');
  await asMember(recordSessions.other, '/#/');
  const reviewer = await query('auth.me');
  await asMember(rootSession, '/#/scopes');
  const root = await query('auth.me');
  expect(root.roles).toEqual(['team_manager']);
  const product = await command('product.create', {
    name: `虚构试制产品-${suffix}`,
  });
  const release = await command('scope.create', {
    kind: 'release',
    productId: product.id,
    rootOwnerId: root.id,
    name: releaseTitle,
  });

  // AT-19 第 1 步，根负责人从页面建项目，填写目标、范围，关联版本并确认基线。
  await page.getByRole('button', { name: '新建项目或版本' }).click();
  await page.getByLabel('名称', { exact: true }).fill(projectTitle);
  await page.getByLabel('搜索根负责人', { exact: true }).fill(root.loginName);
  await page.getByLabel('根负责人', { exact: true }).selectOption(root.id);
  await page.getByLabel('目标', { exact: true }).fill(goal);
  await page
    .getByRole('textbox', { name: '范围', exact: true })
    .fill(scopeText);
  await page
    .getByRole('textbox', { name: '主要验收要求', exact: true })
    .fill(acceptanceRequirements);
  await page.getByRole('button', { name: '创建', exact: true }).click();
  await expect(page.getByRole('heading', { name: projectTitle })).toBeVisible();
  const projectUrl = page.url();
  const projectId = new URL(projectUrl).hash.split('/').at(-1);
  if (!projectId) throw new Error('缺少项目 ID');
  await expect(
    page.getByText(`范围：${scopeText}`, { exact: true }),
  ).toBeVisible();
  const links = page.getByRole('region', { name: '版本关联与引用' });
  await links.getByLabel('搜索版本').fill(releaseTitle);
  await links.getByLabel('关联版本', { exact: true }).selectOption(release.id);
  await links.getByRole('button', { name: '关联版本', exact: true }).click();
  await expect(links.getByText('版本已关联', { exact: true })).toBeVisible();
  for (const user of [owner, handler, reviewer])
    await command('scope.addMember', { scopeId: projectId, userId: user.id });

  function row(title: string) {
    return page
      .getByRole('treegrid', { name: '工作项树' })
      .getByRole('row')
      .filter({ hasText: title });
  }
  async function createItem(
    type: 'milestone' | 'work_package' | 'task' | 'deliverable',
    title: string,
    parent?: string,
  ) {
    await page.getByRole('button', { name: '新建工作项' }).click();
    const dialog = page.getByRole('dialog', { name: '新建工作项' });
    await dialog.getByLabel('工作项类型').selectOption(type);
    await dialog.getByLabel('标题').fill(title);
    await dialog.getByLabel('搜索负责人', { exact: true }).fill(ownerLogin);
    await dialog.getByLabel('负责人', { exact: true }).selectOption(owner.id);
    if (type === 'milestone') {
      await dialog.getByLabel('搜索验收负责人').fill(reviewerLogin);
      await dialog
        .getByLabel('验收负责人', { exact: true })
        .selectOption(reviewer.id);
      await dialog.getByLabel('计划到期').fill(originalDate);
    }
    if (parent)
      await dialog.getByLabel('父工作项').selectOption({ label: parent });
    await dialog.getByRole('button', { name: '保存工作项' }).click();
    await expect(dialog).toBeHidden();
    const href = await row(title)
      .getByRole('link', { name: '详情', exact: true })
      .getAttribute('href');
    if (!href) throw new Error(`缺少${title}详情链接`);
    return new URL(href, projectUrl).href;
  }
  const milestoneUrl = await createItem('milestone', milestoneTitle);
  const baseline = page.getByRole('region', { name: '基线', exact: true });
  await baseline.getByRole('button', { name: '确认基线', exact: true }).click();
  await expect(
    baseline.getByRole('heading', { name: '第 1 版', exact: true }),
  ).toBeVisible();
  await expect(baseline).toContainText(goal);
  await expect(baseline).toContainText(scopeText);
  await expect(baseline).toContainText('复核样机接线');
  await expect(baseline).toContainText(originalDate);
  await expectNoNetworkGraph();

  // AT-19 第 2 步，建立工作包、任务、交付物和完成型、验收型依赖。
  const packageTitle = '台架工作包';
  const taskTitle = '准备试制台架';
  const deliverableTitle = '试制样机';
  const downstreamTitle = '样机试装';
  await createItem('work_package', packageTitle, milestoneTitle);
  const taskUrl = await createItem('task', taskTitle, packageTitle);
  const deliverableUrl = await createItem(
    'deliverable',
    deliverableTitle,
    taskTitle,
  );
  const downstreamUrl = await createItem('task', downstreamTitle, packageTitle);
  const taskId = new URL(taskUrl).hash.split('/').at(-1);
  const deliverableId = new URL(deliverableUrl).hash.split('/').at(-1);
  if (!taskId || !deliverableId) throw new Error('缺少前置工作项 ID');
  const dependency = (upstream: string) =>
    page
      .getByRole('region', { name: '前置依赖', exact: true })
      .getByRole('listitem')
      .filter({ hasText: upstream });
  async function addDependency(
    url: string,
    upstream: string,
    upstreamId: string,
    kind: 'completion' | 'acceptance',
  ) {
    await page.goto(url);
    const panel = page.getByRole('region', { name: '工作项依赖' });
    await panel.getByLabel('依赖类型').selectOption(kind);
    await panel.getByLabel('前置工作项').selectOption(upstreamId);
    await panel.getByRole('button', { name: '新增前置依赖' }).click();
    await expect(dependency(upstream)).toContainText(
      kind === 'completion' ? '完成型' : '验收型',
    );
    await expect(dependency(upstream)).toContainText('未满足');
  }
  await addDependency(deliverableUrl, taskTitle, taskId, 'completion');
  await addDependency(
    downstreamUrl,
    deliverableTitle,
    deliverableId,
    'acceptance',
  );
  await expectNoNetworkGraph();

  // AT-19 第 3 步，成员连续两天填写记录，负责人可在该项目的每日结构化汇总查看。
  for (const [date, text] of [
    ['2026-11-23', `盘点试制台架-${suffix}`],
    ['2026-11-24', `完成样机台架接线-${suffix}`],
  ] as const) {
    await asMember(planSessions.owner, '/#/records');
    await page.getByLabel('工作日期', { exact: true }).fill(date);
    await page.getByRole('button', { name: '新增', exact: true }).click();
    const rows = page.getByRole('group', { name: '工作记录行', exact: true });
    const id = await rows
      .last()
      .getByLabel('做了什么', { exact: true })
      .getAttribute('id');
    const record = rows.filter({ has: page.locator(`[id="${id}"]`) });
    await record.getByText('按项目逐级选择').click();
    await record
      .getByLabel('关联我的任务', { exact: true })
      .selectOption(taskId);
    await record.getByLabel('做了什么', { exact: true }).fill(text);
    await record.getByRole('button', { name: '保存本行', exact: true }).click();
    await expect(record.getByRole('status')).toHaveText('已保存');
    await asMember(
      rootSession,
      `/#/summaries/${date}?view=scope&id=${projectId}`,
    );
    const records = page.getByRole('region', { name: '工作记录' });
    await records
      .locator('summary')
      .filter({ hasText: '查看依据记录' })
      .click();
    await expect(records.getByText(text, { exact: true })).toBeVisible();
  }

  // AT-19 第 4 步，登记阻塞，处理人从通知进入并关闭事项。
  const blockerTitle = `台架夹具未到-${suffix}`;
  await asMember(planSessions.owner, '/#/risks');
  await page.getByRole('button', { name: '登记事项' }).click();
  const riskDialog = page.getByRole('dialog');
  await riskDialog.getByLabel('类型', { exact: true }).selectOption('blocker');
  await riskDialog.getByLabel('标题', { exact: true }).fill(blockerTitle);
  await riskDialog.getByLabel('搜索处理负责人').fill(handlerLogin);
  await riskDialog
    .getByLabel('处理负责人', { exact: true })
    .selectOption(handler.id);
  await riskDialog.getByLabel('搜索关联项目或版本').fill(projectTitle);
  await riskDialog
    .getByLabel('关联项目或版本', { exact: true })
    .selectOption(projectId);
  await riskDialog.getByLabel('关联工作项或里程碑').selectOption(taskId);
  await riskDialog
    .getByRole('button', { name: '添加关联', exact: true })
    .click();
  await riskDialog.getByRole('button', { name: '登记', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: blockerTitle, exact: true }),
  ).toBeVisible();
  await asMember(planSessions.leader, '/#/notifications');
  await page
    .getByRole('link', { name: `请处理：${blockerTitle}`, exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: blockerTitle, exact: true }),
  ).toBeVisible();
  await page.getByLabel('关闭结果', { exact: true }).fill('夹具到货并安装');
  await page.getByRole('button', { name: '关闭事项', exact: true }).click();
  await expect(
    page.getByText('当前状态：已关闭', { exact: true }),
  ).toBeVisible();

  // AT-19 第 5 步，发起推迟里程碑的变更，根负责人批准后生成第 2 版。
  await asMember(planSessions.owner, projectUrl);
  await page.getByRole('link', { name: '发起变更申请' }).click();
  await page.getByLabel('申请标题').fill(`推迟样机验证-${suffix}`);
  await page.getByLabel('申请原因').fill('试制样机需要补测');
  await page.getByLabel('影响说明').fill('推迟里程碑一个月');
  await page.getByLabel('计划日期', { exact: true }).fill(delayedDate);
  await page.getByRole('button', { name: '提交申请', exact: true }).click();
  await expect(page.getByText('待决', { exact: true })).toBeVisible();
  await asMember(rootSession, page.url());
  await page.getByRole('button', { name: '批准', exact: true }).click();
  await expect(page.getByText('已生效', { exact: true })).toBeVisible();
  await page.goto(projectUrl);
  await expect(
    baseline.getByRole('heading', { name: '第 2 版', exact: true }),
  ).toBeVisible();

  // AT-19 第 6 步，提交修订并由验收负责人验收，验收型依赖显示已满足。
  await asMember(planSessions.owner, projectUrl);
  await row(taskTitle).getByLabel(`调整${taskTitle}状态`).selectOption('done');
  await expect(
    row(taskTitle).getByRole('gridcell', { name: '已完成', exact: true }),
  ).toBeVisible();
  await page.goto(deliverableUrl);
  await expect(dependency(taskTitle)).toContainText('已满足');
  const acceptance = page.getByRole('region', { name: '交付物验收' });
  await acceptance.getByLabel('修订类型').selectOption('physical');
  await acceptance.getByLabel('修订名称').fill('试制样机第一版');
  await acceptance.getByRole('button', { name: '提交修订' }).click();
  await expect(acceptance.getByLabel('当前验收状态')).toHaveText('已提交');
  await asMember(recordSessions.other, deliverableUrl);
  await acceptance.getByRole('button', { name: '记录验收结论' }).click();
  await acceptance
    .getByRole('combobox', { name: '验收结论', exact: true })
    .selectOption('pass');
  await acceptance.getByRole('button', { name: '保存验收结论' }).click();
  await expect(acceptance.getByLabel('当前验收状态')).toHaveText('验收通过');
  await page.goto(downstreamUrl);
  await expect(dependency(deliverableTitle)).toContainText('已满足');

  // AT-19 第 7 步，里程碑负责人申请，验收负责人和根负责人分别确认后关闭。
  await asMember(planSessions.owner, milestoneUrl);
  const closing = page.getByRole('region', { name: '里程碑关闭', exact: true });
  await closing.getByRole('button', { name: '申请关闭', exact: true }).click();
  await expect(closing.getByText('关闭申请中', { exact: true })).toBeVisible();
  await asMember(recordSessions.other, milestoneUrl);
  await closing.getByRole('button', { name: '确认关闭', exact: true }).click();
  await expect(closing).toContainText('验收负责人已确认');
  await expect(closing.getByText('关闭申请中', { exact: true })).toBeVisible();
  await asMember(rootSession, milestoneUrl);
  await closing.getByRole('button', { name: '确认关闭', exact: true }).click();
  await expect(closing).toContainText('根负责人已确认');
  await expect(closing.getByText('已关闭', { exact: true })).toBeVisible();
  await expectNoNetworkGraph();

  // AT-19 第 8 步，对比区显示三列、日期和关闭结果，项目历史可追溯。
  await page.goto(projectUrl);
  const comparison = page.getByRole('region', { name: '原计划与实际对比' });
  for (const name of ['原定（第 1 版）', '当前批准', '实际'])
    await expect(
      comparison.getByRole('columnheader', { name, exact: true }).first(),
    ).toBeVisible();
  const comparedMilestone = comparison
    .getByRole('row')
    .filter({ hasText: milestoneTitle });
  for (const value of [originalDate, delayedDate, '已关闭'])
    await expect(comparedMilestone).toContainText(value);
  const history = page.getByRole('region', { name: '项目历史' });
  await expect(
    history.getByText('创建项目或版本', { exact: true }),
  ).toBeVisible();
  await expect(
    history
      .getByRole('listitem')
      .filter({ hasText: '确认初始基线（第 1 版）' }),
  ).toBeVisible();
  await expect(
    history.getByRole('listitem').filter({ hasText: '正式变更（第 2 版）' }),
  ).toBeVisible();
  await expectNoNetworkGraph();
  await asMember(recordSessions.admin, projectUrl);
  await expectAiOff();
});
