import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, test, vi } from 'vitest';
import { buildServer } from '../../src/core/http.js';
import { testDb } from '../helpers/db.js';

afterEach(() => vi.unstubAllEnvs());

test('verification uses cached bases and cleans isolated resources when its second serial build fails', () => {
  const result = spawnSync('bash', ['deploy/tests/verify-local.test.sh'], {
    cwd: fileURLToPath(new URL('../../../../', import.meta.url)),
    encoding: 'utf8',
    timeout: 10_000,
  });
  expect(result.status, result.stderr || result.stdout).toBe(0);
  expect(result.stdout).toContain(
    'serial builds and isolated failure cleanup verified',
  );
});

test('readiness checks the database and returns no configuration details', async () => {
  const server = buildServer(testDb());
  try {
    const response = await server.inject({ url: '/health' });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: 'ok' });
  } finally {
    await server.close();
  }
});

test('readiness returns 503 when the database is unavailable', async () => {
  const { createDb } = await import('../../src/core/db.js');
  const db = createDb(
    'postgres://invalid:invalid@127.0.0.1:1/invalid?connect_timeout=1',
  );
  const server = buildServer(db);
  try {
    const response = await server.inject({ url: '/health' });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: 'unavailable' });
  } finally {
    await server.close();
    await db.$client.end();
  }
});

test('Caddy clients have separate login limits; untrusted peers cannot spoof their IP', async () => {
  vi.stubEnv('TRUSTED_PROXY_CIDRS', '172.30.22.2/32');
  const server = buildServer(testDb());
  const attempt = (remoteAddress: string, forwarded: string) =>
    server.inject({
      method: 'POST',
      url: '/trpc/auth.login',
      remoteAddress,
      headers: {
        'x-teamhub-csrf': '1',
        'x-forwarded-for': forwarded,
      },
      payload: {
        loginName: 'fictional-missing-proxy-user',
        password: 'wrong-password',
      },
    });
  try {
    for (let index = 0; index < 30; index++) {
      expect((await attempt('172.30.22.2', '192.0.2.1')).statusCode).toBe(401);
      expect(
        (await attempt('198.51.100.1', `192.0.2.${index + 1}`)).statusCode,
      ).toBe(401);
    }
    expect((await attempt('172.30.22.2', '192.0.2.1')).statusCode).toBe(429);
    expect((await attempt('172.30.22.2', '192.0.2.2')).statusCode).toBe(401);
    expect((await attempt('198.51.100.1', '192.0.2.200')).statusCode).toBe(429);
    // 最右侧的非可信跳是客户端，客户端预置的左侧地址不能绕过计数。
    expect(
      (await attempt('172.30.22.2', '203.0.113.1, 192.0.2.1')).statusCode,
    ).toBe(429);
  } finally {
    await server.close();
  }
});
