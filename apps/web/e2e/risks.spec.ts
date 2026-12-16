import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { generate } from 'otplib';
import { webOrigin } from './origin.js';
import { recordSessions, seed } from './seed.js';

async function command(page: Page, path: string, input: unknown) {
  const response = await page.request.post(`/api/trpc/${path}`, {
    headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
    data: input,
  });
  expect(response.ok(), path).toBe(true);
  return (await response.json()).result.data;
}
async function fixture(page: Page) {
  await command(page, 'auth.login', {
    loginName: seed.admin.login,
    password: seed.admin.password,
    code: await generate({ secret: seed.admin.secret }),
  });
  return riskProject(page);
}
async function riskProject(page: Page) {
  const me = await page.request.get('/api/trpc/auth.me');
  const actor = (await me.json()).result.data;
  const project = await command(page, 'scope.create', {
    kind: 'project',
    name: `虚构风险项目-${randomUUID()}`,
    rootOwnerId: actor.id,
  });
  const item = await command(page, 'workItem.create', {
    scopeId: project.id,
    type: 'milestone',
    title: '虚构验收节点',
    ownerId: actor.id,
    acceptanceOwnerId: actor.id,
  });
  await page.goto('/#/risks');
  await expect(
    page.getByRole('heading', { name: '风险与问题', exact: true }),
  ).toBeVisible();
  return { project, item, actor };
}
test('登记问题响应丢失后只修改关联搜索词，再次登记只创建一条问题', async ({
  page,
}) => {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.admin,
      url: webOrigin,
    },
  ]);
  const { actor, project } = await riskProject(page);
  const title = `虚构回执问题-${randomUUID()}`;
  await page.getByRole('button', { name: '登记事项', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('类型', { exact: true }).selectOption('issue');
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  await dialog.getByLabel('搜索处理负责人').fill(seed.admin.login);
  await dialog.getByLabel('处理负责人', { exact: true }).selectOption(actor.id);
  await dialog.getByLabel('搜索关联项目或版本').fill(project.name);
  await dialog
    .getByLabel('关联项目或版本', { exact: true })
    .selectOption(project.id);
  await dialog.getByRole('button', { name: '添加关联' }).click();
  const keys: (string | null)[] = [];
  await page.route('**/api/trpc/risk.create', async (route) => {
    keys.push(await route.request().headerValue('idempotency-key'));
    if (keys.length === 1) {
      const saved = await route.fetch();
      expect(saved.ok()).toBe(true);
      await route.abort('failed');
    } else await route.continue();
  });
  const submit = dialog.getByRole('button', { name: '登记', exact: true });
  await submit.click();
  await expect(dialog.getByRole('button', { name: '重试' })).toBeVisible();
  await dialog.getByLabel('搜索关联项目或版本').fill('另一个虚构项目');
  await submit.click();
  await expect(page.getByRole('heading', { name: title })).toBeVisible();
  const result = await page.request.get('/api/trpc/risk.list', {
    params: { input: JSON.stringify({ scopeId: project.id }) },
  });
  expect(result.ok()).toBe(true);
  expect((await result.json()).result.data.items).toMatchObject([{ title }]);
  expect(keys[0]).toBeTruthy();
  expect(keys).toEqual([keys[0], keys[0]]);
});

test('AT-15: register, link, assign, track, close and query history without any AGENT', async ({
  page,
}) => {
  const { project, item } = await fixture(page);
  const title = `虚构风险-${randomUUID()}`;
  await page.getByRole('button', { name: '登记事项', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('类型', { exact: true }).selectOption('blocker');
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  await dialog.getByLabel('影响', { exact: true }).fill('虚构交付影响');
  await dialog
    .getByLabel('搜索处理负责人', { exact: true })
    .fill(seed.admin.login);
  await dialog
    .getByLabel('处理负责人', { exact: true })
    .selectOption({ label: `测试成员（${seed.admin.login}）` });
  await dialog
    .getByLabel('搜索关联项目或版本', { exact: true })
    .fill(project.name);
  await dialog
    .getByLabel('关联项目或版本', { exact: true })
    .selectOption(project.id);
  await dialog
    .getByLabel('关联工作项或里程碑', { exact: true })
    .selectOption(item.id);
  await dialog.getByRole('button', { name: '添加关联', exact: true }).click();
  await dialog.getByRole('button', { name: '登记', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: title, exact: true }),
  ).toBeVisible();
  await page.getByLabel('应对措施', { exact: true }).fill('虚构应对方案');
  await page
    .getByLabel('处理状态', { exact: true })
    .selectOption('in_progress');
  await page.getByLabel('已实际发生', { exact: true }).check();
  await page.getByRole('button', { name: '保存进展', exact: true }).click();
  await expect(
    page.getByText('当前状态：处理中', { exact: true }),
  ).toBeVisible();
  await page.getByLabel('风险等级', { exact: true }).selectOption('L3');
  await page.getByRole('button', { name: '调整等级', exact: true }).click();
  await expect(
    page.getByText('当前等级：严重风险', { exact: true }),
  ).toBeVisible();
  await page.getByLabel('留言内容', { exact: true }).fill('虚构处理跟踪');
  await page.getByRole('button', { name: '发送留言', exact: true }).click();
  await expect(
    page
      .getByRole('region', { name: '事项留言' })
      .getByText('虚构处理跟踪', { exact: true }),
  ).toBeVisible();
  await page.getByLabel('关闭结果', { exact: true }).fill('虚构问题已解决');
  await page.getByRole('button', { name: '关闭事项', exact: true }).click();
  await expect(
    page.getByText('当前状态：已关闭', { exact: true }),
  ).toBeVisible();
  const history = page.getByRole('region', { name: '处理历史' });
  for (const action of [
    '登记事项',
    '修改事项',
    '调整等级',
    '添加留言',
    '关闭事项',
  ]) {
    await expect(history.getByText(action, { exact: true })).toBeVisible();
  }
  await expect(history.getByText(/虚构问题已解决/)).toBeVisible();
  await page.getByRole('button', { name: '重新打开', exact: true }).click();
  await expect(
    page.getByText('当前状态：待处理', { exact: true }),
  ).toBeVisible();
  await expect(history.getByText('重新打开', { exact: true })).toBeVisible();
  await page
    .getByLabel('搜索新处理负责人', { exact: true })
    .fill(seed.other.login);
  await page
    .getByLabel('新处理负责人', { exact: true })
    .selectOption({ label: `测试成员（${seed.other.login}）` });
  await page.getByRole('button', { name: '改派', exact: true }).click();
  await expect(history.getByText('改派负责人', { exact: true })).toBeVisible();
});

test('defer, filter and undefer; user text remains text', async ({ page }) => {
  await fixture(page);
  const title = `虚构暂缓-${randomUUID()}`;
  await page.getByRole('button', { name: '登记事项', exact: true }).click();
  const dialog = page.getByRole('dialog');
  await dialog.getByLabel('标题', { exact: true }).fill(title);
  await dialog
    .getByLabel('搜索处理负责人', { exact: true })
    .fill(seed.admin.login);
  await dialog
    .getByLabel('处理负责人', { exact: true })
    .selectOption({ label: `测试成员（${seed.admin.login}）` });
  await dialog.getByRole('button', { name: '登记', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: title, exact: true }),
  ).toBeVisible();
  const riskUrl = page.url();
  const tomorrow = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(Date.now() + 86400000));
  await page.getByLabel('复查日期', { exact: true }).fill(tomorrow);
  await page.getByRole('button', { name: '暂缓事项', exact: true }).click();
  await expect(
    page.getByText('当前状态：已暂缓', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: '更多工作' }).click();
  await page.getByRole('link', { name: '风险与问题', exact: true }).click();
  await page.getByLabel('状态筛选', { exact: true }).selectOption('deferred');
  await expect(
    page.getByRole('link', { name: title, exact: true }),
  ).toBeVisible();
  await page.goto(riskUrl);
  await page.getByRole('button', { name: '取消暂缓', exact: true }).click();
  await expect(
    page.getByText('当前状态：待处理', { exact: true }),
  ).toBeVisible();
  const text = '<img src=x onerror="window.__riskXss=1">';
  await page.getByLabel('留言内容', { exact: true }).fill(text);
  await page.getByRole('button', { name: '发送留言', exact: true }).click();
  await expect(
    page
      .getByRole('region', { name: '事项留言' })
      .getByText(text, { exact: true }),
  ).toBeVisible();
  expect(await page.evaluate(() => '__riskXss' in window)).toBe(false);
});

async function draftFixture(page: Page) {
  const { actor } = await fixture(page);
  const risk = await command(page, 'risk.create', {
    kind: 'issue',
    title: `虚构草稿事项-${randomUUID()}`,
    handlerId: actor.id,
  });
  await page.goto(`/#/risks/${risk.id}`);
  await expect(page.getByLabel('应对措施', { exact: true })).toBeVisible();
  return risk;
}

test('接受依据绑定开始填写时的事项版本，另一端修改后须显式重载', async ({
  page,
  browser,
}) => {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.admin,
      url: webOrigin,
    },
  ]);
  const { actor, project, item } = await riskProject(page);
  const other = await browser.newContext({ baseURL: webOrigin });
  try {
    await other.addCookies([
      {
        name: 'teamhub_session',
        value: recordSessions.other,
        url: webOrigin,
      },
    ]);
    const handler = await other.newPage();
    const me = await other.request.get('/api/trpc/auth.me');
    expect(me.ok()).toBe(true);
    const handlerId = (await me.json()).result.data.id;
    expect(handlerId).not.toBe(actor.id);
    const risk = await command(page, 'risk.create', {
      kind: 'issue',
      title: '跨端处理安排',
      handlerId,
      dueReason: '按样件进度',
      response: '原处理安排',
      links: [{ scopeId: project.id, workItemId: item.id }],
    });
    await page.goto(`/#/risks/${risk.id}`);
    const basis = page.getByLabel('接受遗留问题的依据', { exact: true });
    await basis.fill('依据原处理安排接受');
    await command(handler, 'risk.update', {
      id: risk.id,
      expectedVersion: 1,
      response: '新版处理安排',
    });
    await page.getByRole('button', { name: '刷新事项', exact: true }).click();
    await expect(page.getByLabel('应对措施', { exact: true })).toHaveValue(
      '新版处理安排',
    );
    const save = page.getByRole('button', {
      name: '判定不阻断关闭',
      exact: true,
    });
    const submit = async () => {
      const [req] = await Promise.all([
        page.waitForRequest((r) => r.url().endsWith('/risk.judgeBlocking')),
        save.click(),
      ]);
      return req.postDataJSON();
    };
    expect(await submit()).toMatchObject({
      basis: '依据原处理安排接受',
      expectedVersion: 1,
    });
    await expect(page.getByRole('alert')).toContainText('内容已被其他人修改');
    await expect(basis).toHaveValue('依据原处理安排接受');
    await page
      .getByRole('button', { name: '重载接受依据', exact: true })
      .click();
    await expect(basis).toHaveValue('');
    await basis.fill('已核对新版处理安排');
    expect(await submit()).toMatchObject({
      basis: '已核对新版处理安排',
      expectedVersion: 2,
    });
    await expect(page.getByRole('region', { name: '处理历史' })).toContainText(
      '已核对新版处理安排',
    );
  } finally {
    await other.close();
  }
});

test('submitting a comment resets only that form and preserves other drafts and their starting versions', async ({
  page,
}) => {
  await draftFixture(page);
  await page.getByLabel('应对措施', { exact: true }).fill('尚未保存的应对草稿');
  await page.getByLabel('风险等级', { exact: true }).selectOption('L2');
  await page.getByLabel('关闭结果', { exact: true }).fill('尚未保存的关闭草稿');
  await page.getByLabel('留言内容', { exact: true }).fill('已提交的留言');
  await page.getByRole('button', { name: '发送留言', exact: true }).click();
  await expect(
    page
      .getByRole('region', { name: '事项留言' })
      .getByText('已提交的留言', { exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('留言内容', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('应对措施', { exact: true })).toHaveValue(
    '尚未保存的应对草稿',
  );
  await expect(page.getByLabel('风险等级', { exact: true })).toHaveValue('L2');
  await expect(page.getByLabel('关闭结果', { exact: true })).toHaveValue(
    '尚未保存的关闭草稿',
  );
  const request = page.waitForRequest((r) => r.url().endsWith('/risk.update'));
  await page.getByRole('button', { name: '保存进展', exact: true }).click();
  expect((await request).postDataJSON()).toMatchObject({
    expectedVersion: 1,
    response: '尚未保存的应对草稿',
  });
  await expect(page.getByRole('alert')).toContainText(
    '内容已被其他人修改，请刷新后重试',
  );
  await expect(page.getByLabel('应对措施', { exact: true })).toHaveValue(
    '尚未保存的应对草稿',
  );
  // 成功提交过的留言表单重新开始编辑，应使用最新版本而非最初版本。
  await page.getByLabel('留言内容', { exact: true }).fill('第二条留言');
  const comment = page.waitForRequest((r) =>
    r.url().endsWith('/risk.addComment'),
  );
  await page.getByRole('button', { name: '发送留言', exact: true }).click();
  expect((await comment).postDataJSON()).toMatchObject({ expectedVersion: 2 });
  await expect(
    page
      .getByRole('region', { name: '事项留言' })
      .getByText('第二条留言', { exact: true }),
  ).toBeVisible();
});

test('background refresh preserves every draft; stale saves conflict and reloading one form leaves the others intact', async ({
  page,
}) => {
  const risk = await draftFixture(page);
  await page.getByLabel('应对措施', { exact: true }).fill('本地应对草稿');
  await page.getByLabel('风险等级', { exact: true }).selectOption('L2');
  await page
    .getByLabel('搜索新处理负责人', { exact: true })
    .fill(seed.other.login);
  await page
    .getByLabel('新处理负责人', { exact: true })
    .selectOption({ label: `测试成员（${seed.other.login}）` });
  const handler = await page
    .getByLabel('新处理负责人', { exact: true })
    .inputValue();
  await page.getByLabel('复查日期', { exact: true }).fill('2099-01-01');
  await page.getByLabel('关闭结果', { exact: true }).fill('本地关闭草稿');
  await page.getByLabel('留言内容', { exact: true }).fill('本地留言草稿');
  await page
    .getByLabel('搜索关联项目或版本', { exact: true })
    .fill('本地关联搜索');
  await command(page, 'risk.update', {
    id: risk.id,
    expectedVersion: 1,
    title: '另一端的新标题',
    response: '另一端的应对措施',
  });
  const refresh = page.waitForResponse((r) => r.url().includes('/risk.get'));
  await page.evaluate(() =>
    window.dispatchEvent(new Event('visibilitychange')),
  );
  await refresh;
  await expect(
    page.getByRole('heading', { name: '另一端的新标题', exact: true }),
  ).toBeVisible();
  await expect(page.getByLabel('应对措施', { exact: true })).toHaveValue(
    '本地应对草稿',
  );
  await expect(page.getByLabel('风险等级', { exact: true })).toHaveValue('L2');
  await expect(page.getByLabel('新处理负责人', { exact: true })).toHaveValue(
    handler,
  );
  await expect(page.getByLabel('复查日期', { exact: true })).toHaveValue(
    '2099-01-01',
  );
  await expect(page.getByLabel('关闭结果', { exact: true })).toHaveValue(
    '本地关闭草稿',
  );
  await expect(page.getByLabel('留言内容', { exact: true })).toHaveValue(
    '本地留言草稿',
  );
  await expect(
    page.getByLabel('搜索关联项目或版本', { exact: true }),
  ).toHaveValue('本地关联搜索');
  const save = page.waitForRequest((r) => r.url().endsWith('/risk.update'));
  await page.getByRole('button', { name: '保存进展', exact: true }).click();
  expect((await save).postDataJSON()).toMatchObject({ expectedVersion: 1 });
  await expect(page.getByRole('alert')).toContainText(
    '内容已被其他人修改，请刷新后重试',
  );
  // 刷新本身不能隐式放弃草稿；明确重载只影响对应表单。
  await page.getByRole('button', { name: '刷新事项', exact: true }).click();
  await expect(page.getByLabel('应对措施', { exact: true })).toHaveValue(
    '本地应对草稿',
  );
  await page.getByRole('button', { name: '重载处理进展', exact: true }).click();
  await expect(page.getByLabel('应对措施', { exact: true })).toHaveValue(
    '另一端的应对措施',
  );
  await expect(page.getByLabel('留言内容', { exact: true })).toHaveValue(
    '本地留言草稿',
  );
  await page.getByLabel('应对措施', { exact: true }).fill('基于新版重新编辑');
  const resave = page.waitForRequest((r) => r.url().endsWith('/risk.update'));
  await page.getByRole('button', { name: '保存进展', exact: true }).click();
  expect((await resave).postDataJSON()).toMatchObject({ expectedVersion: 2 });
  await expect(
    page
      .getByRole('region', { name: '处理历史' })
      .getByText(/基于新版重新编辑/),
  ).toBeVisible();
  await expect(page.getByLabel('应对措施', { exact: true })).toHaveValue(
    '基于新版重新编辑',
  );
  await expect(page.getByLabel('留言内容', { exact: true })).toHaveValue(
    '本地留言草稿',
  );
  await expect(page.getByLabel('风险等级', { exact: true })).toHaveValue('L2');
});
