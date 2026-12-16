import { expect, test } from '@playwright/test';
import { recordSessions } from './seed.js';

test('admin can inspect paginated import batches and archive links without write controls', async ({
  page,
}) => {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.admin,
      url: 'http://127.0.0.1:5174',
    },
  ]);
  const id = '00000000-0000-4000-8000-000000000100';
  const attachmentId = '00000000-0000-4000-8000-000000000101';
  // 只隔离页面展示数据；真实批次写入、附件和会话权限由 API 集成测试覆盖。
  await page.route('**/trpc/importer.list?*', async (route) => {
    const input = JSON.parse(
      new URL(route.request().url()).searchParams.get('input') ?? '{}',
    );
    await route.fulfill({
      json: {
        result: {
          data: {
            items: [
              {
                id,
                attachmentId,
                createdAt: '2026-11-01T00:00:00Z',
                isSynthetic: true,
                counts: { dailyReports: input.cursor ? 2 : 4 },
              },
            ],
            nextCursor: input.cursor
              ? null
              : { createdAt: '2026-11-01T00:00:00Z', id },
          },
        },
      },
    });
  });
  await page.route('**/trpc/importer.anomalies?*', async (route) => {
    const input = JSON.parse(
      new URL(route.request().url()).searchParams.get('input') ?? '{}',
    );
    await route.fulfill({
      json: {
        result: {
          data: {
            items: [
              {
                kind: 'unknown_field',
                ref: '<img src=x onerror=alert(1)>',
                note: input.offset ? '第二页合成异常' : '合成未知字段',
              },
            ],
            nextOffset: input.offset ? null : 20,
          },
        },
      },
    });
  });
  await page.goto('/#/admin/imports');
  await expect(page.getByRole('navigation', { name: '主导航' })).toBeVisible();
  await expect(page.getByRole('heading', { name: '导入批次' })).toBeVisible();
  await expect(page.getByText('日报：4')).toBeVisible();
  await expect(
    page.getByRole('link', { name: '下载原始归档' }),
  ).toHaveAttribute('href', `/api/attachments/${attachmentId}`);
  await page.getByRole('button', { name: '核对异常', exact: true }).click();
  await expect(
    page.getByText('来源标识：<img', { exact: false }),
  ).toBeVisible();
  await expect(page.locator('img')).toHaveCount(0);
  const nextBatch = page.getByRole('button', {
    name: '导入批次：下一页',
    exact: true,
  });
  const nextAnomaly = page.getByRole('button', {
    name: '批次异常：下一页',
    exact: true,
  });
  await expect(nextBatch).toHaveText('下一页');
  await expect(nextAnomaly).toHaveText('下一页');
  await nextAnomaly.click();
  await expect(
    page.getByText('第二页合成异常', { exact: false }),
  ).toBeVisible();
  await expect(page.getByText('日报：4')).toBeVisible();
  const firstAnomaly = page.getByRole('button', {
    name: '批次异常：回到第一页',
    exact: true,
  });
  await expect(firstAnomaly).toHaveText('回到第一页');
  await firstAnomaly.click();
  await expect(page.getByText('合成未知字段', { exact: false })).toBeVisible();
  await nextBatch.click();
  await expect(page.getByText('日报：2')).toBeVisible();
  const firstBatch = page.getByRole('button', {
    name: '导入批次：回到第一页',
    exact: true,
  });
  await expect(firstBatch).toHaveText('回到第一页');
  await firstBatch.click();
  await expect(page.getByText('日报：4')).toBeVisible();
});

test('a member cannot open import administration or download an archive', async ({
  page,
}) => {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: recordSessions.other,
      url: 'http://127.0.0.1:5174',
    },
  ]);
  await page.goto('/#/admin/imports');
  await expect(page.getByRole('alert')).toContainText('无权访问');
  const response = await page.request.get(
    '/api/attachments/00000000-0000-4000-8000-000000000101',
  );
  expect(response.status()).toBe(403);
});
