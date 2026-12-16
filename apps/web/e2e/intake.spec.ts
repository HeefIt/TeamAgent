import { expect, test } from '@playwright/test';
import { assetSessions } from './assets-fixture.js';
import { businessSession } from './intake-fixture.js';

test('商务自行发起的草稿显示他人的正式能力依据', async ({ page }) => {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: businessSession,
      url: 'http://127.0.0.1:5174',
    },
  ]);
  await page.goto('/#/intake');
  await page.getByRole('link', { name: '商务自评合成原型' }).click();
  await expect(
    page.getByText(
      /库中已确认的相关能力.*虚构承接样机联调（已有协作交付证据）/,
    ),
  ).toBeVisible();
  await expect(page.getByText('库中无已确认的相关能力')).toHaveCount(0);
  await expect(page.getByRole('link', { name: /查看已确认能力/ })).toHaveCount(
    0,
  );
});

test('草稿详情区分受限版本、AI 推断与库中事实', async ({ page }) => {
  const id = '00000000-0000-4000-8000-000000000011';
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: assetSessions.reviewer,
      url: 'http://127.0.0.1:5174',
    },
  ]);
  const asset = {
    id,
    name: '虚构样机工具',
    status: 'reusable',
    restrictions: '仅限内测；禁止外发',
    sourceScope: null,
  };
  const content = {
    conclusion: 'conditional',
    breakdown: [{ title: '虚构联调', notes: '核实输入', referenceIds: [] }],
    candidates: [
      {
        name: '甲',
        userId: 'a',
        breakdownIndex: 0,
        reason: '曾独立交付',
        evidenceIds: [],
        confirmedEvidence: [],
      },
      {
        name: '乙',
        userId: 'b',
        breakdownIndex: 0,
        reason: '适合参与联调',
        evidenceIds: [id],
        confirmedEvidence: [{ name: '原型验证', status: 'practicing' }],
      },
    ],
    reusableAssets: [
      {
        ...asset,
        assetId: id,
        how: 'direct',
        note: '完成校准后归档。禁止外发',
      },
    ],
    conflicts: [],
    adjustments: [],
    risks: [],
    gaps: [],
  };
  let restricted = true;
  let restriction: string | null = asset.restrictions;
  await page.route('**/api/trpc/intake.get*', (route) =>
    route.fulfill({
      json: {
        result: {
          data: {
            assessment: { id, title: '虚构评估', version: 1 },
            canDecide: false,
            state: 'ready',
            draft: restricted
              ? {
                  version: 1,
                  restricted: true,
                  message:
                    '依据来自你无权查看的记录，可按你的权限重新生成草稿。',
                }
              : {
                  version: 2,
                  restricted: false,
                  excludedScopeCount: 0,
                  corrections: [],
                  excludedCapabilities: ['虚构未分析能力', null],
                  excludedAssets: [
                    { ...asset, id: 'b', name: '虚构未分析资产' },
                  ],
                  content: {
                    ...content,
                    reusableAssets: content.reusableAssets.map((a) => ({
                      ...a,
                      restrictions: restriction,
                    })),
                  },
                },
          },
        },
      },
    }),
  );
  await page.goto(`/#/intake/${id}`);
  await expect(page.getByText(/无权查看.*重新生成草稿/)).toBeVisible();
  await expect(page.getByRole('button', { name: '生成草稿' })).toBeEnabled();
  await expect(
    page.getByRole('heading', { name: '任务拆分与候选人' }),
  ).toHaveCount(0);
  restricted = false;
  await page.reload();
  await expect(page.getByText('虚构未分析能力', { exact: true })).toBeVisible();
  await expect(page.getByText('另有 1 项能力的依据不可见')).toBeVisible();
  await expect(
    page.getByText('库中无已确认的相关能力', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText(/AI 推断.*曾独立交付/)).toBeVisible();
  await expect(
    page.getByText(/原型验证.*有学习或实践经历，待验证/),
  ).toBeVisible();
  const tool = page.getByRole('listitem').filter({
    has: page.getByRole('link', { name: '虚构样机工具', exact: true }),
  });
  const aiNote = tool.getByText(
    'AI 说明（生成时，仅供参考）：完成校准后归档。禁止外发',
    { exact: true },
  );
  await expect(
    tool.getByText('使用限制（以资产库当前记录为准）：仅限内测；禁止外发', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(aiNote).toBeVisible();
  restriction = null;
  await page.reload();
  await expect(
    tool.getByText('使用限制（以资产库当前记录为准）：库中未填写', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(aiNote).toBeVisible();
  await expect(page.getByText('未纳入 AI 分析', { exact: true })).toBeVisible();
  await expect(page.getByText('虚构未分析资产', { exact: true })).toBeVisible();
});

test('管理者通过导航创建评估并记录人工决定，普通成员无法进入', async ({
  page,
}) => {
  const open = async (token: string) => {
    await page
      .context()
      .addCookies([
        { name: 'teamhub_session', value: token, url: 'http://127.0.0.1:5174' },
      ]);
    await page.goto('/#/intake');
    await page.reload();
  };
  await open(assetSessions.reviewer);
  await page.getByRole('button', { name: '更多工作' }).click();
  await expect(
    page
      .getByRole('navigation', { name: '工作分区' })
      .getByRole('link', { name: '承接评估' }),
  ).toBeVisible();
  await page.getByLabel('评估名称').fill('虚构联调评估');
  await page.getByLabel('需求与验收要求').fill('完成虚构接口验证');
  await page.getByRole('button', { name: '创建评估' }).click();
  await expect(
    page.getByRole('heading', { name: '虚构联调评估' }),
  ).toBeVisible();
  await page.getByLabel('承接决定').selectOption('conditional');
  await page.getByLabel('决定说明').fill('待样机就绪');
  await page.getByRole('button', { name: '记录决定' }).click();
  await expect(
    page.getByRole('paragraph').filter({ hasText: '待样机就绪' }),
  ).toBeVisible();
  await open(assetSessions.member);
  await page.getByRole('button', { name: '更多工作' }).click();
  await expect(
    page
      .getByRole('navigation', { name: '工作分区' })
      .getByRole('link', { name: '承接评估' }),
  ).toHaveCount(0);
  await expect(page.getByRole('alert')).toContainText('无权访问');
});
