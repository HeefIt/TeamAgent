import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  expect,
  type Page,
  test,
} from '@playwright/test';
import { addDays, todayInShanghai } from '../../api/src/core/calendar.js';
import { planSessions, recordSessions } from './seed.js';

async function query(
  request: APIRequestContext,
  token: string,
  name: string,
  input?: unknown,
) {
  const response = await request.get(`/api/trpc/${name}`, {
    headers: { Cookie: `teamhub_session=${token}` },
    params: input ? { input: JSON.stringify(input) } : undefined,
  });
  expect(response.ok()).toBe(true);
  return (await response.json()).result.data;
}
async function command(
  request: APIRequestContext,
  token: string,
  name: string,
  data: unknown,
) {
  const response = await request.post(`/api/trpc/${name}`, {
    headers: {
      Cookie: `teamhub_session=${token}`,
      'x-teamhub-csrf': '1',
      'Idempotency-Key': randomUUID(),
    },
    data,
  });
  expect(response.ok()).toBe(true);
  return (await response.json()).result.data;
}
async function session(page: Page, token: string, path = '/') {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: token,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto(`/?center-test=${randomUUID()}#${path}`);
}

test('center shows a read-only today plan and writing today preserves the source record', async ({
  page,
  request,
}) => {
  const suggestions = await query(
    request,
    planSessions.owner,
    'record.todaySuggestions',
  );
  const text = `<img src=x onerror=alert(1)>虚构今日计划-${randomUUID()}`;
  const owner = await query(request, planSessions.owner, 'auth.me');
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const saved = await command(request, planSessions.owner, 'record.create', {
    workDate: suggestions.previousWorkDate,
    doneText: '虚构昨天的工作',
    nextText: text,
  });
  await session(page, planSessions.owner);
  await expect(
    page.getByRole('heading', { name: '工作中心', level: 1, exact: true }),
  ).toBeVisible();
  await expect(page.locator('main section').first()).toHaveAccessibleName(
    '我的待办',
  );
  const plan = page
    .getByRole('region', { name: '今日计划', exact: true })
    .locator(`article[data-record-id="${saved.id}"]`);
  await expect(plan.getByText(text, { exact: true })).toBeVisible();
  await expect(plan.getByRole('button', { name: '编辑计划' })).toHaveCount(0);
  await expect(plan.locator('textarea')).toHaveCount(0);
  await page.getByRole('button', { name: '刷新工作中心' }).click();
  await expect(plan.getByText(text, { exact: true })).toBeVisible();
  await expect(page.locator('main img')).toHaveCount(0);
  const before = await query(request, planSessions.owner, 'record.listDay', {
    ownerId: owner.id,
    workDate: suggestions.previousWorkDate,
  });
  expect(
    before.items.find((r: { id: string }) => r.id === saved.id),
  ).toMatchObject({ nextText: text, version: 1 });
  // 浏览工作中心不创建今天的记录。
  const initialToday = await query(
    request,
    planSessions.owner,
    'record.listDay',
    { ownerId: owner.id, workDate: today },
  );
  expect(initialToday.items).toEqual([]);
  await page.getByRole('link', { name: '带入填写', exact: true }).click();
  await expect(page.getByLabel('工作日期', { exact: true })).toHaveValue(today);
  const prefilled = page.locator('textarea').filter({ hasText: text });
  const fieldId = await prefilled.getAttribute('id');
  const row = page
    .getByRole('group', { name: '工作记录行', exact: true })
    .filter({ has: page.locator(`[id="${fieldId}"]`) });
  await expect(row.getByLabel('做了什么', { exact: true })).toHaveValue(text);
  const changed = `虚构今天的安排-${randomUUID()}`;
  await row.getByLabel('做了什么', { exact: true }).fill(changed);
  await row.getByLabel('做了什么', { exact: true }).blur();
  await expect(row.getByRole('status')).toHaveText('已保存');
  const written = await query(request, planSessions.owner, 'record.listDay', {
    ownerId: owner.id,
    workDate: today,
  });
  expect(written.items).toContainEqual(
    expect.objectContaining({ workDate: today, doneText: changed }),
  );
  const source = await query(request, planSessions.owner, 'record.listDay', {
    ownerId: owner.id,
    workDate: suggestions.previousWorkDate,
  });
  expect(
    source.items.find((r: { id: string }) => r.id === saved.id),
  ).toMatchObject({
    workDate: suggestions.previousWorkDate,
    doneText: '虚构昨天的工作',
    nextText: text,
    version: 1,
  });
});

test('group pagination uses plain names at the entry and distinct names in group detail', async ({
  page,
  request,
}) => {
  const {
    items: [group],
  } = await query(request, planSessions.leader, 'summary.targets', {
    kind: 'group',
    search: '虚构计划小组',
  });
  const otherGroup = { id: randomUUID(), name: '虚构第二页小组' };
  await page.route('**/trpc/summary.targets?*', (route) => {
    const { cursor } = JSON.parse(
      new URL(route.request().url()).searchParams.get('input') ?? '{}',
    );
    return route.fulfill({
      json: {
        result: {
          data: {
            items: cursor === group.id ? [otherGroup] : [group],
            nextCursor: cursor === group.id ? null : group.id,
          },
        },
      },
    });
  });
  await page.route('**/trpc/center.groupLead?*', async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    const json = await response.json();
    const { members } = json.result.data;
    members.nextCursor = members.items[0].id;
    await route.fulfill({ response, json });
  });
  await session(page, planSessions.leader, '/center/groups');
  const selector = page.getByLabel('负责的小组');
  const next = page.getByRole('button', { name: '下一页', exact: true });
  const first = page.getByRole('button', { name: '回到第一页', exact: true });
  await expect(next).toHaveText('下一页');
  await expect(page.getByText('暂无可查看的小组')).toHaveCount(0);
  await next.click();
  await expect(
    selector.getByRole('option', { name: otherGroup.name }),
  ).toHaveCount(1);
  await expect(first).toHaveText('回到第一页');
  await first.click();
  await selector.selectOption(group.id);
  const membersNext = page.getByRole('button', {
    name: '本组成员：下一页',
    exact: true,
  });
  await expect(membersNext).toHaveText('下一页');
  await page
    .getByRole('button', { name: '查看小组：下一页', exact: true })
    .click();
  await expect(membersNext).toBeVisible();
  const groupsFirst = page.getByRole('button', {
    name: '查看小组：回到第一页',
    exact: true,
  });
  await expect(groupsFirst).toHaveText('回到第一页');
  await groupsFirst.click();
  await expect(selector).toHaveValue(group.id);
});

test('group overview and member profile show work information; role routes reject other members', async ({
  page,
  request,
}) => {
  const owner = await query(request, planSessions.owner, 'auth.me');
  const leader = await query(request, planSessions.leader, 'auth.me');
  const name = `虚构中心保密项目-${randomUUID()}`;
  const scope = await command(request, recordSessions.admin, 'scope.create', {
    kind: 'project',
    name,
    rootOwnerId: owner.id,
  });
  const title = `虚构本组任务-${randomUUID()}`;
  await command(request, recordSessions.admin, 'workItem.create', {
    scopeId: scope.id,
    type: 'task',
    title,
    ownerId: owner.id,
    description: '不可泄露的项目详情',
  });
  const startDate = todayInShanghai();
  await command(request, planSessions.owner, 'org.addUnavailability', {
    userId: owner.id,
    startDate,
    endDate: addDays(startDate, 1),
    kind: 'leave',
    note: '虚构请假',
  });
  const group = (
    await query(request, recordSessions.admin, 'org.listGroups', {
      search: '虚构计划小组',
    })
  ).items.find((g: { leaderId: string }) => g.leaderId === leader.id);
  await session(page, planSessions.leader, `/center/group/${group.id}`);
  await expect(
    page.getByRole('heading', { name: '直属负责人总览' }),
  ).toBeVisible();
  await expect(
    page
      .getByRole('region', { name: '本组任务' })
      .getByText(title, { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(name, { exact: true })).toHaveCount(0);
  await expect(
    page.getByText('不可泄露的项目详情', { exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole('link', { name: '虚构计划成员', exact: true })
    .first()
    .click();
  await expect(page.getByRole('heading', { name: '成员资料' })).toBeVisible();
  await expect(page.getByRole('region', { name: '可用时间' })).toContainText(
    '虚构请假',
  );
  await session(page, planSessions.leader, `/center/group/${group.id}`);
  await page.getByRole('link', { name: '小组日汇总', exact: true }).click();
  await expect(page.getByLabel('汇总视角')).toHaveValue('group');
  await expect(
    page.getByRole('region', { name: '工作记录', exact: true }),
  ).toBeVisible();
  await expect(page.getByText('能力结论')).toHaveCount(0);
  await session(page, recordSessions.other, `/members/${owner.id}`);
  await expect(page.getByRole('alert')).toContainText('无权访问');
  await session(page, recordSessions.other, `/center/group/${group.id}`);
  await expect(page.getByRole('alert')).toContainText('无权访问');
  await session(page, recordSessions.other, '/center/team');
  await expect(page.getByRole('alert')).toContainText('无权访问');
  await session(page, recordSessions.admin, '/center/team');
  await expect(
    page.getByRole('heading', { name: '团队管理者总览' }),
  ).toBeVisible();
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  await session(page, planSessions.owner, '/center/scopes');
  await expect(
    page.getByRole('heading', { name: '项目和版本负责人总览' }),
  ).toBeVisible();
  await expect(page.getByText(name, { exact: true })).toBeVisible();
  await page
    .getByRole('region', { name: '项目和版本组合' })
    .getByRole('row')
    .filter({ hasText: name })
    .getByRole('link', { name: '日汇总', exact: true })
    .click();
  await expect(page.getByLabel('汇总视角')).toHaveValue('scope');
  await expect(
    page.getByRole('region', { name: '工作记录', exact: true }),
  ).toBeVisible();
});

test('mobile center renders deferred blockers outside todos without horizontal overflow', async ({
  page,
  request,
}) => {
  const owner = await query(request, planSessions.owner, 'auth.me');
  const text = `虚构暂缓阻塞-${randomUUID()}${'长内容'.repeat(120)}`;
  const saved = await command(request, recordSessions.admin, 'risk.create', {
    kind: 'blocker',
    handlerId: owner.id,
    title: text.slice(0, 190),
  });
  await command(request, recordSessions.admin, 'risk.defer', {
    id: saved.id,
    expectedVersion: 1,
    deferredUntil: '2027-01-01',
  });
  await page.setViewportSize({ width: 375, height: 812 });
  await session(page, planSessions.owner);
  await expect(
    page
      .getByRole('region', { name: '当前阻塞' })
      .getByText(text.slice(0, 190), { exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole('region', { name: '我的待办' })
      .getByText(text.slice(0, 190), { exact: true }),
  ).toHaveCount(0);
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
});

test('member profile shows a joined project with no tasks only to readers allowed to see the project', async ({
  page,
  request,
}) => {
  const owner = await query(request, planSessions.owner, 'auth.me');
  const admin = await query(request, recordSessions.admin, 'auth.me');
  const name = `虚构暂无任务参与项目-${randomUUID()}`;
  const project = await command(request, recordSessions.admin, 'scope.create', {
    kind: 'project',
    name,
    rootOwnerId: admin.id,
  });
  await command(request, recordSessions.admin, 'scope.addMember', {
    scopeId: project.id,
    userId: owner.id,
  });
  await session(page, planSessions.owner, `/members/${owner.id}`);
  const projects = page.getByRole('region', {
    name: '当前参与项目',
    exact: true,
  });
  await expect(projects.getByRole('link', { name, exact: true })).toBeVisible();
  await projects.getByRole('link', { name, exact: true }).click();
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible();
  await session(page, planSessions.leader, `/members/${owner.id}`);
  await expect(
    page.getByRole('heading', { name: '成员资料', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('region', { name: '当前参与项目', exact: true }),
  ).not.toContainText(name);
});
