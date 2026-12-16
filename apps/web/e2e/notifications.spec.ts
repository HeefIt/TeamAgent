import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { planSessions, recordSessions } from './seed.js';

async function session(
  page: Page,
  token = planSessions.owner,
  path = '/notifications',
) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: token,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto(`/?notifications-test=${randomUUID()}#${path}`);
}

test('an AI and data notice update links to the notice page', async ({
  page,
}) => {
  await session(page, recordSessions.other);
  const link = page.getByRole('link', {
    name: 'AI 与数据说明已更新（第 2 版）',
    exact: true,
  });
  await expect(link).toHaveAttribute('href', '#/about-data');
  await link.click();
  await expect(page).toHaveURL(/#\/about-data$/);
  await expect(
    page.getByRole('heading', { name: 'AI 与数据说明', exact: true }),
  ).toBeVisible();
});

test('the bell polls after 60 seconds and notifications can be marked read', async ({
  page,
  request,
}) => {
  await page.clock.install({ time: new Date('2026-11-16T01:00:00Z') });
  await session(page);
  await expect(
    page.getByRole('heading', { name: '通知中心', exact: true }),
  ).toBeVisible();
  const me = (await (await page.request.get('/api/trpc/auth.me')).json()).result
    .data;
  const initialCount = (
    await (await page.request.get('/api/trpc/notification.unreadCount')).json()
  ).result.data;
  await expect(
    page.getByRole('button', {
      name: new RegExp(`通知，未读 ${initialCount} 条`),
    }),
  ).toBeVisible();
  await page.clock.pauseAt(new Date('2026-11-16T01:00:01Z'));
  const created = await request.post('/api/trpc/memo.create', {
    headers: {
      Cookie: `teamhub_session=${planSessions.leader}`,
      'x-teamhub-csrf': '1',
      'Idempotency-Key': randomUUID(),
    },
    data: {
      kind: 'long_term',
      text: '虚构通知测试备忘',
      mentionUserIds: [me.id],
    },
  });
  expect(created.ok()).toBe(true);
  const memo = (await created.json()).result.data;
  await page.clock.runFor(61_000);
  await page.clock.resume();
  await expect(
    page.getByRole('button', {
      name: new RegExp(`通知，未读 ${initialCount + 1} 条`),
    }),
  ).toBeVisible();
  await page.getByRole('button', { name: /通知，未读/ }).click();
  await expect(
    page
      .getByRole('region', { name: '未读通知' })
      .getByRole('link', { name: '有人在备忘中提及你' })
      .first(),
  ).toHaveAttribute('href', '#/memos');
  await page.keyboard.press('Escape');
  const notification = page.locator(`article[data-object-id="${memo.id}"]`);
  await expect(
    notification.getByText('有人在备忘中提及你', { exact: true }),
  ).toBeVisible();
  await notification
    .getByRole('button', { name: '标记已读', exact: true })
    .dblclick();
  await expect(notification.getByText('已读', { exact: true })).toBeVisible();
  await expect(
    page.getByRole('button', {
      name: new RegExp(`通知，未读 ${initialCount} 条`),
    }),
  ).toBeVisible();
  await page.getByLabel('只看未读').check();
  await expect(notification).toHaveCount(0);
});

test('admin job reruns retain the submitted version across retry and refresh', async ({
  page,
}) => {
  const id = '00000000-0000-4000-8000-000000000017';
  let version = 2;
  let succeeded = false;
  await page.route('**/api/trpc/job.list*', async (route) => {
    await route.fulfill({
      json: {
        result: {
          data: {
            items: [
              {
                id,
                job: 'record_auto_link',
                runKey: '2026-11-08',
                status: succeeded ? 'succeeded' : 'failed',
                version,
                error: succeeded ? null : '虚构任务失败',
                startedAt: '2026-11-08T00:30:00Z',
                finishedAt: '2026-11-08T00:30:00Z',
              },
            ],
            nextCursor: null,
          },
        },
      },
    });
  });
  const attempts: { id: string; expectedVersion: number }[] = [];
  const keys: (string | undefined)[] = [];
  await page.route('**/api/trpc/job.rerun', async (route) => {
    attempts.push(route.request().postDataJSON());
    keys.push(route.request().headers()['idempotency-key']);
    if (attempts.length === 1) {
      version = 3;
      await route.abort();
    } else {
      succeeded = true;
      await route.fulfill({ json: { result: { data: { id } } } });
    }
  });
  await session(page, recordSessions.admin, '/admin/jobs');
  await expect(
    page.getByRole('heading', { name: '定时任务', exact: true }),
  ).toBeVisible();
  const title = page.getByRole('heading', {
    name: '日报默认绑定',
    exact: true,
  });
  await expect(title).toBeVisible();
  await page.getByRole('button', { name: '重跑', exact: true }).click();
  await expect(page.getByRole('alert')).toContainText('请求失败');
  await page.getByRole('button', { name: '刷新任务', exact: true }).click();
  await page.getByRole('button', { name: '重试', exact: true }).click();
  await expect(
    page.getByRole('article').getByText('成功', { exact: true }),
  ).toBeVisible();
  expect(attempts).toEqual([
    { id, expectedVersion: 2 },
    { id, expectedVersion: 2 },
  ]);
  expect(keys[0]).toBeTruthy();
  await expect(title).toBeVisible();
  expect(keys[1]).toBe(keys[0]);
});

test('members cannot enter the job management page', async ({ page }) => {
  await session(page, planSessions.owner, '/admin/jobs');
  await expect(page.getByRole('alert')).toContainText('无权访问');
  await expect(
    page.getByRole('button', { name: '重跑', exact: true }),
  ).toHaveCount(0);
});

for (const kind of ['day', 'record'] as const) {
  for (const read of [false, true]) {
    test(`${read ? 'read' : 'unread'} historical ${kind} feedback opens its exact target`, async ({
      page,
      request,
    }) => {
      await page.clock.install({ time: new Date('2026-11-16T01:00:00Z') });
      await session(page);
      const me = (await (await page.request.get('/api/trpc/auth.me')).json())
        .result.data;
      const date =
        kind === 'day'
          ? read
            ? '2026-10-19'
            : '2026-10-18'
          : read
            ? '2026-10-21'
            : '2026-10-20';
      let recordId: string | undefined;
      if (kind === 'record') {
        // 选择第二页的记录，确认不能只跳到当天列表首页。
        for (let index = 0; index < 21; index++) {
          const created = await page.request.post('/api/trpc/record.create', {
            headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
            data: { workDate: date, doneText: `虚构历史工作${index}` },
          });
          expect(created.ok()).toBe(true);
        }
        const records = await page.request.get('/api/trpc/record.listDay', {
          params: {
            input: JSON.stringify({
              ownerId: me.id,
              workDate: date,
              limit: 100,
            }),
          },
        });
        recordId = (await records.json()).result.data.items.at(-1).id;
      }
      const text = `虚构历史${kind}反馈-${randomUUID()}`;
      const response = await request.post(
        `/api/trpc/feedback.${kind === 'record' ? 'commentRecord' : 'commentDay'}`,
        {
          headers: {
            Cookie: `teamhub_session=${planSessions.leader}`,
            'x-teamhub-csrf': '1',
            'Idempotency-Key': randomUUID(),
          },
          data: recordId ? { recordId, text } : { ownerId: me.id, date, text },
        },
      );
      expect(response.ok()).toBe(true);
      const listed = (
        await (await page.request.get('/api/trpc/notification.list')).json()
      ).result.data;
      const notification = listed.items.find(
        (row: { objectType: string; objectId: string }) =>
          recordId
            ? row.objectId === recordId
            : row.objectType === 'day_thread',
      );
      expect(notification).toBeTruthy();
      if (read) {
        const marked = await page.request.post(
          '/api/trpc/notification.markRead',
          {
            headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': randomUUID() },
            data: {
              id: notification.id,
              expectedVersion: notification.version,
            },
          },
        );
        expect(marked.ok()).toBe(true);
        const unseen = (
          await (
            await page.request.get('/api/trpc/feedback.unseenForMe')
          ).json()
        ).result.data;
        expect(
          unseen.items.some(
            (row: { id: string }) => row.id === notification.id,
          ),
        ).toBe(false);
      }
      await page.getByRole('button', { name: '刷新通知', exact: true }).click();
      const card = page.locator(
        `article[data-object-id="${notification.objectId}"]`,
      );
      await expect(
        card.getByText(read ? '已读' : '未读', { exact: true }),
      ).toBeVisible();
      const href = `#/records/feedback/${me.id}/${date}${recordId ? `/${recordId}` : ''}`;
      await expect(card.getByRole('link')).toHaveAttribute('href', href);
      await card.getByRole('link').click();
      await expect(page.getByLabel('反馈成员', { exact: true })).toHaveValue(
        me.id,
      );
      await expect(page.getByLabel('反馈日期', { exact: true })).toHaveValue(
        date,
      );
      await expect(
        page
          .getByRole('region', {
            name: recordId ? '记录反馈' : '当天反馈',
            exact: true,
          })
          .getByText(text, { exact: true }),
      ).toBeVisible();
      await page.reload();
      await expect(page.getByText(text, { exact: true })).toBeVisible();
    });
  }
}

test('job management forwards the run-time and ID cursor to the next page', async ({
  page,
}) => {
  const cursor = {
    startedAt: '2026-11-08T01:00:00.000001Z',
    id: '00000000-0000-4000-8000-000000000017',
  };
  const inputs: { cursor?: unknown }[] = [];
  await page.route('**/api/trpc/job.list*', async (route) => {
    const input = JSON.parse(
      new URL(route.request().url()).searchParams.get('input') ?? '{}',
    );
    inputs.push(input);
    await route.fulfill({
      json: {
        result: {
          data: {
            items: [
              {
                id: input.cursor
                  ? '00000000-0000-4000-8000-000000000018'
                  : cursor.id,
                job: 'cleanup',
                runKey: input.cursor ? '2026-11-07' : '2026-11-08',
                status: 'succeeded',
                version: 2,
                error: null,
                startedAt: cursor.startedAt,
                finishedAt: cursor.startedAt,
              },
            ],
            nextCursor: input.cursor ? null : cursor,
          },
        },
      },
    });
  });
  await session(page, recordSessions.admin, '/admin/jobs');
  await page.getByRole('button', { name: '下一页', exact: true }).click();
  await expect(
    page.getByText('运行批次：2026-11-07', { exact: true }),
  ).toBeVisible();
  expect(inputs.at(-1)?.cursor).toEqual(cursor);
});
