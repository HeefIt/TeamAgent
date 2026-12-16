import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { assetSessions } from './assets-fixture.js';
import { webOrigin } from './origin.js';
import { planSessions, recordSessions, seed } from './seed.js';

test('里程碑关闭清单提示多负责人事项需管理员判定，并能跳转办理', async ({
  page,
}) => {
  const { create, ownerId } = await setupAdmin(page);
  const reviewer = await create('org.createUser', {
    displayName: '虚构验收人',
    loginName: `review-${randomUUID()}`,
  });
  const scopeId = await create('scope.create', {
    kind: 'project',
    name: '虚构共用问题',
    rootOwnerId: ownerId,
  });
  const makeMilestone = (acceptanceOwnerId: string) =>
    create('workItem.create', {
      scopeId,
      ownerId,
      acceptanceOwnerId,
      type: 'milestone',
      title: '虚构里程碑',
    });
  const first = await makeMilestone(ownerId);
  const second = await makeMilestone(reviewer);
  const riskId = await create('risk.create', {
    kind: 'issue',
    title: '共用事项',
    handlerId: ownerId,
    links: [first, second].map((workItemId) => ({ scopeId, workItemId })),
  });
  await page.goto(`/#/workitems/${first}`);
  const row = page
    .getByRole('region', { name: '里程碑关闭', exact: true })
    .getByRole('listitem')
    .filter({ hasText: '共用事项' });
  await expect(row).toContainText(
    '关联了多个验收负责人不同的里程碑，需管理员判定',
  );
  await row.getByRole('link', { name: '判定', exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/risks/${riskId}$`));
  await page.getByRole('button', { name: '判定阻断关闭', exact: true }).click();
  await expect(page.getByText(/当前判定：阻断关闭/)).toBeVisible();
});

test('工作中心的待验收待办可以跳转到对应交付物详情', async ({ page }) => {
  const { create, ownerId } = await setupAdmin(page);
  const scopeId = await create('scope.create', {
    kind: 'project',
    rootOwnerId: ownerId,
    name: '虚构待验收项目',
  });
  const title = `虚构待验收样件-${randomUUID()}`;
  const id = await create('workItem.create', {
    scopeId,
    type: 'deliverable',
    ownerId,
    title,
  });
  await create('deliverable.submitRevision', {
    deliverableId: id,
    label: '虚构提交版',
    kind: 'physical',
  });
  await page.goto('/#/');
  const todo = page
    .getByRole('region', { name: '我的待办' })
    .getByRole('listitem')
    .filter({ hasText: title });
  await expect(todo.getByText('待验收', { exact: true })).toBeVisible();
  await todo.getByRole('link', { name: title }).click();
  await expect(page).toHaveURL(new RegExp(`/workitems/${id}$`));
  await expect(page.getByRole('region', { name: '交付物验收' })).toContainText(
    '虚构提交版',
  );
});

test('里程碑负责人申请关闭，验收负责人和根负责人分别确认后显示已关闭', async ({
  page,
  browser,
}) => {
  const { create } = await setupAdmin(page);
  const session = async (value: string) => {
    const context = await browser.newContext({
      baseURL: webOrigin,
    });
    await context.addCookies([
      { name: 'teamhub_session', value, url: webOrigin },
    ]);
    const me = await context.request.get('/api/trpc/auth.me');
    expect(me.ok()).toBe(true);
    return {
      context,
      page: await context.newPage(),
      id: (await me.json()).result.data.id as string,
    };
  };
  const reviewer = await session(recordSessions.other);
  const root = await session(planSessions.owner);
  try {
    const scopeId = await create('scope.create', {
      kind: 'project',
      rootOwnerId: root.id,
      name: '虚构验收项目',
    });
    const id = await create('workItem.create', {
      type: 'milestone',
      scopeId,
      ownerId: reviewer.id,
      acceptanceOwnerId: reviewer.id,
      title: '虚构阶段验收',
    });
    const url = `/#/workitems/${id}`;
    const panel = (p: Page) =>
      p.getByRole('region', { name: '里程碑关闭', exact: true });
    await reviewer.page.goto(url);
    const review = panel(reviewer.page);
    await review.getByRole('button', { name: '申请关闭', exact: true }).click();
    await expect(review).toContainText('关闭申请中');
    await review.getByRole('button', { name: '确认关闭', exact: true }).click();
    await expect(review).toContainText('验收负责人已确认');
    await root.page.goto(url);
    await panel(root.page)
      .getByRole('button', { name: '确认关闭', exact: true })
      .click();
    await expect(panel(root.page)).toContainText('已关闭');
    await reviewer.page.reload();
    await expect(review).toContainText('已关闭');
  } finally {
    await Promise.all([root.context.close(), reviewer.context.close()]);
  }
});

test('依赖面板创建条件型和验收型依赖，确认条件并复核依据修订', async ({
  page,
}) => {
  const { create, ownerId } = await setupAdmin(page);
  const scopeId = await create('scope.create', {
    rootOwnerId: ownerId,
    kind: 'project',
    name: `虚构依赖项目-${randomUUID()}`,
  });
  const recipientId = await create('org.createUser', {
    displayName: '虚构装运负责人',
    loginName: `shipment-${randomUUID()}`,
  });
  const item = (
    title: string,
    type: 'task' | 'deliverable',
    personId = ownerId,
  ) => create('workItem.create', { ownerId: personId, scopeId, title, type });
  const incoming = await item('虚构入库', 'task');
  const sample = await item('虚构样件', 'deliverable');
  const shipment = await item('虚构装运', 'task', recipientId);
  const submit = (label: string) =>
    create('deliverable.submitRevision', {
      deliverableId: sample,
      label,
      kind: 'physical',
    });
  const r1 = await submit('样件初版');
  await create('deliverable.recordAcceptance', {
    revisionId: r1,
    conclusion: 'pass',
    conditionResults: [],
  });
  await page.goto(`/#/workitems/${shipment}`);
  const panel = page.getByRole('region', { name: '工作项依赖' });
  const list = panel.getByRole('region', { name: '前置依赖' });
  await panel.getByLabel('依赖类型').selectOption('condition');
  await panel.getByLabel('前置工作项').selectOption(incoming);
  await panel.getByLabel('条件内容').fill('已核对入库单');
  await panel.getByLabel('指定其他确认人', { exact: false }).check();
  await panel.getByLabel('搜索确认人').fill('虚构装运负责人');
  await panel
    .getByRole('combobox', { name: '确认人', exact: true })
    .selectOption(recipientId);
  await panel.getByRole('button', { name: '新增前置依赖' }).click();
  const condition = list.getByRole('listitem').filter({ hasText: '虚构入库' });
  await expect(condition).toContainText('条件型');
  await expect(condition).toContainText('已核对入库单');
  await expect(condition).toContainText('确认人：虚构装运负责人');
  await condition.getByRole('button', { name: '确认满足' }).click();
  await condition.getByLabel('确认依据').fill('已收到入库单');
  await condition.getByRole('button', { name: '保存确认' }).click();
  await expect(condition).toContainText('已满足');
  await panel.getByLabel('依赖类型').selectOption('acceptance');
  await panel.getByLabel('前置工作项').selectOption(sample);
  await panel.getByRole('button', { name: '新增前置依赖' }).click();
  const acceptance = list.getByRole('listitem').filter({ hasText: '虚构样件' });
  await expect(acceptance).toContainText('样件初版');
  await acceptance.getByRole('link', { name: '虚构样件' }).click();
  const successors = panel.getByRole('region', { name: '后续依赖' });
  await expect(successors).toContainText('样件初版');
  const deliverable = page.getByRole('region', { name: '交付物验收' });
  await deliverable.getByLabel('修订类型').selectOption('physical');
  await deliverable.getByLabel('修订名称').fill('样件第二版');
  await deliverable.getByRole('button', { name: '提交修订' }).click();
  await expect(successors).toContainText('待复核');
  await successors.getByRole('link', { name: '虚构装运' }).click();
  await expect(acceptance).toContainText('待复核');
  await acceptance.getByRole('button', { name: '保持', exact: true }).click();
  await acceptance.getByLabel('复核依据').fill('初版仍适用');
  await acceptance.getByRole('button', { name: '保存复核' }).click();
  await expect(acceptance).not.toContainText('待复核');
  await expect(acceptance).toContainText('样件初版');
  await submit('样件第三版');
  await panel.getByRole('button', { name: '刷新依赖' }).click();
  await acceptance.getByRole('button', { name: '改为未满足' }).click();
  await acceptance.getByLabel('复核依据').fill('改为等待新版');
  await acceptance.getByRole('button', { name: '保存复核' }).click();
  await expect(acceptance).toContainText('未满足');
  await expect(acceptance).not.toContainText('样件初版');
});

async function setupAdmin(page: Page) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.admin,
      url: webOrigin,
    },
  ]);
  const me = await page.request.get('/api/trpc/auth.me');
  expect(me.ok()).toBe(true);
  const ownerId = (await me.json()).result.data.id;
  async function create(path: string, data: object) {
    const response = await page.request.post(`/api/trpc/${path}`, {
      data,
      headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
    });
    expect(response.ok(), path).toBe(true);
    return (await response.json()).result.data.id as string;
  }
  return { create, ownerId };
}

test('项目取消后可查看已有修订和条件，办理入口隐藏', async ({ page }) => {
  const { create, ownerId } = await setupAdmin(page);
  const scopeId = await create('scope.create', {
    kind: 'project',
    name: '虚构取消项目',
    rootOwnerId: ownerId,
  });
  const item = await create('workItem.create', {
    scopeId,
    ownerId,
    type: 'deliverable',
    title: '虚构验收样件',
  });
  const m = await create('workItem.create', {
    scopeId,
    ownerId,
    type: 'milestone',
    title: '虚构收尾阶段',
    acceptanceOwnerId: ownerId,
  });
  const revisionId = await create('deliverable.submitRevision', {
    deliverableId: item,
    label: '原样件',
    kind: 'physical',
  });
  await create('deliverable.recordAcceptance', {
    revisionId,
    conclusion: 'pass',
    conditionResults: [],
  });
  await create('condition.create', {
    scopeId,
    workItemId: item,
    kind: 'deliverable',
    text: '虚构验收条件',
  });
  await create('deliverable.submitRevision', {
    deliverableId: item,
    label: '第二件样件',
    kind: 'physical',
  });
  await create('scope.cancel', {
    id: scopeId,
    expectedVersion: 1,
    reason: '虚构取消原因',
  });
  await page.goto(`/#/workitems/${item}`);
  const delivery = page.getByRole('region', { name: '交付物验收' });
  await expect(delivery.getByRole('article', { name: '原样件' })).toContainText(
    '验收通过',
  );
  await expect(delivery).toContainText('第二件样件');
  for (const name of [
    '提交修订',
    '引用版本修订',
    '开始验收',
    '记录验收结论',
    '更正',
  ])
    await expect(
      delivery.getByRole('button', { name, exact: true }),
    ).toHaveCount(0);
  const conditions = page.getByRole('region', {
    name: '验收条件',
    exact: true,
  });
  await expect(conditions).toContainText('虚构验收条件');
  for (const name of ['新增条件', '修改', '停用'])
    await expect(
      conditions.getByRole('button', { name, exact: true }),
    ).toHaveCount(0);
  await page.goto(`/#/workitems/${m}`);
  const close = page.getByRole('region', { name: '里程碑关闭', exact: true });
  await expect(close).toContainText('未申请关闭');
  await expect(
    close.getByRole('button', { name: '申请关闭', exact: true }),
  ).toHaveCount(0);
});

test('AT-16 版本负责人从发布记录登记问题，再从详情返回原记录', async ({
  page,
}) => {
  const { create } = await setupAdmin(page);
  const productId = await create('product.create', { name: '虚构签收产品' });
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.other,
      url: webOrigin,
    },
  ]);
  const me = await page.request.get('/api/trpc/auth.me');
  const rootOwnerId = (await me.json()).result.data.id;
  await setupAdmin(page);
  const id = await create('scope.create', {
    kind: 'release',
    name: '虚构 V1.0',
    rootOwnerId,
    productId,
  });
  await create('scope.activate', { id, expectedVersion: 1 });
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.other,
      url: webOrigin,
    },
  ]);
  const record = await create('delivery.publishRelease', {
    releaseId: id,
    expectedVersion: 2,
    conditionResults: [],
    note: '保留签收说明',
  });
  await page.goto(`/#/scopes/${id}`);
  const history = page.getByRole('region', { name: '发布记录' });
  await history.getByRole('button', { name: '登记问题' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog.getByLabel('类型', { exact: true })).toHaveValue('issue');
  await dialog.getByLabel('标题', { exact: true }).fill('虚构包装破损');
  await dialog.getByLabel('搜索处理负责人').fill(seed.other.login);
  await dialog
    .getByLabel('处理负责人', { exact: true })
    .selectOption(rootOwnerId);
  await dialog.getByRole('button', { name: '登记', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: '虚构包装破损' }),
  ).toBeVisible();
  await page.getByRole('link', { name: /虚构 V1.0.*发布记录/ }).click();
  await expect(page).toHaveURL(new RegExp(record));
  await expect(history).toContainText('保留签收说明');
  await expect(
    history.getByRole('link', { name: '虚构包装破损' }),
  ).toBeVisible();
});

test('管理员逐条判定发布条件并发布版本，记录保留判定和备注', async ({
  page,
}) => {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.other,
      url: webOrigin,
    },
  ]);
  const me = await page.request.get('/api/trpc/auth.me');
  expect(me.ok()).toBe(true);
  const rootOwnerId = (await me.json()).result.data.id;
  const { create } = await setupAdmin(page);
  const productId = await create('product.create', { name: '虚构发布产品' });
  const id = await create('scope.create', {
    kind: 'release',
    name: '虚构发布版本',
    rootOwnerId,
    productId,
  });
  await page.goto(`/#/scopes/${id}`);
  const panel = page.getByRole('region', { name: '版本发布', exact: true });
  await expect(panel.getByRole('heading', { name: '发布条件' })).toBeVisible();
  const submit = panel.getByRole('button', { name: '确认发布' });
  await expect(submit).toHaveCount(0);
  for (const text of ['清单已核对', '样件已齐备']) {
    await panel.getByLabel('新增条件内容').fill(text);
    await panel.getByRole('button', { name: '新增条件' }).click();
    await expect(
      panel.getByRole('listitem').filter({ hasText: text }),
    ).toBeVisible();
  }
  await page.getByRole('button', { name: '启动版本' }).click();
  await panel
    .getByRole('combobox', { name: '清单已核对', exact: true })
    .selectOption('met');
  await expect(submit).toBeDisabled();
  const sample = panel.getByRole('combobox', {
    name: '样件已齐备',
    exact: true,
  });
  await sample.selectOption('unmet');
  await expect(submit).toBeDisabled();
  await sample.selectOption('met');
  await panel.getByLabel('发布备注').fill('待复核备注');
  const path = '**/api/trpc/delivery.publishRelease';
  await page.route(path, (route) => route.abort('failed'));
  await submit.click();
  const retry = panel.getByRole('button', { name: '重试' });
  await expect(retry).toBeVisible();
  await panel.getByLabel('发布备注').fill('已完成发布复核');
  await expect(retry).toHaveCount(0);
  await page.unroute(path);
  await submit.click();
  await expect(page.getByText(/版本 · 已发布 · 根负责人/)).toBeVisible();
  const history = panel.getByRole('region', { name: '发布记录' });
  await expect(history).toContainText('已完成发布复核');
  await expect(history).toContainText('管理员');
  await expect(history).toContainText('清单已核对');
  await expect(history).toContainText('样件已齐备');
  await expect(history.getByText('已满足', { exact: false })).toHaveCount(2);
  await expect(submit).toHaveCount(0);
  await expect(panel.getByLabel('新增条件内容')).toHaveCount(0);
});

test('另一会话发布版本后，刷新工作项同步更新版本状态、发布记录和条件编辑入口', async ({
  page,
  browser,
}) => {
  const { create } = await setupAdmin(page);
  const root = await browser.newContext({ baseURL: webOrigin });
  try {
    await root.addCookies([
      {
        name: 'teamhub_session',
        value: recordSessions.other,
        url: webOrigin,
      },
    ]);
    const me = await root.request.get('/api/trpc/auth.me');
    expect(me.ok()).toBe(true);
    const productId = await create('product.create', { name: '虚构刷新产品' });
    const id = await create('scope.create', {
      kind: 'release',
      name: '虚构刷新版本',
      productId,
      rootOwnerId: (await me.json()).result.data.id,
    });
    await create('condition.create', {
      scopeId: id,
      workItemId: null,
      kind: 'release',
      text: '样件已复核',
    });
    await create('scope.activate', { id, expectedVersion: 1 });
    const url = `/#/scopes/${id}`;
    await page.goto(url);
    const panel = page.getByRole('region', { name: '版本发布', exact: true });
    const history = panel.getByRole('region', { name: '发布记录' });
    const edit = panel.getByRole('button', { name: '修改', exact: true });
    await expect(page.getByText(/版本 · 进行中 · 根负责人/)).toBeVisible();
    await expect(history).toContainText('暂无发布记录');
    await expect(edit).toBeVisible();

    const publisher = await root.newPage();
    await publisher.goto(url);
    await publisher
      .getByRole('combobox', { name: '样件已复核', exact: true })
      .selectOption('met');
    await publisher.getByLabel('发布备注').fill('根负责人已复核样件');
    await publisher.getByRole('button', { name: '确认发布' }).click();
    await expect(publisher.getByText(/版本 · 已发布 · 根负责人/)).toBeVisible();

    await page.getByRole('button', { name: '刷新工作项' }).click();
    await expect(page.getByText(/版本 · 已发布 · 根负责人/)).toBeVisible();
    await expect(history).toContainText('根负责人已复核样件');
    await expect(history).toContainText('样件已复核');
    await expect(edit).toHaveCount(0);
    await expect(panel.getByRole('button', { name: '停用' })).toHaveCount(0);
    await expect(panel.getByLabel('新增条件内容')).toHaveCount(0);
  } finally {
    await root.close();
  }
});

test('管理员逐角色按例外确认，修改原因或切换决定后不能重发旧请求', async ({
  page,
}) => {
  const { create, ownerId } = await setupAdmin(page);
  const scopeId = await create('scope.create', {
    kind: 'project',
    rootOwnerId: ownerId,
    name: '虚构例外审查',
  });
  const milestoneId = await create('workItem.create', {
    scopeId,
    type: 'milestone',
    ownerId,
    acceptanceOwnerId: ownerId,
    title: '虚构试制阶段',
  });
  await create('condition.create', {
    scopeId,
    workItemId: milestoneId,
    kind: 'milestone_required',
    text: '装配完毕',
  });
  await page.goto(`/#/workitems/${milestoneId}`);
  const panel = page.getByRole('region', { name: '里程碑关闭', exact: true });
  await panel.getByRole('button', { name: '申请关闭', exact: true }).click();
  const confirm = panel.getByRole('button', { name: '确认关闭', exact: true });
  await panel.getByLabel('根负责人', { exact: true }).check();
  await confirm.click();
  await expect(panel).toContainText('根负责人已确认');
  await panel.getByLabel('验收负责人', { exact: true }).check();
  await panel
    .getByRole('combobox', { name: '装配完毕', exact: true })
    .selectOption('unmet');
  await panel.getByLabel('例外关闭', { exact: true }).check();
  await panel.getByLabel('例外原因').fill('已有后续检查安排');
  await confirm.click();
  await expect(panel).toContainText('根负责人需按例外重新确认');
  const retry = panel.getByRole('button', { name: '重试', exact: true });
  const attempts: { key: string; data: unknown }[] = [];
  await page.route('**/api/trpc/milestone.decideClose', async (route) => {
    const req = route.request();
    attempts.push({
      key: req.headers()['idempotency-key'] ?? '',
      data: req.postDataJSON(),
    });
    if (attempts.length <= 3) await route.abort('failed');
    else await route.continue();
  });
  await panel.getByLabel('根负责人', { exact: true }).check();
  await panel.getByLabel('例外关闭', { exact: true }).check();
  await panel.getByLabel('例外原因').fill('接受后续跟踪');
  await confirm.click();
  await retry.click();
  await expect(retry).toBeEnabled();
  expect(attempts[1]).toEqual(attempts[0]);
  await panel.getByLabel('例外原因').fill('调整跟踪安排');
  await expect(retry).toHaveCount(0);
  await confirm.click();
  await expect(retry).toBeVisible();
  await panel.getByLabel('关闭申请操作').selectOption('return');
  await expect(retry).toHaveCount(0);
  await panel.getByLabel('关闭申请操作').selectOption('confirm');
  await panel.getByLabel('根负责人', { exact: true }).check();
  await panel.getByLabel('例外关闭', { exact: true }).check();
  await panel.getByLabel('例外原因').fill('接受后续跟踪');
  await confirm.click();
  await expect(panel).toContainText('已关闭');
  expect(new Set(attempts.map((a) => a.key)).size).toBe(3);
});

test('复核重试只重发本次决定和依据，重新填写使用新幂等键', async ({ page }) => {
  const { create, ownerId } = await setupAdmin(page);
  const scopeId = await create('scope.create', {
    rootOwnerId: ownerId,
    kind: 'project',
    name: `虚构复核重试-${randomUUID()}`,
  });
  const task = (title: string) =>
    create('workItem.create', { ownerId, scopeId, title, type: 'task' });
  const upstreamId = await task('虚构试制');
  const downstreamId = await task('虚构交接');
  await create('dependency.create', { upstreamId, downstreamId });
  await create('workItem.setStatus', {
    id: upstreamId,
    expectedVersion: 1,
    status: 'done',
  });
  await create('workItem.setStatus', {
    id: upstreamId,
    expectedVersion: 2,
    status: 'in_progress',
  });
  const requests: { keep: boolean; basis: string; key: string }[] = [];
  await page.route('**/api/trpc/dependency.resolveReview', async (route) => {
    const req = route.request();
    const { keep, basis } = req.postDataJSON();
    requests.push({ keep, basis, key: req.headers()['idempotency-key'] ?? '' });
    if (requests.length <= 3) await route.abort('failed');
    else await route.continue();
  });
  await page.goto(`/#/workitems/${downstreamId}`);
  const row = page
    .getByRole('region', { name: '前置依赖' })
    .getByRole('listitem');
  const retry = row.getByRole('button', { name: '重试', exact: true });
  const save = row.getByRole('button', { name: '保存复核' });
  const basis = row.getByLabel('复核依据');
  await row.getByRole('button', { name: '保持', exact: true }).click();
  await basis.fill('仍采用初版');
  await save.click();
  await retry.click();
  await expect.poll(() => requests.length).toBe(2);
  await expect(retry).toBeEnabled();
  expect(requests[0]).toEqual({
    keep: true,
    basis: '仍采用初版',
    key: expect.stringMatching(/\S/),
  });
  expect(requests[1]).toEqual(requests[0]);

  await row.getByRole('button', { name: '返回' }).click();
  await row.getByRole('button', { name: '改为未满足' }).click();
  await expect(retry).toHaveCount(0);
  await basis.fill('改为等待新版');
  await save.click();
  await expect(retry).toBeVisible();
  expect(requests[2]).toMatchObject({ keep: false, basis: '改为等待新版' });
  await basis.fill('采用新依据');
  await expect(retry).toHaveCount(0);
  // 即使改回相同文字，也是一次新填写，不能恢复旧回执或旧幂等键。
  await basis.fill('改为等待新版');
  await expect(retry).toHaveCount(0);
  await save.click();
  await expect(row).toContainText('未满足');
  await expect(row).not.toContainText('待复核');
  expect(requests[3]).toMatchObject({ keep: false, basis: '改为等待新版' });
  const keys = [requests[0], requests[2], requests[3]].map((req) => req?.key);
  expect(keys.every(Boolean)).toBe(true);
  expect(new Set(keys).size).toBe(3);
});

test('交付物逐条验收通过后，新修订回到已提交，保留原验收记录', async ({
  page,
}) => {
  const { create, ownerId } = await setupAdmin(page);
  const scopeId = await create('scope.create', {
    kind: 'project',
    name: `虚构验收项目-${randomUUID()}`,
    rootOwnerId: ownerId,
  });
  const id = await create('workItem.create', {
    scopeId,
    ownerId,
    type: 'deliverable',
    title: '虚构试制样件',
  });
  await page.goto(`/#/workitems/${id}`);
  const conditions = page.getByRole('region', {
    name: '验收条件',
    exact: true,
  });
  for (const text of ['外观完整', '尺寸合格']) {
    await conditions.getByLabel('新增条件内容').fill(text);
    await conditions.getByRole('button', { name: '新增条件' }).click();
    await expect(conditions.getByRole('list')).toContainText(text);
  }
  const panel = page.getByRole('region', { name: '交付物验收' });
  async function submit(label: string) {
    await panel.getByLabel('修订类型').selectOption('physical');
    await panel.getByLabel('修订名称').fill(label);
    await panel.getByRole('button', { name: '提交修订' }).click();
    await expect(panel.getByText('已提交', { exact: true })).toBeVisible();
  }
  await submit('第一版');
  await panel.getByRole('button', { name: '开始验收' }).click();
  await expect(panel.getByText('验收中', { exact: true })).toBeVisible();
  await panel.getByRole('button', { name: '记录验收结论' }).click();
  await panel.getByLabel('外观完整').selectOption('met');
  await panel.getByLabel('尺寸合格').selectOption('met');
  await panel
    .getByRole('combobox', { name: '验收结论', exact: true })
    .selectOption('pass');
  await panel.getByRole('button', { name: '保存验收结论' }).click();
  await expect(
    panel.getByRole('button', { name: '更正', exact: true }),
  ).toBeVisible();
  await expect(panel.getByLabel('当前验收状态')).toHaveText('验收通过');
  await submit('第二版');
  await page.reload();
  await expect(panel.getByLabel('当前验收状态')).toHaveText('已提交');
  const first = panel.getByRole('article', { name: '第一版' });
  await expect(first).toContainText('验收通过');
  await expect(first).toContainText('未核验');
  await expect(first).toContainText('外观完整');
  await expect(first).toContainText('尺寸合格');
});

async function referenceFixture(page: Page) {
  const { create, ownerId } = await setupAdmin(page);
  const productId = await create('product.create', {
    name: `虚构产品-${randomUUID()}`,
  });
  const releaseId = await create('scope.create', {
    kind: 'release',
    productId,
    rootOwnerId: ownerId,
    name: '虚构试制版本',
  });
  const projectId = await create('scope.create', {
    kind: 'project',
    rootOwnerId: ownerId,
    name: '虚构试制项目',
  });
  await create('scope.linkRelease', { projectId, releaseId });
  const item = (scopeId: string, title: string) =>
    create('workItem.create', { scopeId, ownerId, type: 'deliverable', title });
  const sourceId = await item(releaseId, '版本样件');
  const targetId = await item(projectId, '项目样件');
  const submit = (label: string) =>
    create('deliverable.submitRevision', {
      deliverableId: sourceId,
      label,
      kind: 'physical',
    });
  return { create, item, releaseId, sourceId, targetId, submit };
}

test('项目固定引用所选版本修订，手动改为引用新修订后重新验收', async ({
  page,
}) => {
  const { submit, sourceId, targetId } = await referenceFixture(page);
  const r1 = await submit('来源初版');
  await page.goto(`/#/workitems/${targetId}`);
  const panel = page.getByRole('region', { name: '交付物验收' });
  await panel
    .getByRole('button', { name: '引用版本修订', exact: true })
    .click();
  await panel.getByLabel('版本交付物').selectOption(sourceId);
  await panel.getByLabel('来源修订').selectOption(r1);
  await panel.getByLabel('项目修订名称').fill('项目初版');
  await panel.getByRole('button', { name: '保存引用' }).click();
  const first = panel.getByRole('article', { name: '项目初版' });
  await expect(first).toContainText('来源初版');
  await first.getByRole('button', { name: '记录验收结论' }).click();
  await first
    .getByRole('combobox', { name: '验收结论', exact: true })
    .selectOption('pass');
  await first.getByRole('button', { name: '保存验收结论' }).click();
  await expect(panel.getByLabel('当前验收状态')).toHaveText('验收通过');
  const r2 = await submit('来源新版');
  await page.reload();
  await expect(first).toContainText('版本侧有更新的修订');
  await expect(panel.getByLabel('当前验收状态')).toHaveText('验收通过');
  await first.getByRole('button', { name: '改为引用新修订' }).click();
  await expect(panel.getByLabel('来源修订')).toHaveValue(r2);
  await panel.getByLabel('项目修订名称').fill('项目新版');
  await panel.getByRole('button', { name: '保存引用' }).click();
  await expect(panel.getByLabel('当前验收状态')).toHaveText('已提交');
  await expect(panel.getByRole('article', { name: '项目新版' })).toContainText(
    '来源新版',
  );
  await expect(first).toContainText('来源初版');
  await expect(first).toContainText('验收通过');
});

test('切换引用时等待旧缓存刷新，只允许选择同一来源的更新修订', async ({
  page,
}) => {
  const { create, item, releaseId, submit, sourceId, targetId } =
    await referenceFixture(page);
  const older = await submit('更早的修订');
  const pinned = await submit('已引用的修订');
  const other = await item(releaseId, '另一份版本样件');
  await create('deliverable.submitRevision', {
    deliverableId: other,
    label: '其他样件修订',
    kind: 'physical',
  });
  await create('deliverable.referenceRevision', {
    deliverableId: targetId,
    label: '项目初版',
    sourceRevisionId: pinned,
  });
  await page.goto(`/#/workitems/${targetId}`);
  const panel = page.getByRole('region', { name: '交付物验收' });
  await panel
    .getByRole('button', { name: '引用版本修订', exact: true })
    .click();
  await panel.getByLabel('版本交付物').selectOption(sourceId);
  await panel.getByLabel('来源修订').selectOption(older);
  await panel.getByRole('button', { name: '取消', exact: true }).click();
  const r2 = await submit('更新一');
  const r3 = await submit('更新二');
  const article = panel.getByRole('article', { name: '项目初版' });
  const change = article.getByRole('button', { name: '改为引用新修订' });
  // 开始验收只刷新详情，候选缓存仍停留在已引用的修订。
  const path = '**/api/trpc/deliverable.referenceOptions?*';
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route(path, async (route) => {
    await gate;
    await route.continue();
  });
  try {
    await Promise.all([
      page.waitForRequest(path),
      article.getByRole('button', { name: '开始验收' }).click(),
    ]);
    await expect(article).toContainText('版本侧有更新的修订');
    await expect(change.and(page.locator(':enabled'))).toHaveCount(0);
    await expect(article.getByRole('button', { name: '保存引用' })).toHaveCount(
      0,
    );
  } finally {
    resume();
  }
  await change.click();
  const revision = article.getByLabel('来源修订');
  await expect(revision).toHaveValue(r3);
  await expect(revision.locator('option:not([value=""])')).toHaveText([
    '更新二',
    '更新一',
  ]);
  await expect(
    article.getByText('版本交付物：版本样件', { exact: true }),
  ).toBeVisible();
  await expect(
    article.getByRole('combobox', { name: '版本交付物' }),
  ).toHaveCount(0);
  await revision.selectOption(r2);
  await article.getByLabel('项目修订名称').fill('项目下一版');
  await article.getByRole('button', { name: '保存引用' }).click();
  await expect(
    panel.getByRole('article', { name: '项目下一版' }),
  ).toContainText('更新一');
  await expect(article).toContainText('已引用的修订');
});

test('管理员预览部分交付，再确认交付完成和结项', async ({ page }) => {
  const { create, ownerId } = await setupAdmin(page);
  const rootOwnerId = await create('org.createUser', {
    displayName: '虚构交付负责人',
    loginName: `delivery-${randomUUID()}`,
  });
  const name = `虚构交付项目-${randomUUID()}`;
  const id = await create('scope.create', {
    kind: 'project',
    rootOwnerId,
    name,
  });
  await create('scope.activate', { id, expectedVersion: 1 });
  const deliverableId = await create('workItem.create', {
    scopeId: id,
    type: 'deliverable',
    title: '虚构样件',
    ownerId,
  });
  const revision = await create('deliverable.submitRevision', {
    deliverableId,
    label: '签收版',
    kind: 'physical',
  });
  await page.goto(`/#/scopes/${id.toUpperCase()}`);
  const panel = page.getByRole('region', { name: '项目交付', exact: true });
  await panel.getByLabel('虚构样件的交付修订').selectOption(revision);
  await panel.getByLabel('客户结论').fill('先签收样件');
  await panel.getByRole('button', { name: '添加未完成内容' }).click();
  await panel.getByLabel('未完成内容', { exact: true }).fill('现场安装');
  await panel.getByLabel('搜索责任人').fill('虚构交付负责人');
  await panel
    .getByRole('combobox', { name: '责任人', exact: true })
    .selectOption(rootOwnerId);
  await panel.getByLabel('履行计划').fill('周一上门');
  await panel.getByRole('button', { name: '预览交付' }).click();
  await expect(panel).toContainText(
    '「虚构样件」所交付修订的最新结论不是验收通过',
  );
  const submit = panel.getByRole('button', { name: '确认登记交付' });
  await expect(submit).toBeDisabled();
  await panel.getByLabel('已确认上述提示').check();
  await submit.click();
  await expect(page.getByText(/项目 · 部分交付 · 根负责人/)).toBeVisible();
  await page.goto('/#/scopes');
  await page.getByLabel('搜索项目或版本').fill(name);
  const row = page.getByRole('row').filter({ hasText: name });
  await expect(row).toContainText('部分交付');
  await row.getByRole('link', { name }).click();
  await expect(panel).toContainText('第 1 次交付登记');
  await panel.getByLabel('交付类型').selectOption('complete');
  await panel.getByLabel('客户结论').fill('全部签收');
  await panel.getByRole('button', { name: '预览交付' }).click();
  await panel.getByLabel('已确认上述提示').check();
  await expect(submit).toBeDisabled();
  await panel.getByLabel('已履行：现场安装').check();
  await expect(submit).toHaveCount(0);
  await panel.getByRole('button', { name: '预览交付' }).click();
  await panel.getByLabel('已确认上述提示').check();
  await submit.click();
  await expect(page.getByText(/项目 · 交付完成 · 根负责人/)).toBeVisible();
  await expect(panel).toContainText('全部签收');
  await expect(panel).toContainText('第 1 次交付登记，第 2 次交付履行');
  await page.getByRole('button', { name: '结项', exact: true }).click();
  await expect(page.getByText(/项目 · 已结项 · 根负责人/)).toBeVisible();
  await page.goto('/#/scopes');
  await page.getByLabel('搜索项目或版本').fill(name);
  await expect(page.getByRole('row').filter({ hasText: name })).toContainText(
    '已结项',
  );
});

test('管理员在列表填写取消原因，详情刷新后显示已取消', async ({ page }) => {
  const { create, ownerId } = await setupAdmin(page);
  const name = `虚构撤销版本-${randomUUID()}`;
  const productId = await create('product.create', { name: '虚构产品' });
  const id = await create('scope.create', {
    kind: 'release',
    rootOwnerId: ownerId,
    productId,
    name,
  });
  await page.goto('/#/scopes');
  await page.getByLabel('搜索项目或版本').fill(name);
  const row = page.getByRole('row').filter({ hasText: name });
  await row.getByRole('button', { name: '取消版本' }).click();
  await expect(row.getByRole('button', { name: '确认取消' })).toBeDisabled();
  await row.getByLabel('取消原因').fill('客户调整计划');
  await row.getByRole('button', { name: '确认取消' }).click();
  await expect(row).toContainText('已取消');
  await page.goto(`/#/scopes/${id}`);
  await expect(page.getByText(/版本 · 已取消 · 根负责人/)).toBeVisible();
  await expect(page.getByText('取消原因：客户调整计划')).toBeVisible();
});

test('另一会话登记交付后刷新同步更新记录、未完成内容和页首状态', async ({
  page,
  request,
}) => {
  const { create, ownerId } = await setupAdmin(page);
  const headers = {
    cookie: `teamhub_session=${recordSessions.other}`,
    'x-teamhub-csrf': '1',
  };
  const other = await request.get('/api/trpc/auth.me', { headers });
  expect(other.ok()).toBe(true);
  const rootOwnerId = (await other.json()).result.data.id as string;
  const act = async (path: string, data: object) => {
    const response = await request.post(`/api/trpc/${path}`, {
      headers: { ...headers, 'Idempotency-Key': randomUUID() },
      data,
    });
    expect(response.ok(), path).toBe(true);
  };
  const projectId = await create('scope.create', {
    kind: 'project',
    rootOwnerId,
    name: '虚构跨会话项目',
  });
  await create('scope.activate', { id: projectId, expectedVersion: 1 });
  const deliverableId = await create('workItem.create', {
    scopeId: projectId,
    type: 'deliverable',
    title: '样件',
    ownerId,
  });
  const revisionId = await create('deliverable.submitRevision', {
    deliverableId,
    label: '一版',
    kind: 'physical',
  });
  await page.goto(`/#/scopes/${projectId.toUpperCase()}`);
  const panel = page.getByRole('region', { name: '项目交付', exact: true });
  await expect(panel).toContainText('暂无交付记录');
  const acknowledgedWarnings = ['「样件」所交付修订的最新结论不是验收通过'];
  await act('delivery.recordDelivery', {
    projectId,
    kind: 'partial',
    items: [{ deliverableId, revisionId }],
    customerConclusion: '样件已收',
    outstanding: [{ text: '安装样件', ownerId, plan: '周二安装' }],
    acknowledgedWarnings,
    expectedVersion: 2,
  });
  await page.getByRole('button', { name: '刷新工作项' }).click();
  await expect(page.getByText(/项目 · 部分交付 · 根负责人/)).toBeVisible();
  await expect(panel).toContainText('样件已收');
  await panel.getByLabel('交付类型').selectOption('complete');
  await panel.getByLabel('已履行：安装样件').check();
  await panel.getByLabel('客户结论').fill('安装完成');
  const preview = panel.getByRole('button', { name: '预览交付' });
  const submit = panel.getByRole('button', { name: '确认登记交付' });
  await preview.click();
  await panel.getByLabel('已确认上述提示').check();
  await act('deliverable.recordAcceptance', {
    revisionId,
    conclusion: 'pass',
    conditionResults: [],
  });
  await submit.click();
  await expect(panel.getByRole('alert')).toContainText('重新预览');
  await expect(submit).toHaveCount(0);
  await preview.click();
  await expect(panel).toContainText('没有交付提示');
  await submit.click();
  await expect(page.getByText(/项目 · 交付完成 · 根负责人/)).toBeVisible();
});

test('预览后页面重新取得交付物清单时不能悄悄删减本次交付', async ({ page }) => {
  const duplicateKeys: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error' && msg.text().includes('same key'))
      duplicateKeys.push(msg.text());
  });
  const { create, ownerId } = await setupAdmin(page);
  const scopeId = await create('scope.create', {
    kind: 'project',
    rootOwnerId: ownerId,
    name: '虚构清单变动项目',
  });
  await create('scope.activate', { id: scopeId, expectedVersion: 1 });
  const submitItem = async (title: string) => {
    const id = await create('workItem.create', {
      scopeId,
      ownerId,
      type: 'deliverable',
      title,
    });
    const revisionId = await create('deliverable.submitRevision', {
      deliverableId: id,
      label: '样件一版',
      kind: 'physical',
    });
    await create('deliverable.recordAcceptance', {
      revisionId,
      conclusion: 'pass',
      conditionResults: [],
    });
    return { id, revisionId };
  };
  const first = await submitItem('保留样件');
  const second = await submitItem('撤回样件');
  await page.goto(`/#/scopes/${scopeId}`);
  const panel = page.getByRole('region', { name: '项目交付', exact: true });
  for (let n = 0; n < 2; n++)
    await Promise.all([
      page.waitForResponse((r) => r.url().includes('/trpc/scope.items?')),
      page.getByRole('button', { name: '刷新工作项' }).click(),
    ]);
  expect.soft(duplicateKeys).toEqual([]);
  await panel.getByLabel('保留样件的交付修订').selectOption(first.revisionId);
  await panel.getByLabel('撤回样件的交付修订').selectOption(second.revisionId);
  await panel.getByLabel('客户结论').fill('本次签收两件');
  await panel.getByRole('button', { name: '预览交付' }).click();
  const submit = panel.getByRole('button', { name: '确认登记交付' });
  await expect(submit).toBeEnabled();
  await create('workItem.cancel', {
    id: second.id,
    expectedVersion: 1,
    reason: '样件已撤回',
  });
  await page.evaluate(() =>
    window.dispatchEvent(new Event('visibilitychange')),
  );
  await expect(panel.getByLabel('撤回样件的交付修订')).toHaveCount(0);
  await expect(submit).toHaveCount(0);
  await expect(panel.getByLabel('客户结论')).toHaveValue('本次签收两件');
});

for (const mode of [
  '手动刷新',
  '后台取得项目新版本',
  'scope.get',
  'scope.items',
  'delivery.listForProject',
] as const) {
  const scenario = mode.includes('.') ? `${mode} 刷新失败并恢复` : mode;
  test(`项目交付在${scenario}时保留草稿并要求重新预览`, async ({ page }) => {
    const { create } = await setupAdmin(page);
    const ownerId = await create('org.createUser', {
      displayName: '虚构草稿责任人',
      loginName: `draft-${randomUUID()}`,
    });
    const projectId = await create('scope.create', {
      kind: 'project',
      rootOwnerId: ownerId,
      name: '虚构草稿项目',
    });
    await create('scope.activate', { id: projectId, expectedVersion: 1 });
    const deliverableId = await create('workItem.create', {
      type: 'deliverable',
      scopeId: projectId,
      ownerId,
      title: '安装样件',
    });
    const revisionId = await create('deliverable.submitRevision', {
      deliverableId,
      kind: 'physical',
      label: '样件一版',
    });
    await create('delivery.recordDelivery', {
      projectId,
      kind: 'partial',
      items: [{ deliverableId, revisionId }],
      customerConclusion: '已收样件',
      outstanding: [{ text: '图纸交底', ownerId, plan: '到场说明' }],
      acknowledgedWarnings: ['「安装样件」所交付修订的最新结论不是验收通过'],
      expectedVersion: 2,
    });
    await page.goto(`/#/scopes/${projectId}`);
    const panel = page.getByRole('region', { name: '项目交付', exact: true });
    const revision = panel.getByLabel('安装样件的交付修订');
    const conclusion = panel.getByLabel('客户结论');
    const preview = panel.getByRole('button', { name: '预览交付' });
    const confirm = panel.getByLabel('已确认上述提示');
    const previous = panel.getByLabel('已履行：图纸交底');
    await revision.selectOption(revisionId);
    await conclusion.fill('客户待现场签收');
    await previous.check();
    await panel.getByRole('button', { name: '添加未完成内容' }).click();
    const text = panel.getByLabel('未完成内容', { exact: true });
    const owner = panel.getByRole('combobox', { name: '责任人', exact: true });
    const plan = panel.getByLabel('履行计划');
    await text.fill('设备安装');
    await panel.getByLabel('搜索责任人').fill('虚构草稿责任人');
    await owner.selectOption(ownerId);
    await plan.fill('周二到场');
    await preview.click();
    await confirm.check();
    if (mode === '手动刷新')
      await page.getByRole('button', { name: '刷新工作项' }).click();
    else if (mode === '后台取得项目新版本') {
      await create('scope.update', {
        id: projectId,
        expectedVersion: 3,
        name: '虚构更新后的草稿项目',
      });
      await page.evaluate(() =>
        window.dispatchEvent(new Event('visibilitychange')),
      );
      await expect(
        page.getByRole('heading', {
          name: '虚构更新后的草稿项目',
          exact: true,
        }),
      ).toBeVisible();
    } else {
      const query = `**/api/trpc/${mode}?*`;
      await page.route(
        query,
        (route) => route.fulfill({ status: 503, body: '服务暂时不可用' }),
        { times: 1 },
      );
      const [failure] = await Promise.all([
        page.waitForResponse(query),
        page.getByRole('button', { name: '刷新工作项' }).click(),
      ]);
      expect(failure.status()).toBe(503);
      await expect(page.getByRole('alert').first()).toBeVisible();
      await expect(confirm).toHaveCount(0);
      await expect(preview.and(page.locator(':enabled'))).toHaveCount(0);
      const [recovered] = await Promise.all([
        page.waitForResponse(query),
        mode === 'scope.get'
          ? page.getByRole('button', { name: '重新读取项目' }).click()
          : page.evaluate(() =>
              window.dispatchEvent(new Event('visibilitychange')),
            ),
      ]);
      expect(recovered.ok()).toBe(true);
      await expect(preview).toBeVisible();
    }
    await expect(confirm).toHaveCount(0);
    await expect(revision).toHaveValue(revisionId);
    await expect(conclusion).toHaveValue('客户待现场签收');
    await expect(previous).toBeChecked();
    await expect(text).toHaveValue('设备安装');
    await expect(owner).toHaveValue(ownerId);
    await expect(owner.locator('option:checked')).toContainText(
      '虚构草稿责任人',
    );
    await expect(plan).toHaveValue('周二到场');
    await preview.click();
    await expect(confirm).not.toBeChecked();
    await confirm.check();
    await panel.getByRole('button', { name: '确认登记交付' }).click();
    await expect(
      panel.getByRole('article').filter({ hasText: '客户待现场签收' }),
    ).toBeVisible();
    await expect(conclusion).toHaveValue('');
    await expect(revision).toHaveValue('');
    await expect(plan).toHaveCount(0);
  });
}

test('项目交付的 120 项预览从请求体传输并能实际登记', async ({ page }) => {
  const { create } = await setupAdmin(page);
  const ownerId = await create('org.createUser', {
    displayName: '虚构批量交付负责人',
    loginName: `batch-delivery-${randomUUID()}`,
  });
  const projectId = await create('scope.create', {
    kind: 'project',
    rootOwnerId: ownerId,
    name: '虚构批量交付项目',
  });
  await create('scope.activate', { id: projectId, expectedVersion: 1 });
  const items = [];
  for (let n = 0; n < 120; n++) {
    const title = `批量样件${n + 1}`;
    const deliverableId = await create('workItem.create', {
      scopeId: projectId,
      type: 'deliverable',
      title,
      ownerId,
    });
    const revisionId = await create('deliverable.submitRevision', {
      deliverableId,
      label: '签收版',
      kind: 'physical',
    });
    items.push({ title, deliverableId, revisionId });
  }
  await page.goto(`/#/scopes/${projectId}`);
  const panel = page.getByRole('region', { name: '项目交付', exact: true });
  for (const item of items)
    await panel
      .getByLabel(`${item.title}的交付修订`)
      .selectOption(item.revisionId);
  await panel.getByLabel('客户结论').fill('批量签收');
  const [req] = await Promise.all([
    page.waitForRequest((req) =>
      req.url().includes('/delivery.previewDelivery'),
    ),
    panel.getByRole('button', { name: '预览交付' }).click(),
  ]);
  expect(req.method()).toBe('POST');
  expect(new URL(req.url()).search).toBe('');
  expect(req.postDataJSON().items).toHaveLength(120);
  expect((await req.response())?.status()).toBe(200);
  await panel.getByLabel('已确认上述提示').check();
  await panel.getByRole('button', { name: '确认登记交付' }).click();
  await expect(panel.getByRole('article').getByRole('listitem')).toHaveCount(
    120,
  );
});

test('版本交付物逐条验收、里程碑双人关闭，任务执行状态单独显示', async ({
  baseURL,
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 960 });

  async function asMember(session: string, url: string) {
    await page
      .context()
      .addCookies([
        { name: 'teamhub_session', value: session, url: new URL(url).origin },
      ]);
    await page.goto(url);
    // 完整导航清除上一角色的查询缓存。
    await page.reload();
  }

  const rootSession = assetSessions.reviewer;
  await asMember(rootSession, new URL('/#/scopes', baseURL).href);
  const me = await page.request.get('/api/trpc/auth.me');
  expect(me.ok()).toBe(true);
  const { id: rootId, loginName: root, roles } = (await me.json()).result.data;
  // AT-14 用非管理员的团队管理者覆盖版本创建和根负责人权限。
  expect(roles).toEqual(['team_manager']);
  const suffix = randomUUID().slice(0, 8);
  const releaseTitle = `虚构验收版本-${suffix}`;
  const milestoneTitle = '试制验收里程碑';
  const taskTitle = '完成试制';
  const deliverableTitle = '试制交付样机';
  const milestoneOwner = 'fictional-plan-owner';
  const deliverableOwner = 'fictional-plan-leader';
  const reviewer = seed.other.login;

  await page.getByRole('button', { name: '新建项目或版本' }).click();
  await page.getByLabel('类型', { exact: true }).selectOption('release');
  await page.getByLabel('名称', { exact: true }).fill(releaseTitle);
  await page.getByLabel('搜索根负责人').fill(root);
  await page.getByLabel('根负责人', { exact: true }).selectOption(rootId);
  await page.getByLabel('新产品名称').fill(`虚构试制产品-${suffix}`);
  await page.getByRole('button', { name: '创建产品', exact: true }).click();
  await expect(page.getByLabel('产品', { exact: true })).not.toHaveValue('');
  await page.getByRole('button', { name: '创建', exact: true }).click();
  await expect(page.getByRole('heading', { name: releaseTitle })).toBeVisible();
  const releaseUrl = page.url();
  await page.getByRole('button', { name: '启动版本', exact: true }).click();
  await expect(page.getByText(/进行中 · 根负责人：/)).toBeVisible();

  function row(title: string) {
    return page
      .getByRole('treegrid', { name: '工作项树' })
      .getByRole('row')
      .filter({ hasText: title });
  }

  async function createItem(
    type: 'milestone' | 'task' | 'deliverable',
    title: string,
    ownerLogin: string,
    parent?: string,
  ) {
    await page.getByRole('button', { name: '新建工作项' }).click();
    const dialog = page.getByRole('dialog', { name: '新建工作项' });
    await dialog.getByLabel('工作项类型').selectOption(type);
    await dialog.getByLabel('标题').fill(title);
    async function selectUser(label: string, login: string) {
      await dialog.getByLabel(`搜索${label}`, { exact: true }).fill(login);
      const select = dialog.getByLabel(label, { exact: true });
      const option = select.getByRole('option', { name: `（${login}）` });
      const value = await option.getAttribute('value');
      if (!value) throw new Error(`缺少${label}账号`);
      await select.selectOption(value);
    }
    await selectUser('负责人', ownerLogin);
    if (type === 'milestone') await selectUser('验收负责人', reviewer);
    if (parent)
      await dialog.getByLabel('父工作项').selectOption({ label: parent });
    await dialog.getByRole('button', { name: '保存工作项' }).click();
    await expect(dialog).toBeHidden();
    const detail = row(title).getByRole('link', { name: '详情', exact: true });
    await expect(detail).toBeVisible();
    const href = await detail.getAttribute('href');
    if (!href) throw new Error(`缺少${title}详情链接`);
    return new URL(href, releaseUrl).href;
  }

  const milestoneUrl = await createItem(
    'milestone',
    milestoneTitle,
    milestoneOwner,
  );
  const taskUrl = await createItem('task', taskTitle, root, milestoneTitle);
  const deliverableUrl = await createItem(
    'deliverable',
    deliverableTitle,
    deliverableOwner,
    taskTitle,
  );
  await row(taskTitle).getByLabel(`调整${taskTitle}状态`).selectOption('done');
  // AT-14 任务已标记完成，执行状态单独显示。
  await expect(
    row(taskTitle).getByRole('gridcell', { name: '已完成', exact: true }),
  ).toBeVisible();
  const checks = ['外观完整', '尺寸合格'];
  await page.goto(deliverableUrl);
  const conditions = page.getByRole('region', {
    name: '验收条件',
    exact: true,
  });
  for (const text of checks) {
    await conditions.getByLabel('新增条件内容').fill(text);
    await conditions.getByRole('button', { name: '新增条件' }).click();
    await expect(conditions.getByRole('list')).toContainText(text);
  }

  await asMember(planSessions.leader, deliverableUrl);
  const acceptance = page.getByRole('region', { name: '交付物验收' });
  const acceptanceState = acceptance.getByLabel('当前验收状态');
  await acceptance.getByLabel('修订类型').selectOption('physical');
  await acceptance.getByLabel('修订名称').fill('试制样机第一版');
  await acceptance.getByRole('button', { name: '提交修订' }).click();
  // AT-14 任务完成后，交付物提交仍单独显示为已提交。
  await expect(acceptanceState).toHaveText('已提交');

  await asMember(recordSessions.other, deliverableUrl);
  await acceptance.getByRole('button', { name: '开始验收' }).click();
  // AT-14 验收负责人无需 AGENT 即可人工验收。
  await expect(acceptanceState).toHaveText('验收中');
  await acceptance.getByRole('button', { name: '记录验收结论' }).click();
  for (const text of checks)
    await acceptance.getByLabel(text).selectOption('met');
  await acceptance
    .getByRole('combobox', { name: '验收结论', exact: true })
    .selectOption('pass');
  await acceptance.getByRole('button', { name: '保存验收结论' }).click();
  await expect(acceptanceState).toHaveText('验收通过');

  await asMember(planSessions.owner, milestoneUrl);
  const closing = page.getByRole('region', { name: '里程碑关闭', exact: true });
  // AT-14 交付物通过后，里程碑关闭仍需单独申请和确认。
  await expect(closing.getByText('未申请关闭', { exact: true })).toBeVisible();
  await closing.getByRole('button', { name: '申请关闭', exact: true }).click();
  await expect(closing.getByText('关闭申请中', { exact: true })).toBeVisible();
  await asMember(recordSessions.other, milestoneUrl);
  await closing.getByRole('button', { name: '确认关闭', exact: true }).click();
  // AT-14 验收负责人和根负责人分别确认后关闭。
  await expect(closing).toContainText('验收负责人已确认');
  await expect(closing.getByText('关闭申请中', { exact: true })).toBeVisible();
  await asMember(rootSession, milestoneUrl);
  await closing.getByRole('button', { name: '确认关闭', exact: true }).click();
  // AT-14 根负责人用本人角色确认后，里程碑显示已关闭。
  await expect(closing.getByText('已关闭', { exact: true })).toBeVisible();
  await expect(closing).toContainText('根负责人已确认');

  async function expectM2Entries(onRelease = false) {
    // 范围详情已支持基线与变更申请；本例的工作项均未纳入基线。
    if (onRelease)
      await expect(
        page.getByRole('region', { name: '变更申请' }),
      ).toBeVisible();
    const unavailable = onRelease ? /依赖网络图/ : /依赖网络图|变更申请|基线/;
    for (const role of [
      'heading',
      'link',
      'button',
      'tab',
      'menuitem',
    ] as const)
      await expect(page.getByRole(role, { name: unavailable })).toHaveCount(0);
  }
  await expectM2Entries();
  await page.goto(deliverableUrl);
  // AT-14 关闭里程碑后，交付物仍显示验收通过，执行状态仍独立显示。
  await expect(acceptanceState).toHaveText('验收通过');
  await expect(page.getByText(/虚构计划组长 · 未开始/)).toBeVisible();
  await expectM2Entries();
  await page.goto(taskUrl);
  // AT-14 任务详情仍单独显示已完成。
  await expect(page.getByRole('heading', { name: taskTitle })).toBeVisible();
  await expect(page.getByText(/ · 已完成$/)).toBeVisible();
  await expectM2Entries();
  await page.goto(releaseUrl);
  // AT-14 关闭里程碑后，版本尚待单独发布。
  await expect(page.getByRole('heading', { name: releaseTitle })).toBeVisible();
  await expect(page.getByRole('region', { name: '版本发布' })).toBeVisible();
  await expect(page.getByText(/进行中 · 根负责人：/)).toBeVisible();
  await expect(
    page.getByRole('region', { name: '基线', exact: true }),
  ).toBeVisible();
  await expectM2Entries(true);
});
