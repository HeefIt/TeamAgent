import { expect, test } from '@playwright/test';
import { recordSessions } from './seed.js';

const capture = process.env.TEAMHUB_CAPTURE;
if (capture && /^(F0|F1|F2|F3)$/.test(capture)) {
  test('留存虚构账号界面', async ({ page, request }) => {
    const seed = await request.post('/api/__e2e/qa', {
      headers: {
        'x-teamhub-csrf': '1',
        cookie: `teamhub_session=${recordSessions.admin}`,
      },
      data: { action: 'seed' },
    });
    const { projectId } = await seed.json();
    for (const theme of capture === 'F0'
      ? (['light'] as const)
      : (['light', 'dark'] as const)) {
      await page.emulateMedia({ colorScheme: theme });
      await page.context().clearCookies();
      await page.setViewportSize({ width: 1440, height: 900 });
      for (const [name, path] of Object.entries({
        login: '',
        center: '/',
        records: '/records',
        project: `/scopes/${projectId}`,
        weekly: '/weekly',
        ask: '/ask',
        manage: '/center/team',
        notifications: '/notifications',
        accounts: '/admin',
      })) {
        if (name === 'center')
          await page.context().addCookies([
            {
              name: 'teamhub_session',
              value: recordSessions.admin,
              url: 'http://127.0.0.1:5174',
            },
          ]);
        await page.goto(`/?shot=${name}-${theme}#${path}`);
        await page
          .locator(name === 'login' ? 'input' : 'main h1')
          .first()
          .waitFor();
        await page.waitForLoadState('networkidle');
        if (name === 'ask')
          await page
            .getByRole('textbox', { name: '输入问题' })
            .fill('整理虚构梧桐项目本周进展');
        await expect(page.getByRole('alert')).toHaveCount(0);
        await page.screenshot({
          path: `../../../devnote/style-b/${capture}/${name}-${theme}.png`,
        });
      }
    }
    await request.post('/api/__e2e/qa', {
      headers: {
        'x-teamhub-csrf': '1',
        cookie: `teamhub_session=${recordSessions.admin}`,
      },
      data: { action: 'restore' },
    });
  });
}
