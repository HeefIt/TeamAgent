import { apiOrigin } from './origin.js';
export default async function teardown() {
  // Windows 上 Playwright 会强制结束子进程，不能只依赖 SIGTERM。
  const response = await fetch(`${apiOrigin}/__e2e/cleanup`, {
    method: 'POST',
    headers: { 'x-teamhub-csrf': '1' },
  });
  if (!response.ok) throw new Error('专用测试库清理失败');
}
