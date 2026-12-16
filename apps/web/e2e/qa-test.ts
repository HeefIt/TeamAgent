import { expect, type Page, test } from '@playwright/test';
import type { QaSeed } from './qa-fixture.js';
import { recordSessions } from './seed.js';
export async function signIn(page: Page, token: string) {
  await page.context().addCookies([
    {
      name: 'teamhub_session',
      value: token,
      url: 'http://127.0.0.1:5174',
      httpOnly: true,
    },
  ]);
}

export const qa = test.extend<{
  fixture: (
    data: { action: string } & Record<string, unknown>,
  ) => Promise<unknown>;
  member: QaSeed;
}>({
  fixture: async ({ request }, use) => {
    await use(async (data) => {
      const response = await request.post('/api/__e2e/qa', {
        headers: {
          'x-teamhub-csrf': '1',
          cookie: `teamhub_session=${recordSessions.admin}`,
        },
        data,
      });
      expect(response.ok(), data.action).toBe(true);
      return response.json();
    });
  },
  member: [
    async ({ fixture, page }, use) => {
      const member = (await fixture({ action: 'seed' })) as QaSeed;
      try {
        await signIn(page, member.token);
        await use(member);
      } finally {
        await fixture({ action: 'restore' });
      }
    },
    { auto: true },
  ],
});
