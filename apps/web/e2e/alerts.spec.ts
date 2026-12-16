import { randomUUID } from 'node:crypto';
import {
  type APIRequestContext,
  test as base,
  expect,
  type Page,
} from '@playwright/test';
import type { AlertsFixture, AlertsFixtureMode } from './alerts-fixture.js';
import { recordSessions } from './seed.js';

async function seedAlerts(
  request: APIRequestContext,
  mode?: AlertsFixtureMode,
): Promise<AlertsFixture> {
  const response = await request.post('/api/__e2e/alerts', {
    headers: {
      Cookie: `teamhub_session=${recordSessions.admin}`,
      'x-teamhub-csrf': '1',
    },
    data: { mode },
  });
  await expect(response).toBeOK();
  return response.json();
}

const test = base.extend<{ fixture: AlertsFixture }>({
  fixture: async ({ request }, use) => {
    await use(await seedAlerts(request));
  },
});

async function signIn(page: Page, token: string) {
  await page
    .context()
    .addCookies([
      { name: 'teamhub_session', value: token, url: 'http://127.0.0.1:5174' },
    ]);
}

async function openAlert(
  page: Page,
  fixture: AlertsFixture,
  reader: keyof AlertsFixture['tokens'] = 'root',
) {
  await signIn(page, fixture.tokens[reader]);
  await page.goto(`/#/alerts/${fixture.alertId}`);
  await expect(
    page.getByRole('heading', { name: '告警', exact: true }),
  ).toBeVisible();
  return page.getByRole('article');
}

async function handOverScope(
  request: APIRequestContext,
  fixture: AlertsFixture,
) {
  const response = await request.post('/api/trpc/scope.changeRootOwner', {
    headers: {
      Cookie: `teamhub_session=${fixture.tokens.admin}`,
      'x-teamhub-csrf': '1',
      'idempotency-key': randomUUID(),
    },
    data: {
      id: fixture.scopeId,
      expectedVersion: 1,
      newOwnerId: fixture.recipientId,
      reason: '虚构项目交接',
    },
  });
  await expect(response).toBeOK();
}

async function refocus(page: Page) {
  await page.evaluate(() => {
    for (const value of ['hidden', 'visible']) {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value,
      });
      window.dispatchEvent(new Event('visibilitychange'));
    }
  });
}

for (const view of ['list', 'get'] as const) {
  test(`${view} waits for current permissions on adjacent mounts sharing the same query`, async ({
    page,
    request,
    fixture,
  }) => {
    const routeUrl = `**/api/trpc/alert.${view}?*`;
    await signIn(page, fixture.tokens.root);
    await page.goto(
      view === 'list'
        ? `/#/alerts?tab=scopes&scopeId=${fixture.scopeId}`
        : `/#/alerts/${fixture.alertId}`,
    );
    const card = page.getByRole('article');
    const aiFact = page.getByText('虚构接口尚未复核。', { exact: false });
    const register = page.getByRole('button', {
      name: '登记为事项',
      exact: true,
    });
    const falseAlarm = page.getByRole('button', {
      name: '判定误报',
      exact: true,
    });
    await expect(card).toContainText('虚构接口尚未复核。');
    if (view === 'list') {
      const loaded = page.waitForResponse(routeUrl);
      await page
        .getByLabel('范围', { exact: true })
        .selectOption({ label: '全部项目与版本' });
      expect((await loaded).ok()).toBe(true);
      await expect(
        page.getByRole('button', { name: '刷新告警' }),
      ).toBeEnabled();
    }
    await expect(aiFact).toBeVisible();
    await expect(register).toBeVisible();
    await expect(falseAlarm).toBeVisible();

    // 作者解除日报关联，根负责人仍能看告警，但失去这条 AI 依据的读权。
    const update = await request.post('/api/trpc/record.update', {
      headers: {
        Cookie: `teamhub_session=${fixture.tokens.restricted}`,
        'x-teamhub-csrf': '1',
        'idempotency-key': randomUUID(),
      },
      data: { id: fixture.recordId, expectedVersion: 1, workItemId: null },
    });
    await expect(update).toBeOK();
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(
      routeUrl,
      async (route) => {
        await held;
        await route.continue();
      },
      { times: 1 },
    );
    const revalidation = page.waitForRequest(routeUrl);
    try {
      if (view === 'list')
        await page
          .getByRole('link', { name: '我负责的范围', exact: true })
          .click();
      else await page.goto(`/#/alerts/${fixture.alertId.toUpperCase()}`);
      await revalidation;
      await expect(aiFact).toHaveCount(0);
      await expect(register).toHaveCount(0);
      await expect(falseAlarm).toHaveCount(0);
      await expect(card).toHaveCount(0);
      await expect(
        page.getByText('正在读取告警', { exact: true }),
      ).toBeVisible();
    } finally {
      release();
    }
    await expect(card).toContainText(
      'AI 解释只对能看到全部依据的人显示（通常是根负责人）',
    );
    await expect(aiFact).toHaveCount(0);
    await expect(register).toBeVisible();
  });

  for (const result of ['success', 'failure'] as const) {
    test(`${view} hides the previous permission projection during reentry and on ${result}`, async ({
      page,
      request,
      fixture,
    }) => {
      const path =
        view === 'list' ? '/#/alerts' : `/#/alerts/${fixture.alertId}`;
      const card = page.getByRole('article');
      const register = page.getByRole('button', {
        name: '登记为事项',
        exact: true,
      });
      await signIn(page, fixture.tokens.root);
      await page.goto(path);
      await expect(card).toContainText('虚构接口尚未复核。');
      await expect(register).toBeVisible();
      await page.goto('/#/notifications');
      await expect(
        page.getByRole('heading', { name: '通知中心' }),
      ).toBeVisible();
      await handOverScope(request, fixture);

      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const routeUrl = `**/api/trpc/alert.${view}?*`;
      await page.route(
        routeUrl,
        async (route) => {
          await held;
          if (result === 'failure') await route.abort();
          else await route.continue();
        },
        { times: 1 },
      );
      const revalidation = page.waitForRequest(routeUrl);
      try {
        await page.goto(path);
        await revalidation;
        await expect(card).toHaveCount(0);
        await expect(register).toHaveCount(0);
        await expect(
          page.getByText('正在读取告警', { exact: true }),
        ).toBeVisible();
      } finally {
        release();
      }
      if (result === 'failure') {
        await expect(page.getByRole('alert')).toBeVisible();
        await expect(card).toHaveCount(0);
        await expect(register).toHaveCount(0);
      } else {
        await expect(card).toContainText(
          'AI 解释只对能看到全部依据的人显示（通常是根负责人）',
        );
        await expect(card).not.toContainText('虚构接口尚未复核。');
        await expect(register).toBeVisible();
      }
    });
  }

  test(`${view} preserves edited dialog fields while and after rechecking the same alert`, async ({
    page,
    fixture,
  }) => {
    await signIn(page, fixture.tokens.root);
    await page.goto(
      view === 'list' ? '/#/alerts' : `/#/alerts/${fixture.alertId}`,
    );
    const card = page.getByRole('article');
    const refresh = page.getByRole('button', { name: '刷新告警', exact: true });
    const routeUrl = `**/api/trpc/alert.${view}?*`;

    for (const [name, label, value] of [
      ['登记为事项', '标题', '虚构手填登记标题'],
      ['判定误报', '原因', '虚构手填误报原因'],
    ] as const) {
      await card.getByRole('button', { name, exact: true }).click();
      const dialog = page.getByRole('dialog', { name });
      const field = dialog.getByRole('textbox', { name: label, exact: true });
      await field.fill(value);
      let release!: () => void;
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      await page.route(
        routeUrl,
        async (route) => {
          await held;
          await route.continue();
        },
        { times: 1 },
      );
      const revalidation = page.waitForRequest(routeUrl);
      try {
        await refocus(page);
        await revalidation;
        await expect(refresh).toBeDisabled();
        await expect(dialog).toBeVisible();
        await expect(field).toHaveValue(value);
      } finally {
        release();
      }
      await expect(refresh).toBeEnabled();
      await expect(dialog).toBeVisible();
      await expect(field).toHaveValue(value);
      await field.fill(`${value}，复核后继续编辑`);
      await expect(field).toHaveValue(`${value}，复核后继续编辑`);
      await dialog.getByRole('button', { name: '取消', exact: true }).click();
    }

    await page.route(routeUrl, (route) => route.abort(), { times: 1 });
    await refocus(page);
    await expect(page.getByRole('alert')).toBeVisible();
    await expect(card).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: '登记为事项', exact: true }),
    ).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: '判定误报', exact: true }),
    ).toHaveCount(0);
  });
}

test('the registration dialog discards its AI draft after the reader loses access to the evidence', async ({
  page,
  request,
  fixture,
}) => {
  const card = await openAlert(page, fixture);
  const register = card.getByRole('button', {
    name: '登记为事项',
    exact: true,
  });
  const draft = page.getByRole('dialog', { name: '登记为事项' });
  await register.click();
  await expect(draft.getByLabel('标题')).toHaveValue('虚构联调可能延后');
  await draft.getByLabel('标题').fill('引用虚构 AI 依据的旧草稿');
  await handOverScope(request, fixture);
  await refocus(page);
  await expect(card).toContainText(
    'AI 解释只对能看到全部依据的人显示（通常是根负责人）',
  );
  await expect(draft).toHaveCount(0);
  await register.click();
  await expect(draft.getByLabel('标题')).toHaveValue(
    '虚构告警联调里程碑 关键节点已逾期',
  );
  await expect(draft.getByLabel('影响描述')).toHaveValue(
    '关键节点已逾期 1 个工作日。',
  );
  await expect(draft.getByLabel('应对措施')).toHaveValue('');
});

for (const [name, label] of [
  ['登记为事项', '标题'],
  ['判定误报', '原因'],
] as const) {
  test(`the ${name} dialog closes when the action becomes unavailable`, async ({
    page,
    request,
    fixture,
  }) => {
    const card = await openAlert(page, fixture);
    const action = card.getByRole('button', { name, exact: true });
    await action.click();
    const draft = page.getByRole('dialog', { name });
    await draft.getByLabel(label, { exact: true }).fill('虚构尚未提交的内容');
    const response = await request.post('/api/trpc/alert.markFalseAlarm', {
      headers: {
        Cookie: `teamhub_session=${fixture.tokens.recipient}`,
        'x-teamhub-csrf': '1',
        'idempotency-key': randomUUID(),
      },
      data: {
        id: fixture.alertId,
        expectedVersion: 1,
        reason: '虚构复查已完成',
      },
    });
    await expect(response).toBeOK();
    await refocus(page);
    await expect(card).toContainText('虚构告警收件人 判定误报：虚构复查已完成');
    await expect(draft).toHaveCount(0);
    await expect(action).toHaveCount(0);
  });
}

test('filtering for L3 finds a match beyond the first unfiltered page', async ({
  page,
  request,
}) => {
  const fixture = await seedAlerts(request, 'level-pagination');
  await signIn(page, fixture.tokens.root);
  await page.goto(`/#/alerts?tab=scopes&scopeId=${fixture.scopeId}`);
  const cards = page.getByRole('article');
  await expect(cards).toHaveCount(20);
  await expect(
    page.getByText('虚构告警联调里程碑', { exact: true }),
  ).toHaveCount(0);
  await page
    .getByRole('combobox', { name: '等级', exact: true })
    .selectOption('L3');
  await expect(cards).toHaveCount(1);
  await expect(
    cards.getByText('虚构告警联调里程碑', { exact: true }),
  ).toBeVisible();
  await expect(page.getByRole('button', { name: '查看更多告警' })).toHaveCount(
    0,
  );
});

test('a recipient opens an alert from the notification and sees the rule facts with the AI layer hidden', async ({
  page,
  fixture,
}) => {
  await signIn(page, fixture.tokens.recipient);
  await page.goto('/#/notifications');
  await expect(
    page.getByRole('link', {
      name: '今天的告警通知已达上限，其余的请到告警页查看',
    }),
  ).toHaveAttribute('href', '#/alerts');
  await page
    .getByRole('link', { name: '告警 L2：虚构告警联调里程碑 关键节点已逾期' })
    .click();
  await expect(page).toHaveURL(new RegExp(`#/alerts/${fixture.alertId}$`));
  await expect(
    page.getByRole('heading', { name: '告警', exact: true }),
  ).toBeVisible();
  const card = page.getByRole('article');
  await expect(card).toContainText('必要验收条件 2 项未满足');
  await expect(card).toContainText(
    'AI 解释只对能看到全部依据的人显示（通常是根负责人）',
  );
  await expect(card).not.toContainText('虚构接口尚未复核。');
  await card.getByRole('button', { name: '登记为事项' }).click();
  const draft = page.getByRole('dialog', { name: '登记为事项' });
  await expect(draft.getByLabel('标题')).toHaveValue(
    '虚构告警联调里程碑 关键节点已逾期',
  );
  await expect(draft.getByLabel('影响描述')).toHaveValue(
    '关键节点已逾期 1 个工作日。',
  );
  await expect(draft.getByLabel('应对措施')).toHaveValue('');
});

test('the root owner sees the AI explanation, the trial wouldNotify line and the escalation mark', async ({
  page,
  fixture,
}) => {
  const card = await openAlert(page, fixture);
  await expect(
    card.getByRole('heading', { name: 'AI 解释', exact: true }),
  ).toBeVisible();
  await expect(card).toContainText('虚构接口尚未复核。');
  await expect(card).toContainText('复核虚构联调安排（需根负责人确认）');
  await expect(card).toContainText('试运行：正式运行时会通知 虚构告警收件人');
  await expect(card).toContainText('已升级（12-2，扩大到根负责人）');
});

test('a model alert explains why the root owner was not notified', async ({
  page,
  request,
}) => {
  const fixture = await seedAlerts(request, 'model');
  const card = await openAlert(page, fixture, 'admin');
  await expect(
    card.getByText('AI 发现 · 未经确认', { exact: true }),
  ).toBeVisible();
  await expect(
    card.getByText('根负责人读不到全部依据，未通知', { exact: true }),
  ).toBeVisible();
});

test('a model alert awaiting dispatch shows no permission warning to its root', async ({
  page,
  request,
}) => {
  const fixture = await seedAlerts(request, 'model-pending');
  const card = await openAlert(page, fixture);
  await expect(card).toContainText('AI 发现 · 未经确认');
  await expect(card).not.toContainText('根负责人读不到全部依据，未通知');
});

test('acknowledging updates the card and the nav count', async ({
  page,
  fixture,
}) => {
  const card = await openAlert(page, fixture, 'recipient');
  const nav = page.locator('.bell');
  await nav.getByRole('button').click();
  await expect(
    nav.getByRole('link', { name: /告警\s*未确认 1/ }),
  ).toBeVisible();
  await expect(
    nav
      .getByRole('region', { name: '待确认告警' })
      .getByRole('button', { name: '已收到' }),
  ).toBeVisible();
  await card.getByRole('button', { name: '已收到', exact: true }).click();
  await expect(
    card.getByRole('button', { name: '已收到', exact: true }),
  ).toHaveCount(0);
  await expect(card).toContainText(/虚构告警收件人 \d+-\d+ 已收到/);
  await nav.getByRole('button').click();
  await expect(
    nav.getByRole('link', { name: '告警', exact: true }),
  ).toBeVisible();
});

test('marking a false alarm asks for a reason; the root owner can revoke it', async ({
  page,
  fixture,
}) => {
  const card = await openAlert(page, fixture, 'recipient');
  await card.getByRole('button', { name: '判定误报', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '判定误报' });
  await expect(dialog.getByText('判定误报要写明原因')).toBeVisible();
  await dialog.getByLabel('原因').fill('   ');
  await expect(
    dialog.getByRole('button', { name: '判定误报', exact: true }),
  ).toBeDisabled();
  await dialog.getByLabel('原因').fill('虚构复查已满足验收条件');
  await dialog.getByRole('button', { name: '判定误报', exact: true }).click();
  await expect(card).toContainText(
    '虚构告警收件人 判定误报：虚构复查已满足验收条件',
  );
  await expect(card.getByRole('button', { name: '撤销误报' })).toHaveCount(0);
  await signIn(page, fixture.tokens.root);
  await page.reload();
  await card.getByRole('button', { name: '撤销误报' }).click();
  await expect(card.getByText('进行中', { exact: true })).toBeVisible();
  await expect(card).not.toContainText('虚构复查已满足验收条件');
});

test('registering from the draft creates the risk and the risk page says it came from the AI alert', async ({
  page,
  request,
}) => {
  const fixture = await seedAlerts(request, 'source-link');
  const card = await openAlert(page, fixture);
  await card.getByRole('button', { name: '登记为事项' }).click();
  const dialog = page.getByRole('dialog', { name: '登记为事项' });
  await expect(dialog.getByLabel('标题')).toHaveValue('虚构联调可能延后');
  await expect(dialog.getByLabel('影响描述')).toHaveValue(
    '虚构整机联调可能延后。\n虚构备用接口尚未核实。',
  );
  await expect(dialog.getByLabel('等级')).toHaveValue('L2');
  await expect(
    dialog.getByText('虚构告警联调里程碑', { exact: true }),
  ).toBeVisible();
  await dialog.getByLabel('标题').fill('虚构复核联调事项');
  await dialog
    .getByRole('searchbox', { name: '搜索处理人' })
    .fill('虚构下游负责人');
  await dialog
    .getByRole('combobox', { name: '处理人', exact: true })
    .selectOption(fixture.restrictedId);
  await dialog.getByRole('button', { name: '登记为事项', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: '虚构复核联调事项' }),
  ).toBeVisible();
  await expect(
    page.getByRole('link', {
      name: '由 AI 告警登记，经 虚构告警根负责人 确认',
    }),
  ).toHaveAttribute('href', `#/alerts/${fixture.alertId}`);
  const riskUrl = page.url();
  await page.goto(`/#/alerts/${fixture.alertId}`);
  await expect(card.getByText('已登记', { exact: true })).toBeVisible();
  await expect(
    card.getByRole('link', { name: '查看事项（待处理）' }),
  ).toBeVisible();
  await signIn(page, fixture.tokens.restricted);
  await page.goto(riskUrl);
  await page.reload();
  await expect(
    page.getByRole('heading', { name: '虚构复核联调事项' }),
  ).toBeVisible();
  const source = '由 AI 告警登记，经 虚构告警根负责人 确认';
  await expect(page.getByText(source, { exact: true })).toBeVisible();
  await expect(
    page.getByRole('link', { name: source, exact: true }),
  ).toHaveCount(0);
});

test('risk escalation history describes the waiting threshold and impact without inventing a day count', async ({
  page,
  request,
}) => {
  const fixture = await seedAlerts(request, 'risk-escalations');
  if (!('riskItemId' in fixture)) throw new Error('缺少虚构已升级事项');
  await signIn(page, fixture.tokens.root);
  await page.goto(`/#/risks/${fixture.riskItemId}`);
  await expect(
    page.getByRole('list', { name: '升级历史' }).getByRole('listitem'),
  ).toHaveText([
    '已升级：L1 事项未处理超过等待时间（12-1）',
    '已升级：影响扩大（12-2）',
  ]);
});

test('the scope page shows 进行中的告警（N） to the root owner and opens the filtered list', async ({
  page,
  fixture,
}) => {
  await signIn(page, fixture.tokens.root);
  await page.goto(`/#/scopes/${fixture.scopeId}`);
  await page.getByRole('link', { name: '进行中的告警（1）' }).click();
  await expect(page).toHaveURL(
    new RegExp(`#/alerts\\?tab=scopes&scopeId=${fixture.scopeId}$`),
  );
  await expect(page.getByLabel('范围', { exact: true })).toHaveValue(
    fixture.scopeId,
  );
  await expect(page.getByRole('article')).toHaveCount(1);
  await expect(page.getByRole('article')).toContainText('虚构告警联调里程碑');
});

test('the AI settings page saves the alert switch, delivery mode and numbers', async ({
  page,
  fixture,
}) => {
  await signIn(page, fixture.tokens.admin);
  await page.goto('/#/admin/ai');
  const alertToggle = page.getByRole('checkbox', {
    name: 'AI 告警',
    exact: true,
  });
  const delivery = page.getByLabel('告警发送方式', { exact: true });
  const fields = [
    ['alert_due_workdays', '关键节点临近截止窗口（工作日）', '4'],
    ['alert_dependency_workdays', '依赖逾期告警门槛（工作日）', '4'],
    ['alert_escalation_l1_workdays', 'L1 升级等待（工作日）', '4'],
    ['alert_escalation_l2_workdays', 'L2 升级等待（工作日）', '3'],
    ['alert_daily_limit_per_user', '每人每天告警通知上限', '6'],
  ] as const;
  async function settings() {
    const response = await page.request.get('/api/trpc/admin.aiSettings.get');
    await expect(response).toBeOK();
    return (await response.json()).result.data as {
      key: string;
      value: string;
      version: number;
    }[];
  }
  const before = await settings();
  const keys: string[] = [
    'ai_feature_alerts',
    'alert_delivery',
    ...fields.map(([key]) => key),
  ];
  try {
    await expect(alertToggle).toBeEnabled();
    await alertToggle.click();
    await expect(alertToggle).toBeChecked();
    await delivery.selectOption({ label: '正式（按等级通知）' });
    await expect(delivery).toHaveValue('normal');
    for (const [key, label, value] of fields) {
      const input = page.getByLabel(label, { exact: true });
      await expect(input).toBeEnabled();
      await input.fill(value);
      await page
        .getByRole('button', { name: `保存${label}`, exact: true })
        .click();
      await expect
        .poll(
          async () => (await settings()).find((row) => row.key === key)?.value,
        )
        .toBe(value);
    }
    await page.reload();
    await expect(alertToggle).toBeChecked();
    await expect(delivery).toHaveValue('normal');
    for (const [, label, value] of fields)
      await expect(page.getByLabel(label, { exact: true })).toHaveValue(value);
  } finally {
    for (const row of await settings()) {
      const value = before.find(({ key }) => key === row.key)?.value;
      if (!keys.includes(row.key) || value === undefined || value === row.value)
        continue;
      const response = await page.request.post(
        '/api/trpc/admin.aiSettings.set',
        {
          headers: { 'x-teamhub-csrf': '1', 'idempotency-key': randomUUID() },
          data: { key: row.key, value, version: row.version },
        },
      );
      await expect(response).toBeOK();
    }
  }
});

test('a restricted recipient sees their affected work without the alert scope or scenario', async ({
  page,
  fixture,
}) => {
  await signIn(page, fixture.tokens.restricted);
  await page.goto('/#/alerts');
  const card = page.getByRole('article');
  const detail = card.getByRole('link', {
    name: '你负责的工作受一项 L2 告警影响',
  });
  await expect(detail).toBeVisible();
  await expect(
    card.getByRole('link', { name: '虚构告警下游测试' }),
  ).toBeVisible();
  await expect(card).not.toContainText(
    /虚构告警来源项目|关键节点已逾期|虚构告警联调里程碑|虚构接口尚未复核/,
  );
  await detail.click();
  await expect(
    page.getByRole('heading', { name: '你负责的工作受一项 L2 告警影响' }),
  ).toBeVisible();
  await expect(card).not.toContainText(
    /虚构告警来源项目|关键节点已逾期|虚构告警联调里程碑|虚构接口尚未复核/,
  );
});

test('手机铃铛展示授权告警，手动确认后同步详情和未确认数', async ({
  page,
  fixture,
}) => {
  await page.setViewportSize({ width: 390, height: 884 });
  const card = await openAlert(page, fixture, 'recipient');
  const bell = page.getByRole('button', { name: /告警，未确认 1 条/ });
  await bell.click();
  const pending = page.getByRole('region', { name: '待确认告警' });
  await expect(pending.getByRole('link')).toHaveAttribute(
    'href',
    `#/alerts/${fixture.alertId}`,
  );
  const confirm = pending.getByRole('button', { name: '已收到' });
  await expect(confirm).toBeInViewport();
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(390);
  if (process.env.TEAMHUB_STITCH_SHOTS) {
    await page.waitForLoadState('networkidle');
    await page.screenshot({ path: 'review/07-notifications-390-light.png' });
  }
  await confirm.click();
  await expect(
    page.getByRole('button', { name: /告警，未确认 0 条/ }),
  ).toBeVisible();
  await expect(pending).toHaveCount(0);
  await expect(card).toContainText(/虚构告警收件人 \d+-\d+ 已收到/);
});
