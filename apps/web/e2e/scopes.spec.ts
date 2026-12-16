import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import { generate } from 'otplib';
import type { AppRouter } from '../../api/src/router.js';
import { webOrigin } from './origin.js';
import { planSessions, recordSessions, seed } from './seed.js';

type Inputs = inferRouterInputs<AppRouter>;
type Outputs = inferRouterOutputs<AppRouter>;

async function openBaselineProject(page: Page) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.admin,
      url: webOrigin,
    },
  ]);
  const owner = await call(page, 'auth', 'me', undefined);
  const project = await call(
    page,
    'scope',
    'create',
    { kind: 'project', name: '虚构基线项目', rootOwnerId: owner.id },
    true,
  );
  await call(
    page,
    'workItem',
    'create',
    {
      scopeId: project.id,
      ownerId: owner.id,
      type: 'deliverable',
      title: '虚构样件',
    },
    true,
  );
  await page.goto(`/#/scopes/${project.id}`);
  return project;
}

async function confirmedProjectForReader(page: Page) {
  const memberCookie = {
    name: 'teamhub_session',
    value: planSessions.owner,
    url: webOrigin,
  };
  await page.context().addCookies([memberCookie]);
  const member = await call(page, 'auth', 'me', undefined);
  const project = await openBaselineProject(page);
  await call(
    page,
    'scope',
    'addMember',
    { scopeId: project.id, userId: member.id },
    true,
  );
  await call(
    page,
    'baseline',
    'confirm',
    {
      scopeId: project.id,
      expectedVersion: project.version,
      externalItemIds: [],
      externalCommitments: [],
      resources: [{ text: '虚构工装承诺', workItemId: null }],
    },
    true,
  );
  await page.goto('about:blank');
  await page.context().addCookies([memberCookie]);
  return `/#/scopes/${project.id}`;
}

test('管理员添加和结束代理，代理人只能查看有效期间的项目', async ({ page }) => {
  const session = {
    name: 'teamhub_session',
    value: planSessions.owner,
    url: webOrigin,
  };
  await page.context().addCookies([session]);
  const delegate = await call(page, 'auth', 'me', undefined);
  const project = await openBaselineProject(page);
  const panel = page.getByRole('region', { name: '基线批准代理' });
  await expect(panel).toContainText(
    '代理范围：本项目（版本）的基线变更批准和下游确认',
  );
  await panel.getByLabel('搜索代理人').fill(delegate.displayName);
  await panel.getByLabel('代理人', { exact: true }).selectOption(delegate.id);
  await panel.getByLabel('开始日期').fill('2020-01-01');
  await panel.getByLabel('结束日期').fill('2099-12-31');
  await panel.getByRole('button', { name: '添加代理' }).click();
  const row = panel.getByRole('row').filter({ hasText: delegate.displayName });
  await expect(row).toContainText('生效中');
  await page.context().addCookies([session]);
  await page.reload();
  await expect(row).toContainText('2099-12-31');
  await expect(panel.getByRole('button', { name: '结束代理' })).toHaveCount(0);
  await expect(panel.getByRole('button', { name: '添加代理' })).toHaveCount(0);
  await page
    .context()
    .addCookies([{ ...session, value: recordSessions.admin }]);
  await page.reload();
  await row.getByRole('button', { name: '结束代理' }).click();
  await expect(row).toContainText('已结束');
  await page.context().addCookies([session]);
  await page.reload();
  await expect(page.getByRole('alert')).toContainText('无权访问');
  await expect(page.getByRole('heading', { name: project.name })).toHaveCount(
    0,
  );
});

test('工作项首次读取或刷新失败时，普通成员仍能查看当前基线和已展开的历史版本', async ({
  page,
}) => {
  const url = await confirmedProjectForReader(page);
  const path = '**/api/trpc/scope.items?*';
  const failOnce = () =>
    page.route(
      path,
      (route) => route.fulfill({ status: 503, body: '暂时不可用' }),
      { times: 1 },
    );
  const panel = page.getByRole('region', { name: '基线', exact: true });
  const open = panel.getByRole('button', { name: '查看第 1 版' });
  const historical = panel.getByRole('region', { name: '历史版本详情' });
  const refresh = page.getByRole('button', { name: '刷新工作项', exact: true });
  const itemError = page
    .getByRole('alert')
    .filter({ hasText: '工作项读取失败' });
  await failOnce();
  const first = page.waitForResponse(path);
  await page.goto(url);
  expect((await first).status()).toBe(503);
  await expect(panel.getByRole('heading', { name: '第 1 版' })).toBeVisible();
  await expect(itemError).toBeVisible();
  await expect(open).toBeVisible();
  await expect(
    page.getByRole('button', { name: '编辑基本信息', exact: true }),
  ).toHaveCount(0);
  await expect(refresh).toBeEnabled();
  await refresh.click();
  await expect(itemError).toHaveCount(0);
  await expect(page.getByRole('treegrid')).toContainText('虚构样件');
  await open.click();
  await expect(historical).toContainText('虚构工装承诺');
  await failOnce();
  const [items, current, versions, version] = await Promise.all([
    page.waitForResponse(path),
    page.waitForResponse('**/api/trpc/baseline.current?*'),
    page.waitForResponse('**/api/trpc/baseline.versions?*'),
    page.waitForResponse('**/api/trpc/baseline.version?*'),
    refresh.click(),
  ]);
  expect([
    items.status(),
    current.status(),
    versions.status(),
    version.status(),
  ]).toEqual([503, 200, 200, 200]);
  await expect(itemError).toBeVisible();
  await expect(panel.getByRole('heading', { name: '第 1 版' })).toHaveCount(2);
  await expect(open).toBeVisible();
  await expect(historical).toContainText('虚构工装承诺');
});

for (const [query, retry] of [
  ['scope.get', '重新读取项目或版本'],
  ['baseline.current', '重新读取当前基线'],
  ['baseline.versions', '重新读取历次版本'],
  ['baseline.version', '重新读取历史版本详情'],
] as const) {
  test(`${query} 首次读取失败可以在对应区块重试`, async ({ page }) => {
    const url = await confirmedProjectForReader(page);
    const path = `**/api/trpc/${query}?*`;
    await page.route(
      path,
      (route) => route.fulfill({ status: 503, body: '暂时不可用' }),
      { times: 1 },
    );
    const failed = page.waitForResponse(path);
    await page.goto(url);
    const panel = page.getByRole('region', { name: '基线', exact: true });
    const open = panel.getByRole('button', { name: '查看第 1 版' });
    if (query === 'baseline.version') await open.click();
    expect((await failed).status()).toBe(503);
    const section = query === 'scope.get' ? page : panel;
    await expect(section.getByRole('alert')).toBeVisible();
    if (query === 'baseline.current') await expect(open).toBeVisible();
    if (query === 'baseline.versions')
      await expect(
        panel.getByRole('heading', { name: '第 1 版' }),
      ).toBeVisible();
    const retryButton = section.getByRole('button', {
      name: retry,
      exact: true,
    });
    await expect(retryButton).toBeEnabled();
    const recovered = page.waitForResponse(path);
    await retryButton.click();
    expect((await recovered).ok()).toBe(true);
    await expect(section.getByRole('alert')).toHaveCount(0);
    await expect(open).toBeVisible();
    if (query === 'baseline.version')
      await expect(
        panel.getByRole('region', { name: '历史版本详情' }),
      ).toContainText('虚构工装承诺');
    else
      await expect(
        panel.getByRole('heading', { name: '第 1 版' }),
      ).toBeVisible();
  });
}

test('确认初始基线后可查看内容和历次版本', async ({ page }) => {
  await openBaselineProject(page);
  const panel = page.getByRole('region', { name: '基线', exact: true });
  await panel.getByRole('checkbox', { name: /虚构样件/ }).check();
  await panel.getByRole('button', { name: '添加对外承诺' }).click();
  await panel.getByLabel('承诺内容').fill('交付首件');
  await panel.getByLabel('客户', { exact: true }).fill('虚构客户');
  await panel.getByRole('button', { name: '添加资源承诺' }).click();
  await panel.getByLabel('资源内容').fill('预留工装');
  await panel.getByRole('button', { name: '确认基线', exact: true }).click();
  await expect(panel.getByRole('heading', { name: '第 1 版' })).toBeVisible();
  await expect(panel).toContainText('初始基线');
  await expect(panel).toContainText('虚构客户');
  await expect(panel).toContainText('预留工装');
  await expect(panel).toContainText('虚构样件');
  await expect(page.getByRole('button', { name: '启动项目' })).toHaveCount(0);
  await panel.getByRole('button', { name: '查看第 1 版' }).click();
  await expect(
    panel.getByRole('region', { name: '历史版本详情' }),
  ).toContainText('交付首件');
});

test('根负责人编辑基本信息时，读取失败和刷新保留草稿，保存重试复用原请求', async ({
  page,
}) => {
  const project = await openBaselineProject(page);
  await call(
    page,
    'scope',
    'update',
    {
      id: project.id,
      expectedVersion: project.version,
      goal: '虚构原目标',
      scopeText: '虚构原范围',
    },
    true,
  );
  await page.reload();
  await page.getByRole('button', { name: '编辑基本信息', exact: true }).click();
  const editor = page.getByRole('form', { name: '编辑基本信息' });
  const goal = editor.getByLabel('目标', { exact: true });
  const scope = editor.getByRole('textbox', { name: '范围', exact: true });
  const requirements = editor.getByRole('textbox', {
    name: '主要验收要求',
    exact: true,
  });
  const save = editor.getByRole('button', { name: '保存基本信息' });
  await expect(goal).toHaveValue('虚构原目标');
  await expect(scope).toHaveValue('虚构原范围');
  await goal.fill('虚构新目标');
  await scope.fill('');
  await requirements.fill('查验台架\n留存测试结果');
  await page.route(
    '**/api/trpc/scope.get?*',
    (route) => route.fulfill({ status: 503 }),
    { times: 1 },
  );
  await page.getByRole('button', { name: '刷新工作项', exact: true }).click();
  await expect(page.getByText(/项目或版本读取失败/)).toBeVisible();
  await expect(save).toBeDisabled();
  await expect(goal).toHaveValue('虚构新目标');
  await expect(scope).toHaveValue('');
  await expect(requirements).toHaveValue('查验台架\n留存测试结果');
  await page.getByRole('button', { name: '重新读取项目', exact: true }).click();
  await expect(save).toBeEnabled();
  await expect(goal).toHaveValue('虚构新目标');
  await expect(scope).toHaveValue('');
  await expect(requirements).toHaveValue('查验台架\n留存测试结果');

  const attempts: { key: string | undefined; body: unknown }[] = [];
  await page.route('**/api/trpc/scope.update', async (route) => {
    const request = route.request();
    attempts.push({
      key: request.headers()['idempotency-key'],
      body: request.postDataJSON(),
    });
    if (attempts.length === 1) await route.abort();
    else await route.continue();
  });
  await save.click();
  await editor.getByRole('button', { name: '重试', exact: true }).click();
  await expect(
    page.getByText('目标：虚构新目标', { exact: true }),
  ).toBeVisible();
  expect(attempts).toHaveLength(2);
  expect(attempts[0]?.key).toBeTruthy();
  expect(attempts[0]?.body).toEqual({
    id: project.id,
    expectedVersion: project.version + 1,
    goal: '虚构新目标',
    scopeText: '',
    acceptanceRequirements: '查验台架\n留存测试结果',
  });
  expect(attempts[1]).toEqual(attempts[0]);
  const stored = await call(page, 'scope', 'get', { id: project.id });
  expect(stored).toMatchObject({
    goal: '虚构新目标',
    scopeText: '',
    acceptanceRequirements: '查验台架\n留存测试结果',
  });
  await page.getByRole('button', { name: '编辑基本信息', exact: true }).click();
  await goal.fill('虚构本地目标草稿');
  await call(
    page,
    'scope',
    'update',
    {
      id: project.id,
      expectedVersion: stored.version,
      goal: '虚构另一会话的新目标',
    },
    true,
  );
  await page.getByRole('button', { name: '刷新工作项', exact: true }).click();
  await expect(
    editor.getByText('项目或版本已被修改，草稿已保留。'),
  ).toBeVisible();
  await expect(goal).toHaveValue('虚构本地目标草稿');
  await expect(save).toBeDisabled();
  await editor.getByRole('button', { name: '按最新内容重新填写' }).click();
  await expect(goal).toHaveValue('虚构另一会话的新目标');
  expect(attempts).toHaveLength(2);
});

test('确认基线后基本信息只读，可以打开文字修正或变更申请', async ({ page }) => {
  const project = await openBaselineProject(page);
  await call(
    page,
    'scope',
    'update',
    {
      id: project.id,
      expectedVersion: project.version,
      goal: '虚构基线目标',
      scopeText: '虚构基线范围',
      acceptanceRequirements: '虚构验收要求',
    },
    true,
  );
  await page.reload();
  const baseline = page.getByRole('region', { name: '基线', exact: true });
  await baseline.getByRole('button', { name: '确认基线', exact: true }).click();
  await expect(
    baseline.getByRole('heading', { name: '第 1 版' }),
  ).toBeVisible();
  await page.getByRole('button', { name: '编辑基本信息', exact: true }).click();
  const editor = page.getByRole('form', { name: '编辑基本信息' });
  await expect(
    editor.getByText('已纳入基线，请用文字修正或发起变更申请'),
  ).toBeVisible();
  for (const [label, value] of [
    ['目标', '虚构基线目标'],
    ['范围', '虚构基线范围'],
    ['主要验收要求', '虚构验收要求'],
  ] as const) {
    const field = editor.getByRole('textbox', { name: label, exact: true });
    await expect(field).toHaveValue(value);
    await expect(field).not.toBeEditable();
  }
  await expect(
    editor.getByRole('button', { name: '保存基本信息' }),
  ).toHaveCount(0);
  await expect(
    editor.getByRole('link', { name: '发起变更申请' }),
  ).toHaveAttribute('href', `#/scopes/${project.id}/change-requests/new`);
  await editor.getByRole('button', { name: '文字修正', exact: true }).click();
  await expect(baseline.getByRole('form', { name: '文字修正' })).toBeVisible();
});

test('另一会话确认基线后，基本信息草稿可复制和收起，明确放弃才清除', async ({
  baseURL,
  browser,
  page,
}) => {
  const other = await browser.newContext({ baseURL });
  try {
    const confirmer = await other.newPage();
    const project = await openBaselineProject(confirmer);
    await page.context().addCookies([
      {
        name: 'teamhub_session',
        value: planSessions.owner,
        url: webOrigin,
      },
    ]);
    const root = await call(page, 'auth', 'me', undefined);
    const handoff = await call(
      confirmer,
      'scope',
      'changeRootOwner',
      {
        id: project.id,
        expectedVersion: project.version,
        newOwnerId: root.id,
        reason: '虚构根负责人交接',
      },
      true,
    );
    await page.goto(`/#/scopes/${project.id}`);
    const edit = page.getByRole('button', {
      name: '编辑基本信息',
      exact: true,
    });
    await edit.click();
    const editor = page.getByRole('form', { name: '编辑基本信息' });
    const drafts = [
      ['目标', '虚构目标草稿'],
      ['范围', '虚构范围草稿\n包含台架'],
      ['主要验收要求', '虚构验收要求草稿'],
    ] as const;
    const field = (name: string) =>
      editor.getByRole('textbox', { name, exact: true });
    for (const [name, text] of drafts) await field(name).fill(text);

    await call(
      confirmer,
      'baseline',
      'confirm',
      {
        scopeId: project.id,
        expectedVersion: handoff.version,
        externalItemIds: [],
        externalCommitments: [],
        resources: [],
      },
      true,
    );
    await page.getByRole('button', { name: '刷新工作项', exact: true }).click();
    await expect(
      editor.getByText('已纳入基线，请用文字修正或发起变更申请'),
    ).toBeVisible();
    await expect(
      editor.getByRole('button', { name: '保存基本信息' }),
    ).toHaveCount(0);
    for (const [name, text] of drafts) {
      await expect(field(name)).toHaveValue(text);
      await expect(field(name)).not.toBeEditable();
      await field(name).selectText();
      const selected = await field(name).evaluate(
        (el: HTMLInputElement | HTMLTextAreaElement) =>
          el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0),
      );
      expect(selected).toBe(text);
    }
    await editor.getByRole('button', { name: '收起', exact: true }).click();
    await expect(editor).toBeHidden();
    await edit.click();
    for (const [name, text] of drafts)
      await expect(field(name)).toHaveValue(text);

    const opened = page.waitForEvent('popup');
    await editor.getByRole('link', { name: '发起变更申请' }).click();
    const request = await opened;
    await expect(
      request.getByRole('heading', { name: '发起变更申请' }),
    ).toBeVisible();
    await request.close();
    for (const [name, text] of drafts)
      await expect(field(name)).toHaveValue(text);

    await editor.getByRole('button', { name: '放弃草稿', exact: true }).click();
    for (const [name] of drafts) await expect(field(name)).toHaveValue('');
    await expect(editor.getByRole('button', { name: '放弃草稿' })).toHaveCount(
      0,
    );
  } finally {
    await other.close();
  }
});

for (const trigger of ['刷新范围', '直接提交'] as const) {
  test(`确认基线填写途中范围发生变化：${trigger}保留草稿及起始版本`, async ({
    page,
  }) => {
    const project = await openBaselineProject(page);
    const form = page.getByRole('form', { name: '确认初始基线' });
    const flag = form.getByRole('checkbox', { name: /虚构样件/ });
    const submit = form.getByRole('button', { name: '确认基线', exact: true });
    const warning = form.getByText('项目或版本已被修改，请核对后再确认', {
      exact: true,
    });
    // 打开页面后、动笔前的刷新不应使空白表单过期。
    await expect(flag).toBeVisible();
    await page.getByLabel('允许 AI 外部调用').click();
    await expect(page.getByText('当前项目资料禁止外发')).toBeVisible();
    await flag.check();
    await form.getByRole('button', { name: '添加对外承诺' }).click();
    await form.getByLabel('承诺内容').fill('虚构交付承诺');
    await form.getByLabel('承诺日期').fill('2027-01-12');
    await form.getByLabel('客户', { exact: true }).fill('虚构客户甲');
    await form.getByRole('button', { name: '添加资源承诺' }).click();
    await form.getByLabel('资源内容').fill('虚构资源甲');
    await form.getByLabel('关联工作项').selectOption({ label: '虚构样件' });
    await call(
      page,
      'scope',
      'setExternalAi',
      { scopeId: project.id, allowed: true },
      true,
    );
    if (trigger === '刷新范围') {
      await page.getByRole('button', { name: '刷新工作项' }).click();
      await expect(page.getByText('当前项目资料允许外发')).toBeVisible();
    } else {
      const response = page.waitForResponse(
        (r) =>
          r.url().includes('/baseline.confirm') &&
          r.request().method() === 'POST',
      );
      await submit.click();
      expect((await response).status()).toBe(409);
      expect((await response).request().postDataJSON()).toMatchObject({
        expectedVersion: project.version + 1,
      });
    }
    await expect(warning).toBeVisible();
    await expect(submit).toBeDisabled();
    await expect(flag).toBeChecked();
    await expect(form.getByLabel('承诺内容')).toHaveValue('虚构交付承诺');
    await expect(form.getByLabel('承诺日期')).toHaveValue('2027-01-12');
    await expect(form.getByLabel('客户', { exact: true })).toHaveValue(
      '虚构客户甲',
    );
    await expect(form.getByLabel('资源内容')).toHaveValue('虚构资源甲');
    await expect(
      form.getByLabel('关联工作项').locator('option:checked'),
    ).toHaveText('虚构样件');
    await form.getByRole('button', { name: '按最新内容重新填写' }).click();
    await expect(warning).toHaveCount(0);
    await expect(flag).not.toBeChecked();
    await expect(form.getByLabel('承诺内容')).toHaveCount(0);
    await expect(form.getByLabel('资源内容')).toHaveCount(0);
    await submit.click();
    await expect(page.getByRole('heading', { name: '第 1 版' })).toBeVisible();
  });
}

for (const query of ['baseline.current', 'scope.get', 'scope.items'] as const) {
  test(`基线草稿在 ${query} 刷新失败后保留，并核对起始版本`, async ({
    page,
  }) => {
    const project = await openBaselineProject(page);
    const form = page.getByRole('form', { name: '确认初始基线' });
    const flag = form.getByRole('checkbox', { name: /虚构样件/ });
    const submit = form.getByRole('button', { name: '确认基线', exact: true });
    await flag.check();
    await form.getByRole('button', { name: '添加对外承诺' }).click();
    await form.getByLabel('承诺内容').fill('保留样件');
    await form.getByLabel('承诺日期').fill('2027-01-12');
    await form.getByLabel('客户', { exact: true }).fill('虚构客户乙');
    await form.getByRole('button', { name: '添加资源承诺' }).click();
    await form.getByLabel('资源内容').fill('保留工装');
    const select = form.getByLabel('关联工作项');
    await select.selectOption({ label: '虚构样件' });
    const workItemId = await select.inputValue();

    const path = `**/api/trpc/${query}?*`;
    await page.route(
      path,
      (route) => route.fulfill({ status: 503, body: '暂时不可用' }),
      { times: 1 },
    );
    const failed = page.waitForResponse(path);
    await page.getByRole('button', { name: '刷新工作项' }).click();
    expect((await failed).status()).toBe(503);
    await expect(page.getByRole('alert').first()).toBeVisible();
    await expect(submit).toBeDisabled();
    if (query === 'scope.get') {
      await call(
        page,
        'scope',
        'setExternalAi',
        { scopeId: project.id, allowed: false },
        true,
      );
    }
    const recovered = page.waitForResponse(path);
    await page
      .getByRole('button', {
        name: query === 'scope.get' ? '重新读取项目' : '刷新工作项',
      })
      .click();
    expect((await recovered).ok()).toBe(true);
    await expect(flag).toBeChecked();
    await expect(form.getByLabel('承诺内容')).toHaveValue('保留样件');
    await expect(form.getByLabel('承诺日期')).toHaveValue('2027-01-12');
    await expect(form.getByLabel('客户', { exact: true })).toHaveValue(
      '虚构客户乙',
    );
    await expect(form.getByLabel('资源内容')).toHaveValue('保留工装');
    await expect(select).toHaveValue(workItemId);
    if (query === 'scope.get') {
      await expect(
        form.getByText('项目或版本已被修改，请核对后再确认'),
      ).toBeVisible();
      await expect(submit).toBeDisabled();
    } else {
      const request = page.waitForRequest('**/api/trpc/baseline.confirm');
      await submit.click();
      expect((await request).postDataJSON()).toMatchObject({
        expectedVersion: project.version,
        externalItemIds: [workItemId],
        resources: [{ text: '保留工装', workItemId }],
      });
      await expect(
        page.getByRole('heading', { name: '第 1 版' }),
      ).toBeVisible();
    }
  });
}

test('基线资源关联工作项移出后保留原选择，明确改选整个项目后才能提交', async ({
  page,
}) => {
  const project = await openBaselineProject(page);
  const form = page.getByRole('form', { name: '确认初始基线' });
  await form.getByRole('button', { name: '添加资源承诺' }).click();
  await form.getByLabel('资源内容').fill('预留样件工装');
  const select = form.getByLabel('关联工作项');
  await select.selectOption({ label: '虚构样件' });
  const id = await select.inputValue();
  const other = await call(
    page,
    'scope',
    'create',
    { kind: 'project', name: '虚构目标项目', rootOwnerId: project.rootOwnerId },
    true,
  );
  const item = await call(page, 'workItem', 'get', { id });
  await call(
    page,
    'workItem',
    'move',
    { id, expectedVersion: item.version, scopeId: other.id, parentId: null },
    true,
  );
  const refreshed = page.waitForResponse('**/api/trpc/scope.items?*');
  await page.getByRole('button', { name: '刷新工作项' }).click();
  expect((await refreshed).ok()).toBe(true);
  const submit = form.getByRole('button', { name: '确认基线', exact: true });
  const warning = form.getByText(
    '关联的工作项已不在本项目或版本中，请重新选择',
    { exact: true },
  );
  await expect(warning).toBeVisible();
  await expect(select).toHaveValue(id);
  await expect(submit).toBeDisabled();
  await select.selectOption({ label: '整个项目' });
  await expect(warning).toHaveCount(0);
  const request = page.waitForRequest('**/api/trpc/baseline.confirm');
  await submit.click();
  expect((await request).postDataJSON().resources).toEqual([
    { text: '预留样件工装', workItemId: null },
  ]);
  await expect(page.getByRole('heading', { name: '第 1 版' })).toBeVisible();
});

test('里程碑和交付物详情可以新增、修改和停用验收条件', async ({ page }) => {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.admin,
      url: webOrigin,
    },
  ]);
  const user = await call(page, 'auth', 'me', undefined);
  const { project } = await fixture(page, user.id);
  for (const type of ['milestone', 'deliverable'] as const) {
    const item = await call(
      page,
      'workItem',
      'create',
      {
        scopeId: project.id,
        ownerId: user.id,
        type,
        title: '虚构验收对象',
        acceptanceOwnerId: type === 'milestone' ? user.id : null,
      },
      true,
    );
    await page.goto(`/#/workitems/${item.id}`);
    const panel = page.getByRole('region', { name: '验收条件', exact: true });
    await panel.getByLabel('新增条件内容').fill('虚构样件已核对');
    await panel.getByRole('button', { name: '新增条件' }).click();
    const row = panel.getByRole('listitem');
    await expect(row).toContainText('第 1 版');
    await row.getByRole('button', { name: '修改' }).click();
    await row.getByLabel('修改条件内容').fill('虚构样件与清单一致');
    await row.getByRole('button', { name: '保存修改' }).click();
    await expect(row).toContainText('第 2 版');
    await expect(row).toContainText('虚构样件与清单一致');
    await row.getByRole('button', { name: '停用', exact: true }).click();
    await expect(row.getByRole('button', { name: '确认停用' })).toBeDisabled();
    await row.getByLabel('停用原因').fill('样件已替换');
    await row.getByRole('button', { name: '确认停用' }).click();
    await expect(row).toContainText('已停用');
    await expect(row).toContainText('样件已替换');
  }
});

async function call<M extends keyof Inputs, P extends keyof Inputs[M]>(
  page: Page,
  module: M,
  path: P,
  input: Inputs[M][P],
  write = false,
): Promise<P extends keyof Outputs[M] ? Outputs[M][P] : never> {
  const url = `/api/trpc/${String(module)}.${String(path)}`;
  const response = write
    ? await page.request.post(url, {
        headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
        data: input ?? null,
      })
    : await page.request.get(
        input === undefined
          ? url
          : `${url}?input=${encodeURIComponent(JSON.stringify(input))}`,
      );
  expect(response.ok(), `${String(module)}.${String(path)}`).toBe(true);
  return (await response.json()).result.data;
}

async function managerLogin(page: Page) {
  await call(
    page,
    'auth',
    'login',
    {
      loginName: seed.admin.login,
      password: seed.admin.password,
      code: await generate({ secret: seed.admin.secret }),
    },
    true,
  );
  const users = await call(page, 'org', 'listUsers', {
    search: seed.other.login,
    status: 'active',
  });
  const manager = users.items.find(
    (user) => user.loginName === seed.other.login,
  );
  if (!manager) throw new Error('缺少虚构管理者');
  if (!manager.roles.includes('team_manager')) {
    await call(
      page,
      'org',
      'updateRoles',
      { userId: manager.id, version: manager.version, roles: ['team_manager'] },
      true,
    );
  }
  await call(page, 'auth', 'logout', undefined, true);
  await page.goto('/');
  await page.getByLabel('登录名', { exact: true }).fill(seed.other.login);
  await page.getByLabel('密码', { exact: true }).fill(seed.other.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page
    .getByRole('navigation', { name: '主导航' })
    .getByRole('link', { name: '工作' })
    .click();
  await page.getByRole('link', { name: '项目与版本', exact: true }).click();
  await expect(page.getByRole('heading', { name: '项目与版本' })).toBeVisible();
  return manager;
}

async function setSession(page: Page, value: string) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value,
      url: webOrigin,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
}

async function fixture(page: Page, ownerId: string) {
  const suffix = randomUUID();
  const product = await call(
    page,
    'product',
    'create',
    { name: `虚构产品-${suffix}` },
    true,
  );
  const release = await call(
    page,
    'scope',
    'create',
    {
      kind: 'release',
      name: `虚构版本-${suffix}`,
      rootOwnerId: ownerId,
      productId: product.id,
    },
    true,
  );
  const project = await call(
    page,
    'scope',
    'create',
    {
      kind: 'project',
      name: `虚构项目-${suffix}`,
      rootOwnerId: ownerId,
    },
    true,
  );
  await call(
    page,
    'scope',
    'linkRelease',
    { projectId: project.id, releaseId: release.id },
    true,
  );
  return { project, release };
}

async function ordinaryChildOwnerFixture(page: Page) {
  await call(
    page,
    'auth',
    'login',
    {
      loginName: seed.admin.login,
      password: seed.admin.password,
      code: await generate({ secret: seed.admin.secret }),
    },
    true,
  );
  const root = await call(page, 'auth', 'me', undefined);
  const users = await call(page, 'org', 'listUsers', {
    search: seed.other.login,
  });
  const member = users.items.find(
    (user) => user.loginName === seed.other.login,
  );
  if (!member) throw new Error('缺少虚构子任务负责人');
  if (member.roles.length > 0) {
    await call(
      page,
      'org',
      'updateRoles',
      {
        userId: member.id,
        version: member.version,
        roles: [],
      },
      true,
    );
  }
  const project = await call(
    page,
    'scope',
    'create',
    {
      kind: 'project',
      name: `虚构子任务权限项目-${randomUUID()}`,
      rootOwnerId: root.id,
    },
    true,
  );
  const parent = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: project.id,
      type: 'work_package',
      title: '虚构他人负责的父节点',
      ownerId: root.id,
    },
    true,
  );
  const target = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: project.id,
      type: 'work_package',
      title: '虚构无权编辑的新父节点',
      ownerId: root.id,
    },
    true,
  );
  const child = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: project.id,
      type: 'task',
      title: '虚构本人负责的子任务',
      parentId: parent.id,
      ownerId: member.id,
    },
    true,
  );
  await call(page, 'auth', 'logout', undefined, true);
  await call(
    page,
    'auth',
    'login',
    {
      loginName: seed.other.login,
      password: seed.other.password,
    },
    true,
  );
  const me = await call(page, 'auth', 'me', undefined);
  expect(me).toMatchObject({ id: member.id, roles: [] });
  expect(me.id).not.toBe(root.id);
  await page.goto(`/#/scopes/${project.id}`);
  await page
    .getByRole('treegrid')
    .getByRole('row')
    .filter({ hasText: child.title })
    .getByRole('button', { name: '编辑', exact: true })
    .click();
  return { child, parent, target };
}

test('an ordinary child owner edits the title without submitting an unchanged parentId', async ({
  page,
}) => {
  const { child, parent } = await ordinaryChildOwnerFixture(page);
  const dialog = page.getByRole('dialog', { name: '编辑工作项' });
  await expect(dialog.getByLabel('父工作项')).toHaveValue(parent.id);
  await dialog
    .getByLabel('标题', { exact: true })
    .fill('虚构普通成员改好的标题');
  const request = page.waitForRequest((entry) =>
    entry.url().endsWith('/workItem.update'),
  );
  await dialog.getByRole('button', { name: '保存工作项' }).click();
  const input = (await request).postDataJSON();
  expect(input).not.toHaveProperty('parentId');
  expect(input).toMatchObject({
    id: child.id,
    expectedVersion: child.version,
    title: '虚构普通成员改好的标题',
  });
  await expect(dialog).toHaveCount(0);
  expect(await call(page, 'workItem', 'get', { id: child.id })).toMatchObject({
    title: '虚构普通成员改好的标题',
    parentId: parent.id,
    version: 2,
  });
  await page.reload();
  await expect(page.getByRole('treegrid')).toContainText(
    '虚构普通成员改好的标题',
  );
});

test('an ordinary child owner cannot move the task to a parent they cannot edit', async ({
  page,
}) => {
  const { child, parent, target } = await ordinaryChildOwnerFixture(page);
  const dialog = page.getByRole('dialog', { name: '编辑工作项' });
  await dialog.getByLabel('父工作项').selectOption(target.id);
  await dialog.getByLabel('标题', { exact: true }).fill('虚构不应保存的标题');
  const response = page.waitForResponse((entry) =>
    entry.url().endsWith('/workItem.update'),
  );
  await dialog.getByRole('button', { name: '保存工作项' }).click();
  const result = await response;
  expect(result.request().postDataJSON()).toMatchObject({
    id: child.id,
    expectedVersion: child.version,
    parentId: target.id,
  });
  expect(result.status()).toBe(403);
  expect((await result.json()).error.data.appCode).toBe('INACCESSIBLE');
  await expect(dialog.getByRole('alert')).toContainText('无权访问或内容不存在');
  expect(await call(page, 'workItem', 'get', { id: child.id })).toMatchObject({
    title: child.title,
    parentId: parent.id,
    version: child.version,
  });
});

test('manager creates a project linked to a release and builds a tree', async ({
  page,
}) => {
  const manager = await managerLogin(page);
  const suffix = randomUUID();
  await page.getByRole('button', { name: '新建项目或版本' }).click();
  await page.getByLabel('类型', { exact: true }).selectOption('release');
  await page.getByLabel('新产品名称').fill(`虚构产品-${suffix}`);
  await page.getByRole('button', { name: '创建产品', exact: true }).click();
  await expect(page.getByLabel('产品', { exact: true })).not.toHaveValue('');
  await page.getByLabel('名称', { exact: true }).fill(`虚构版本-${suffix}`);
  await page.getByLabel('搜索根负责人').fill(seed.other.login);
  await page.getByLabel('根负责人', { exact: true }).selectOption(manager.id);
  await page
    .getByLabel('范围', { exact: true })
    .fill('试制范围\n覆盖台架和样件');
  await page
    .getByLabel('主要验收要求', { exact: true })
    .fill('核查试验记录\n确认样件尺寸');
  await page.getByRole('button', { name: '创建', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: `虚构版本-${suffix}` }),
  ).toBeVisible();
  await expect(page.getByText(/范围：试制范围/)).toContainText(
    '覆盖台架和样件',
  );
  await expect(page.getByText(/主要验收要求：核查试验记录/)).toContainText(
    '确认样件尺寸',
  );
  await page.getByRole('button', { name: '编辑基本信息', exact: true }).click();
  const basicInfo = page.getByRole('form', { name: '编辑基本信息' });
  await basicInfo
    .getByRole('textbox', { name: '范围', exact: true })
    .fill('虚构版本新范围');
  await basicInfo.getByRole('button', { name: '保存基本信息' }).click();
  await expect(
    page.getByText('范围：虚构版本新范围', { exact: true }),
  ).toBeVisible();
  await page
    .getByRole('navigation', { name: '主导航' })
    .getByRole('link', { name: '工作' })
    .click();
  await page.getByRole('link', { name: '项目与版本', exact: true }).click();
  await page.getByRole('button', { name: '新建项目或版本' }).click();
  await page.getByLabel('名称', { exact: true }).fill(`虚构项目-${suffix}`);
  await page.getByLabel('搜索根负责人').fill(seed.other.login);
  await page.getByLabel('根负责人', { exact: true }).selectOption(manager.id);
  await page.getByRole('button', { name: '创建', exact: true }).click();
  await page.getByLabel('搜索版本').fill(`虚构版本-${suffix}`);
  await page
    .getByLabel('关联版本', { exact: true })
    .selectOption({ label: `虚构版本-${suffix}` });
  await page.getByRole('button', { name: '关联版本', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('版本已关联');
  for (const [type, title, parent] of [
    ['milestone', '虚构集成里程碑', ''],
    ['work_package', '固件集成', '虚构集成里程碑'],
    ['task', '虚构联调任务', '固件集成'],
  ]) {
    await page.getByRole('button', { name: '新建工作项', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: '新建工作项' });
    await dialog.getByLabel('工作项类型').selectOption(type ?? '');
    await dialog.getByLabel('标题', { exact: true }).fill(title ?? '');
    await dialog
      .getByLabel('搜索负责人', { exact: true })
      .fill(seed.other.login);
    await dialog.getByLabel('负责人', { exact: true }).selectOption(manager.id);
    if (parent)
      await dialog.getByLabel('父工作项').selectOption({ label: parent });
    if (type === 'milestone') {
      await expect(
        dialog.getByLabel('验收负责人', { exact: true }),
      ).toHaveAttribute('required', '');
      await expect(
        dialog.getByLabel('验收负责人', { exact: true }),
      ).toHaveValue('');
      await dialog.getByLabel('搜索验收负责人').fill(seed.other.login);
      await dialog
        .getByLabel('验收负责人', { exact: true })
        .selectOption(manager.id);
    }
    await dialog.getByRole('button', { name: '保存工作项' }).click();
    await expect(dialog).toHaveCount(0);
  }
  await expect(page.getByRole('treegrid')).toContainText('固件集成');
  await expect(page.getByRole('treegrid')).toContainText('虚构联调任务');
  await page.getByRole('button', { name: '折叠虚构集成里程碑' }).click();
  await expect(page.getByRole('treegrid')).not.toContainText('固件集成');
  await page.getByRole('button', { name: '展开虚构集成里程碑' }).click();
  await expect(page.getByRole('treegrid')).toContainText('固件集成');
  await page.reload();
  await expect(page.getByRole('treegrid')).toContainText('虚构联调任务');
});

test('planned effort can be left blank, entered, and cleared', async ({
  page,
}) => {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.admin,
      url: webOrigin,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  const owner = await call(page, 'auth', 'me', undefined);
  const { project } = await fixture(page, owner.id);
  const title = '虚构预计投入任务';
  await page.goto(`/#/scopes/${project.id}`);
  await page.getByRole('button', { name: '新建工作项', exact: true }).click();
  const create = page.getByRole('dialog', { name: '新建工作项' });
  await create.getByLabel('标题', { exact: true }).fill(title);
  await create.getByLabel('搜索负责人', { exact: true }).fill(owner.loginName);
  await create.getByLabel('负责人', { exact: true }).selectOption(owner.id);
  const estimateLabel = '预计投入（小时，选填）';
  await expect(create.getByLabel(estimateLabel, { exact: true })).toHaveValue(
    '',
  );
  await create.getByRole('button', { name: '保存工作项' }).click();
  await expect(create).toHaveCount(0);
  const editButton = page
    .getByRole('treegrid')
    .getByRole('row')
    .filter({ hasText: title })
    .getByRole('button', { name: '编辑', exact: true });
  await editButton.click();
  const edit = page.getByRole('dialog', { name: '编辑工作项' });
  const estimate = edit.getByLabel(estimateLabel, { exact: true });
  await expect(estimate).toHaveValue('');
  await estimate.fill('2.5');
  await edit.getByRole('button', { name: '保存工作项' }).click();
  await expect(edit).toHaveCount(0);
  await page.reload();
  await editButton.click();
  await expect(estimate).toHaveValue('2.5');
  await estimate.fill('');
  await edit.getByRole('button', { name: '保存工作项' }).click();
  await expect(edit).toHaveCount(0);
  await page.reload();
  await editButton.click();
  await expect(estimate).toHaveValue('');
});

test('a project view shows referenced release items marked as 引用', async ({
  page,
}) => {
  const manager = await managerLogin(page);
  const { project, release } = await fixture(page, manager.id);
  const parent = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: release.id,
      type: 'work_package',
      title: '虚构版本工作包',
      ownerId: manager.id,
    },
    true,
  );
  const task = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: release.id,
      parentId: parent.id,
      type: 'task',
      title: '虚构版本任务',
      ownerId: manager.id,
    },
    true,
  );
  const unrelated = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: release.id,
      type: 'task',
      title: '虚构未引用任务',
      ownerId: manager.id,
    },
    true,
  );
  await page.goto(`/#/scopes/${project.id}`);
  await page.getByLabel('搜索版本').fill(release.name);
  await page.getByLabel('关联版本', { exact: true }).selectOption(release.id);
  await page.getByLabel('引用工作项', { exact: true }).selectOption(parent.id);
  await page.getByRole('button', { name: '添加引用', exact: true }).click();
  const row = page
    .getByRole('treegrid')
    .getByRole('row')
    .filter({ hasText: parent.title });
  await expect(row).toContainText('引用');
  await expect(row).toContainText('测试成员');
  await expect(row).toContainText('未开始');
  await expect(row).toContainText('0%');
  await expect(page.getByRole('treegrid')).not.toContainText(task.title);
  await expect(page.getByRole('treegrid')).not.toContainText(unrelated.title);
  await call(
    page,
    'workItem',
    'setStatus',
    { id: task.id, expectedVersion: task.version, status: 'done' },
    true,
  );
  const started = await call(
    page,
    'workItem',
    'setStatus',
    { id: parent.id, expectedVersion: parent.version, status: 'in_progress' },
    true,
  );
  const candidates = await call(page, 'org', 'listUsers', {
    search: 'fictional-pagination-1',
    status: 'active',
  });
  const newOwner = candidates.items.find(
    (user) => user.loginName === 'fictional-pagination-1',
  );
  if (!newOwner) throw new Error('缺少虚构接任负责人');
  const updated = await call(
    page,
    'workItem',
    'update',
    {
      id: parent.id,
      expectedVersion: started.version,
      ownerId: newOwner.id,
    },
    true,
  );
  await page.reload();
  await expect(row).toContainText('虚构分页成员1');
  await expect(row).not.toContainText('测试成员');
  await expect(row).toContainText('进行中');
  await expect(row).toContainText('100%');
  await page.goto(`/#/scopes/${release.id}`);
  const source = page
    .getByRole('treegrid')
    .getByRole('row')
    .filter({ hasText: parent.title });
  await expect(source).toContainText('虚构分页成员1');
  await expect(source).toContainText('进行中');
  await expect(source).toContainText('100%');
  await expect(source).not.toContainText('引用');
  await call(
    page,
    'scope',
    'addItemRef',
    { projectId: project.id, workItemId: task.id },
    true,
  );
  await page.goto(`/#/scopes/${project.id}`);
  const refs = await call(page, 'scope', 'items', { id: project.id });
  const ref = refs.find((item) => item.id === parent.id);
  const removal = page.waitForRequest((request) =>
    request.url().endsWith('/scope.removeItemRef'),
  );
  await row.getByRole('button', { name: '移除引用' }).click();
  expect((await removal).postDataJSON()).toEqual({
    projectId: project.id,
    workItemId: parent.id,
    id: ref?.referenceId,
    expectedVersion: ref?.referenceVersion,
  });
  await expect(row).toHaveCount(0);
  const childReference = page
    .getByRole('treegrid')
    .getByRole('row')
    .filter({ hasText: task.title });
  await expect(childReference).toContainText('引用');
  await expect(childReference).toHaveAttribute('aria-level', '1');
  expect(await call(page, 'workItem', 'get', { id: parent.id })).toMatchObject({
    version: updated.version,
  });
});

test('milestone line shows status as text, not color only', async ({
  page,
}) => {
  const manager = await managerLogin(page);
  const { project } = await fixture(page, manager.id);
  const item = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: project.id,
      type: 'milestone',
      title: '虚构验收节点',
      ownerId: manager.id,
      acceptanceOwnerId: manager.id,
      plannedDue: '2026-12-10',
    },
    true,
  );
  await page.goto(`/#/scopes/${project.id}`);
  const line = page.getByRole('region', { name: '里程碑线' });
  await expect(line).toContainText('虚构验收节点');
  await expect(line).toContainText('2026-12-10');
  await expect(line).toContainText('未开始');
  await call(
    page,
    'workItem',
    'setStatus',
    { id: item.id, expectedVersion: item.version, status: 'done' },
    true,
  );
  await page.reload();
  await expect(line).toContainText('已完成');
});

test('item history shows who changed what', async ({ page }) => {
  const manager = await managerLogin(page);
  const { project } = await fixture(page, manager.id);
  await call(
    page,
    'workItem',
    'create',
    {
      scopeId: project.id,
      type: 'task',
      title: '虚构原始标题',
      ownerId: manager.id,
      collaboratorIds: [manager.id],
      resourceNeeds: [{ kind: '虚构硬件', description: '虚构板卡' }],
    },
    true,
  );
  await page.goto(`/#/scopes/${project.id}`);
  const row = page
    .getByRole('treegrid')
    .getByRole('row')
    .filter({ hasText: '虚构原始标题' });
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '编辑工作项' });
  await dialog.getByLabel('标题', { exact: true }).fill('虚构更新标题');
  await dialog.getByRole('button', { name: '保存工作项' }).click();
  await expect(dialog).toHaveCount(0);
  await page
    .getByRole('treegrid')
    .getByRole('row')
    .filter({ hasText: '虚构更新标题' })
    .getByRole('button', { name: '历史' })
    .click();
  const history = page.getByRole('region', { name: '工作项历史' });
  await expect(history).toContainText('测试成员');
  await expect(history).toContainText('修改工作项');
  await expect(history).toContainText('标题：虚构原始标题 → 虚构更新标题');
  await expect(history).toContainText('协作者：无 → 测试成员');
  await expect(history).toContainText('资源需求：无 → 虚构硬件（虚构板卡）');
});

test('an editing draft keeps its expectedVersion and completed items use stillDone for recheck', async ({
  page,
}) => {
  const manager = await managerLogin(page);
  const { project } = await fixture(page, manager.id);
  const item = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: project.id,
      type: 'task',
      title: '虚构并发工作项',
      ownerId: manager.id,
    },
    true,
  );
  await page.goto(`/#/scopes/${project.id}`);
  const row = page
    .getByRole('treegrid')
    .getByRole('row')
    .filter({ hasText: item.title });
  await row.getByRole('button', { name: '编辑', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '编辑工作项' });
  await dialog.getByLabel('标题', { exact: true }).fill('虚构本地草稿');
  const done = await call(
    page,
    'workItem',
    'setStatus',
    { id: item.id, expectedVersion: item.version, status: 'done' },
    true,
  );
  const refresh = page.waitForResponse((response) =>
    response.url().includes('/scope.items'),
  );
  await page.evaluate(() =>
    window.dispatchEvent(new Event('visibilitychange')),
  );
  await refresh;
  await dialog.getByRole('button', { name: '保存工作项' }).click();
  await expect(dialog.getByRole('alert')).toContainText(
    '内容已被其他人修改，请刷新后重试',
  );
  await expect(dialog.getByLabel('标题', { exact: true })).toHaveValue(
    '虚构本地草稿',
  );
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await call(
    page,
    'workItem',
    'update',
    { id: item.id, expectedVersion: done.version, description: '虚构内容调整' },
    true,
  );
  await page.reload();
  const request = page.waitForRequest((entry) =>
    entry.url().endsWith('/workItem.confirmRecheck'),
  );
  await row.getByRole('button', { name: '确认仍已完成' }).click();
  expect((await request).postDataJSON()).toMatchObject({ stillDone: true });
  await expect(row).not.toContainText('需复核');
});

test('a work item shows predecessors and successors and cancels with a version and reason', async ({
  page,
}) => {
  // 沿用已有的 E2E 会话，业务场景不额外消耗整套回归的登录限额。
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.admin,
      url: webOrigin,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  const manager = await call(page, 'auth', 'me', undefined);
  const { project } = await fixture(page, manager.id);
  const paginationSearch = project.name.slice('虚构项目-'.length);
  await page.route('**/trpc/scope.list?*', async (route) => {
    const url = new URL(route.request().url());
    const input = JSON.parse(url.searchParams.get('input') ?? '{}');
    if (input.search !== paginationSearch) {
      await route.continue();
      return;
    }
    url.searchParams.set('input', JSON.stringify({ ...input, limit: 1 }));
    await route.fulfill({ response: await route.fetch({ url: url.href }) });
  });
  const upstream = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: project.id,
      type: 'task',
      title: '虚构依赖前置',
      ownerId: manager.id,
    },
    true,
  );
  const downstream = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: project.id,
      type: 'task',
      title: '虚构依赖后续',
      ownerId: manager.id,
    },
    true,
  );
  await page.goto(`/#/scopes/${project.id}`);
  await page
    .getByRole('row')
    .filter({ hasText: downstream.title })
    .getByRole('button', { name: '编辑', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: '编辑工作项' });
  const panel = dialog.getByRole('region', { name: '工作项依赖' });
  await panel.getByLabel('搜索前置项目或版本').fill(paginationSearch);
  const dialogNext = panel.getByRole('button', {
    name: '前置工作项的项目与版本：下一页',
    exact: true,
  });
  await expect(dialogNext).toHaveText('下一页');
  await expect(
    dialog.getByRole('button', { name: '负责人：下一页', exact: true }),
  ).toBeVisible();
  await dialogNext.click();
  const dialogFirst = panel.getByRole('button', {
    name: '前置工作项的项目与版本：回到第一页',
    exact: true,
  });
  await expect(dialogFirst).toHaveText('回到第一页');
  await dialogFirst.click();
  await panel.getByLabel('搜索前置项目或版本').clear();
  await panel
    .getByLabel('前置项目或版本', { exact: true })
    .selectOption(project.id);
  await panel
    .getByLabel('前置工作项', { exact: true })
    .selectOption(upstream.id);
  const request = page.waitForRequest((entry) =>
    entry.url().endsWith('/dependency.create'),
  );
  await panel.getByRole('button', { name: '新增前置依赖' }).click();
  expect((await request).postDataJSON()).toMatchObject({
    upstreamId: upstream.id,
    downstreamId: downstream.id,
    expectedVersion: downstream.version,
  });
  await expect(panel.getByRole('listitem')).toContainText('未满足');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await page
    .getByRole('row')
    .filter({ hasText: upstream.title })
    .getByRole('link', { name: '详情', exact: true })
    .click();
  await expect(
    page.getByRole('heading', { name: upstream.title, exact: true }),
  ).toBeVisible();
  const successors = page.getByRole('region', { name: '后续依赖' });
  await successors.getByRole('link', { name: downstream.title }).click();
  await expect(
    page.getByRole('heading', { name: downstream.title, exact: true }),
  ).toBeVisible();
  const detail = page.getByRole('region', { name: '工作项依赖' });
  await detail.getByLabel('搜索前置项目或版本').fill(paginationSearch);
  const detailNext = detail.getByRole('button', {
    name: '下一页',
    exact: true,
  });
  await expect(detailNext).toHaveText('下一页');
  await detailNext.click();
  const detailFirst = detail.getByRole('button', {
    name: '回到第一页',
    exact: true,
  });
  await expect(detailFirst).toHaveText('回到第一页');
  await detailFirst.click();
  await expect(detailNext).toBeVisible();
  const predecessors = page.getByRole('region', { name: '前置依赖' });
  await expect(
    predecessors.getByRole('button', { name: '取消依赖' }),
  ).toBeVisible();
  await predecessors.getByRole('button', { name: '取消依赖' }).click();
  const cancel = predecessors.getByRole('button', { name: '确认取消依赖' });
  await expect(cancel).toBeDisabled();
  await predecessors.getByLabel('取消依赖原因').fill('虚构不再等待');
  await cancel.click();
  await expect(predecessors).toContainText('已取消');
  await expect(predecessors).toContainText('虚构不再等待');
  await page.getByRole('button', { name: /通知，未读/ }).click();
  await page.locator('.bell-group > a').filter({ hasText: /^通知/ }).click();
  await page
    .getByRole('link', { name: '一条前置依赖已取消，请查看依赖列表' })
    .first()
    .click();
  await expect(
    page.getByRole('heading', { name: downstream.title, exact: true }),
  ).toBeVisible();
});

test('an ordinary project member creates a dependency on a referenced version item', async ({
  page,
}) => {
  await setSession(page, recordSessions.admin);
  const root = await call(page, 'auth', 'me', undefined);
  const users = await call(page, 'org', 'listUsers', {
    search: seed.other.login,
  });
  const member = users.items.find(
    (user) => user.loginName === seed.other.login,
  );
  if (!member) throw new Error('缺少虚构项目成员');
  if (member.roles.length)
    await call(
      page,
      'org',
      'updateRoles',
      { userId: member.id, version: member.version, roles: [] },
      true,
    );
  const { project, release } = await fixture(page, root.id);
  const upstream = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: release.id,
      type: 'task',
      title: '虚构被引用的版本前置项',
      ownerId: root.id,
    },
    true,
  );
  const sibling = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: release.id,
      type: 'task',
      title: '虚构未引用的版本节点',
      ownerId: root.id,
    },
    true,
  );
  const downstream = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: project.id,
      type: 'task',
      title: '虚构普通成员后续项',
      ownerId: member.id,
    },
    true,
  );
  await call(
    page,
    'scope',
    'addItemRef',
    { projectId: project.id, workItemId: upstream.id },
    true,
  );
  await setSession(page, recordSessions.other);
  expect(await call(page, 'auth', 'me', undefined)).toMatchObject({
    id: member.id,
    roles: [],
  });
  expect(
    (
      await page.request.get('/api/trpc/workItem.tree', {
        params: { input: JSON.stringify({ scopeId: release.id }) },
      })
    ).status(),
  ).toBe(403);
  expect(
    (
      await page.request.get('/api/trpc/workItem.get', {
        params: { input: JSON.stringify({ id: sibling.id }) },
      })
    ).status(),
  ).toBe(403);
  expect(
    await call(page, 'workItem', 'get', { id: upstream.id }),
  ).toMatchObject({ id: upstream.id });
  await page.goto(`/#/workitems/${downstream.id}`);
  const panel = page.getByRole('region', { name: '工作项依赖' });
  await panel
    .getByLabel('前置项目或版本', { exact: true })
    .selectOption(project.id);
  const options = panel.getByLabel('前置工作项', { exact: true });
  await expect(options.locator(`option[value="${upstream.id}"]`)).toHaveCount(
    1,
  );
  await expect(options.locator(`option[value="${sibling.id}"]`)).toHaveCount(0);
  await options.selectOption(upstream.id);
  await panel.getByRole('button', { name: '新增前置依赖' }).click();
  await expect(panel.getByRole('region', { name: '前置依赖' })).toContainText(
    upstream.title,
  );
  expect(
    (await call(page, 'dependency', 'listFor', { workItemId: downstream.id }))
      .upstreams[0]?.item,
  ).toMatchObject({ id: upstream.id, canOpen: true });
});

test('基线文字修正同步到工作项和只读条件', async ({ page }) => {
  const project = await openBaselineProject(page);
  const [item] = await call(page, 'scope', 'items', { id: project.id });
  if (!item) throw new Error('缺少样件');
  await call(
    page,
    'condition',
    'create',
    {
      scopeId: project.id,
      workItemId: item.id,
      kind: 'deliverable',
      text: '初检',
    },
    true,
  );
  await page.getByRole('button', { name: '确认基线', exact: true }).click();
  const panel = page.getByRole('region', { name: '基线', exact: true });
  await panel.getByRole('button', { name: '文字修正', exact: true }).click();
  const form = panel.getByRole('form', { name: '文字修正' });
  await form.getByLabel('交付物标题').fill('  修正样件  ');
  await form.getByLabel('验收条件').fill('外观初检');
  await expect(
    form.getByRole('button', { name: '保存文字修正' }),
  ).toBeDisabled();
  await form.getByLabel('修正原因').fill('补充名称');
  await form.getByRole('button', { name: '保存文字修正' }).click();
  await expect(panel.getByRole('heading', { name: '第 2 版' })).toBeVisible();
  await expect(panel).toContainText('修正原因：补充名称');
  await page
    .getByRole('row')
    .filter({ hasText: '修正样件' })
    .getByRole('button', { name: '编辑', exact: true })
    .click();
  const dialog = page.getByRole('dialog', { name: '编辑工作项' });
  await expect(dialog.getByLabel('标题', { exact: true })).toHaveAttribute(
    'readonly',
    '',
  );
  await expect(dialog.getByLabel('工作项类型')).toBeDisabled();
  await expect(dialog.getByLabel('计划到期')).toBeEditable();
  await dialog.getByLabel('说明', { exact: true }).fill('只改说明');
  await dialog.getByRole('button', { name: '保存工作项' }).click();
  await expect(dialog).toHaveCount(0);
  expect(await call(page, 'workItem', 'get', { id: item.id })).toMatchObject({
    title: '修正样件',
    description: '只改说明',
  });
  await page.goto(`/#/workitems/${item.id}`);
  const conditions = page.getByRole('region', {
    name: '验收条件',
    exact: true,
  });
  await expect(conditions).toContainText('外观初检');
  await expect(conditions).toContainText('基线内容，请通过变更申请修改');
  await expect(
    conditions.getByRole('button', { name: /^(修改|停用|新增条件)$/ }),
  ).toHaveCount(0);
});

for (const [query, versionChanged] of [
  ['baseline.current', false],
  ['baseline.current', true],
  ['scope.get', false],
] as const) {
  test(`文字修正草稿在 ${query} 读取失败后保留，恢复时版本${versionChanged ? '变化' : '相同'}`, async ({
    page,
  }) => {
    const { id: scopeId } = await openBaselineProject(page);
    await page.getByRole('button', { name: '确认基线', exact: true }).click();
    const panel = page.getByRole('region', { name: '基线', exact: true });
    await panel.getByRole('button', { name: '文字修正', exact: true }).click();
    const original = await call(page, 'baseline', 'current', { scopeId });
    if (!original) throw new Error('缺少基线');
    const form = panel.getByRole('form', { name: '文字修正' });
    const title = form.getByLabel('交付物标题');
    const reason = form.getByLabel('修正原因');
    const submit = form.getByRole('button', { name: '保存文字修正' });
    await title.fill('保留的标题');
    await reason.fill('保留的原因');
    const path = `**/api/trpc/${query}?*`;
    await page.route(
      path,
      (route) => route.fulfill({ status: 503, body: '暂不可用' }),
      { times: 1 },
    );
    const failed = page.waitForResponse(path);
    await page.getByRole('button', { name: '刷新工作项' }).click();
    expect((await failed).status()).toBe(503);
    await expect(page.getByRole('alert').first()).toBeVisible();
    await expect(submit).toBeDisabled();
    if (versionChanged)
      await call(
        page,
        'baseline',
        'correctText',
        {
          scopeId,
          expectedBaselineVersionId: original.id,
          draft: { ...original.content, goal: '另一会话修改' },
          reason: '更新目标',
        },
        true,
      );
    const recovered = page.waitForResponse(path);
    await page
      .getByRole('button', {
        name: query === 'scope.get' ? '重新读取项目' : '重新读取当前基线',
        exact: true,
      })
      .click();
    expect((await recovered).ok()).toBe(true);
    await expect(title).toHaveValue('保留的标题');
    await expect(reason).toHaveValue('保留的原因');
    if (versionChanged) {
      await expect(
        form.getByText('基线已被修改，请核对后再提交'),
      ).toBeVisible();
      await expect(submit).toBeDisabled();
    } else {
      await title.fill('继续编辑的标题');
      const request = page.waitForRequest('**/api/trpc/baseline.correctText');
      await submit.click();
      expect((await request).postDataJSON()).toMatchObject({
        expectedBaselineVersionId: original.id,
        reason: '保留的原因',
        draft: { deliverables: [{ title: '继续编辑的标题' }] },
      });
      await expect(
        panel.getByRole('heading', { name: '第 2 版' }),
      ).toBeVisible();
    }
  });
}

test('变更申请保留编辑草稿，支持预览、修订和撤回', async ({ page }) => {
  const project = await openBaselineProject(page);
  const [item] = await call(page, 'scope', 'items', { id: project.id });
  if (!item) throw new Error('缺少虚构交付物');
  await call(
    page,
    'condition',
    'create',
    {
      scopeId: project.id,
      workItemId: item.id,
      kind: 'deliverable',
      text: '记录试制结果',
    },
    true,
  );
  await call(
    page,
    'baseline',
    'confirm',
    {
      scopeId: project.id,
      expectedVersion: 1,
      resources: [],
      externalCommitments: [],
      externalItemIds: [],
    },
    true,
  );
  await page.reload();
  await page
    .getByRole('link', { name: '发起变更申请', exact: true })
    .first()
    .click();
  await page.getByLabel('申请标题').fill('虚构范围调整');
  await page.getByLabel('申请原因').fill('虚构试验');
  await page.getByLabel('影响说明').fill('只影响样件');
  await page.getByLabel('范围文字').fill('包含试制');
  await page.getByRole('button', { name: '移除条件' }).click();
  await page.getByRole('button', { name: '添加验收条件' }).click();
  await page
    .getByRole('textbox', { name: '验收条件', exact: true })
    .fill('记录试制结果');
  const readPath = '**/api/trpc/baseline.current?*';
  await page.route(
    readPath,
    (route) => route.fulfill({ status: 503, body: '暂不可用' }),
    { times: 1 },
  );
  await page.getByRole('button', { name: '刷新范围与基线' }).click();
  await expect(page.getByRole('alert')).toContainText('草稿已保留');
  await expect(page.getByRole('button', { name: '提交申请' })).toBeDisabled();
  await expect(page.getByLabel('范围文字')).toHaveValue('包含试制');
  await page.getByRole('button', { name: '刷新范围与基线' }).click();
  await page.getByRole('button', { name: '预览影响' }).click();
  await expect(page.getByText('无下游影响')).toBeVisible();
  await page.getByRole('button', { name: '提交申请' }).click();
  await expect(
    page.getByRole('heading', { name: '虚构范围调整' }),
  ).toBeVisible();
  await expect(page.getByText('包含试制', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('row').filter({ hasText: '虚构样件 · 验收条件' }),
  ).toContainText('记录试制结果');
  await page.getByRole('link', { name: '修改申请' }).click();
  await expect(page.getByLabel('范围文字')).toHaveValue('包含试制');
  await page.getByLabel('影响说明').fill('推迟一天');
  await page.getByRole('button', { name: '保存修订' }).click();
  await expect(page.getByText('推迟一天', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: '撤回', exact: true }).click();
  await expect(page.getByText('已撤回', { exact: true })).toBeVisible();
  await page.goto(`/#/scopes/${project.id}`);
  await expect(page.getByRole('link', { name: '虚构范围调整' })).toBeVisible();
});

test('变更申请提交前发现基线已更新时保留草稿及起始版本', async ({ page }) => {
  const { id: scopeId } = await openBaselineProject(page);
  await page.getByRole('button', { name: '确认基线', exact: true }).click();
  await page.getByRole('link', { name: '申请变更基线' }).click();
  await page.getByLabel('申请标题').fill('范围核对');
  await page.getByLabel('申请原因').fill('客户反馈');
  await page.getByLabel('影响说明').fill('补充试验');
  await page.getByLabel('范围文字').fill('保留的范围草稿');
  const base = await call(page, 'baseline', 'current', { scopeId });
  if (!base) throw new Error('缺少基线');
  await call(
    page,
    'baseline',
    'correctText',
    {
      scopeId,
      expectedBaselineVersionId: base.id,
      draft: { ...base.content, goal: '更新的目标' },
      reason: '另一位操作者修正目标',
    },
    true,
  );
  await page.getByRole('button', { name: '提交申请' }).click();
  await expect(page.getByText('基线已变化，草稿已保留。')).toBeVisible();
  await expect(page.getByLabel('范围文字')).toHaveValue('保留的范围草稿');
  await expect(page.getByRole('button', { name: '提交申请' })).toBeDisabled();
});

async function startChange(page: Page, scopeId: string) {
  await page.goto(`/#/scopes/${scopeId}/change-requests/new`);
  await page.getByLabel('申请标题').fill('虚构变更');
  await page.getByLabel('申请原因').fill('复核样件');
  await page.getByLabel('影响说明').fill('调整范围');
}
async function confirmedChangeProject(page: Page) {
  const project = await openBaselineProject(page);
  await call(
    page,
    'baseline',
    'confirm',
    {
      scopeId: project.id,
      expectedVersion: project.version,
      externalItemIds: [],
      externalCommitments: [],
      resources: [],
    },
    true,
  );
  return project;
}
for (const stale of [false, true]) {
  test(`变更申请重试复读基线，${stale ? '过期后禁止旧草稿重试' : '版本相同时沿用原输入和幂等键'}`, async ({
    page,
  }) => {
    const { id: scopeId } = await confirmedChangeProject(page);
    await startChange(page, scopeId);
    await page.getByLabel('范围文字').fill('原申请草稿');
    const post = '**/api/trpc/changeRequest.submit';
    const attempts: { key: string | undefined; input: string | null }[] = [];
    const sequence: string[] = [];
    page.on('request', (req) => {
      if (req.url().includes('/trpc/baseline.current')) sequence.push('读取');
      if (req.url().endsWith('/trpc/changeRequest.submit')) {
        sequence.push('提交');
        attempts.push({
          key: req.headers()['idempotency-key'],
          input: req.postData(),
        });
      }
    });
    await page.route(post, (route) => route.abort('failed'), { times: 1 });
    await page.getByRole('button', { name: '提交申请' }).click();
    const retry = page.getByRole('button', { name: '重试', exact: true });
    await expect(retry).toBeEnabled();
    sequence.length = 0;
    if (stale) {
      const base = await call(page, 'baseline', 'current', { scopeId });
      if (!base) throw new Error('缺少基线');
      await call(
        page,
        'baseline',
        'correctText',
        {
          scopeId,
          expectedBaselineVersionId: base.id,
          draft: { ...base.content, goal: '已修正目标' },
          reason: '另一会话修正',
        },
        true,
      );
      await retry.click();
      await expect(page.getByText('基线已变化，草稿已保留。')).toBeVisible();
      await expect(retry).toBeDisabled();
      await expect(
        page.getByRole('button', { name: '提交申请' }),
      ).toBeDisabled();
      expect(attempts).toHaveLength(1);
      await page.getByRole('button', { name: '按当前基线重填此目标' }).click();
      await expect(retry).toBeDisabled();
    } else {
      await page.getByLabel('范围文字').fill('后续修改');
      await retry.click();
      await expect(
        page.getByRole('heading', { name: '虚构变更' }),
      ).toBeVisible();
      expect(sequence.slice(0, 2)).toEqual(['读取', '提交']);
      expect(attempts).toHaveLength(2);
      expect(attempts[0]?.key).toBeTruthy();
      expect(attempts[1]).toEqual(attempts[0]);
      await expect(page.getByText('原申请草稿', { exact: true })).toBeVisible();
    }
  });
}
test('变更申请纳入工作项期间暂停预览和提交，完成后提交所选工作项和有效条件', async ({
  page,
}) => {
  const project = await confirmedChangeProject(page);
  const item = await call(
    page,
    'workItem',
    'create',
    {
      scopeId: project.id,
      title: '新增试制件',
      type: 'deliverable',
      ownerId: project.rootOwnerId,
    },
    true,
  );
  const condition = await call(
    page,
    'condition',
    'create',
    {
      scopeId: project.id,
      kind: 'deliverable',
      workItemId: item.id,
      text: '核对样件',
    },
    true,
  );
  await startChange(page, project.id);
  await page.getByLabel('范围文字').fill('新的范围');
  await page.getByLabel('基线外工作项').selectOption(item.id);
  const path = '**/api/trpc/condition.list?*';
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    path,
    async (route) => {
      await gate;
      await route.continue();
    },
    { times: 1 },
  );
  const reading = page.waitForRequest(path);
  await page.getByRole('button', { name: '纳入工作项' }).click();
  await reading;
  const submit = page.getByRole('button', { name: '提交申请' });
  try {
    await expect(submit).toBeDisabled();
    await expect(page.getByRole('button', { name: '预览影响' })).toBeDisabled();
  } finally {
    release();
  }
  await expect(submit).toBeEnabled();
  const submitted = page.waitForRequest('**/api/trpc/changeRequest.submit');
  await submit.click();
  expect(
    (await submitted).postDataJSON().payload.targets[0].draft.deliverables,
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        workItemId: item.id,
        conditions: [{ conditionId: condition.id, text: '核对样件' }],
      }),
    ]),
  );
  await expect(page.getByRole('heading', { name: '虚构变更' })).toBeVisible();
});
test('变更申请仅调出未完成内容时，在所属项目中列出条目和责任人', async ({
  page,
}) => {
  const project = await confirmedChangeProject(page);
  const owner = await call(page, 'auth', 'me', undefined);
  const [item] = await call(page, 'scope', 'items', { id: project.id });
  if (!item) throw new Error('缺少交付物');
  const revision = await call(
    page,
    'deliverable',
    'submitRevision',
    { deliverableId: item.id, kind: 'physical', label: '样件一版' },
    true,
  );
  const delivery = {
    projectId: project.id,
    kind: 'partial' as const,
    items: [{ deliverableId: item.id, revisionId: revision.id }],
  };
  const preview = await call(page, 'delivery', 'previewDelivery', delivery);
  await call(
    page,
    'delivery',
    'recordDelivery',
    {
      ...delivery,
      expectedVersion: 2,
      customerConclusion: '同意',
      acknowledgedWarnings: preview.warnings,
      outstanding: [
        { text: '现场校验试制件', ownerId: owner.id, plan: '本周校验' },
      ],
    },
    true,
  );
  await startChange(page, project.id);
  await page.getByLabel('现场校验试制件').check();
  await page.getByRole('button', { name: '提交申请' }).click();
  await expect(page.getByRole('heading', { name: '虚构变更' })).toBeVisible();
  const target = page.locator('section').filter({
    has: page.getByRole('heading', { name: project.name, exact: true }),
  });
  await expect(target).toContainText('现场校验试制件');
  await expect(target).toContainText(owner.displayName);
});

for (const action of ['提交申请', '重试']) {
  test(`变更申请响应丢失后获得商务权限，通过${action}只产生一份申请和一次通知`, async ({
    page,
    browser,
  }) => {
    const scopePath = await confirmedProjectForReader(page);
    const scopeId = scopePath.split('/').at(-1);
    if (!scopeId) throw new Error('缺少范围编号');
    const member = await call(page, 'auth', 'me', undefined);
    const owner = await browser.newPage({ baseURL: webOrigin });
    try {
      await owner.context().addCookies([
        {
          name: 'teamhub_session',
          value: recordSessions.admin,
          url: webOrigin,
        },
      ]);
      await startChange(page, scopeId);
      await page.getByLabel('范围文字').fill('按原申请试制');
      const post = '**/api/trpc/changeRequest.submit';
      const sends: { key: string | undefined; body: string | null }[] = [];
      page.on('request', (req) => {
        if (req.url().endsWith('/trpc/changeRequest.submit'))
          sends.push({
            key: req.headers()['idempotency-key'],
            body: req.postData(),
          });
      });
      await page.route(
        post,
        async (route) => {
          const saved = await route.fetch();
          expect(saved.ok()).toBe(true);
          await route.abort('failed');
        },
        { times: 1 },
      );
      await page.getByRole('button', { name: '提交申请', exact: true }).click();
      await expect(
        page.getByRole('button', { name: '重试', exact: true }),
      ).toBeEnabled();
      const first = await call(page, 'changeRequest', 'listForScope', {
        scopeId,
      });
      expect(first.items).toHaveLength(1);
      await call(
        owner,
        'delegation',
        'create',
        {
          scopeId,
          delegateId: member.id,
          validFrom: '2020-01-01',
          validTo: '2099-12-31',
        },
        true,
      );
      await page.getByRole('button', { name: '刷新范围与基线' }).click();
      await expect(
        page.getByRole('button', { name: '添加对外承诺' }),
      ).toBeVisible();
      const send = page.getByRole('button', { name: action, exact: true });
      await expect(send).toBeEnabled();
      await send.click();
      await expect(
        page.getByRole('heading', { name: '虚构变更', exact: true }),
      ).toBeVisible();
      const after = await call(page, 'changeRequest', 'listForScope', {
        scopeId,
      });
      const ids = after.items.map((row) => row.id);
      const notices = await call(owner, 'notification', 'list', { limit: 100 });
      expect(
        notices.items.filter(
          (n) =>
            n.objectType === 'change_request' && ids.includes(n.objectId ?? ''),
        ),
      ).toHaveLength(1);
      expect(after.items).toEqual(first.items);
      expect(sends).toHaveLength(2);
      expect(sends[0]?.key).toBeTruthy();
      expect(sends[1]).toEqual(sends[0]);
    } finally {
      await owner.close();
    }
  });
}

test('变更详情逐方显示实际办理人、身份、时间，部分商务权限只显示登记条数', async ({
  page,
}) => {
  async function session(value: string) {
    await page
      .context()
      .addCookies([{ name: 'teamhub_session', value, url: webOrigin }]);
  }
  await session(planSessions.owner);
  const member = await call(page, 'auth', 'me', undefined);
  await session(recordSessions.admin);
  const admin = await call(page, 'auth', 'me', undefined);
  async function target(name: string, rootOwnerId: string) {
    const p = await call(
      page,
      'scope',
      'create',
      { kind: 'project', name, rootOwnerId },
      true,
    );
    await call(
      page,
      'baseline',
      'confirm',
      {
        scopeId: p.id,
        expectedVersion: p.version,
        externalItemIds: [],
        externalCommitments: [],
        resources: [],
      },
      true,
    );
    return p;
  }
  const a = await target('虚构代理范围', admin.id),
    b = await target('虚构管理范围', admin.id),
    c = await target('虚构自管范围', member.id);
  await call(
    page,
    'delegation',
    'create',
    {
      scopeId: a.id,
      delegateId: member.id,
      validFrom: '2020-01-01',
      validTo: '2099-12-31',
    },
    true,
  );
  const draft = {
    goal: '核对交期',
    scopeText: '',
    acceptanceRequirements: '',
    resources: [],
    milestones: [],
    deliverables: [],
    releaseConditions: [],
  };
  const req = await call(
    page,
    'changeRequest',
    'submit',
    {
      title: '虚构跨方延期',
      reason: '延期',
      impact: '重排',
      payload: {
        targets: [a, b, c].map((p) => ({ scopeId: p.id, draft })),
        moves: [],
        outstandingRemovals: [],
      },
      marksExternal: true,
    },
    true,
  );
  const decide = (scopeId: string) =>
    call(
      page,
      'changeRequest',
      'decide',
      { ...req, scopeId, kind: 'approve' },
      true,
    );
  await decide(b.id);
  await call(
    page,
    'changeRequest',
    'recordExternalConfirmation',
    {
      ...req,
      form: 'email',
      confirmer: '虚构客户乙',
      confirmedOn: '2026-11-27',
      content: '乙方邮件出处',
    },
    true,
  );
  await session(planSessions.owner);
  await decide(a.id);
  await decide(c.id);
  await page.goto(`/#/change-requests/${req.id}`);
  for (const [scope, name, role] of [
    [a.name, member.displayName, '代理'],
    [b.name, admin.displayName, '管理员'],
    [c.name, member.displayName, '根负责人'],
  ] as const) {
    const row = page
      .getByRole('listitem')
      .filter({ has: page.getByText(scope, { exact: true }) });
    await expect(row).toContainText(`${name}（${role}）`);
    await expect(row.locator('time')).toHaveAttribute(
      'datetime',
      /^\d{4}-\d{2}-\d{2}T/,
    );
    await expect(row.locator('time')).toHaveText(/\d{2}:\d{2}/);
  }
  await expect(page.getByText('申请人自批', { exact: false })).toBeVisible();
  await expect(page.getByText('对外确认：已登记 1 条')).toBeVisible();
  await expect(page.getByText('乙方邮件出处')).toHaveCount(0);
});

test('最后一项对外标记撤掉后，当事人可确认生效，失败重试沿用该按钮的幂等键', async ({
  page,
}) => {
  const duplicateKeyWarnings: string[] = [];
  page.on('console', (message) => {
    const text = message.text();
    if (/two children with the same key/i.test(text))
      duplicateKeyWarnings.push(text);
  });
  const project = await confirmedChangeProject(page),
    admin = await call(page, 'auth', 'me', undefined);
  const scopeId = project.id;
  const item = await call(
    page,
    'workItem',
    'create',
    { scopeId, ownerId: admin.id, title: '拟纳入交付物', type: 'deliverable' },
    true,
  );
  const base = await call(page, 'baseline', 'current', { scopeId });
  if (!base) throw Error('缺少初始基线');
  const draft = {
    ...base.content,
    deliverables: [
      ...base.content.deliverables,
      {
        workItemId: item.id,
        title: '拟纳入交付物',
        isExternalCommitment: false,
        conditions: [],
      },
    ],
  };
  const req = await call(
    page,
    'changeRequest',
    'submit',
    {
      title: '纳入试制件',
      reason: '调整范围',
      impact: '纳入交付物',
      marksExternal: false,
      payload: {
        targets: [{ scopeId, draft }],
        moves: [],
        outstandingRemovals: [],
      },
    },
    true,
  );
  const marked = await call(
    page,
    'workItem',
    'update',
    {
      id: item.id,
      expectedVersion: item.version,
      isExternalCommitment: true,
      reason: '客户确认',
    },
    true,
  );
  await call(
    page,
    'changeRequest',
    'decide',
    { ...req, scopeId, kind: 'approve' },
    true,
  );
  await page.goto(`/#/change-requests/${req.id}`);
  const button = page.getByRole('button', {
    name: '条件已满足，确认生效',
    exact: true,
  });
  await expect(page.getByText(/还差：/)).toContainText('对外确认');
  await expect(button).toHaveCount(0);
  await call(
    page,
    'workItem',
    'update',
    {
      id: item.id,
      expectedVersion: marked.version,
      isExternalCommitment: false,
      reason: '撤销标记',
    },
    true,
  );
  await page.evaluate(() =>
    window.dispatchEvent(new Event('visibilitychange')),
  );
  await expect(button).toBeVisible();
  const keys: (string | undefined)[] = [];
  await page.route('**/api/trpc/changeRequest.applyIfReady*', async (route) => {
    keys.push(route.request().headers()['idempotency-key']);
    if (keys.length === 1) {
      expect((await route.fetch()).ok()).toBe(true);
      await route.abort();
    } else await route.continue();
  });
  await button.click();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(page.getByText('已生效', { exact: true })).toBeVisible();
  await expect.soft(button).toHaveCount(0);
  expect(duplicateKeyWarnings).toEqual([]);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(
    (await call(page, 'baseline', 'current', { scopeId }))?.versionNo,
  ).toBe(2);
});

test('a root owner adds and removes a scope member on the detail page', async ({
  page,
}) => {
  await setSession(page, planSessions.owner);
  const root = await call(page, 'auth', 'me', undefined);
  await setSession(page, recordSessions.admin);
  const candidate = await call(page, 'auth', 'me', undefined);
  const { project } = await fixture(page, root.id);
  await setSession(page, planSessions.owner);
  await page.goto(`/#/scopes/${project.id}`);
  const panel = page.getByRole('region', { name: '成员', exact: true });
  await expect(panel.getByText('还没有成员')).toBeVisible();
  await expect(
    panel.getByText('成员可以查看本项目的全部工作项和问题。', { exact: false }),
  ).toBeVisible();
  await panel.getByLabel('搜索选择成员').fill(candidate.loginName);
  const select = panel.getByLabel('选择成员', { exact: true });
  await select.selectOption(candidate.id);
  const listRefresh = () =>
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith('/scope.list') &&
        response.ok(),
    );
  await Promise.all([
    listRefresh(),
    panel.getByRole('button', { name: '添加成员' }).click(),
  ]);
  const row = panel
    .getByRole('listitem')
    .filter({ hasText: candidate.displayName });
  await expect(row).toBeVisible();
  await expect(panel.getByRole('status')).toHaveText(
    `已添加 ${candidate.displayName}`,
  );
  await expect(select.locator(`option[value="${candidate.id}"]`)).toHaveCount(
    0,
  );
  const remove = row.getByRole('button', {
    name: `移除${candidate.displayName}`,
    exact: true,
  });
  await remove.click();
  await expect(
    row.getByText(`确定移除 ${candidate.displayName}？`),
  ).toBeVisible();
  await row.getByRole('button', { name: '取消' }).click();
  await expect(remove).toBeVisible();
  await remove.click();
  await Promise.all([
    listRefresh(),
    row.getByRole('button', { name: '确定', exact: true }).click(),
  ]);
  await expect(row).toHaveCount(0);
  await expect(panel.getByRole('status')).toHaveText(
    `已移除 ${candidate.displayName}`,
  );
  await expect(panel.getByText('还没有成员')).toBeVisible();
});

test('a member sees the member list without add or remove buttons', async ({
  page,
}) => {
  await setSession(page, planSessions.owner);
  const member = await call(page, 'auth', 'me', undefined);
  await setSession(page, recordSessions.admin);
  const root = await call(page, 'auth', 'me', undefined);
  const { release } = await fixture(page, root.id);
  await call(
    page,
    'scope',
    'addMember',
    { scopeId: release.id, userId: member.id },
    true,
  );
  await setSession(page, planSessions.owner);
  await page.goto(`/#/scopes/${release.id}`);
  const panel = page.getByRole('region', { name: '成员', exact: true });
  await expect(panel.getByRole('listitem')).toHaveText(member.displayName);
  await expect(
    panel.getByText(
      '成员可以查看本版本的全部工作项和问题。根负责人，以及工作项的负责人、验收负责人和协作人，不在名单里也能查看；移除成员后，他名下还有本版本的工作项时，仍然能查看。',
    ),
  ).toBeVisible();
  await expect(
    panel.getByRole('button', { name: /添加成员|移除/ }),
  ).toHaveCount(0);
});

async function openProjectAsRootMember(page: Page) {
  await setSession(page, planSessions.owner);
  const root = await call(page, 'auth', 'me', undefined);
  await setSession(page, recordSessions.admin);
  const candidate = await call(page, 'auth', 'me', undefined);
  const project = await call(
    page,
    'scope',
    'create',
    {
      kind: 'project',
      rootOwnerId: root.id,
      name: `虚构成员管理项目-${randomUUID()}`,
    },
    true,
  );
  await call(
    page,
    'scope',
    'addMember',
    { scopeId: project.id, userId: root.id },
    true,
  );
  await setSession(page, planSessions.owner);
  await page.goto(`/#/scopes/${project.id}`);
  return { root, candidate };
}

test('a former root owner keeps the roster but loses member controls after handing over the project', async ({
  page,
}) => {
  const { root, candidate } = await openProjectAsRootMember(page);
  const panel = page.getByRole('region', { name: '成员', exact: true });
  const controls = panel.getByRole('button', { name: /添加成员|移除/ });
  await expect(controls).toHaveCount(2);
  await page.getByRole('button', { name: '更换根负责人', exact: true }).click();
  const form = page.getByRole('form', { name: '更换根负责人' });
  await form.getByLabel('搜索新负责人').fill(candidate.loginName);
  await form.getByLabel('新负责人', { exact: true }).selectOption(candidate.id);
  await form.getByLabel('更换原因').fill('虚构项目交接');
  await form.getByRole('button', { name: '保存更换' }).click();
  await expect(
    page.getByText(`根负责人：${candidate.displayName}`, { exact: false }),
  ).toBeVisible();
  await expect(controls).toHaveCount(0);
  await expect(panel.getByRole('listitem')).toHaveText(root.displayName);
});

test('a selected scope member survives a failed scope.get and a successful reread', async ({
  page,
}) => {
  const { candidate } = await openProjectAsRootMember(page);
  const panel = page.getByRole('region', { name: '成员', exact: true });
  const select = panel.getByLabel('选择成员', { exact: true });
  await panel.getByLabel('搜索选择成员').fill(candidate.loginName);
  await select.selectOption(candidate.id);
  await page.route('**/trpc/scope.get?*', (route) => route.abort('failed'), {
    times: 1,
  });
  await page.getByRole('button', { name: '刷新工作项' }).click();
  await expect(page.getByRole('alert')).toHaveText(
    '项目或版本读取失败，请求失败，请重试',
  );
  await expect(panel).toHaveCount(0);
  await page.evaluate(() =>
    window.dispatchEvent(new Event('visibilitychange')),
  );
  await expect(select).toBeVisible();
  await expect(select).toHaveValue(candidate.id);
});
