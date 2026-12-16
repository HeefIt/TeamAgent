import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { planSessions, recordSessions } from './seed.js';

async function session(page: Page, token: string) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: token,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  // Cookie 切换只用于测试；完整导航让 auth.me 以新会话重新读取。
  await page.goto(`/?session=${randomUUID()}`);
}
async function command(page: Page, path: string, input: unknown) {
  const response = await page.request.post(`/api/trpc/${path}`, {
    headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
    data: input,
  });
  expect(response.ok(), path).toBe(true);
  return (await response.json()).result.data;
}
async function query(page: Page, path: string, input?: unknown) {
  const response = await page.request.get(`/api/trpc/${path}`, {
    params: input === undefined ? {} : { input: JSON.stringify(input) },
  });
  expect(response.ok(), path).toBe(true);
  return (await response.json()).result.data;
}
async function open(page: Page, ownerId: string, date: string) {
  await page.goto(`/#/records/feedback/${ownerId}/${date}`);
  await expect(
    page.getByRole('heading', { name: '工作记录反馈', exact: true }),
  ).toBeVisible();
}

test('a direct lead comments; the owner sees new feedback and a deleted placeholder', async ({
  page,
}) => {
  await session(page, planSessions.owner);
  const owner = await query(page, 'auth.me');
  await session(page, planSessions.leader);
  await open(page, owner.id, '2026-11-01');
  const day = page.getByRole('region', { name: '当天反馈', exact: true });
  const text = `虚构反馈-${randomUUID()}`;
  await day.getByLabel('留言内容', { exact: true }).fill(text);
  await day.getByRole('button', { name: '发送留言', exact: true }).dblclick();
  await expect(day.getByText(text, { exact: true })).toHaveCount(1);
  await day.getByRole('button', { name: '👍', exact: true }).click();
  await expect(
    day.getByRole('button', { name: '👍', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await session(page, planSessions.owner);
  await page.goto('/#/records/feedback');
  const newFeedback = page.getByRole('region', { name: '新反馈', exact: true });
  await expect(
    newFeedback.getByRole('link', { name: '2026-11-01 的新反馈' }).first(),
  ).toBeVisible();
  await newFeedback
    .getByRole('link', { name: '2026-11-01 的新反馈' })
    .first()
    .click();
  await expect(day.getByText(text, { exact: true })).toBeVisible();
  await expect
    .poll(async () => (await query(page, 'feedback.unseenForMe', {})).items)
    .toEqual([]);
  await expect(
    day.getByRole('button', { name: '删除留言', exact: true }),
  ).toHaveCount(0);
  await session(page, planSessions.leader);
  await open(page, owner.id, '2026-11-01');
  await day.getByRole('button', { name: '删除留言', exact: true }).click();
  await expect(day.getByText('已删除', { exact: true })).toBeVisible();
  await expect(day.getByText(text, { exact: true })).toHaveCount(0);
});

test('a project root can read and comment on a linked record but cannot see the whole-day thread', async ({
  page,
}) => {
  await session(page, recordSessions.other);
  const root = await query(page, 'auth.me');
  await session(page, recordSessions.admin);
  const owner = await query(page, 'auth.me');
  const project = await command(page, 'scope.create', {
    kind: 'project',
    name: `虚构反馈项目-${randomUUID()}`,
    rootOwnerId: root.id,
  });
  await command(page, 'record.create', {
    workDate: '2026-11-02',
    scopeId: project.id,
    doneText: '虚构项目内工作',
  });
  await command(page, 'record.create', {
    workDate: '2026-11-02',
    doneText: '虚构不可见工作',
  });
  await command(page, 'feedback.commentDay', {
    ownerId: owner.id,
    date: '2026-11-02',
    text: '虚构不应泄漏的全天留言',
  });
  await session(page, recordSessions.other);
  await open(page, owner.id, '2026-11-02');
  await expect(page.getByText('虚构项目内工作', { exact: true })).toBeVisible();
  await expect(page.getByText('虚构不可见工作', { exact: true })).toHaveCount(
    0,
  );
  await expect(
    page.getByText('虚构不应泄漏的全天留言', { exact: true }),
  ).toHaveCount(0);
  const day = page.getByRole('region', { name: '当天反馈', exact: true });
  await expect(day.getByRole('alert')).toHaveText('无权访问或内容不存在');
  await expect(day.getByLabel('留言内容', { exact: true })).toHaveCount(0);
  const record = page.getByRole('region', { name: '记录反馈', exact: true });
  const text = '<img src=x onerror=alert(1)>';
  await record.getByLabel('留言内容', { exact: true }).fill(text);
  await record.getByRole('button', { name: '发送留言', exact: true }).click();
  await expect(record.getByText(text, { exact: true })).toBeVisible();
  await expect(record.locator('img')).toHaveCount(0);
  await record.getByRole('button', { name: '删除留言', exact: true }).click();
  await expect(record.getByText('已删除', { exact: true })).toBeVisible();
});

test('refresh and a failed save retain the comment draft', async ({ page }) => {
  await session(page, planSessions.owner);
  const owner = await query(page, 'auth.me');
  await open(page, owner.id, '2026-11-03');
  const day = page.getByRole('region', { name: '当天反馈', exact: true });
  const draft = day.getByLabel('留言内容', { exact: true });
  await draft.fill('虚构未保存草稿');
  await day.getByRole('button', { name: '刷新反馈', exact: true }).click();
  await expect(draft).toHaveValue('虚构未保存草稿');
  await page.route('**/api/trpc/feedback.commentDay', (route) => route.abort());
  await day.getByRole('button', { name: '发送留言', exact: true }).click();
  await expect(day.getByRole('alert')).toBeVisible();
  await expect(draft).toHaveValue('虚构未保存草稿');
  await page.unroute('**/api/trpc/feedback.commentDay');
  await day.getByRole('button', { name: '重试', exact: true }).click();
  await expect(day.getByText('虚构未保存草稿', { exact: true })).toBeVisible();
  await expect(draft).toHaveValue('');
  await day.getByRole('button', { name: '👍', exact: true }).click();
  await expect(
    day.getByRole('button', { name: '👍', exact: true }),
  ).toHaveAttribute('aria-pressed', 'true');
  await day.getByRole('button', { name: '👍', exact: true }).click();
  await expect(
    day.getByRole('button', { name: '👍', exact: true }),
  ).toHaveAttribute('aria-pressed', 'false');
  expect((await query(page, 'feedback.unseenForMe', {})).items).toEqual([]);
});

test('turning the comment page while marking seen waits and acknowledges both pages', async ({
  page,
}) => {
  await session(page, planSessions.owner);
  const owner = await query(page, 'auth.me');
  await session(page, planSessions.leader);
  for (let index = 1; index <= 21; index++) {
    await command(page, 'feedback.commentDay', {
      ownerId: owner.id,
      date: '2026-11-04',
      text: `虚构分页反馈${index}`,
    });
  }
  await session(page, planSessions.owner);
  let release = () => {};
  let started = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const requested = new Promise<void>((resolve) => {
    started = resolve;
  });
  let first = true;
  await page.route('**/api/trpc/feedback.markSeen', async (route) => {
    if (first) {
      first = false;
      started();
      await held;
    }
    await route.continue();
  });
  try {
    await open(page, owner.id, '2026-11-04');
    await requested;
    const day = page.getByRole('region', { name: '当天反馈', exact: true });
    await day
      .getByRole('button', { name: '当天留言：下一页', exact: true })
      .click();
    await expect(
      day.getByText('虚构分页反馈21', { exact: true }),
    ).toBeVisible();
    release();
    await expect
      .poll(async () => (await query(page, 'feedback.unseenForMe', {})).items)
      .toEqual([]);
  } finally {
    release();
  }
});

test('new feedback arrives by the 60-second poll while the member stays on today', async ({
  page,
  request,
}) => {
  await page.clock.install();
  await session(page, planSessions.owner);
  const owner = await query(page, 'auth.me');
  await page.goto('/#/records');
  await expect(
    page.getByRole('heading', { name: '工作记录', exact: true }),
  ).toBeVisible();
  await expect(
    page
      .getByRole('region', { name: '新反馈', exact: true })
      .getByText('暂无新反馈'),
  ).toBeVisible();
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  const link = page
    .getByRole('region', { name: '新反馈', exact: true })
    .getByRole('link', { name: '2026-11-05 的新反馈' });
  await expect(link).toHaveCount(0);
  let polls = 0;
  page.on('request', (req) => {
    if (req.url().includes('/api/trpc/feedback.unseenForMe')) polls++;
  });
  const response = await request.post('/api/trpc/feedback.commentDay', {
    headers: {
      Cookie: `teamhub_session=${planSessions.leader}`,
      'x-teamhub-csrf': '1',
      'Idempotency-Key': randomUUID(),
    },
    data: {
      ownerId: owner.id,
      date: '2026-11-05',
      text: '虚构停留期间收到的反馈',
    },
  });
  expect(response.ok()).toBe(true);
  await page.clock.runFor(58_000);
  expect(polls).toBe(0);
  await page.clock.runFor(3000);
  await page.clock.resume();
  expect(polls).toBe(1);
  await expect(link).toBeVisible();
});

test('viewing a day automatically acknowledges all 101 reaction notifications', async ({
  page,
}) => {
  await session(page, planSessions.owner);
  const owner = await query(page, 'auth.me');
  await session(page, planSessions.leader);
  for (let index = 0; index < 201; index++) {
    await command(page, 'feedback.toggleReaction', {
      ownerId: owner.id,
      date: '2026-11-06',
      emoji: '👍',
    });
  }
  await session(page, planSessions.owner);
  const before = await query(page, 'feedback.unseenForMe', { limit: 100 });
  expect(before.nextCursor).not.toBeNull();
  const rest = await query(page, 'feedback.unseenForMe', {
    limit: 100,
    cursor: before.nextCursor,
  });
  expect(
    [...before.items, ...rest.items].filter(
      (item: { date: string }) => item.date === '2026-11-06',
    ),
  ).toHaveLength(101);
  await open(page, owner.id, '2026-11-06');
  const day = page.getByRole('region', { name: '当天反馈', exact: true });
  await expect(day.getByText('已收到回应', { exact: true })).toBeVisible();
  await expect
    .poll(async () => {
      const unread = await query(page, 'feedback.unseenForMe', {});
      return unread.items.filter(
        (item: { date: string }) => item.date === '2026-11-06',
      );
    })
    .toEqual([]);
});
