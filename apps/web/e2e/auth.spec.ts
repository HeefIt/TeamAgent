import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { generate } from 'otplib';
import { decodeQR } from 'qr/decode.js';
import { seed } from './seed.js';

async function login(
  page: Page,
  loginName: string,
  password: string,
  code?: string,
) {
  await page.goto('/');
  await page.getByLabel('登录名', { exact: true }).fill(loginName);
  await page.getByLabel('密码', { exact: true }).fill(password);
  if (code) await page.getByLabel('两步验证码').fill(code);
  await page.getByRole('button', { name: '登录', exact: true }).click();
}

async function changePassword(page: Page, password: string) {
  await page.getByLabel('当前密码').fill(seed.member.oneTimePassword);
  await page.getByLabel('新密码', { exact: true }).fill(password);
  await page.getByRole('button', { name: '修改密码', exact: true }).click();
}

async function adminLogin(page: Page) {
  await login(
    page,
    seed.admin.login,
    seed.admin.password,
    await generate({ secret: seed.admin.secret }),
  );
  await page.getByRole('link', { name: '管理', exact: true }).click();
  await page.getByRole('link', { name: '系统设置', exact: true }).click();
}

async function createAccount(page: Page) {
  const loginName = `fictional-${randomUUID()}`;
  await page.getByLabel('账号登录名').fill(loginName);
  await page.getByLabel('姓名', { exact: true }).fill('虚构新成员');
  await page.getByRole('button', { name: '创建账号', exact: true }).click();
  const row = page.getByRole('row').filter({ hasText: loginName });
  await expect(row).toHaveCount(1);
  return row;
}

test('first login forces a password change, then shows the layout', async ({
  page,
}) => {
  await login(page, seed.member.login, seed.member.oneTimePassword);
  await expect(page.getByRole('heading', { name: '修改密码' })).toBeVisible();
  await changePassword(page, 'correct-horse-1');
  await expect(page.getByRole('navigation', { name: '主导航' })).toContainText(
    '今天',
  );
});

test('non-admin cannot access 系统设置 even when leading a group', async ({
  page,
}) => {
  await login(page, seed.other.login, seed.other.password);
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await page.goto('/#/admin');
  await expect(page.getByRole('heading', { name: '账号管理' })).toHaveCount(0);
  await expect(page.getByText('无权访问或内容不存在')).toBeVisible();
  await expect(page.locator('a[href^="#/admin"]')).toHaveCount(0);
});

test('admin can create an account and receives a one-time password once', async ({
  page,
}) => {
  await adminLogin(page);
  const row = await createAccount(page);
  await row.getByRole('button', { name: '签发一次性密码' }).click();
  await expect(page.getByLabel('一次性密码', { exact: true })).not.toBeEmpty();
  const password = await page
    .getByLabel('一次性密码', { exact: true })
    .inputValue();
  await page.reload();
  await expect(page.getByLabel('一次性密码', { exact: true })).toHaveCount(0);
  expect(password.length).toBeGreaterThan(10);
});

test('layout fits a 390x844 phone with no horizontal scroll', async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await login(page, seed.other.login, seed.other.password);
  await page.getByRole('button', { name: '打开主导航' }).click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toContainText(
    '今天',
  );
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth <=
        document.documentElement.clientWidth,
    ),
  ).toBe(true);
});

test('admin with a colon in the login name can scan a local QR code and enable two-step verification', async ({
  page,
}) => {
  await login(page, seed.setupAdmin.login, seed.setupAdmin.password);
  await expect(
    page.getByRole('heading', { name: '启用两步验证' }),
  ).toBeVisible();
  const origin = new URL(page.url()).origin;
  const externalRequests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.origin !== origin && url.protocol !== 'data:') {
      externalRequests.push(url.origin);
    }
  });
  const setupResponse = page.waitForResponse('**/api/trpc/auth.totpBegin');
  await page.getByRole('button', { name: '生成验证密钥' }).click();
  const { result } = await (await setupResponse).json();
  const secret: string = result.data.secret;
  const manualSecret = await page.getByLabel('验证密钥').inputValue();
  expect(manualSecret === secret).toBe(true);

  const qr = page.getByRole('img', { name: '两步验证二维码' });
  await expect(qr).toBeVisible();
  const { width, height, pixels } = await qr.evaluate(
    async (image: HTMLImageElement) => {
      if (!image.src.startsWith('data:image/'))
        throw new Error('二维码不是本地图片');
      await image.decode();
      const { naturalWidth: width, naturalHeight: height } = image;
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法读取二维码像素');
      context.drawImage(image, 0, 0);
      return {
        width,
        height,
        pixels: Array.from(context.getImageData(0, 0, width, height).data),
      };
    },
  );
  const uri = new URL(
    decodeQR({ width, height, data: Uint8ClampedArray.from(pixels) }),
  );
  expect(uri.protocol).toBe('otpauth:');
  expect(uri.hostname).toBe('totp');
  expect(uri.pathname).toBe('/TeamHub:review%3Aoperator');
  expect(uri.searchParams.get('issuer')).toBe('TeamHub');
  const scannedSecret = uri.searchParams.get('secret') ?? '';
  expect(scannedSecret === secret).toBe(true);
  expect(uri.searchParams.get('algorithm') ?? 'SHA1').toBe('SHA1');
  expect(uri.searchParams.get('digits') ?? '6').toBe('6');
  expect(uri.searchParams.get('period') ?? '30').toBe('30');
  await page
    .getByLabel('验证码', { exact: true })
    .fill(await generate({ secret: scannedSecret }));
  await page.getByRole('button', { name: '确认启用' }).click();
  await expect(page.getByRole('navigation', { name: '主导航' })).toContainText(
    '管理',
  );
  expect(externalRequests).toHaveLength(0);
});

test('lost password response retries with the same key and explains that plaintext was already shown', async ({
  page,
}) => {
  await adminLogin(page);
  const row = await createAccount(page);
  const keys: string[] = [];
  await page.route('**/api/trpc/org.issueOneTimePassword', async (route) => {
    keys.push(route.request().headers()['idempotency-key'] ?? '');
    const response = await route.fetch();
    if (keys.length === 1) await route.abort('failed');
    else await route.fulfill({ response });
  });
  await row.getByRole('button', { name: '签发一次性密码' }).click();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(
    page.getByText('密码已显示过，如未记下请重新签发'),
  ).toBeVisible();
  await expect(page.getByLabel('一次性密码', { exact: true })).toHaveCount(0);
  expect(keys).toHaveLength(2);
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(keys[1]).toBe(keys[0]);
  await row.getByRole('button', { name: '签发一次性密码' }).click();
  await expect(page.getByLabel('一次性密码', { exact: true })).not.toBeEmpty();
  expect(keys[2]).not.toBe(keys[1]);
});

test('double submission is coalesced, writes carry CSRF and separate user actions get new keys', async ({
  page,
}) => {
  const writes: { key: string; csrf: string; url: string }[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    writes.push({
      key: request.headers()['idempotency-key'] ?? '',
      csrf: request.headers()['x-teamhub-csrf'] ?? '',
      url: request.url(),
    });
  });
  await adminLogin(page);
  await page.getByLabel('账号登录名').fill(`double-${randomUUID()}`);
  await page.getByLabel('姓名', { exact: true }).fill('双击测试成员');
  await page.route('**/api/trpc/org.createUser', async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 250));
    await route.continue();
  });
  await page
    .getByRole('button', { name: '创建账号', exact: true })
    .evaluate((button) => {
      button
        .closest('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
      button
        .closest('form')
        ?.dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
  await expect(
    page.getByRole('button', { name: '创建账号', exact: true }),
  ).toBeDisabled();
  await expect(
    page.getByRole('row').filter({ hasText: '双击测试成员' }),
  ).toHaveCount(1);
  await createAccount(page);
  const creates = writes.filter((request) =>
    request.url.endsWith('/org.createUser'),
  );
  expect(creates).toHaveLength(2);
  expect(creates[0]?.key).not.toBe(creates[1]?.key);
  for (const write of writes) {
    expect(write.csrf).toBe('1');
    expect(write.key).toMatch(/^[0-9a-f-]{36}$/);
    expect(write.url).not.toContain('batch=');
    expect(write.url).not.toContain(',');
  }
});

test('admin can manage groups and the work calendar', async ({ page }) => {
  await adminLogin(page);
  await page.getByRole('link', { name: '小组', exact: true }).click();
  await page.getByLabel('小组名称').fill('虚构协作小组');
  await page.getByRole('button', { name: '保存小组' }).click();
  await expect(page.getByText('小组已保存')).toBeVisible();
  await page.getByRole('link', { name: '工作日历', exact: true }).click();
  await expect(page.getByLabel('星期日为工作日')).toBeChecked();
  await expect(page.getByLabel('星期五为工作日')).not.toBeChecked();
  await page.getByLabel('星期五为工作日').check();
  await expect(page.getByText('日历已保存')).toBeVisible();
  await page.getByLabel('例外日期').fill('2026-12-06');
  await page.getByLabel('日期类型').selectOption('rest');
  await page.getByRole('button', { name: '保存日期规则' }).click();
  await expect(
    page.getByRole('listitem').filter({ hasText: '2026-12-06' }),
  ).toContainText('休息日');
});
