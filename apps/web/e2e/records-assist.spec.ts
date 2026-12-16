import { randomUUID } from 'node:crypto';
import { expect, type Page, type Request, test } from '@playwright/test';
import { webOrigin } from './origin.js';
import { recordSessions } from './seed.js';

test.use({ viewport: { width: 390, height: 844 }, hasTouch: true });

async function create(page: Page, path: string, input: unknown) {
  const response = await page.request.post(`/api/trpc/${path}`, {
    headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
    data: input,
  });
  expect(response.ok(), path).toBe(true);
  return (await response.json()).result.data;
}

async function session(page: Page, actor: keyof typeof recordSessions) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions[actor],
      url: webOrigin,
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  const response = await page.request.get('/api/trpc/auth.me');
  expect(response.ok()).toBe(true);
  return (await response.json()).result.data;
}

async function projectWithIssue(admin: Page) {
  const { id: handlerId } = await session(admin, 'admin');
  const project = await create(admin, 'scope.create', {
    kind: 'project',
    name: `虚构相关问题项目-${randomUUID()}`,
    rootOwnerId: handlerId,
  });
  const title = `虚构接口问题-${randomUUID()}`;
  const issue = await create(admin, 'risk.create', {
    kind: 'issue',
    title,
    handlerId,
    links: [{ scopeId: project.id }],
  });
  const closeResult = `虚构解决方案-${randomUUID()}`;
  await create(admin, 'risk.close', {
    id: issue.id,
    expectedVersion: 1,
    closeResult,
  });
  return { scopeId: project.id, issueId: issue.id, title, closeResult };
}

async function savedRow(page: Page, scopeId: string, label = '虚构已保存记录') {
  const workDate = '2026-10-26';
  const doneText = `${label}-${randomUUID()}`;
  const { id } = await create(page, 'record.create', {
    workDate,
    scopeId,
    doneText,
  });
  return { id, workDate, doneText };
}

async function openSavedDay(page: Page, workDate: string, doneText: string) {
  await page.goto('/#/records');
  await page.getByLabel('工作日期', { exact: true }).fill(workDate);
  return page
    .getByRole('group', { name: '工作记录行', exact: true })
    .filter({ has: page.locator('textarea').filter({ hasText: doneText }) });
}

function requestInput(request: Request) {
  return request.method() === 'POST'
    ? request.postDataJSON()
    : JSON.parse(new URL(request.url()).searchParams.get('input') ?? '{}');
}

test('typing in the done field shows a candidate bar; IME composition does not open it', async ({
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
  const me = await page.request.get('/api/trpc/auth.me');
  expect(me.ok()).toBe(true);
  const { id: ownerId } = (await me.json()).result.data;
  const project = await create(page, 'scope.create', {
    kind: 'project',
    name: `虚构补全项目-${randomUUID()}`,
    rootOwnerId: ownerId,
  });
  const title = `虚构补全任务-${randomUUID()}`;
  const task = await create(page, 'workItem.create', {
    scopeId: project.id,
    type: 'task',
    title,
    ownerId,
  });

  await page.goto('/#/records');
  await page.getByRole('button', { name: '新增', exact: true }).click();
  const row = page
    .getByRole('group', { name: '工作记录行', exact: true })
    .last();
  await row.getByText('按项目逐级选择').click();
  await row.getByLabel('搜索关联项目或版本').fill(project.name);
  await row
    .getByLabel('关联项目或版本', { exact: true })
    .selectOption(project.id);
  await row.getByLabel('关联任务', { exact: true }).selectOption(task.id);
  const done = row.getByLabel('做了什么', { exact: true });
  const candidate = row.getByRole('button', { name: title, exact: true });
  const requests: Request[] = [];
  page.on('request', (request) => {
    if (request.url().includes('/record.completions')) requests.push(request);
  });

  await done.focus();
  await done.dispatchEvent('compositionstart');
  await done.fill('虚构补全');
  await done.dispatchEvent('compositionupdate', { data: '虚构补全' });
  // 推进页面计时器，以捕获拼字期间误发的防抖查询。
  await page.clock.install();
  await page.clock.runFor(500);
  await expect(candidate).toHaveCount(0);
  expect(requests).toHaveLength(0);
  await done.dispatchEvent('compositionend', { data: '虚构补全' });
  await expect(candidate).toBeVisible();
  expect(requests[0]?.method()).toBe('POST');
  expect(new URL(requests[0]?.url() ?? page.url()).search).toBe('');
  await done.dispatchEvent('compositionstart');
  await expect(candidate).toHaveCount(0);
  await done.dispatchEvent('compositionend', { data: '' });
  await expect(candidate).toBeVisible();

  await candidate.tap();
  await expect(done).toHaveValue(title);
  await expect(candidate).toHaveCount(0);
  await expect(row.getByRole('status')).toHaveText('尚未保存');
  await done.fill('虚构前文\n\n虚构后文');
  await done.press('ArrowUp');
  await done.press('Home');
  await page.keyboard.insertText('虚构补全');
  const beforeCompletion = '虚构前文\n虚构补全\n虚构后文';
  await expect(done).toHaveValue(beforeCompletion);
  await expect(candidate).toBeVisible();
  await candidate.tap();
  const completed = `虚构前文\n${title}\n虚构后文`;
  await expect(done).toHaveValue(completed);
  await done.press('ControlOrMeta+z');
  await expect(done).toHaveValue(beforeCompletion);
  await done.press('ControlOrMeta+Shift+z');
  await expect(done).toHaveValue(completed);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  await row.getByRole('button', { name: '保存本行', exact: true }).tap();
  await expect(row.getByRole('status')).toHaveText('已保存');
  await page.reload();
  await expect(
    page.getByLabel('做了什么', { exact: true }).filter({ hasText: title }),
  ).toHaveValue(completed);
});

test('saving a row shows related issues and a dismissible hint', async ({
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
  const me = await page.request.get('/api/trpc/auth.me');
  expect(me.ok()).toBe(true);
  const { id: handlerId, displayName } = (await me.json()).result.data;
  const project = await create(page, 'scope.create', {
    kind: 'project',
    name: `虚构提示项目-${randomUUID()}`,
    rootOwnerId: handlerId,
  });
  const title = '虚构已解决的接口问题';
  const issue = await create(page, 'risk.create', {
    kind: 'issue',
    title,
    handlerId,
    links: [{ scopeId: project.id }],
  });
  const closeResult = '虚构解决方案：补齐接口契约';
  await create(page, 'risk.close', {
    id: issue.id,
    expectedVersion: 1,
    closeResult,
  });

  await page.goto('/#/records');
  await page.getByRole('button', { name: '新增', exact: true }).click();
  const row = page
    .getByRole('group', { name: '工作记录行', exact: true })
    .last();
  await row.getByText('按项目逐级选择').click();
  await row.getByLabel('搜索关联项目或版本').fill(project.name);
  await row
    .getByLabel('关联项目或版本', { exact: true })
    .selectOption(project.id);
  await row.getByLabel('做了什么', { exact: true }).fill('虚构联调卡住');
  const related = row.getByRole('list', { name: '相关问题' });
  const hint = row.getByText('可以登记问题', { exact: false });
  await expect(related).toHaveCount(0);
  await expect(hint).toHaveCount(0);
  await row.getByRole('button', { name: '保存本行', exact: true }).tap();
  await expect(row.getByRole('status')).toHaveText('已保存');
  await expect(related.getByText(title, { exact: true })).toBeVisible();
  await expect(related).toContainText('已关闭');
  await expect(related).toContainText(displayName);
  await expect(related).toContainText(closeResult);
  await expect(hint).toBeVisible();
  await row.getByRole('button', { name: '关闭提示', exact: true }).tap();
  await expect(hint).toHaveCount(0);
  await expect(related.getByText(title, { exact: true })).toBeVisible();
  await expect(row.getByRole('status')).toHaveText('已保存');
  await page.reload();
  await expect(page.getByText('可以登记问题', { exact: false })).toBeVisible();
});

for (const conflict of [false, true]) {
  test(`opening a related issue ${conflict ? 'keeps the draft after a save conflict' : 'saves the draft before leaving'}`, async ({
    page,
  }) => {
    const { scopeId, issueId, title } = await projectWithIssue(page);
    const { id, workDate, doneText } = await savedRow(page, scopeId);
    await openSavedDay(page, workDate, doneText);
    const issue = page.getByRole('link', { name: title, exact: true });
    const row = page
      .getByRole('group', { name: '工作记录行', exact: true })
      .filter({ has: issue });
    await expect(issue).toBeVisible();
    const draft = `虚构待保存草稿-${randomUUID()}`;
    const done = row.getByLabel('做了什么', { exact: true });
    await done.fill(draft);
    if (conflict) {
      await create(page, 'record.update', {
        id,
        expectedVersion: 1,
        doneText: '虚构另一窗口保存的正文',
      });
      await issue.click();
      await expect(row.getByRole('alert')).toContainText(
        '内容已被其他人修改，请刷新后重试',
      );
      await expect(done).toHaveValue(draft);
      await expect(page).toHaveURL(/#\/records$/);
    } else {
      let allowSave = () => {};
      const waitForSave = new Promise<void>((resolve) => {
        allowSave = resolve;
      });
      await page.route('**/record.update', async (route) => {
        await waitForSave;
        await route.continue();
      });
      try {
        await issue.click();
        await expect(page).toHaveURL(/#\/records$/);
      } finally {
        allowSave();
      }
      await expect(page).toHaveURL(new RegExp(`#/risks/${issueId}$`));
      const saved = await openSavedDay(page, workDate, draft);
      await expect(saved.getByLabel('做了什么', { exact: true })).toHaveValue(
        draft,
      );
    }
  });
}

for (const [action, offline] of [
  ['刷新记录', false],
  ['重载本行', false],
  ['刷新记录', true],
  ['重载本行', true],
] as const) {
  test(`${action} rechecks issues after project access is revoked${offline ? ' while offline' : ''}`, async ({
    baseURL,
    browser,
    page,
  }) => {
    const admin = await browser.newPage({ baseURL });
    try {
      const { scopeId, issueId, title, closeResult } =
        await projectWithIssue(admin);
      const { id: userId } = await session(page, 'other');
      const membership = await create(admin, 'scope.addMember', {
        scopeId,
        userId,
      });
      const retainedTitle = `虚构仍负责的问题-${randomUUID()}`;
      if (offline) {
        await create(admin, 'risk.create', {
          kind: 'issue',
          title: retainedTitle,
          handlerId: userId,
          links: [{ scopeId }],
        });
      }
      const { id, workDate, doneText } = await savedRow(
        page,
        scopeId,
        offline ? '虚构联调卡住' : undefined,
      );
      const row = await openSavedDay(page, workDate, doneText);
      await expect(row.getByText(title, { exact: true })).toBeVisible();
      await expect(row.getByText(closeResult, { exact: false })).toBeVisible();
      const retainedIssue = row.getByText(retainedTitle, { exact: true });
      const hint = row.getByText('可以登记问题', { exact: false });
      if (offline) {
        await expect(retainedIssue).toBeVisible();
        await expect(hint).toBeVisible();
      }

      await create(admin, 'scope.removeMember', {
        id: membership.id,
        expectedVersion: membership.version,
        scopeId,
        userId,
      });
      const denied = await page.request.get('/api/trpc/risk.get', {
        params: { input: JSON.stringify({ id: issueId }) },
      });
      expect(denied.status()).toBe(403);
      const checked = new Set<string>();
      function assistPath(request: Request) {
        const { pathname } = new URL(request.url());
        return /\/record\.(relatedIssues|hints)$/.test(pathname) &&
          requestInput(request)?.id === id
          ? pathname
          : null;
      }
      const started = new Set<string>();
      page.on('request', (request) => {
        const pathname = assistPath(request);
        if (pathname) started.add(pathname);
      });
      page.on('response', (response) => {
        const pathname = assistPath(response.request());
        if (response.ok() && pathname) checked.add(pathname);
      });
      if (offline) {
        await page.context().setOffline(true);
        await expect
          .poll(() => page.evaluate(() => navigator.onLine))
          .toBe(false);
      }
      await (action === '重载本行' ? row : page)
        .getByRole('button', { name: action, exact: true })
        .click();
      await expect(row.getByText(title, { exact: true })).toHaveCount(0);
      if (offline) {
        await expect(row.getByText(closeResult, { exact: false })).toHaveCount(
          0,
        );
        await expect(retainedIssue).toHaveCount(0);
        await expect(hint).toHaveCount(0);
        expect(started.size).toBe(0);
        await page.context().setOffline(false);
      }
      await expect.poll(() => checked.size).toBe(2);
      await expect(row.getByText(title, { exact: true })).toHaveCount(0);
      await expect(row.getByText(closeResult, { exact: false })).toHaveCount(0);
      if (offline) {
        await expect(retainedIssue).toBeVisible();
        await expect(hint).toBeVisible();
      }
      await expect(row.getByLabel('做了什么', { exact: true })).toHaveValue(
        doneText,
      );
    } finally {
      await admin.close();
    }
  });
}

test('record assistance sends the record ID in POST bodies only', async ({
  page,
}) => {
  const { scopeId } = await projectWithIssue(page);
  const { id, workDate, doneText } = await savedRow(page, scopeId);
  const responses = ['relatedIssues', 'hints'].map((name) =>
    page.waitForResponse(
      (response) =>
        new URL(response.url()).pathname.endsWith(`/record.${name}`) &&
        requestInput(response.request())?.id === id,
    ),
  );
  await openSavedDay(page, workDate, doneText);
  for (const response of await Promise.all(responses)) {
    expect(response.ok()).toBe(true);
    const request = response.request();
    expect(request.method()).toBe('POST');
    expect(new URL(request.url()).search).toBe('');
    expect(request.url()).not.toContain(id);
    expect(request.postDataJSON()).toEqual({ id });
  }
});
