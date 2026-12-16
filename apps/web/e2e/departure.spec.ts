import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { planSessions, recordSessions } from './seed.js';

async function command(page: Page, path: string, input: unknown) {
  const response = await page.request.post(`/api/trpc/${path}`, {
    headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
    data: input,
  });
  expect(response.ok(), path).toBe(true);
  return (await response.json()).result.data;
}
async function read(page: Page, path: string, input?: unknown) {
  const response = await page.request.get(
    `/api/trpc/${path}${input ? `?input=${encodeURIComponent(JSON.stringify(input))}` : ''}`,
  );
  expect(response.ok(), path).toBe(true);
  return (await response.json()).result.data;
}
async function fixture(page: Page) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.admin,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto('/');
  const suffix = randomUUID();
  const user = await command(page, 'org.createUser', {
    loginName: `depart-${suffix}`,
    displayName: `虚构离职成员-${suffix}`,
  });
  const next = await command(page, 'org.createUser', {
    loginName: `next-${suffix}`,
    displayName: `虚构接任成员-${suffix}`,
  });
  return { user, next, suffix };
}

test('handoff candidate pagination identifies the departing account', async ({
  page,
}) => {
  const { user, next, suffix } = await fixture(page);
  await page.goto('/#/departures');
  await page.getByLabel('搜索离职成员').fill(suffix);
  const userCandidates = page.getByRole('button', {
    name: `${user.loginName}的工作项接手人：下一页`,
    exact: true,
  });
  const nextCandidates = page.getByRole('button', {
    name: `${next.loginName}的工作项接手人：下一页`,
    exact: true,
  });
  await expect(userCandidates).toHaveText('下一页');
  await expect(nextCandidates).toHaveText('下一页');
  await userCandidates.click();
  await expect(
    page.getByRole('button', {
      name: `${user.loginName}的工作项接手人：回到第一页`,
      exact: true,
    }),
  ).toBeVisible();
  await expect(nextCandidates).toBeVisible();
  await expect(
    page.getByRole('button', {
      name: `${next.loginName}的工作项接手人：回到第一页`,
      exact: true,
    }),
  ).toHaveCount(0);
});

test('departure drafts survive filtering and refresh; submission transfers work without changing acceptance authority', async ({
  page,
}) => {
  const { user, next } = await fixture(page);
  const admin = await read(page, 'auth.me');
  const scope = await command(page, 'scope.create', {
    kind: 'project',
    name: '虚构离职项目',
    rootOwnerId: admin.id,
  });
  const item = await command(page, 'workItem.create', {
    scopeId: scope.id,
    type: 'milestone',
    title: '虚构离职里程碑',
    ownerId: user.id,
    acceptanceOwnerId: user.id,
  });
  await page.goto('/#/departures');
  await page.getByLabel('搜索离职成员').fill(user.loginName);
  const form = page.getByRole('form', {
    name: `离职移交：${user.displayName}`,
  });
  await form.getByLabel('搜索工作项接手人').fill(next.loginName);
  await form.getByLabel('工作项接手人', { exact: true }).selectOption(next.id);
  await form.getByLabel('搜索风险接手人').fill(next.loginName);
  await form.getByLabel('风险接手人', { exact: true }).selectOption(next.id);
  await form.getByLabel('离职原因', { exact: true }).fill('虚构离职原因草稿');
  await page.getByLabel('搜索离职成员').fill(next.loginName);
  await expect(form).toHaveCount(0);
  await page.getByLabel('搜索离职成员').fill(user.loginName);
  await expect(form.getByLabel('离职原因', { exact: true })).toHaveValue(
    '虚构离职原因草稿',
  );
  await page.getByRole('button', { name: '刷新成员', exact: true }).click();
  await expect(form.getByLabel('工作项接手人', { exact: true })).toHaveValue(
    next.id,
  );
  await page.route(
    '**/api/trpc/org.markDeparted',
    (route) =>
      route.fulfill({
        status: 400,
        json: {
          error: {
            message: '至少要保留一名在职管理员',
            code: -32600,
            data: { code: 'BAD_REQUEST', appCode: 'INVALID_STATE' },
          },
        },
      }),
    { times: 1 },
  );
  await form
    .getByRole('button', { name: '确认离职并移交', exact: true })
    .click();
  await expect(form.getByRole('alert')).toHaveText('至少要保留一名在职管理员');
  const departureRequest = page.waitForRequest((r) =>
    r.url().endsWith('/org.markDeparted'),
  );
  await form
    .getByRole('button', { name: '确认离职并移交', exact: true })
    .dblclick();
  expect((await departureRequest).postDataJSON()).toMatchObject({
    expectedVersion: user.version,
  });
  await expect(page.getByText('离职移交已完成', { exact: true })).toBeVisible();
  const after = await read(page, 'workItem.get', { id: item.id });
  expect(after).toMatchObject({ ownerId: next.id, acceptanceOwnerId: user.id });
  const members = await read(page, 'org.listUsers', { search: user.loginName });
  expect(members.items[0].status).toBe('departed');
});

test('project detail changes root and acceptance owners using the dedicated commands', async ({
  page,
}) => {
  const { user, next } = await fixture(page);
  const scope = await command(page, 'scope.create', {
    kind: 'project',
    name: `虚构负责人变更-${randomUUID()}`,
    rootOwnerId: user.id,
  });
  const milestone = await command(page, 'workItem.create', {
    scopeId: scope.id,
    type: 'milestone',
    title: '虚构负责人里程碑',
    ownerId: user.id,
    acceptanceOwnerId: user.id,
  });
  await page.goto(`/#/scopes/${scope.id}`);
  await page.getByRole('button', { name: '更换根负责人', exact: true }).click();
  const rootForm = page.getByRole('form', {
    name: '更换根负责人',
    exact: true,
  });
  await rootForm.getByLabel('搜索新负责人').fill(next.loginName);
  await rootForm.getByLabel('新负责人', { exact: true }).selectOption(next.id);
  await rootForm
    .getByLabel('更换原因', { exact: true })
    .fill('虚构根负责人变更');
  const rootRequest = page.waitForRequest((r) =>
    r.url().endsWith('/scope.changeRootOwner'),
  );
  await rootForm.getByRole('button', { name: '保存更换', exact: true }).click();
  expect((await rootRequest).postDataJSON()).toMatchObject({
    id: scope.id,
    expectedVersion: scope.version,
    newOwnerId: next.id,
    reason: '虚构根负责人变更',
  });
  await expect(
    page.getByText(`根负责人：${next.displayName}`, { exact: false }),
  ).toBeVisible();
  await page
    .getByRole('button', { name: '更换验收负责人', exact: true })
    .click();
  const acceptance = page.getByRole('form', {
    name: '更换验收负责人',
    exact: true,
  });
  await acceptance.getByLabel('搜索新负责人').fill(next.loginName);
  await acceptance
    .getByLabel('新负责人', { exact: true })
    .selectOption(next.id);
  await acceptance
    .getByLabel('更换原因', { exact: true })
    .fill('虚构验收负责人变更');
  const request = page.waitForRequest((r) =>
    r.url().endsWith('/workItem.changeAcceptanceOwner'),
  );
  await acceptance
    .getByRole('button', { name: '保存更换', exact: true })
    .click();
  expect((await request).postDataJSON()).toMatchObject({
    expectedVersion: milestone.version,
    newOwnerId: next.id,
    reason: '虚构验收负责人变更',
  });
  await expect(page.getByText('负责人已更换', { exact: true })).toBeVisible();
});

for (const kind of ['root', 'acceptance', 'departure'] as const) {
  test(`${kind} submits the editing-start version and preserves its draft when a concurrent write wins`, async ({
    page,
  }) => {
    const { user, next } = await fixture(page);
    const scope = await command(page, 'scope.create', {
      kind: 'project',
      name: '虚构并发任命项目',
      rootOwnerId: user.id,
    });
    const milestone = await command(page, 'workItem.create', {
      scopeId: scope.id,
      type: 'milestone',
      title: '虚构并发任命里程碑',
      ownerId: user.id,
      acceptanceOwnerId: user.id,
    });
    const path =
      kind === 'root'
        ? 'scope.changeRootOwner'
        : kind === 'acceptance'
          ? 'workItem.changeAcceptanceOwner'
          : 'org.markDeparted';
    const title =
      kind === 'root'
        ? '更换根负责人'
        : kind === 'acceptance'
          ? '更换验收负责人'
          : `离职移交：${user.displayName}`;
    const reasonLabel = kind === 'departure' ? '离职原因' : '更换原因';
    const saveLabel = kind === 'departure' ? '确认离职并移交' : '保存更换';
    await page.goto(
      kind === 'departure' ? '/#/departures' : `/#/scopes/${scope.id}`,
    );
    if (kind === 'departure')
      await page.getByLabel('搜索离职成员').fill(user.loginName);
    else await page.getByRole('button', { name: title, exact: true }).click();
    const form = page.getByRole('form', { name: title, exact: true });
    async function fill() {
      for (const label of kind === 'departure'
        ? ['工作项接手人', '风险接手人']
        : ['新负责人']) {
        await form.getByLabel(`搜索${label}`).fill(next.loginName);
        await form.getByLabel(label, { exact: true }).selectOption(next.id);
      }
      await form.getByLabel(reasonLabel, { exact: true }).fill('虚构并发草稿');
    }
    await fill();
    await page.route(
      `**/api/trpc/${path}`,
      async (route) => {
        if (kind === 'root')
          await command(page, 'scope.update', {
            id: scope.id,
            expectedVersion: scope.version,
            goal: '虚构并发修改',
          });
        else if (kind === 'acceptance')
          await command(page, 'workItem.update', {
            id: milestone.id,
            expectedVersion: milestone.version,
            title: '虚构并发标题',
          });
        else
          await command(page, 'org.updateRoles', {
            userId: user.id,
            version: user.version,
            roles: ['business'],
          });
        await route.continue();
      },
      { times: 1 },
    );
    const response = page.waitForResponse((r) => r.url().endsWith(`/${path}`));
    await form.getByRole('button', { name: saveLabel, exact: true }).click();
    const conflict = await response;
    expect(conflict.request().postDataJSON().expectedVersion).toBe(1);
    expect(conflict.status()).toBe(409);
    expect((await conflict.json()).error.data.appCode).toBe('STALE_VERSION');
    await expect(form.getByRole('alert')).toContainText(
      '内容已被其他人修改，请刷新后重试',
    );
    await expect(form.getByLabel(reasonLabel, { exact: true })).toHaveValue(
      '虚构并发草稿',
    );
    if (kind === 'root')
      expect(await read(page, 'scope.get', { id: scope.id })).toMatchObject({
        rootOwnerId: user.id,
        version: 2,
      });
    else if (kind === 'acceptance')
      expect(
        await read(page, 'workItem.get', { id: milestone.id }),
      ).toMatchObject({ acceptanceOwnerId: user.id, version: 2 });
    else
      expect(
        (await read(page, 'org.listUsers', { id: user.id })).items[0],
      ).toMatchObject({ status: 'active', version: 2 });
    await form
      .getByRole('button', {
        name:
          kind === 'departure' ? '重新读取成员并重填' : '重新读取负责人并重填',
        exact: true,
      })
      .click();
    await expect(form.getByLabel(reasonLabel, { exact: true })).toHaveValue('');
    await fill();
    const retry = page.waitForResponse((r) => r.url().endsWith(`/${path}`));
    await form.getByRole('button', { name: saveLabel, exact: true }).click();
    const saved = await retry;
    expect(saved.request().postDataJSON().expectedVersion).toBe(2);
    expect(saved.status()).toBe(200);
    expect((await saved.json()).result.data.version).toBe(3);
  });
}

test('background changes keep the original owner and departure drafts and require an explicit reload', async ({
  page,
}) => {
  const { user, next } = await fixture(page);
  const scope = await command(page, 'scope.create', {
    kind: 'project',
    name: '虚构并发负责人项目',
    rootOwnerId: user.id,
  });
  await page.goto(`/#/scopes/${scope.id}`);
  await page.getByRole('button', { name: '更换根负责人', exact: true }).click();
  const ownerForm = page.getByRole('form', {
    name: '更换根负责人',
    exact: true,
  });
  await ownerForm.getByLabel('搜索新负责人').fill(next.loginName);
  await ownerForm.getByLabel('新负责人', { exact: true }).selectOption(next.id);
  await ownerForm.getByLabel('更换原因', { exact: true }).fill('虚构任命草稿');
  await command(page, 'scope.update', {
    id: scope.id,
    expectedVersion: scope.version,
    goal: '虚构其他人的修改',
  });
  await page.getByRole('button', { name: '刷新工作项', exact: true }).click();
  await expect(
    ownerForm.getByText('内容已更新，草稿保留；请重新读取后再提交。', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(ownerForm.getByLabel('更换原因', { exact: true })).toHaveValue(
    '虚构任命草稿',
  );
  await expect(
    ownerForm.getByRole('button', { name: '保存更换', exact: true }),
  ).toBeDisabled();
  await ownerForm
    .getByRole('button', { name: '重新读取负责人并重填', exact: true })
    .click();
  await expect(ownerForm.getByLabel('更换原因', { exact: true })).toHaveValue(
    '',
  );
  await page.goto('/#/departures');
  await page.getByLabel('搜索离职成员').fill(user.loginName);
  const departureForm = page.getByRole('form', {
    name: `离职移交：${user.displayName}`,
  });
  await departureForm
    .getByLabel('离职原因', { exact: true })
    .fill('虚构离职草稿');
  await command(page, 'org.updateRoles', {
    userId: user.id,
    version: user.version,
    roles: ['business'],
  });
  await page.getByRole('button', { name: '刷新成员', exact: true }).click();
  await expect(
    departureForm.getByText('成员已更新，草稿保留；请重新读取后再提交。', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    departureForm.getByLabel('离职原因', { exact: true }),
  ).toHaveValue('虚构离职草稿');
  await expect(
    departureForm.getByRole('button', { name: '确认离职并移交', exact: true }),
  ).toBeDisabled();
});

test('a direct lead can use departure management but cannot appoint an acceptance owner', async ({
  page,
  request,
}) => {
  const { user, next } = await fixture(page);
  const leaderResponse = await request.get('/api/trpc/auth.me', {
    headers: { Cookie: `teamhub_session=${planSessions.leader}` },
  });
  expect(leaderResponse.ok()).toBe(true);
  const leader = (await leaderResponse.json()).result.data;
  const group = await command(page, 'org.upsertGroup', {
    name: `虚构离职组-${randomUUID()}`,
    leaderId: leader.id,
  });
  await command(page, 'org.updateRoles', {
    userId: user.id,
    version: user.version,
    roles: [],
    groupId: group.id,
  });
  const scope = await command(page, 'scope.create', {
    kind: 'project',
    name: '虚构直属负责人项目',
    rootOwnerId: next.id,
  });
  await command(page, 'scope.addMember', {
    scopeId: scope.id,
    userId: leader.id,
  });
  await command(page, 'workItem.create', {
    scopeId: scope.id,
    type: 'milestone',
    title: '虚构受限里程碑',
    ownerId: user.id,
    acceptanceOwnerId: user.id,
  });
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: planSessions.leader,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto(`/?departure-lead=${randomUUID()}#/scopes/${scope.id}`);
  await expect(
    page.getByRole('heading', { name: scope.name, exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: '更换验收负责人', exact: true }),
  ).toHaveCount(0);
  await page.getByRole('button', { name: /个人菜单/ }).click();
  await page.getByRole('link', { name: '离职移交', exact: true }).click();
  await page.getByLabel('搜索离职成员').fill(user.loginName);
  const form = page.getByRole('form', {
    name: `离职移交：${user.displayName}`,
  });
  await expect(form).toBeVisible();
  await form.getByLabel('搜索工作项接手人').fill(next.loginName);
  await form.getByLabel('工作项接手人', { exact: true }).selectOption(next.id);
  await form.getByLabel('搜索风险接手人').fill(next.loginName);
  await form.getByLabel('风险接手人', { exact: true }).selectOption(next.id);
  await form.getByLabel('离职原因', { exact: true }).fill('虚构直属负责人移交');
  await form
    .getByRole('button', { name: '确认离职并移交', exact: true })
    .click();
  await expect(page.getByText('离职移交已完成', { exact: true })).toBeVisible();
});
