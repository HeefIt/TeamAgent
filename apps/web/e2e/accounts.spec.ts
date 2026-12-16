import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import type { AppRouter } from '../../api/src/router.js';
import { recordSessions, seed } from './seed.js';

type Inputs = inferRouterInputs<AppRouter>['org'];
type Outputs = inferRouterOutputs<AppRouter>['org'];

async function orgCall<P extends keyof Inputs>(
  page: Page,
  path: P,
  input: Inputs[P],
  write = false,
): Promise<Outputs[P]> {
  const url = `/api/trpc/org.${String(path)}`;
  const response = write
    ? await page.request.post(url, {
        headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
        data: input,
      })
    : await page.request.get(
        `${url}?input=${encodeURIComponent(JSON.stringify(input))}`,
      );
  expect(response.ok()).toBe(true);
  return (await response.json()).result.data;
}

test.beforeEach(async ({ context, baseURL }) => {
  if (!baseURL) throw new Error('缺少测试服务地址');
  await context.addCookies([
    { name: 'teamhub_session', value: recordSessions.admin, url: baseURL },
  ]);
});

const updatePath = '**/api/trpc/org.updateRoles';

function accountRow(page: Page, loginName: string) {
  return page.getByRole('row').filter({
    has: page.getByRole('cell', { name: loginName, exact: true }),
  });
}

async function openAccount(page: Page, loginName: string) {
  await page.goto('/#/admin');
  await page.getByLabel('搜索账号').fill(loginName);
  return accountRow(page, loginName);
}

async function createAccount(page: Page) {
  const user = await orgCall(
    page,
    'createUser',
    {
      loginName: `fictional-autosave-${randomUUID()}`,
      displayName: '虚构自动保存成员',
    },
    true,
  );
  return { user, row: await openAccount(page, user.loginName) };
}

function createGroup(page: Page) {
  return orgCall(
    page,
    'upsertGroup',
    { name: `虚构自动保存小组-${randomUUID()}`, leaderId: null },
    true,
  );
}

function readAccounts(page: Page, search: string) {
  return orgCall(page, 'listUsers', { search });
}

test('changing the group or a non-admin role saves immediately and shows 已保存', async ({
  page,
}) => {
  const group = await createGroup(page);
  const { user, row } = await createAccount(page);
  await row.getByLabel('搜索小组', { exact: true }).fill(group.name);
  await row.getByLabel('所属小组', { exact: true }).selectOption(group.id);
  await expect(row.getByRole('status')).toHaveText('已保存');
  expect((await readAccounts(page, user.loginName)).items[0]).toMatchObject({
    groupId: group.id,
    roles: [],
    version: user.version + 1,
  });

  await row.getByRole('checkbox', { name: '业务人员', exact: true }).click();
  await expect(row.getByRole('status')).toHaveText('已保存');
  expect((await readAccounts(page, user.loginName)).items[0]).toMatchObject({
    groupId: group.id,
    roles: ['business'],
    version: user.version + 2,
  });
});

test('unchecking 要写日报 saves immediately and shows 已保存', async ({
  page,
}) => {
  const { user, row } = await createAccount(page);
  const dailyRecord = row.getByRole('checkbox', {
    name: '要写日报',
    exact: true,
  });
  await expect(dailyRecord).toBeChecked();
  await dailyRecord.uncheck();
  await expect(row.getByRole('status')).toHaveText('已保存');
  expect((await readAccounts(page, user.loginName)).items[0]).toMatchObject({
    requiresDailyRecord: false,
    version: user.version + 1,
  });
});

test('changing the group then unchecking 要写日报 in quick succession saves both in order', async ({
  page,
}) => {
  const group = await createGroup(page);
  const { user, row } = await createAccount(page);
  const writes: Inputs['updateRoles'][] = [];
  let release!: () => void;
  const first = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(updatePath, async (route) => {
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) await first;
    await route.continue();
  });
  const dailyRecord = row.getByRole('checkbox', {
    name: '要写日报',
    exact: true,
  });
  try {
    await row.getByLabel('搜索小组', { exact: true }).fill(group.name);
    await row.getByLabel('所属小组', { exact: true }).selectOption(group.id);
    await expect.poll(() => writes.length).toBe(1);
    await expect(dailyRecord).toBeChecked();
    await dailyRecord.uncheck();
    await expect(dailyRecord).not.toBeChecked();
    await expect(row.getByRole('status')).toHaveText('保存中…');
  } finally {
    release();
  }
  await expect(row.getByRole('status')).toHaveText('已保存');
  await expect(row.getByRole('alert')).toHaveCount(0);
  expect(writes).toMatchObject([
    { version: user.version, groupId: group.id, requiresDailyRecord: true },
    {
      version: user.version + 1,
      groupId: group.id,
      requiresDailyRecord: false,
    },
  ]);
  expect((await readAccounts(page, user.loginName)).items[0]).toMatchObject({
    groupId: group.id,
    requiresDailyRecord: false,
    version: user.version + 2,
  });
});

test('a departed account shows 要写日报 read-only', async ({ page }) => {
  const row = await openAccount(page, 'fictional-departed');
  await expect(row.getByRole('cell', { name: '已离职' })).toBeVisible();
  const dailyRecord = row.getByRole('checkbox', {
    name: '要写日报',
    exact: true,
  });
  await expect(dailyRecord).toBeChecked();
  await expect(dailyRecord).toBeDisabled();
});

test('toggling admin asks for confirmation; cancelling leaves the role unchanged', async ({
  page,
}) => {
  const { user, row } = await createAccount(page);
  const admin = row.getByRole('checkbox', { name: '管理员', exact: true });
  const dialog = page.getByRole('dialog', { name: '确认管理员角色变更' });
  let writes = 0;
  page.on('request', (request) => {
    if (request.url().endsWith('/org.updateRoles')) writes += 1;
  });
  await admin.click();
  await expect(dialog).toContainText('授予');
  expect(writes).toBe(0);
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(admin).not.toBeChecked();
  expect((await readAccounts(page, user.loginName)).items[0]).toMatchObject({
    roles: [],
    version: user.version,
  });
  expect(writes).toBe(0);

  await admin.click();
  await dialog.getByRole('button', { name: '确认', exact: true }).click();
  await expect(row.getByRole('status')).toHaveText('已保存');
  await expect(admin).toBeChecked();
  await admin.click();
  await expect(dialog).toContainText('取消管理员角色');
  await dialog.getByRole('button', { name: '取消', exact: true }).click();
  await expect(admin).toBeChecked();
  expect((await readAccounts(page, user.loginName)).items[0]).toMatchObject({
    roles: ['admin'],
    version: user.version + 1,
  });
  expect(writes).toBe(1);
});

for (const hideRow of [false, true]) {
  test(
    hideRow
      ? 'searching away and back keeps the account save queue in order'
      : 'two quick changes on one row both persist without a version conflict',
    async ({ page }) => {
      const group = await createGroup(page);
      const { user, row } = await createAccount(page);
      const writes: { input: Inputs['updateRoles']; key?: string }[] = [];
      let release!: () => void;
      const first = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(updatePath, async (route) => {
        writes.push({
          input: route.request().postDataJSON(),
          key: route.request().headers()['idempotency-key'],
        });
        if (writes.length === 1) await first;
        await route.continue();
      });
      try {
        await row.getByLabel('搜索小组', { exact: true }).fill(group.name);
        await row
          .getByLabel('所属小组', { exact: true })
          .selectOption(group.id);
        await expect.poll(() => writes.length).toBe(1);
        if (hideRow) {
          const search = page.getByLabel('搜索账号');
          await search.fill(`missing-${randomUUID()}`);
          await expect(row).toHaveCount(0);
          await search.fill(user.loginName);
        }
        await expect(row.getByRole('status')).toHaveText('保存中…');
        await expect(row.getByLabel('所属小组', { exact: true })).toHaveValue(
          group.id,
        );
        await row
          .getByRole('checkbox', { name: '业务人员', exact: true })
          .click();
      } finally {
        release();
      }
      await expect(row.getByRole('status')).toHaveText('已保存');
      await expect(row.getByRole('alert')).toHaveCount(0);
      expect(writes.map(({ input }) => input)).toEqual([
        {
          userId: user.id,
          version: user.version,
          groupId: group.id,
          roles: [],
          requiresDailyRecord: true,
        },
        {
          userId: user.id,
          version: user.version + 1,
          groupId: group.id,
          roles: ['business'],
          requiresDailyRecord: true,
        },
      ]);
      expect(writes[0]?.key).toBeTruthy();
      expect(writes[1]?.key).toBeTruthy();
      expect(writes[1]?.key).not.toBe(writes[0]?.key);
      expect((await readAccounts(page, user.loginName)).items[0]).toMatchObject(
        {
          groupId: group.id,
          roles: ['business'],
          version: user.version + 2,
        },
      );
    },
  );
}

test('an offline read after a conflict locks the row until a fresh account read succeeds', async ({
  page,
}) => {
  const group = await createGroup(page);
  const { user, row } = await createAccount(page);
  const business = row.getByRole('checkbox', { name: '业务人员', exact: true });
  const manager = row.getByRole('checkbox', {
    name: '团队管理者',
    exact: true,
  });
  const groupSelect = row.getByLabel('所属小组', { exact: true });
  const issue = row.getByRole('button', {
    name: '签发一次性密码',
    exact: true,
  });
  await expect(business).toBeVisible();
  await orgCall(
    page,
    'updateRoles',
    {
      userId: user.id,
      version: user.version,
      roles: ['team_manager'],
      groupId: group.id,
    },
    true,
  );
  let offline = true;
  await page.route('**/api/trpc/org.listUsers**', async (route) => {
    if (offline) await route.abort('failed');
    else await route.continue();
  });

  await business.click();
  await expect(row.getByText('内容已被其他人修改，请刷新后重试')).toBeVisible();
  await expect(row.getByText('读取账号失败：请求失败，请重试')).toBeVisible();
  await expect(business).toBeDisabled();
  await expect(groupSelect).toBeDisabled();
  await expect(issue).toBeDisabled();

  const reread = row.getByRole('button', { name: '重新读取账号', exact: true });
  await reread.click();
  await expect(reread).toBeEnabled();
  await expect(business).toBeDisabled();
  await expect(issue).toBeDisabled();
  offline = false;
  await reread.click();
  await expect(business).toBeEnabled();
  await expect(groupSelect).toBeEnabled();
  await expect(issue).toBeEnabled();
  await expect(groupSelect).toHaveValue(group.id);
  await expect(manager).toBeChecked();
  await expect(business).not.toBeChecked();
  await expect(row.getByRole('alert')).toHaveCount(0);

  const submission = page.waitForRequest(updatePath);
  await business.click();
  expect((await submission).postDataJSON()).toMatchObject({
    version: user.version + 1,
    groupId: group.id,
    roles: ['team_manager', 'business'],
  });
  await expect(row.getByRole('status')).toHaveText('已保存');
});

test('retry replays a lost response with the same key before saving later changes', async ({
  page,
}) => {
  const group = await createGroup(page);
  const { user, row } = await createAccount(page);
  const writes: { input: Inputs['updateRoles']; key?: string }[] = [];
  let releaseRetry!: () => void;
  const retryPaused = new Promise<void>((resolve) => {
    releaseRetry = resolve;
  });
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(updatePath, async (route) => {
    writes.push({
      input: route.request().postDataJSON(),
      key: route.request().headers()['idempotency-key'],
    });
    if (writes.length === 1) {
      await paused;
      const response = await route.fetch();
      expect(response.ok()).toBe(true);
      await route.abort('failed');
    } else {
      if (writes.length === 2) await retryPaused;
      await route.continue();
    }
  });
  const groupSelect = row.getByLabel('所属小组', { exact: true });
  const business = row.getByRole('checkbox', { name: '业务人员', exact: true });
  const search = page.getByLabel('搜索账号');
  const otherSearch = `missing-${randomUUID()}`;
  const hiddenFailure = page.getByText(
    `以下账号保存失败：${user.displayName}（${user.loginName}）`,
    { exact: true },
  );
  try {
    await row.getByLabel('搜索小组', { exact: true }).fill(group.name);
    await groupSelect.selectOption(group.id);
    await expect(row.getByRole('status')).toHaveText('保存中…');
    await expect.poll(() => writes.length).toBe(1);
    await business.click();
    await expect(business).toBeChecked();
    await search.fill(otherSearch);
    await expect(row).toHaveCount(0);
  } finally {
    release();
  }
  await expect(hiddenFailure).toBeVisible();
  await search.fill(user.loginName);
  await expect(
    row.getByText('请求失败，请重试', { exact: true }),
  ).toBeVisible();
  expect(writes).toHaveLength(1);
  await expect(groupSelect).toHaveValue(group.id);
  await expect(business).toBeChecked();
  expect((await readAccounts(page, user.loginName)).items[0]).toMatchObject({
    groupId: group.id,
    roles: [],
    version: user.version + 1,
  });

  try {
    await row.getByRole('button', { name: '重试', exact: true }).click();
    await expect(row.getByRole('status')).toHaveText('保存中…');
    await search.fill(otherSearch);
    await expect(row).toHaveCount(0);
    await expect(hiddenFailure).toBeVisible();
  } finally {
    releaseRetry();
  }
  await expect(hiddenFailure).toHaveCount(0);
  await search.fill(user.loginName);
  await expect(row.getByRole('status')).toHaveText('已保存');
  await expect(row.getByRole('alert')).toHaveCount(0);
  expect(writes).toHaveLength(3);
  expect(writes[0]?.key).toMatch(/^[0-9a-f-]{36}$/);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[2]?.key).not.toBe(writes[0]?.key);
  expect(writes[2]?.input).toEqual({
    userId: user.id,
    version: user.version + 1,
    groupId: group.id,
    roles: ['business'],
    requiresDailyRecord: true,
  });
  expect((await readAccounts(page, user.loginName)).items[0]).toMatchObject({
    groupId: group.id,
    roles: ['business'],
    version: user.version + 2,
  });
  await search.fill(otherSearch);
  await expect(row).toHaveCount(0);
  await expect(hiddenFailure).toHaveCount(0);
});

test('a concurrent edit shows the Chinese conflict message and the server value', async ({
  page,
}) => {
  const group = await createGroup(page);
  const { user, row } = await createAccount(page);
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    updatePath,
    async (route) => {
      await orgCall(
        page,
        'updateRoles',
        {
          userId: user.id,
          version: user.version,
          roles: ['team_manager'],
          groupId: group.id,
        },
        true,
      );
      await paused;
      await route.continue();
    },
    { times: 1 },
  );
  const search = page.getByLabel('搜索账号');
  const response = page.waitForResponse(updatePath);
  try {
    await row.getByRole('checkbox', { name: '业务人员', exact: true }).click();
    await search.fill(`missing-${randomUUID()}`);
    await expect(row).toHaveCount(0);
  } finally {
    release();
  }
  expect((await response).status()).toBe(409);
  await expect(page.getByRole('alert')).toHaveText(
    `以下账号保存失败：${user.displayName}（${user.loginName}）`,
  );
  await search.fill(user.loginName);
  await expect(row.getByRole('alert')).toHaveText(
    '内容已被其他人修改，请刷新后重试',
  );
  await expect(row.getByLabel('所属小组', { exact: true })).toHaveValue(
    group.id,
  );
  await expect(
    row.getByRole('checkbox', { name: '团队管理者', exact: true }),
  ).toBeChecked();
  await expect(
    row.getByRole('checkbox', { name: '业务人员', exact: true }),
  ).not.toBeChecked();
  expect((await readAccounts(page, user.loginName)).items[0]).toMatchObject({
    groupId: group.id,
    roles: ['team_manager'],
    version: user.version + 1,
  });
  await row.getByRole('button', { name: '重新读取账号', exact: true }).click();
  await expect(row.getByRole('alert')).toHaveCount(0);
  await search.fill(`missing-${randomUUID()}`);
  await expect(row).toHaveCount(0);
  await expect(page.getByText(/以下账号保存失败/)).toHaveCount(0);
});

test('removing your own admin role is refused with the Chinese message', async ({
  page,
}) => {
  const row = await openAccount(page, seed.admin.login);
  const admin = row.getByRole('checkbox', { name: '管理员', exact: true });
  await expect(admin).toBeChecked();
  await admin.click();
  const dialog = page.getByRole('dialog', { name: '确认管理员角色变更' });
  await expect(dialog).toBeVisible();
  await dialog.getByRole('button', { name: '确认', exact: true }).click();
  await expect(row.getByRole('alert')).toHaveText('不能取消自己的管理员角色');
  await expect(admin).toBeChecked();
  expect(
    (await readAccounts(page, seed.admin.login)).items[0]?.roles,
  ).toContain('admin');
});

test('24 active accounts fit on the first page of the accounts list and the leader picker', async ({
  page,
}) => {
  const prefix = `fictional-autosave-page-${randomUUID()}`;
  for (let index = 1; index <= 24; index += 1) {
    await orgCall(
      page,
      'createUser',
      { loginName: `${prefix}-${index}`, displayName: `虚构分页成员${index}` },
      true,
    );
  }
  await page.goto('/#/admin');
  await page.getByLabel('搜索账号').fill(prefix);
  const rows = page.getByRole('row').filter({ hasText: prefix });
  await expect(rows).toHaveCount(24);
  await expect(
    rows.getByRole('cell', { name: '在职', exact: true }),
  ).toHaveCount(24);
  await expect(
    page.getByRole('button', { name: '账号列表：下一页', exact: true }),
  ).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  const table = page.getByRole('table', { name: '账号列表', exact: true });
  expect(
    await table.evaluate((element) => {
      const container = element.parentElement;
      const viewport = document.documentElement;
      return Boolean(
        container &&
          container.scrollWidth > container.clientWidth &&
          viewport.scrollWidth === viewport.clientWidth,
      );
    }),
  ).toBe(true);
  await page.getByRole('link', { name: '小组', exact: true }).click();
  await page.getByLabel('搜索组长').fill(prefix);
  await expect(
    page
      .getByLabel('组长', { exact: true })
      .getByRole('option', { name: new RegExp(prefix) }),
  ).toHaveCount(24);
  await expect(
    page.getByRole('button', { name: '组长候选：下一页', exact: true }),
  ).toHaveCount(0);
});

test('51 active accounts paginate as 50 then 1 in both lists', async ({
  page,
}) => {
  const prefix = `fictional-autosave-boundary-${randomUUID()}`;
  for (let index = 1; index <= 51; index += 1) {
    await orgCall(
      page,
      'createUser',
      { loginName: `${prefix}-${index}`, displayName: `虚构边界成员${index}` },
      true,
    );
  }
  const { items } = await orgCall(page, 'listUsers', {
    search: prefix,
    limit: 51,
  });
  expect(items).toHaveLength(51);
  const last = items[50]?.loginName;
  if (!last) throw new Error('缺少第 51 个虚构账号');

  await page.goto('/#/admin');
  await page.getByLabel('搜索账号').fill(prefix);
  const rows = page.getByRole('row').filter({ hasText: prefix });
  const nextAccounts = page.getByRole('button', {
    name: '账号列表：下一页',
    exact: true,
  });
  await expect.soft(rows).toHaveCount(50);
  await nextAccounts.click();
  await expect.soft(rows).toHaveCount(1);
  await expect.soft(accountRow(page, last)).toBeVisible();
  await expect.soft(nextAccounts).toHaveCount(0);

  await page.getByRole('link', { name: '小组', exact: true }).click();
  await page.getByLabel('搜索组长').fill(prefix);
  const candidates = page
    .getByLabel('组长', { exact: true })
    .getByRole('option', { name: new RegExp(prefix) });
  const nextLeaders = page.getByRole('button', {
    name: '组长候选：下一页',
    exact: true,
  });
  await expect.soft(candidates).toHaveCount(50);
  await nextLeaders.click();
  await expect.soft(candidates).toHaveCount(1);
  await expect.soft(candidates).toHaveText(new RegExp(`（${last}）$`));
  await expect.soft(nextLeaders).toHaveCount(0);
});
