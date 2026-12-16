import { expect, test } from '@playwright/test';
import { suggestionSessions } from './suggestions-fixture.js';

test('an update approval keeps its reviewed capability version across refresh and preserves manual corrections', async ({
  page,
}) => {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: suggestionSessions.leader,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
      sameSite: 'Lax',
    },
  ]);
  await page.goto('/#/ai/suggestions');
  const card = page
    .getByRole('article')
    .filter({ hasText: '虚构并发审核能力' });
  await expect(card.getByLabel('审核后的经验描述')).toBeVisible();
  const href = await card
    .getByRole('link', { name: '能力候选', exact: true })
    .getAttribute('href');
  const id = href?.split('/').at(-1);
  if (!id) throw new Error('未取得虚构候选');
  const suggestionResponse = await page.request.get(
    '/api/trpc/suggestion.get',
    { params: { input: JSON.stringify({ id }) } },
  );
  expect(suggestionResponse.ok()).toBe(true);
  const shown = (await suggestionResponse.json()).result.data;
  expect(shown.capabilityVersion).toBe(1);
  const userId = shown.subjectId;
  const readFormal = async () => {
    const response = await page.request.get('/api/trpc/capability.forUser', {
      params: { input: JSON.stringify({ userId }) },
    });
    expect(response.ok()).toBe(true);
    return (await response.json()).result.data.items.find(
      (row: { name: string }) => row.name === '虚构并发审核能力',
    );
  };
  const formal = await readFormal();
  await card.getByLabel('审核后的经验描述').fill('虚构审核中的旧草稿');
  await card.getByLabel('已检查描述中没有客户名称、报价和受限项目细节').check();
  const correction = await page.request.post('/api/trpc/capability.update', {
    headers: { 'x-teamhub-csrf': '1', 'Idempotency-Key': crypto.randomUUID() },
    data: {
      id: formal.id,
      expectedVersion: 1,
      experienceText: '另一端保存的虚构人工更正',
      confidentialityChecked: true,
    },
  });
  expect(correction.ok()).toBe(true);
  await page.getByRole('button', { name: '刷新建议', exact: true }).click();
  await expect(
    card.getByRole('button', { name: '重载当前内容（清除草稿）' }),
  ).toBeVisible();
  await expect(card.getByLabel('审核后的经验描述')).toHaveValue(
    '虚构审核中的旧草稿',
  );
  const staleRequest = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      request.url().includes('/suggestion.decide'),
  );
  await card.getByRole('button', { name: '采纳', exact: true }).click();
  expect((await staleRequest).postDataJSON().adjusted.capabilityVersion).toBe(
    1,
  );
  await expect(card.getByRole('alert')).toContainText('内容已被其他人修改');
  expect(await readFormal()).toMatchObject({
    version: 2,
    experienceText: '另一端保存的虚构人工更正',
  });
  await card.getByRole('button', { name: '重载当前内容（清除草稿）' }).click();
  await expect(card.getByLabel('审核后的经验描述')).toHaveValue('虚构协作经验');
  await card.getByLabel('审核后的经验描述').fill('明确重载并复核后的虚构描述');
  await card.getByLabel('已检查描述中没有客户名称、报价和受限项目细节').check();
  const freshRequest = page.waitForRequest(
    (request) =>
      request.method() === 'POST' &&
      request.url().includes('/suggestion.decide'),
  );
  await card.getByRole('button', { name: '采纳', exact: true }).click();
  expect((await freshRequest).postDataJSON().adjusted.capabilityVersion).toBe(
    2,
  );
  await expect(card).toHaveCount(0);
  expect(await readFormal()).toMatchObject({
    version: 3,
    experienceText: '明确重载并复核后的虚构描述',
  });
});
