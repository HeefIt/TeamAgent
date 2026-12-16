import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import { generate } from 'otplib';
import type { AppRouter } from '../../api/src/router.js';
import { seed } from './seed.js';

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

async function adminLogin(page: Page) {
  await page.goto('/');
  await page.getByLabel('登录名', { exact: true }).fill(seed.admin.login);
  await page.getByLabel('密码', { exact: true }).fill(seed.admin.password);
  await page
    .getByLabel('两步验证码')
    .fill(await generate({ secret: seed.admin.secret }));
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await page.getByRole('link', { name: '管理', exact: true }).click();
  await page.getByRole('link', { name: '系统设置', exact: true }).click();
}

test('an in-flight role autosave retains its starting version after a background refresh', async ({
  page,
}) => {
  await adminLogin(page);
  const user = await orgCall(
    page,
    'createUser',
    {
      loginName: `concurrent-${randomUUID()}`,
      displayName: '虚构并发成员',
    },
    true,
  );
  await page.getByLabel('搜索账号').fill(user.loginName);
  const row = page.getByRole('row').filter({ hasText: user.loginName });
  let release!: () => void;
  const paused = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(
    '**/api/trpc/org.updateRoles',
    async (route) => {
      await paused;
      await route.continue();
    },
    { times: 1 },
  );
  const business = row.getByLabel('业务人员', { exact: true });
  const submission = page.waitForRequest('**/api/trpc/org.updateRoles');
  try {
    await business.click();
    const request = await submission;
    await orgCall(
      page,
      'updateRoles',
      { userId: user.id, version: user.version, roles: ['admin'] },
      true,
    );
    const refreshed = page.waitForResponse((response) =>
      response.url().includes('/org.listUsers'),
    );
    await page.evaluate(() =>
      window.dispatchEvent(new Event('visibilitychange')),
    );
    const result = await (await refreshed).json();
    expect(
      result.result.data.items.find(
        (item: { id: string }) => item.id === user.id,
      ),
    ).toMatchObject({ version: 2, roles: ['admin'] });
    await expect(business).toBeChecked();
    expect(request.postDataJSON()).toMatchObject({
      version: 1,
      roles: ['business'],
    });
  } finally {
    release();
  }
  await expect(row.getByRole('alert')).toContainText(
    '内容已被其他人修改，请刷新后重试',
  );
  await expect(business).not.toBeChecked();
  await expect(row.getByLabel('管理员', { exact: true })).toBeChecked();
  const current = await orgCall(page, 'listUsers', { search: user.loginName });
  expect(current.items[0]).toMatchObject({ version: 2, roles: ['admin'] });
});

test('editing only an exception reason preserves its workday type after selecting another month', async ({
  page,
}) => {
  await adminLogin(page);
  await orgCall(
    page,
    'setCalendar',
    {
      date: '2027-01-09',
      isWorkday: true,
      reason: '虚构原工作日原因',
      version: null,
    },
    true,
  );
  await page.getByRole('link', { name: '工作日历', exact: true }).click();
  await page.getByLabel('例外日期').fill('2027-01-09');
  await expect(page.getByLabel('日期类型')).toHaveValue('work');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue(
    '虚构原工作日原因',
  );
  await page.getByLabel('原因', { exact: true }).fill('虚构更新后的原因');
  const submission = page.waitForRequest((request) =>
    request.url().endsWith('/org.setCalendar'),
  );
  await page.getByRole('button', { name: '保存日期规则' }).click();
  expect((await submission).postDataJSON()).toMatchObject({
    date: '2027-01-09',
    isWorkday: true,
    reason: '虚构更新后的原因',
  });
  await expect(page.getByText('日历已保存', { exact: true })).toBeVisible();
  const saved = await orgCall(page, 'getCalendar', {
    startDate: '2027-01-01',
    endDate: '2027-01-31',
  });
  expect(
    saved.exceptions.find((entry) => entry.date === '2027-01-09'),
  ).toMatchObject({ isWorkday: true, reason: '虚构更新后的原因' });
  await page.getByLabel('例外日期').fill('2027-01-10');
  await expect(page.getByLabel('日期类型')).toHaveValue('rest');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue('');
  await page.getByLabel('例外日期').fill('2027-01-09');
  await expect(page.getByLabel('日期类型')).toHaveValue('work');
  await expect(page.getByLabel('原因', { exact: true })).toHaveValue(
    '虚构更新后的原因',
  );
});

test('existing groups remain editable after switching pages and refreshing', async ({
  page,
}) => {
  await adminLogin(page);
  const name = `虚构持续维护小组-${randomUUID()}`;
  await page.getByRole('link', { name: '小组', exact: true }).click();
  await page.getByLabel('小组名称').fill(name);
  await page.getByRole('button', { name: '保存小组', exact: true }).click();
  await expect(page.getByText('小组已保存', { exact: true })).toBeVisible();
  await page.getByRole('link', { name: '账号', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: '账号管理', exact: true }),
  ).toBeVisible();
  await page.getByRole('link', { name: '小组', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: '小组管理', exact: true }),
  ).toBeVisible();
  await page.getByLabel('搜索小组', { exact: true }).fill(name);
  await page
    .getByLabel('选择小组', { exact: true })
    .selectOption({ label: name });
  await expect(page.getByLabel('小组名称')).toHaveValue(name);
  await page.getByLabel('小组名称').fill(`${name}改名`);
  await page.getByRole('button', { name: '保存小组', exact: true }).click();
  await expect(page.getByText('小组已保存', { exact: true })).toBeVisible();
  await page.reload();
  await page.getByLabel('搜索小组', { exact: true }).fill(`${name}改名`);
  await page
    .getByLabel('选择小组', { exact: true })
    .selectOption({ label: `${name}改名` });
  await expect(page.getByLabel('小组名称')).toHaveValue(`${name}改名`);
  await page.getByLabel('小组名称').fill(`${name}再次改名`);
  await page.getByRole('button', { name: '保存小组', exact: true }).click();
  await expect(page.getByText('小组已保存', { exact: true })).toBeVisible();
  const saved = await orgCall(page, 'listGroups', { search: name });
  expect(saved.items).toHaveLength(1);
  expect(saved.items[0]).toMatchObject({ name: `${name}再次改名`, version: 3 });
});

test('admin assigns an active leader, groups a member, and removes membership with persisted readback', async ({
  page,
}) => {
  await adminLogin(page);
  const candidates = await orgCall(page, 'listUsers', {
    search: seed.other.login,
    status: 'active',
  });
  const leader = candidates.items.find(
    (user) => user.loginName === seed.other.login,
  );
  expect(leader).toBeDefined();
  if (!leader) throw new Error('缺少虚构组长候选');
  const name = `虚构组织配置-${randomUUID()}`;
  await page.getByRole('link', { name: '小组', exact: true }).click();
  await page.getByLabel('小组名称').fill(name);
  const inactiveSearch = page.waitForResponse(
    (response) =>
      response.url().includes('/org.listUsers') &&
      decodeURIComponent(response.url()).includes('fictional-departed'),
  );
  await page.getByLabel('搜索组长').fill('fictional-departed');
  expect((await (await inactiveSearch).json()).result.data.items).toEqual([]);
  await expect(
    page
      .getByLabel('组长', { exact: true })
      .getByRole('option', { name: /已离职/ }),
  ).toHaveCount(0);
  await page.getByLabel('搜索组长').fill(seed.other.login);
  await page.getByLabel('组长', { exact: true }).selectOption(leader.id);
  await page.getByRole('button', { name: '保存小组', exact: true }).click();
  await expect(page.getByText('小组已保存', { exact: true })).toBeVisible();
  const groups = await orgCall(page, 'listGroups', { search: name });
  expect(groups.items[0]).toMatchObject({
    leaderId: leader.id,
    leader: { id: leader.id, status: 'active' },
  });
  const group = groups.items[0];
  if (!group) throw new Error('缺少虚构小组');
  await page.reload();
  await page.getByLabel('搜索小组', { exact: true }).fill(name);
  await page.getByLabel('选择小组', { exact: true }).selectOption(group.id);
  await expect(page.getByLabel('组长', { exact: true })).toHaveValue(leader.id);
  const user = await orgCall(
    page,
    'createUser',
    {
      loginName: `membership-${randomUUID()}`,
      displayName: '虚构归组成员',
    },
    true,
  );
  await page.getByRole('link', { name: '账号', exact: true }).click();
  await page.getByLabel('搜索账号').fill(user.loginName);
  const row = page.getByRole('row').filter({ hasText: user.loginName });
  await row.getByLabel('搜索小组', { exact: true }).fill(name);
  await row.getByLabel('所属小组', { exact: true }).selectOption(group.id);
  await expect
    .poll(
      async () =>
        (await orgCall(page, 'listUsers', { search: user.loginName })).items[0]
          ?.groupId,
    )
    .toBe(group.id);
  await page.reload();
  await page.getByLabel('搜索账号').fill(user.loginName);
  await expect(row.getByLabel('所属小组', { exact: true })).toHaveValue(
    group.id,
  );
  await row.getByLabel('所属小组', { exact: true }).selectOption('');
  await expect
    .poll(
      async () =>
        (await orgCall(page, 'listUsers', { search: user.loginName })).items[0]
          ?.groupId,
    )
    .toBeNull();
  await page.reload();
  await page.getByLabel('搜索账号').fill(user.loginName);
  await expect(row.getByLabel('所属小组', { exact: true })).toHaveValue('');
  expect(
    (await orgCall(page, 'listUsers', { search: user.loginName })).items[0]
      ?.roles,
  ).toEqual([]);
});
