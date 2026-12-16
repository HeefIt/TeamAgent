import { randomUUID } from 'node:crypto';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { introStorageState } from './intro.js';
import { importedSession } from './m1-fixture.js';
import { webOrigin } from './origin.js';
import { planSessions, recordSessions } from './seed.js';

async function account(browser: Browser, token: string) {
  const context = await browser.newContext({
    baseURL: webOrigin,
    storageState: introStorageState,
  });
  await context.addCookies([
    { name: 'teamhub_session', value: token, url: webOrigin },
  ]);
  return context.newPage();
}
async function query(page: Page, path: string, input?: unknown) {
  const response = await page.request.get(`/api/trpc/${path}`, {
    params: input === undefined ? {} : { input: JSON.stringify(input) },
  });
  expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
  return (await response.json()).result.data;
}
async function command(page: Page, path: string, data: unknown) {
  const response = await page.request.post(`/api/trpc/${path}`, {
    headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
    data,
  });
  expect(response.ok(), `${path}: ${await response.text()}`).toBe(true);
  return (await response.json()).result.data;
}
async function project(admin: Page, leader: Page, member: Page) {
  const lead = await query(leader, 'auth.me');
  const owner = await query(member, 'auth.me');
  const scope = await command(admin, 'scope.create', {
    kind: 'project',
    name: `虚构M1项目-${randomUUID()}`,
    rootOwnerId: lead.id,
  });
  await command(admin, 'scope.addMember', {
    scopeId: scope.id,
    userId: owner.id,
  });
  return { scope, owner, lead };
}

test('AT-01: records, summary, missing notice, per-project view', async ({
  browser,
}) => {
  const member = await account(browser, planSessions.owner);
  const leader = await account(browser, planSessions.leader);
  const admin = await account(browser, recordSessions.admin);
  try {
    expect((await admin.request.get('/api/health')).status()).toBe(200);
    const { scope, owner } = await project(admin, leader, member);
    const text = `虚构M1日报-${randomUUID()}`;
    await command(member, 'record.create', {
      workDate: '2026-11-02',
      scopeId: scope.id,
      doneText: text,
    });
    await leader.goto(`/#/summaries/2026-11-02?view=scope&id=${scope.id}`);
    await expect(
      leader
        .getByRole('region', { name: '工作记录' })
        .getByText(text, { exact: true }),
    ).toHaveCount(1);
    const summary = await query(leader, 'summary.forScope', {
      date: '2026-11-02',
      scopeId: scope.id,
    });
    expect(
      summary.missing.map((row: { userId: string }) => row.userId),
    ).not.toContain(owner.id);
    await leader.getByLabel('汇总日期').fill('2026-11-03');
    await expect(leader.getByText('信息不完整', { exact: true })).toBeVisible();
    const missing = await query(leader, 'summary.forScope', {
      date: '2026-11-03',
      scopeId: scope.id,
    });
    expect(
      missing.missing.map((row: { userId: string }) => row.userId),
    ).toContain(owner.id);
    await member.goto('/#/records/list');
    await member.getByLabel('开始日期').fill('2026-11-02');
    await member.getByLabel('结束日期').fill('2026-11-02');
    await expect(member.getByText(text, { exact: true })).toBeVisible();
  } finally {
    await Promise.all([
      member.context().close(),
      leader.context().close(),
      admin.context().close(),
    ]);
  }
});

test('AT-12: a member cannot reach another project through pages, summary or notifications', async ({
  browser,
}) => {
  const outsider = await account(browser, recordSessions.other);
  const leader = await account(browser, planSessions.leader);
  const admin = await account(browser, recordSessions.admin);
  try {
    const { scope } = await project(admin, leader, admin);
    const text = `虚构M1保密记录-${randomUUID()}`;
    await command(admin, 'record.create', {
      workDate: '2026-11-04',
      scopeId: scope.id,
      doneText: text,
    });
    const risk = await command(admin, 'risk.create', {
      kind: 'risk',
      level: 'L3',
      title: text,
      handlerId: (await query(leader, 'auth.me')).id,
      links: [{ scopeId: scope.id }],
    });
    for (const [path, input] of [
      ['scope.get', { id: scope.id }],
      ['summary.forScope', { date: '2026-11-04', scopeId: scope.id }],
      ['risk.get', { id: risk.id }],
    ] as const) {
      const response = await outsider.request.get(`/api/trpc/${path}`, {
        params: { input: JSON.stringify(input) },
      });
      expect(response.status()).toBe(403);
      expect((await response.json()).error.data.appCode).toBe('INACCESSIBLE');
    }
    const notifications = await query(outsider, 'notification.list', {
      limit: 100,
    });
    expect(JSON.stringify(notifications)).not.toContain(text);
    await outsider.goto(`/#/scopes/${scope.id}`);
    await expect(outsider.getByRole('alert')).toContainText('无权访问');
    await outsider.goto(`/#/summaries/2026-11-04?view=scope&id=${scope.id}`);
    await expect(outsider.getByRole('alert')).toContainText('无权访问');
    await outsider.goto('/#/notifications');
    await expect(
      outsider.getByRole('heading', { name: '通知中心' }),
    ).toBeVisible();
    await expect(outsider.getByText(text, { exact: false })).toHaveCount(0);
  } finally {
    await Promise.all([
      outsider.context().close(),
      leader.context().close(),
      admin.context().close(),
    ]);
  }
});

test('AT-15: manual risk flow with notification', async ({ browser }) => {
  const admin = await account(browser, recordSessions.admin);
  const handler = await account(browser, planSessions.owner);
  try {
    const title = `虚构M1风险-${randomUUID()}`;
    const risk = await command(admin, 'risk.create', {
      kind: 'issue',
      title,
      handlerId: (await query(handler, 'auth.me')).id,
    });
    await handler.goto('/#/notifications');
    await handler
      .getByRole('link', { name: `请处理：${title}`, exact: true })
      .click();
    await expect(
      handler.getByRole('heading', { name: title, exact: true }),
    ).toBeVisible();
    await handler
      .getByLabel('应对措施', { exact: true })
      .fill('虚构人工处理措施');
    await handler
      .getByLabel('处理状态', { exact: true })
      .selectOption('in_progress');
    await handler
      .getByRole('button', { name: '保存进展', exact: true })
      .click();
    await expect(
      handler.getByText('当前状态：处理中', { exact: true }),
    ).toBeVisible();
    await handler.getByLabel('留言内容', { exact: true }).fill('虚构跟踪结果');
    await handler
      .getByRole('button', { name: '发送留言', exact: true })
      .click();
    await expect(
      handler
        .getByRole('region', { name: '事项留言' })
        .getByText('虚构跟踪结果', { exact: true }),
    ).toBeVisible();
    await handler.getByLabel('关闭结果', { exact: true }).fill('虚构处理完成');
    await handler
      .getByRole('button', { name: '关闭事项', exact: true })
      .click();
    await expect(
      handler.getByText('当前状态：已关闭', { exact: true }),
    ).toBeVisible();
    expect((await query(admin, 'risk.get', { id: risk.id })).status).toBe(
      'closed',
    );
    await expect(
      handler
        .getByRole('region', { name: '处理历史' })
        .getByText('关闭事项', { exact: true }),
    ).toBeVisible();
  } finally {
    await Promise.all([admin.context().close(), handler.context().close()]);
  }
});

test('AT-25: imported OA data is browsable with correct visibility', async ({
  browser,
}) => {
  const imported = await account(browser, importedSession);
  const outsider = await account(browser, recordSessions.other);
  const admin = await account(browser, recordSessions.admin);
  try {
    const owner = await query(imported, 'auth.me');
    await imported.goto(`/#/records/feedback/${owner.id}/2026-05-09`);
    for (const text of ['合成记录一', '同人同日同任务第二条', '合成整日讨论']) {
      await expect(imported.getByText(text, { exact: true })).toBeVisible();
    }
    const records = await query(imported, 'record.listDay', {
      ownerId: owner.id,
      workDate: '2026-05-09',
    });
    expect(records.items).toHaveLength(2);
    const hidden = await query(outsider, 'record.listDay', {
      ownerId: owner.id,
      workDate: '2026-05-09',
    });
    expect(hidden.items).toEqual([]);
    await outsider.goto(`/#/records/feedback/${owner.id}/2026-05-09`);
    await expect(outsider.getByText('合成记录一', { exact: true })).toHaveCount(
      0,
    );
    await admin.goto('/#/admin/imports');
    await expect(admin.getByText('日报：7', { exact: true })).toBeVisible();
    const archive = admin.getByRole('link', { name: '下载原始归档' }).first();
    const href = await archive.getAttribute('href');
    if (!href) throw new Error('缺少合成归档');
    expect((await admin.request.get(href)).status()).toBe(200);
    expect((await outsider.request.get(href)).status()).toBe(403);
  } finally {
    await Promise.all([
      imported.context().close(),
      outsider.context().close(),
      admin.context().close(),
    ]);
  }
});

test('AT-26: plans, feedback, memos, events', async ({ browser }) => {
  const owner = await account(browser, planSessions.owner);
  const leader = await account(browser, planSessions.leader);
  try {
    const user = await query(owner, 'auth.me');
    const detail = `虚构M1周计划-${randomUUID()}`;
    const plan = await command(owner, 'plan.create', {
      weekStart: '2026-11-15',
      detail,
    });
    await command(leader, 'plan.review', {
      id: plan.id,
      expectedVersion: plan.version,
      reviewComment: '虚构组长批注',
      confirmed: true,
    });
    await owner.goto('/#/weekly');
    await owner.getByLabel('所在周日期', { exact: true }).fill('2026-11-15');
    const row = owner.getByRole('article').filter({ hasText: detail });
    await expect(row.getByText('虚构组长批注', { exact: true })).toBeVisible();
    await row.getByRole('button', { name: '标记完成', exact: true }).click();
    await expect(row.getByText('已完成', { exact: true })).toBeVisible();
    const feedback = `虚构M1反馈-${randomUUID()}`;
    await command(leader, 'feedback.commentDay', {
      ownerId: user.id,
      date: '2026-11-15',
      text: feedback,
    });
    await owner.goto(`/#/records/feedback/${user.id}/2026-11-15`);
    await expect(owner.getByText(feedback, { exact: true })).toBeVisible();
    const text = `虚构M1备忘-${randomUUID()}`;
    const memo = await command(leader, 'memo.create', {
      kind: 'long_term',
      text,
      mentionUserIds: [user.id],
    });
    await owner.goto('/#/memos');
    const card = owner.locator(`article[data-memo-id="${memo.id}"]`);
    await expect(card.getByText(text, { exact: true })).toBeVisible();
    expect((await query(owner, 'memo.mentionsForMe', {})).items).toContainEqual(
      expect.objectContaining({
        id: memo.id,
        mention: expect.objectContaining({ state: 'pending' }),
      }),
    );
    await command(owner, 'memo.setMentionState', {
      memoId: memo.id,
      expectedVersion: 1,
      state: 'done',
    });
    expect(
      (await query(owner, 'memo.mentionsForMe', {})).items,
    ).not.toContainEqual(expect.objectContaining({ id: memo.id }));
    const title = `虚构M1日程-${randomUUID()}`;
    const event = await command(leader, 'event.create', {
      title,
      startDate: '2026-11-15',
      startTime: '09:00',
      endTime: '10:00',
      recurrence: 'weekly',
      recurrenceEnd: '2026-11-22',
      participantUserIds: [user.id],
    });
    await owner.goto('/#/calendar');
    await owner.getByLabel('查看日期').fill('2026-11-15');
    const occurrence = owner.locator(`article[data-event-id="${event.id}"]`);
    await occurrence
      .getByRole('button', { name: '已处理', exact: true })
      .click();
    await expect(occurrence.getByText('已处理', { exact: true })).toBeVisible();
    await owner.getByLabel('查看日期').fill('2026-11-22');
    await expect(occurrence.getByText('待处理', { exact: true })).toBeVisible();
  } finally {
    await Promise.all([owner.context().close(), leader.context().close()]);
  }
});
