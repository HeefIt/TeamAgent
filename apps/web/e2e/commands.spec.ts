import { expect, test } from '@playwright/test';

test('logout immediately returns to login even from the home route', async ({
  page,
}) => {
  let loggedOut = false;
  await page.route('**/api/trpc/auth.me**', (route) =>
    route.fulfill({
      status: loggedOut ? 401 : 200,
      json: loggedOut
        ? {
            error: {
              message: '请先登录',
              code: -32001,
              data: { code: 'UNAUTHORIZED', appCode: 'UNAUTHENTICATED' },
            },
          }
        : {
            result: {
              data: {
                id: 'dbe76cee-9948-4c6f-aea5-e66638eb14bc',
                loginName: 'fictional-member',
                displayName: '虚构成员',
                mustChangePassword: false,
                roles: [],
              },
            },
          },
    }),
  );
  await page.route('**/api/trpc/auth.logout', (route) => {
    loggedOut = true;
    return route.fulfill({ json: { result: { data: { ok: true } } } });
  });
  await page.goto('/');
  await page.getByRole('button', { name: /个人菜单/ }).click();
  await page.getByRole('button', { name: '退出登录' }).click();
  await expect(
    page.getByRole('heading', { name: '登录', exact: true }),
  ).toBeVisible();
});

for (const [appCode, message] of [
  ['STALE_VERSION', '内容已被其他人修改，请刷新后重试'],
  ['INACCESSIBLE', '无权访问或内容不存在'],
  ['OPERATION_CONFLICT', '操作冲突，请重试'],
]) {
  test(`command explains ${appCode} without offering an unsafe retry`, async ({
    page,
  }) => {
    await page.route('**/api/trpc/auth.me**', (route) =>
      route.fulfill({
        json: {
          result: {
            data: {
              id: 'dbe76cee-9948-4c6f-aea5-e66638eb14bc',
              loginName: 'fictional-admin',
              displayName: '虚构管理员',
              mustChangePassword: false,
              roles: ['admin'],
            },
          },
        },
      }),
    );
    await page.route('**/api/trpc/org.listUsers**', (route) =>
      route.fulfill({
        json: { result: { data: { items: [], nextCursor: null } } },
      }),
    );
    await page.route('**/api/trpc/org.createUser', (route) =>
      route.fulfill({
        status: appCode === 'INACCESSIBLE' ? 403 : 409,
        json: {
          error: {
            message: '服务端业务错误',
            code: -32003,
            data: {
              code: appCode === 'INACCESSIBLE' ? 'FORBIDDEN' : 'CONFLICT',
              appCode,
            },
          },
        },
      }),
    );
    await page.goto('/#/admin');
    await page.getByLabel('账号登录名').fill('fictional-new');
    await page.getByLabel('姓名', { exact: true }).fill('虚构成员');
    await page.getByRole('button', { name: '创建账号', exact: true }).click();
    await expect(page.getByRole('alert')).toContainText(message ?? '');
    await expect(
      page.getByRole('button', { name: '重试', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: '创建账号', exact: true }),
    ).toBeEnabled();
  });
}

test('a user can start a new action after OPERATION_CONFLICT with a new key', async ({
  page,
}) => {
  const keys: string[] = [];
  await page.route('**/api/trpc/auth.me**', (route) =>
    route.fulfill({
      json: {
        result: {
          data: {
            id: 'dbe76cee-9948-4c6f-aea5-e66638eb14bc',
            loginName: 'fictional-admin',
            displayName: '虚构管理员',
            mustChangePassword: false,
            roles: ['admin'],
          },
        },
      },
    }),
  );
  await page.route('**/api/trpc/org.listUsers**', (route) =>
    route.fulfill({
      json: { result: { data: { items: [], nextCursor: null } } },
    }),
  );
  await page.route('**/api/trpc/org.createUser', (route) => {
    keys.push(route.request().headers()['idempotency-key'] ?? '');
    return route.fulfill({
      status: 409,
      json: {
        error: {
          message: '服务端业务错误',
          code: -32009,
          data: { code: 'CONFLICT', appCode: 'OPERATION_CONFLICT' },
        },
      },
    });
  });
  await page.goto('/#/admin');
  await page.getByLabel('账号登录名').fill('fictional-conflict');
  await page.getByLabel('姓名', { exact: true }).fill('虚构冲突成员');
  const submit = page.getByRole('button', { name: '创建账号', exact: true });
  await submit.click();
  await expect(page.getByRole('alert')).toContainText('操作冲突，请重试');
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect.poll(() => keys.length).toBe(2);
  expect(keys[1]).not.toBe(keys[0]);
});
