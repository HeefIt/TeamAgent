import { randomUUID } from 'node:crypto';
import { expect, type Locator, type Page, test } from '@playwright/test';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import type { RecordAssistSuggestions } from '../../api/src/modules/recordAssist/schema.js';
import type { AppRouter } from '../../api/src/router.js';
import { webOrigin } from './origin.js';
import { recordAssistSession } from './record-assist-fixture.js';
import { recordSessions } from './seed.js';

type Inputs = inferRouterInputs<AppRouter>;
type Outputs = inferRouterOutputs<AppRouter>;
const headers = { 'x-teamhub-csrf': '1' };
const problemText = '虚构卡点：等待测试夹具到货';
const checkingText = '正在检查…';
const autoLinkText = '下个工作日早上自动关联';

async function write<
  R extends keyof Inputs,
  C extends keyof Inputs[R] & keyof Outputs[R],
>(
  page: Page,
  router: R,
  command: C,
  data: Inputs[R][C],
): Promise<Outputs[R][C]> {
  const path = `${router}.${String(command)}`;
  const response = await page.request.post(`/api/trpc/${path}`, {
    headers: { ...headers, 'Idempotency-Key': randomUUID() },
    data,
  });
  expect(response.ok(), path).toBe(true);
  return (await response.json()).result.data;
}

async function session(page: Page, token: string) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: token,
      url: webOrigin,
      httpOnly: true,
    },
  ]);
  const response = await page.request.get('/api/trpc/auth.me');
  expect(response.ok()).toBe(true);
  return (await response.json()).result.data as Outputs['auth']['me'];
}

const adminSession = test.extend<{ admin: Page }>({
  admin: async ({ browser, baseURL }, use) => {
    const admin = await browser.newPage({ baseURL });
    await session(admin, recordSessions.admin);
    try {
      await use(admin);
    } finally {
      await admin.close();
    }
  },
});

async function fixture(
  page: Page,
  admin: Page,
  workDate: string,
  linked = false,
) {
  const me = await session(page, recordAssistSession);
  if (!me) throw new Error('缺少虚构成员');
  const { id: ownerId } = me;
  const scope = await write(admin, 'scope', 'create', {
    kind: 'project',
    name: `虚构提醒员项目-${randomUUID()}`,
    rootOwnerId: ownerId,
  });
  const parent = await write(page, 'workItem', 'create', {
    scopeId: scope.id,
    ownerId,
    type: 'work_package',
    title: '虚构上级工作包',
  });
  const item = (title: string) =>
    write(page, 'workItem', 'create', {
      scopeId: scope.id,
      parentId: parent.id,
      ownerId,
      type: 'task',
      title,
    });
  const target = await item('虚构联调任务');
  const upstream = await item('虚构测试夹具');
  const doneText = `虚构联调日报-${randomUUID()}`;
  const record = await write(page, 'record', 'create', {
    workDate,
    doneText,
    workItemId: linked ? (await item('虚构原关联任务')).id : null,
  });
  const suggestions: Required<RecordAssistSuggestions> = {
    link: { workItem: target.id, reason: '虚构关联依据' },
    newTask: {
      title: `虚构子任务-${randomUUID()}`,
      parent: parent.id,
      reason: '虚构新建依据',
    },
    blocker: {
      problemText,
      reason: '虚构卡点依据',
      blockingWorkItem: upstream.id,
    },
  };
  const seed = async (
    input: {
      suggestions?: RecordAssistSuggestions;
      status?: 'queued' | 'running' | 'failed' | 'done';
      recordVersion?: number;
      autoLink?: true;
    },
    recordId = record.id,
  ) => {
    const response = await admin.request.post('/api/__e2e/record-assist', {
      headers,
      data: { recordId, ...input },
    });
    expect(response.ok()).toBe(true);
    return (await response.json()) as { jobs: { status: string }[] };
  };
  return {
    workDate,
    ownerId,
    scope,
    parent,
    target,
    upstream,
    doneText,
    record,
    suggestions,
    seed,
  };
}

async function openRow(
  page: Page,
  { doneText, workDate }: { doneText: string; workDate: string },
) {
  await page.goto('/#/records');
  await page.getByLabel('工作日期', { exact: true }).fill(workDate);
  const row = page
    .getByRole('group', { name: '工作记录行', exact: true })
    .filter({ has: page.locator('textarea').filter({ hasText: doneText }) });
  await expect(row).toBeVisible();
  return row;
}

function suggestion(row: Locator, description: string | RegExp) {
  return row
    .getByRole('list', { name: 'AI 提醒员建议' })
    .getByRole('listitem')
    .filter({ hasText: description });
}

function accept(row: Locator, description: string | RegExp, name = '采纳') {
  return suggestion(row, description).getByRole('button', {
    name,
    exact: true,
  });
}

async function read(page: Page, path: string, input?: unknown) {
  const response = await page.request.get(`/api/trpc/${path}`, {
    params: input === undefined ? undefined : { input: JSON.stringify(input) },
  });
  expect(response.ok(), path).toBe(true);
  return (await response.json()).result.data;
}

async function setAiSetting(
  admin: Page,
  key: 'ai_enabled' | 'ai_feature_record_auto_link' | 'record_auto_link_time',
  value: string,
) {
  const settings: Outputs['admin']['aiSettings']['get'] = await read(
    admin,
    'admin.aiSettings.get',
  );
  const setting = settings.find((row) => row.key === key);
  if (!setting) throw new Error(`缺少 AI 设置 ${key}`);
  if (value !== setting.value) {
    const response = await admin.request.post(
      '/api/trpc/admin.aiSettings.set',
      {
        headers: { ...headers, 'Idempotency-Key': randomUUID() },
        data: { key, version: setting.version, value },
      },
    );
    expect(response.ok()).toBe(true);
  }
  return setting.value;
}

// 普通关联和次日自动关联是两种不同的业务状态。明确设置各自的前提，
// 避免其它套件中断后遗留的 AI 开关改变本组测试的实际交互。
function withAiMode(value: 'true' | 'false') {
  return adminSession.extend<{ aiMode: undefined }>({
    aiMode: [
      async ({ admin }, use) => {
        const previous = await setAiSetting(admin, 'ai_enabled', value);
        try {
          await use(undefined);
        } finally {
          await setAiSetting(admin, 'ai_enabled', previous);
        }
      },
      { auto: true },
    ],
  });
}
const testWithAiOn = withAiMode('true');
const testWithAdmin = withAiMode('false');

testWithAiOn(
  'an unlinked row shows the next-workday auto link wording with 现在关联, 改选 and 不关联',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-21');
    await f.seed({ status: 'done', suggestions: f.suggestions });
    const row = await openRow(page, f);
    const link = suggestion(row, f.target.title);
    await expect(link).toContainText(
      `AI 建议 将关联到「${f.target.title}」（${f.scope.name} / ${f.parent.title}）· ${autoLinkText}`,
    );
    await expect(link.getByRole('button')).toHaveText([
      '现在关联',
      '改选',
      '不关联',
    ]);
    await expect(accept(row, f.suggestions.newTask.title)).toBeEnabled();
    await expect(accept(row, problemText)).toBeEnabled();
    await accept(row, f.target.title, '现在关联').click();
    await expect(row.getByLabel('关联我的任务')).toHaveValue(f.target.id);
    await expect(accept(row, f.suggestions.newTask.title)).toBeEnabled();
    await expect(link).toHaveCount(0);
    expect(
      await read(page, 'recordAssist.get', { recordId: f.record.id }),
    ).toMatchObject({ assist: { linkStatus: 'accepted' } });
  },
);

testWithAiOn(
  'a row linked only to a project keeps the plain suggestion wording',
  async ({ page, admin }) => {
    for (const [kind, date] of [
      ['project', '2026-10-22'],
      ['release', '2026-10-23'],
      ['task', '2026-10-24'],
    ] as const) {
      const f = await fixture(page, admin, date);
      let scope = f.scope;
      if (kind === 'release') {
        const product = await write(admin, 'product', 'create', {
          name: `虚构提醒员产品-${randomUUID()}`,
        });
        scope = await write(admin, 'scope', 'create', {
          kind,
          name: `虚构提醒员版本-${randomUUID()}`,
          rootOwnerId: f.ownerId,
          productId: product.id,
        });
      }
      const record = await write(page, 'record', 'update', {
        id: f.record.id,
        expectedVersion: 1,
        ...(kind === 'task'
          ? { workItemId: f.upstream.id }
          : { scopeId: scope.id }),
      });
      await f.seed({
        status: 'done',
        recordVersion: record.version,
        suggestions: { link: f.suggestions.link },
      });
      const row = await openRow(page, f);
      await expect(row.getByLabel('关联我的任务')).toHaveValue(
        kind === 'task' ? f.upstream.id : '',
      );
      await expect(
        row.getByLabel('关联项目或版本', { exact: true }),
      ).toHaveValue(scope.id);
      const link = suggestion(row, f.target.title);
      await expect(link).toContainText(`AI 建议 关联到「${f.target.title}」`);
      await expect(link).not.toContainText(autoLinkText);
      await expect(link.getByRole('button')).toHaveText(['采纳', '关闭']);
    }
  },
);

testWithAiOn(
  'choosing another task or 不关联 removes the auto link wording',
  async ({ page, admin }) => {
    const chosen = await fixture(page, admin, '2026-10-25');
    const dismissed = await fixture(page, admin, chosen.workDate);
    for (const f of [chosen, dismissed]) {
      await f.seed({
        status: 'done',
        suggestions: {
          link: f.suggestions.link,
          newTask: f.suggestions.newTask,
        },
      });
    }
    const chosenRow = await openRow(page, chosen);
    const dismissedRow = await openRow(page, dismissed);
    const task = chosenRow.getByLabel('关联我的任务');
    await expect(chosenRow.getByText(autoLinkText)).toBeVisible();
    await expect(dismissedRow.getByText(autoLinkText)).toBeVisible();
    await chosenRow.getByRole('button', { name: '改选', exact: true }).click();
    await expect(task).toBeFocused();
    await task.selectOption(chosen.upstream.id);
    await expect(chosenRow.getByText(autoLinkText)).toHaveCount(0);
    await chosenRow.getByRole('button', { name: '保存本行' }).click();
    await expect(chosenRow.getByRole('status')).toHaveText('已保存');
    await dismissedRow
      .getByRole('button', { name: '不关联', exact: true })
      .click();
    await expect(suggestion(dismissedRow, dismissed.target.title)).toHaveCount(
      0,
    );
    await expect(
      accept(dismissedRow, dismissed.suggestions.newTask.title),
    ).toBeEnabled();
    expect(
      await read(page, 'recordAssist.get', { recordId: dismissed.record.id }),
    ).toMatchObject({ assist: { linkStatus: 'dismissed' } });
    await page.reload();
    await page.getByLabel('工作日期', { exact: true }).fill(chosen.workDate);
    await expect(task).toHaveValue(chosen.upstream.id);
    await expect(chosenRow.getByText(autoLinkText)).toHaveCount(0);
    await expect(
      accept(dismissedRow, dismissed.suggestions.newTask.title),
    ).toBeEnabled();
    await expect(suggestion(dismissedRow, dismissed.target.title)).toHaveCount(
      0,
    );
  },
);

testWithAiOn(
  'when record_auto_link is off the row shows the plain suggestion wording',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-26');
    await f.seed({
      status: 'done',
      suggestions: { link: f.suggestions.link },
    });
    const row = await openRow(page, f);
    const link = suggestion(row, f.target.title);
    await expect(link).toContainText(autoLinkText);
    const key = 'ai_feature_record_auto_link';
    const previous = await setAiSetting(admin, key, 'false');
    try {
      await page.getByRole('button', { name: '刷新记录' }).click();
      await expect(link).toContainText(`AI 建议 关联到「${f.target.title}」`);
      await expect(link).not.toContainText(autoLinkText);
      await expect(link.getByRole('button')).toHaveText(['采纳', '关闭']);
    } finally {
      await setAiSetting(admin, key, previous);
    }
    await page.reload();
    await openRow(page, f);
    await expect(link.getByRole('button')).toHaveText(['采纳', '关闭']);
    await expect(link).not.toContainText(autoLinkText);
  },
);

testWithAiOn(
  'refresh hides an auto link whose target was cancelled and keeps other suggestions',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-27');
    await f.seed({
      status: 'done',
      suggestions: { link: f.suggestions.link, newTask: f.suggestions.newTask },
    });
    const row = await openRow(page, f);
    const link = suggestion(row, f.target.title);
    await expect(link).toContainText(autoLinkText);
    await write(page, 'workItem', 'cancel', {
      id: f.target.id,
      expectedVersion: f.target.version,
      reason: '虚构建议任务已取消',
    });
    await page.getByRole('button', { name: '刷新记录' }).click();
    await expect(accept(row, f.suggestions.newTask.title)).toBeEnabled();
    await expect(link).toHaveCount(0);
    await expect(row.getByLabel('关联我的任务')).toHaveValue('');
    expect(
      await read(page, 'recordAssist.get', { recordId: f.record.id }),
    ).toMatchObject({
      autoLink: false,
      assist: {
        linkStatus: null,
        items: [{ id: f.parent.id }],
        newTaskStatus: 'pending',
      },
    });
  },
);

testWithAiOn(
  'AI settings shows the auto link switch, its time and team-wide 默认绑定 total',
  async ({ page, admin }) => {
    const {
      accepted,
      dismissed,
      autoLinked,
    }: Outputs['recordAssist']['totals'] = await read(
      admin,
      'recordAssist.totals',
    );
    const expectedAutoLinked = Math.max(accepted, dismissed, autoLinked) + 1;
    const f = await fixture(page, admin, '2026-10-28');
    for (let count = autoLinked; count < expectedAutoLinked; count++) {
      const record = await write(page, 'record', 'create', {
        workDate: f.workDate,
        doneText: `虚构默认绑定日报-${count}`,
      });
      await f.seed(
        { suggestions: { link: f.suggestions.link }, autoLink: true },
        record.id,
      );
    }
    await admin.goto('/#/admin/ai');
    const toggle = admin.getByRole('checkbox', { name: '日报默认绑定' });
    const time = admin.getByLabel('默认绑定时间', { exact: true });
    const saveTime = admin.getByRole('button', { name: '保存默认绑定时间' });
    const totals = admin.getByRole('region', { name: 'AI 提醒员全团队统计' });
    await expect(toggle).toBeChecked();
    await expect(time).toHaveValue('08:15');
    await expect(totals.locator('dt')).toHaveText(['采纳', '关闭', '默认绑定']);
    await expect(totals.locator('dd')).toHaveText([
      String(accepted),
      String(dismissed),
      String(expectedAutoLinked),
    ]);
    try {
      await toggle.click();
      await expect(toggle).not.toBeChecked();
      await time.fill('08:30');
      await saveTime.click();
      await expect(admin.getByRole('alert')).toHaveText(
        '默认绑定时间必须早于日汇总时间',
      );
      await time.fill('08:14');
      await saveTime.click();
      await expect
        .poll(async () => {
          const settings: Outputs['admin']['aiSettings']['get'] = await read(
            admin,
            'admin.aiSettings.get',
          );
          return settings.find(({ key }) => key === 'record_auto_link_time')
            ?.value;
        })
        .toBe('08:14');
      await admin.reload();
      await expect(toggle).not.toBeChecked();
      await expect(time).toHaveValue('08:14');
    } finally {
      await setAiSetting(admin, 'ai_feature_record_auto_link', 'true');
      await setAiSetting(admin, 'record_auto_link_time', '08:15');
    }
  },
);

testWithAiOn(
  'after saving, the row shows "正在检查…" then link, new-task and blocker suggestions',
  async ({ page, admin }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    const f = await fixture(page, admin, '2026-10-01');
    await f.seed({ status: 'queued', recordVersion: 2 });
    const row = await openRow(page, f);
    const checking = row.getByText(checkingText, { exact: true });
    await expect(checking).toHaveCount(0);
    await row
      .getByLabel('做了什么', { exact: true })
      .fill(`${f.doneText}，补记进展`);
    await row.getByRole('button', { name: '保存本行' }).click();
    await expect(checking).toBeVisible();
    await f.seed({
      status: 'done',
      recordVersion: 2,
      suggestions: f.suggestions,
    });
    await expect(suggestion(row, '关联到「虚构联调任务」')).toContainText(
      f.scope.name,
    );
    await expect(suggestion(row, f.suggestions.newTask.title)).toContainText(
      f.parent.title,
    );
    await expect(suggestion(row, problemText)).toContainText('处理人：你');
    await expect(checking).toHaveCount(0);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(390);
    await page.getByRole('link', { name: '记录列表' }).click();
    await expect(page.getByRole('heading', { name: '记录列表' })).toBeVisible();
    await expect(page.getByRole('list', { name: 'AI 提醒员建议' })).toHaveCount(
      0,
    );
    const forbidden = await admin.request.get('/api/trpc/recordAssist.get', {
      params: { input: JSON.stringify({ recordId: f.record.id }) },
    });
    expect(forbidden.status()).toBe(403);
  },
);

testWithAdmin(
  'accepting link updates the record and shows no new round of suggestions',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-02');
    await f.seed({ status: 'done', suggestions: { link: f.suggestions.link } });
    const row = await openRow(page, f);
    const button = accept(row, f.target.title);
    const requests: string[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/record.update'))
        requests.push(request.method());
    });
    await button.evaluate((element: HTMLButtonElement) => {
      element.click();
      element.click();
    });
    await expect(row.getByLabel('关联我的任务')).toHaveValue(f.target.id);
    await expect(button).toHaveCount(0);
    expect(requests).toEqual(['POST']);
    expect((await f.seed({})).jobs).toEqual([{ status: 'done' }]);
    await page.reload();
    await page.getByLabel('工作日期', { exact: true }).fill(f.workDate);
    await expect(row.getByLabel('关联我的任务')).toHaveValue(f.target.id);
    await expect(button).toHaveCount(0);
    await expect(row.getByText(checkingText)).toHaveCount(0);
  },
);

testWithAdmin(
  'a link dismissed in another tab cannot be accepted from the old page',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-03');
    await f.seed({
      suggestions: { link: f.suggestions.link, newTask: f.suggestions.newTask },
    });
    const row = await openRow(page, f);
    const button = accept(row, f.target.title);
    await expect(button).toBeEnabled();
    const { assist } = await read(page, 'recordAssist.get', {
      recordId: f.record.id,
    });
    await write(page, 'recordAssist', 'respond', {
      id: assist.id,
      expectedVersion: assist.version,
      kind: 'link',
      response: 'dismissed',
    });
    const writes: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (/\/(record.update|recordAssist.respond)$/.test(path))
        writes.push(path);
    });
    await button.click();
    await expect(button).toHaveCount(0);
    await expect(accept(row, f.suggestions.newTask.title)).toBeEnabled();
    await expect(row.getByRole('alert')).toHaveCount(0);
    expect(writes).toEqual([]);
    expect(
      (
        await read(page, 'record.listDay', {
          ownerId: f.ownerId,
          workDate: f.workDate,
        })
      ).items,
    ).toContainEqual(
      expect.objectContaining({
        id: f.record.id,
        workItemId: null,
        version: 1,
      }),
    );
  },
);

testWithAdmin(
  'a successful link survives a reply conflict without offering the action again',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-04');
    await f.seed({
      suggestions: { link: f.suggestions.link, newTask: f.suggestions.newTask },
    });
    const row = await openRow(page, f);
    const { assist } = await read(page, 'recordAssist.get', {
      recordId: f.record.id,
    });
    await page.route(
      '**/recordAssist.respond',
      async (route) => {
        await write(page, 'recordAssist', 'respond', {
          id: assist.id,
          expectedVersion: assist.version,
          kind: 'newTask',
          response: 'dismissed',
        });
        await route.continue();
      },
      { times: 1 },
    );
    const button = accept(row, f.target.title);
    const conflict = page.waitForResponse(
      (response) =>
        response.url().endsWith('/recordAssist.respond') &&
        response.status() === 409,
    );
    await button.click();
    await conflict;
    await expect(row.getByRole('button', { name: '保存本行' })).toBeEnabled();
    await expect(row.getByLabel('关联我的任务')).toHaveValue(f.target.id);
    await expect(row.getByRole('alert')).toHaveCount(0);
    await expect(row.getByRole('list', { name: 'AI 提醒员建议' })).toHaveCount(
      0,
    );
  },
);

testWithAdmin(
  'accepting new task creates a child under the suggested parent owned by me, then links it',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-05');
    await f.seed({ suggestions: { newTask: f.suggestions.newTask } });
    const row = await openRow(page, f);
    const button = accept(row, f.suggestions.newTask.title);
    await button.click();
    await expect(row.getByLabel('关联我的任务')).not.toHaveValue('');
    const records = await read(page, 'record.listDay', {
      ownerId: f.ownerId,
      workDate: f.workDate,
    });
    const { workItemId } = records.items.find(
      ({ id }: { id: string }) => id === f.record.id,
    );
    const child = await read(page, 'workItem.get', { id: workItemId });
    expect(child).toMatchObject({
      title: f.suggestions.newTask.title,
      parentId: f.parent.id,
      ownerId: f.ownerId,
      type: 'task',
    });
    await expect(row.getByLabel('关联我的任务')).toHaveValue(workItemId);
  },
);

for (const linkFails of [false, true]) {
  testWithAdmin(
    `a reply conflict does not bring back the new-task suggestion after linking ${linkFails ? 'fails' : 'succeeds'}`,
    async ({ page, admin }) => {
      const f = await fixture(
        page,
        admin,
        linkFails ? '2026-10-07' : '2026-10-06',
      );
      await f.seed({ suggestions: f.suggestions });
      const row = await openRow(page, f);
      const title = f.suggestions.newTask.title;
      const other = await page.context().newPage();
      const otherRow = await openRow(other, f);
      await page.route(
        '**/workItem.create',
        async (route) => {
          await suggestion(otherRow, problemText)
            .getByRole('button', { name: '关闭', exact: true })
            .click();
          await expect(suggestion(otherRow, problemText)).toHaveCount(0);
          await route.continue();
        },
        { times: 1 },
      );
      if (linkFails) {
        await page.route(
          '**/record.update',
          async (route) => {
            await write(page, 'record', 'update', {
              id: f.record.id,
              expectedVersion: 1,
              hours: 2,
            });
            await route.continue();
          },
          { times: 1 },
        );
      }
      const responses: string[] = [];
      const replyVersions: number[] = [];
      page.on('response', (response) => {
        const path = new URL(response.url()).pathname.split('/').at(-1);
        if (path === 'recordAssist.respond')
          replyVersions.push(response.request().postDataJSON().expectedVersion);
        if (
          path === 'workItem.create' ||
          path === 'record.update' ||
          path === 'recordAssist.respond'
        )
          responses.push(`${path}:${response.status()}`);
      });
      await accept(row, title).click();
      const association = row.getByLabel('关联我的任务');
      if (linkFails) {
        const alert = row.getByRole('alert');
        await expect(alert).toContainText('内容已被其他人修改，请刷新后重试');
        await expect(alert).toContainText('子任务已建好，可手动关联');
        await expect(association).toHaveValue('');
      } else {
        await expect(association).not.toHaveValue('');
        await expect(row.getByRole('alert')).toHaveCount(0);
      }
      await expect(row.getByRole('button', { name: '保存本行' })).toBeEnabled();
      expect(
        await read(page, 'recordAssist.get', { recordId: f.record.id }),
      ).toMatchObject({
        assist: { newTaskStatus: 'accepted', blockerStatus: 'dismissed' },
      });
      expect(replyVersions).toEqual([1, 2]);
      expect(responses).toEqual([
        'workItem.create:200',
        'recordAssist.respond:409',
        'recordAssist.respond:200',
        `record.update:${linkFails ? 409 : 200}`,
      ]);
      await page.reload();
      await page.getByLabel('工作日期', { exact: true }).fill(f.workDate);
      await expect(accept(row, f.target.title)).toBeVisible();
      await expect(accept(row, title)).toHaveCount(0);
      const items: Outputs['scope']['items'] = await read(page, 'scope.items', {
        id: f.scope.id,
      });
      const children = items.filter(
        (item) => item.parentId === f.parent.id && item.title === title,
      );
      expect(children).toHaveLength(1);
      await expect(association).toHaveValue(
        linkFails ? '' : (children[0]?.id ?? ''),
      );
    },
  );
}

testWithAdmin(
  'another reply conflict stops after one retry and hides the new-task suggestion on this page',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-08');
    await f.seed({ suggestions: f.suggestions });
    const row = await openRow(page, f);
    const title = f.suggestions.newTask.title;
    const responses: number[] = [];
    page.on('response', (response) => {
      if (response.url().endsWith('/recordAssist.respond'))
        responses.push(response.status());
    });
    const kinds = ['blocker', 'link'] as const;
    let attempts = 0;
    await page.route(
      '**/recordAssist.respond',
      async (route) => {
        const kind = kinds[attempts++];
        if (!kind) throw new Error('采纳回应超出重试上限');
        const { assist } = await read(page, 'recordAssist.get', {
          recordId: f.record.id,
        });
        await write(page, 'recordAssist', 'respond', {
          id: assist.id,
          expectedVersion: assist.version,
          kind,
          response: 'dismissed',
        });
        await route.continue();
      },
      { times: 2 },
    );
    await accept(row, title).click();
    await expect(row.getByLabel('关联我的任务')).not.toHaveValue('');
    await expect(row.getByRole('button', { name: '保存本行' })).toBeEnabled();
    await expect(row.getByRole('alert')).toHaveText('子任务已建好');
    await expect(accept(row, title)).toHaveCount(0);
    expect(responses).toEqual([409, 409]);
  },
);

testWithAdmin(
  'a staged blocker dismissed before confirmation does not register an issue',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-09');
    const blocker = { problemText, reason: '虚构依据' };
    await f.seed({ suggestions: { link: f.suggestions.link, blocker } });
    const row = await openRow(page, f);
    const problem = row.getByLabel('问题', { exact: true });
    await accept(row, problemText).click();
    await expect(problem).toHaveValue(problemText);
    const { assist } = await read(page, 'recordAssist.get', {
      recordId: f.record.id,
    });
    await write(page, 'recordAssist', 'respond', {
      id: assist.id,
      expectedVersion: assist.version,
      kind: 'blocker',
      response: 'dismissed',
    });
    await row.getByRole('button', { name: '保存本行' }).click();
    await expect(problem).toHaveValue('');
    await expect(accept(row, f.target.title)).toBeEnabled();
    await expect(row.getByRole('alert')).toHaveCount(0);
    expect(
      (
        await read(page, 'record.listDay', {
          ownerId: f.ownerId,
          workDate: f.workDate,
        })
      ).items,
    ).toContainEqual(
      expect.objectContaining({
        id: f.record.id,
        riskItemId: null,
        version: 1,
      }),
    );
  },
);

testWithAdmin(
  'saving a blocker with edited record text registers the issue without a reply error',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-10');
    await f.seed({
      suggestions: { blocker: { problemText, reason: '虚构依据' } },
    });
    const row = await openRow(page, f);
    await accept(row, problemText).click();
    await expect(row.getByLabel('问题', { exact: true })).toBeFocused();
    const updated = `${f.doneText}，补写了联调进展`;
    await row.getByLabel('做了什么', { exact: true }).fill(updated);
    const conflict = page.waitForResponse(
      (response) =>
        response.url().endsWith('/recordAssist.respond') &&
        response.status() === 409,
    );
    await row.getByRole('button', { name: '保存本行' }).click();
    await conflict;
    await expect(row.getByRole('button', { name: '保存本行' })).toBeEnabled();
    await expect(row.getByRole('alert')).toHaveCount(0);
    expect(
      (
        await read(page, 'record.listDay', {
          ownerId: f.ownerId,
          workDate: f.workDate,
        })
      ).items,
    ).toContainEqual(
      expect.objectContaining({
        id: f.record.id,
        doneText: updated,
        problemText,
        riskItemId: expect.any(String),
      }),
    );
  },
);

testWithAdmin(
  'accepting blocker fills 遇到的问题 for me to confirm; after linking, the dependency suggestion appears and creates a dependency',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-11', true);
    const issueTitle = '虚构相关问题';
    await write(page, 'risk', 'create', {
      kind: 'issue',
      title: issueTitle,
      links: [{ scopeId: f.scope.id }],
      handlerId: f.ownerId,
    });
    await f.seed({
      suggestions: { link: f.suggestions.link, blocker: f.suggestions.blocker },
    });
    const row = await openRow(page, f);
    await expect(accept(row, /建立依赖/, '建立依赖')).toHaveCount(0);
    const saveRequests: unknown[] = [];
    page.on('request', (request) => {
      if (request.url().endsWith('/record.update'))
        saveRequests.push(request.postDataJSON());
    });
    await accept(row, problemText).click();
    const problem = row.getByLabel('问题', { exact: true });
    await expect(problem).toHaveValue(problemText);
    await page.getByText('补填工作记录', { exact: true }).click();
    expect(saveRequests).toEqual([]);
    await row.getByRole('link', { name: issueTitle, exact: true }).click();
    await expect(problem).toBeFocused();
    expect(saveRequests).toEqual([]);
    await row.getByRole('button', { name: '保存本行' }).click();
    await expect(suggestion(row, problemText)).toHaveCount(0);
    const records = await read(page, 'record.listDay', {
      ownerId: f.ownerId,
      workDate: f.workDate,
    });
    expect(
      records.items.find(({ id }: { id: string }) => id === f.record.id),
    ).toMatchObject({ problemText, riskItemId: expect.any(String) });
    await accept(row, f.target.title).click();
    await expect(row.getByLabel('关联我的任务')).toHaveValue(f.target.id);
    const dependency = accept(row, /建立依赖/, '建立依赖');
    await expect(suggestion(row, /建立依赖/)).toContainText(f.upstream.title);
    await dependency.click();
    await expect(dependency).toHaveCount(0);
    expect(
      await read(page, 'dependency.listFor', { workItemId: f.target.id }),
    ).toMatchObject({ upstreams: [{ item: { id: f.upstream.id } }] });
  },
);

testWithAdmin(
  'dismissing a different suggested link hides its dependency',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-12', true);
    await f.seed({
      suggestions: { link: f.suggestions.link, blocker: f.suggestions.blocker },
    });
    const row = await openRow(page, f);
    const current = row.getByLabel('关联我的任务');
    const original = await current.inputValue();
    expect(original).toBeTruthy();
    expect(original).not.toBe(f.target.id);
    const link = suggestion(row, f.target.title);
    await link.getByRole('button', { name: '关闭' }).click();
    await expect(accept(row, problemText)).toBeEnabled();
    await expect(link).toHaveCount(0);
    await expect(current).toHaveValue(original);
    await expect(suggestion(row, /建立依赖/)).toHaveCount(0);
  },
);

for (const [unavailable, linkStatus, date] of [
  ['cancelled', 'pending', '2026-10-29'],
  ['unreadable', 'dismissed', '2026-10-30'],
] as const) {
  testWithAdmin(
    `refresh keeps the original task and the blocker without a dependency when the ${linkStatus} link target becomes ${unavailable}`,
    async ({ page, admin }) => {
      const f = await fixture(page, admin, date, true);
      await f.seed({
        suggestions: {
          link: f.suggestions.link,
          blocker: f.suggestions.blocker,
        },
      });
      const row = await openRow(page, f);
      const current = row.getByLabel('关联我的任务');
      const original = await current.inputValue();
      expect(original).toBeTruthy();
      expect(original).not.toBe(f.target.id);
      const link = suggestion(row, f.target.title);
      const dependency = row.getByRole('button', {
        name: '建立依赖',
        exact: true,
      });
      await expect(accept(row, f.target.title)).toBeEnabled();
      if (linkStatus === 'dismissed')
        await link.getByRole('button', { name: '关闭', exact: true }).click();
      await expect(accept(row, problemText)).toBeEnabled();
      await expect(dependency).toHaveCount(0);

      if (unavailable === 'cancelled') {
        await write(page, 'workItem', 'cancel', {
          id: f.target.id,
          expectedVersion: f.target.version,
          reason: '虚构改挂任务已取消',
        });
      } else {
        const me = await session(admin, recordSessions.admin);
        if (!me) throw new Error('缺少虚构管理员');
        const hidden = await write(admin, 'scope', 'create', {
          kind: 'project',
          name: `虚构不可见项目-${randomUUID()}`,
          rootOwnerId: me.id,
        });
        const reassigned = await write(admin, 'workItem', 'update', {
          id: f.target.id,
          expectedVersion: f.target.version,
          ownerId: me.id,
        });
        await write(admin, 'workItem', 'move', {
          id: f.target.id,
          expectedVersion: reassigned.version,
          scopeId: hidden.id,
          parentId: null,
        });
        const target = await page.request.get('/api/trpc/workItem.get', {
          params: { input: JSON.stringify({ id: f.target.id }) },
        });
        expect(target.status()).toBe(403);
      }

      await page.reload();
      await page.getByLabel('工作日期', { exact: true }).fill(f.workDate);
      await expect(current).toHaveValue(original);
      await expect(accept(row, problemText)).toBeEnabled();
      await expect(link).toHaveCount(0);
      await expect(dependency).toHaveCount(0);
    },
  );
}

testWithAdmin(
  'a failing accept shows the Chinese error and does not retry',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-13');
    const me = await session(admin, recordSessions.admin);
    if (!me) throw new Error('缺少虚构管理员');
    await write(admin, 'scope', 'addMember', {
      scopeId: f.scope.id,
      userId: f.ownerId,
    });
    await f.seed({ suggestions: { newTask: f.suggestions.newTask } });
    const row = await openRow(page, f);
    const button = accept(row, f.suggestions.newTask.title);
    await expect(button).toBeEnabled();
    await write(admin, 'scope', 'changeRootOwner', {
      id: f.scope.id,
      expectedVersion: f.scope.version,
      newOwnerId: me.id,
      reason: '虚构权限调整',
    });
    await write(admin, 'workItem', 'update', {
      id: f.parent.id,
      expectedVersion: f.parent.version,
      ownerId: me.id,
    });
    const attempts: string[] = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname.split('/').at(-1);
      if (
        path &&
        ['workItem.create', 'record.update', 'recordAssist.respond'].includes(
          path,
        )
      )
        attempts.push(path);
    });
    await button.click();
    await expect(row.getByRole('alert')).toHaveText('无权访问或内容不存在');
    await expect(button).toBeEnabled();
    await page.clock.install();
    await page.clock.runFor(6_000);
    expect(attempts).toEqual(['workItem.create']);
    await expect(row.getByLabel('关联我的任务')).toHaveValue('');
  },
);

for (const { scenario, message, command, date } of [
  {
    scenario: 'a newer record version',
    date: '2026-10-14',
    message: '内容已被其他人修改，请刷新后重试',
    command: 'record.update',
  },
  {
    scenario: 'a new dependency cycle',
    date: '2026-10-15',
    message: '依赖关系不能成环',
    command: 'dependency.create',
  },
  {
    scenario: 'a work item is cancelled during acceptance',
    date: '2026-10-16',
    message: '工作项已取消，请刷新后重试',
    command: null,
  },
] as const) {
  testWithAdmin(
    `accepting after ${scenario} leaves the suggestion pending`,
    async ({ page, admin }) => {
      const f = await fixture(page, admin, date);
      const dependency = command === 'dependency.create';
      if (dependency) {
        await write(page, 'record', 'update', {
          id: f.record.id,
          expectedVersion: 1,
          workItemId: f.target.id,
        });
      }
      await f.seed({
        recordVersion: dependency ? 2 : 1,
        suggestions: dependency
          ? { blocker: f.suggestions.blocker }
          : { link: f.suggestions.link },
      });
      const row = await openRow(page, f);
      const button = dependency
        ? accept(row, /建立依赖/, '建立依赖')
        : accept(row, f.target.title);
      await expect(button).toBeEnabled();
      if (dependency) {
        await write(page, 'dependency', 'create', {
          upstreamId: f.target.id,
          downstreamId: f.upstream.id,
        });
      } else if (command) {
        await write(page, 'record', 'update', {
          id: f.record.id,
          expectedVersion: 1,
          hours: 2,
        });
      } else {
        await page.route(
          '**/workItem.get?*',
          async (route) => {
            await write(page, 'workItem', 'cancel', {
              id: f.target.id,
              expectedVersion: f.target.version,
              reason: '虚构联调任务取消',
            });
            await route.continue();
          },
          { times: 1 },
        );
      }
      const attempts: string[] = [];
      page.on('request', (request) => {
        const path = new URL(request.url()).pathname.split('/').at(-1);
        if (
          path &&
          [
            'record.update',
            'dependency.create',
            'recordAssist.respond',
          ].includes(path)
        )
          attempts.push(path);
      });
      await button.click();
      await expect(row.getByRole('alert')).toHaveText(message);
      await expect(button).toBeEnabled();
      expect(attempts).toEqual(command ? [command] : []);
      expect(
        await read(page, 'recordAssist.get', { recordId: f.record.id }),
      ).toMatchObject({
        assist: dependency
          ? { dependencyStatus: 'pending' }
          : command
            ? { linkStatus: 'pending' }
            : null,
      });
    },
  );
}

testWithAdmin(
  'unlinking the row in another tab prevents accepting its dependency',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-17');
    await write(page, 'record', 'update', {
      id: f.record.id,
      expectedVersion: 1,
      workItemId: f.target.id,
    });
    await f.seed({
      recordVersion: 2,
      suggestions: { blocker: f.suggestions.blocker },
    });
    const row = await openRow(page, f);
    const button = accept(row, /建立依赖/, '建立依赖');
    await expect(button).toBeEnabled();
    await write(page, 'record', 'update', {
      id: f.record.id,
      expectedVersion: 2,
      workItemId: null,
    });
    await button.click();
    await expect(row.getByRole('alert')).toHaveText(
      '内容已被其他人修改，请刷新后重试',
    );
    expect(
      await read(page, 'dependency.listFor', { workItemId: f.target.id }),
    ).toMatchObject({ upstreams: [] });
    expect(
      await read(page, 'recordAssist.get', { recordId: f.record.id }),
    ).toMatchObject({ assist: { dependencyStatus: 'pending' } });
  },
);

testWithAiOn(
  'dismissed suggestions do not come back; nothing shows after 60 seconds without a result',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-18');
    await f.seed({
      suggestions: { link: f.suggestions.link, newTask: f.suggestions.newTask },
    });
    const row = await openRow(page, f);
    const link = suggestion(row, f.target.title);
    await link.getByRole('button', { name: '不关联', exact: true }).click();
    await expect(link).toHaveCount(0);
    await page.reload();
    await page.getByLabel('工作日期', { exact: true }).fill(f.workDate);
    await expect(row.getByLabel('做了什么', { exact: true })).toHaveValue(
      f.doneText,
    );
    await expect(accept(row, f.suggestions.newTask.title)).toBeVisible();
    await expect(link).toHaveCount(0);
    expect(
      await read(page, 'recordAssist.get', { recordId: f.record.id }),
    ).toMatchObject({
      assist: { linkStatus: 'dismissed', newTaskStatus: 'pending' },
    });
    await f.seed({ status: 'running', recordVersion: 2 });
    await page.clock.install();
    // 将保存和渲染的真实耗时排除在 3 秒轮询、60 秒超时的断言之外。
    await page.clock.pauseAt(new Date(Date.now() + 1000));
    await row
      .getByLabel('做了什么', { exact: true })
      .fill(`${f.doneText}，仍在等待`);
    await row.getByRole('button', { name: '保存本行' }).click();
    const checking = row.getByText(checkingText, { exact: true });
    // 暂停后仍需推进 Query 的零延时通知，等待保存完成并启动轮询。
    await expect
      .poll(async () => {
        await page.clock.runFor(5);
        return checking.isVisible();
      })
      .toBe(true);
    let polls = 0;
    page.on('request', (request) => {
      if (
        request.url().endsWith('/recordAssist.get') &&
        request.postDataJSON()?.recordId === f.record.id
      )
        polls++;
    });
    await page.clock.runFor(2_000);
    expect(polls).toBe(0);
    await page.clock.runFor(2_000);
    await expect.poll(() => polls).toBe(1);
    await page.clock.runFor(55_000);
    await expect(checking).toBeVisible();
    await page.clock.runFor(2_000);
    await page.clock.resume();
    await expect(checking).toHaveCount(0);
    const stopped = polls;
    await f.seed({
      status: 'done',
      recordVersion: 2,
      suggestions: f.suggestions,
    });
    await page.clock.runFor(9_000);
    expect(polls).toBe(stopped);
    await expect(row.getByRole('list', { name: 'AI 提醒员建议' })).toHaveCount(
      0,
    );
    await page.getByRole('button', { name: '刷新记录' }).click();
    await expect(accept(row, f.target.title, '现在关联')).toBeVisible();
    await f.seed({ status: 'queued', recordVersion: 3 });
    await row
      .getByLabel('做了什么', { exact: true })
      .fill(`${f.doneText}，第三版`);
    await row.getByRole('button', { name: '保存本行' }).click();
    await expect(checking).toBeVisible();
    await f.seed({ status: 'failed', recordVersion: 3 });
    await page.clock.runFor(3_000);
    await expect(checking).toHaveCount(0);
    await expect(row.getByRole('list', { name: 'AI 提醒员建议' })).toHaveCount(
      0,
    );
    await expect(row.getByRole('alert')).toHaveCount(0);
    await expect(row.getByText('AI 已暂停')).toHaveCount(0);
  },
);

testWithAiOn(
  'reloading an expired row shows the late suggestion for the same version',
  async ({ page, admin }) => {
    const f = await fixture(page, admin, '2026-10-19');
    await f.seed({ status: 'running' });
    await page.clock.install();
    const row = await openRow(page, f);
    const checking = row.getByText(checkingText, { exact: true });
    await expect(checking).toBeVisible();
    await page.clock.fastForward(61_000);
    await expect(checking).toHaveCount(0);
    await f.seed({ status: 'done', suggestions: { link: f.suggestions.link } });
    await row.getByRole('button', { name: '重载本行' }).click();
    await expect(accept(row, f.target.title, '现在关联')).toBeVisible();
  },
);

testWithAdmin(
  'admin AI settings shows the record_assist switch and team-wide totals only',
  async ({ page, admin }) => {
    const before = await read(admin, 'recordAssist.totals');
    const f = await fixture(page, admin, '2026-10-20');
    await f.seed({
      suggestions: { link: f.suggestions.link, newTask: f.suggestions.newTask },
    });
    const result = await read(page, 'recordAssist.get', {
      recordId: f.record.id,
    });
    const view = result.assist;
    expect(view).not.toBeNull();
    await write(page, 'recordAssist', 'respond', {
      id: view.id,
      expectedVersion: view.version,
      kind: 'link',
      response: 'accepted',
    });
    await write(page, 'recordAssist', 'respond', {
      id: view.id,
      expectedVersion: view.version + 1,
      kind: 'newTask',
      response: 'dismissed',
    });
    await admin.goto('/#/admin/ai');
    const toggle = admin.getByRole('checkbox', { name: 'AI 提醒员' });
    await expect(toggle).toBeChecked();
    const totals = admin.getByRole('region', { name: 'AI 提醒员全团队统计' });
    await expect(totals.locator('dt')).toHaveText(['采纳', '关闭', '默认绑定']);
    await expect(totals.locator('dd')).toHaveText([
      String(before.accepted + 1),
      String(before.dismissed + 1),
      String(before.autoLinked),
    ]);
    expect(await read(admin, 'recordAssist.totals')).toEqual({
      accepted: before.accepted + 1,
      dismissed: before.dismissed + 1,
      autoLinked: before.autoLinked,
    });
    await toggle.click();
    try {
      await expect(toggle).not.toBeChecked();
      const row = await openRow(page, f);
      await row
        .getByLabel('做了什么', { exact: true })
        .fill(`${f.doneText}，开关关闭`);
      await row.getByRole('button', { name: '保存本行' }).click();
      await expect(row.getByRole('status')).toHaveText('已保存');
      await expect(row.getByText(checkingText)).toHaveCount(0);
      expect((await f.seed({})).jobs).toEqual([]);
    } finally {
      if (!(await toggle.isChecked())) {
        await toggle.click();
        await expect(toggle).toBeChecked();
      }
    }
  },
);
