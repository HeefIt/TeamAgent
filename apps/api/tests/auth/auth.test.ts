import { createHash, randomUUID } from 'node:crypto';
import { hash, verify as verifyPassword } from '@node-rs/argon2';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { generate, generateSecret } from 'otplib';
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest';
import { buildServer } from '../../src/core/http.js';
import { auditEvents, commandReceipts } from '../../src/core/schema.js';
import { sessions } from '../../src/modules/auth/schema.js';
import { createFirstAdmin } from '../../src/modules/auth/service.js';
import { users } from '../../src/modules/org/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';

let server: FastifyInstance;
let passwordHash: string;
let loginName: string;
let userId: string;

beforeAll(async () => {
  passwordHash = await hash('correct-horse-1', {
    algorithm: 2,
  });
  await makeUser(testDb(), {
    loginName: 'zhangsan',
    passwordHash,
    mustChangePassword: false,
  });
});

beforeEach(async () => {
  loginName = `member-${randomUUID()}`;
  const actor = await makeUser(testDb(), {
    loginName,
    passwordHash,
    mustChangePassword: false,
  });
  userId = actor.userId;
  server = buildServer(testDb());
  await server.ready();
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await server?.close();
});

function mutate(
  path: string,
  input: unknown,
  cookie?: string,
  headers: Record<string, string> = {},
  remoteAddress = '127.0.0.1',
) {
  return server.inject({
    method: 'POST',
    url: `/trpc/${path}`,
    headers: {
      'content-type': 'application/json',
      'x-teamhub-csrf': '1',
      ...(cookie ? { cookie } : {}),
      ...headers,
    },
    payload: JSON.stringify(input),
    remoteAddress,
  });
}

function login(name = loginName, password = 'correct-horse-1', code?: string) {
  return mutate('auth.login', { loginName: name, password, code });
}

function cookieOf(res: Awaited<ReturnType<typeof login>>): string {
  const header = res.headers['set-cookie'];
  expect(header).toBeTypeOf('string');
  return String(header).split(';')[0] as string;
}

function me(cookie?: string) {
  return server.inject({
    method: 'GET',
    url: '/trpc/auth.me',
    headers: cookie ? { cookie } : {},
  });
}

function errorOf(res: Awaited<ReturnType<typeof login>>) {
  return res.json().error;
}

async function admin(secret?: string) {
  const actor = await makeUser(testDb(), {
    loginName: `admin-${randomUUID()}`,
    passwordHash,
    mustChangePassword: false,
    totpSecret: secret,
    roles: ['admin'],
  });
  const [user] = await testDb()
    .select()
    .from(users)
    .where(eq(users.id, actor.userId));
  if (!user) throw new Error('未创建测试管理员');
  return { actor, loginName: user.loginName };
}

test('createFirstAdmin creates a one-time password and refuses another admin', async () => {
  const created = await createFirstAdmin(testDb(), {
    loginName: 'first-admin',
    displayName: '首位管理员',
  });
  expect(created.password.length).toBeGreaterThanOrEqual(10);
  const [user] = await testDb()
    .select()
    .from(users)
    .where(eq(users.id, created.userId));
  expect(user?.mustChangePassword).toBe(true);
  expect(user?.totpSecret).toBeNull();
  expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
  expect(await verifyPassword(user?.passwordHash ?? '', created.password)).toBe(
    true,
  );
  const events = await testDb()
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.actorId, created.userId));
  expect(events).toHaveLength(1);
  expect(JSON.stringify(events)).not.toContain(created.password);
  await expect(
    createFirstAdmin(testDb(), {
      loginName: 'second-admin',
      displayName: '第二管理员',
    }),
  ).rejects.toMatchObject({ code: 'INVALID_STATE' });
});

test('session cookie is HttpOnly and SameSite=Lax', async () => {
  const res = await login('zhangsan', 'correct-horse-1');
  expect(res.statusCode).toBe(200);
  expect(res.headers['set-cookie']).toMatch(/HttpOnly/);
  expect(res.headers['set-cookie']).toMatch(/SameSite=Lax/);
  expect(res.headers['set-cookie']).toMatch(/Max-Age=2592000/);
  const identity = await me(cookieOf(res));
  expect(identity.statusCode).toBe(200);
  expect(identity.json().result.data.loginName).toBe('zhangsan');
  expect(JSON.stringify(identity.json())).not.toMatch(
    /passwordHash|totpSecret/,
  );
});

test('mutations without the custom header are rejected', async () => {
  for (const header of [undefined, '0']) {
    const res = await server.inject({
      method: 'POST',
      url: '/trpc/auth.login',
      headers: header ? { 'x-teamhub-csrf': header } : {},
      payload: { loginName, password: 'correct-horse-1' },
    });
    expect(res.statusCode).toBe(403);
  }
  const [user] = await testDb()
    .select()
    .from(users)
    .where(eq(users.id, userId));
  expect(user?.failedLogins).toBe(0);
});

test('unknown user and wrong password give the same error', async () => {
  const unknown = await login('unknown-user', 'wrong-password');
  const wrong = await login(loginName, 'wrong-password');
  expect(unknown.statusCode).toBe(401);
  expect(wrong.statusCode).toBe(401);
  expect(errorOf(unknown).data.code).toBe(errorOf(wrong).data.code);
  expect(errorOf(unknown).data.appCode).toBe('UNAUTHENTICATED');
  expect(errorOf(unknown).message).toBe(errorOf(wrong).message);
});

test('five failures lock the account for 15 minutes', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  const start = Date.now();
  for (let i = 0; i < 5; i++) {
    expect((await login(loginName, 'wrong-password')).statusCode).toBe(401);
  }
  expect((await login()).statusCode).toBe(401);
  const [locked] = await testDb()
    .select()
    .from(users)
    .where(eq(users.id, userId));
  expect(locked?.failedLogins).toBe(5);
  expect(locked?.lockedUntil?.getTime()).toBe(start + 15 * 60_000);
  vi.setSystemTime(start + 15 * 60_000 - 1);
  expect((await login()).statusCode).toBe(401);
  vi.setSystemTime(start + 15 * 60_000);
  expect((await login()).statusCode).toBe(200);
  const [unlocked] = await testDb()
    .select()
    .from(users)
    .where(eq(users.id, userId));
  expect(unlocked?.failedLogins).toBe(0);
  expect(unlocked?.lockedUntil).toBeNull();
});

test('login attempts are rate limited per IP', async () => {
  for (let i = 0; i < 30; i++) {
    const res = await mutate(
      'auth.login',
      { loginName: `unknown-${i}`, password: 'wrong-password' },
      undefined,
      { 'x-forwarded-for': `192.0.2.${i + 1}` },
    );
    expect(res.statusCode).toBe(401);
  }
  expect((await login()).statusCode).toBe(429);
  const otherIp = await mutate(
    'auth.login',
    { loginName, password: 'correct-horse-1' },
    undefined,
    {},
    '192.0.2.99',
  );
  expect(otherIp.statusCode).toBe(200);
});

test.each(['auth.login', 'auth%2Elogin', 'auth%252Elogin'])(
  'login path %s shares the same IP limit with encoded variants',
  async (path) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const start = Date.now();
    for (let i = 0; i < 30; i++) {
      const res = await mutate(path, {
        loginName: `unknown-encoded-${i}`,
        password: 'wrong-password',
      });
      expect(res.statusCode).toBe(401);
    }
    for (const variant of [
      'auth.login',
      'auth%2Elogin',
      'auth%252Elogin',
      'auth%252elogin',
    ]) {
      const blocked = await mutate(variant, {
        loginName,
        password: 'correct-horse-1',
      });
      expect(blocked.statusCode).toBe(429);
    }
    const [user] = await testDb()
      .select()
      .from(users)
      .where(eq(users.id, userId));
    expect(user?.failedLogins).toBe(0);
    const createdSessions = await testDb()
      .select()
      .from(sessions)
      .where(eq(sessions.userId, userId));
    expect(createdSessions).toHaveLength(0);
    const otherIp = await mutate(
      'auth%252Elogin',
      { loginName, password: 'correct-horse-1' },
      undefined,
      {},
      '192.0.2.99',
    );
    expect(otherIp.statusCode).toBe(200);
    vi.setSystemTime(start + 10 * 60_000 - 1);
    expect(
      (
        await mutate('auth%252Elogin', {
          loginName,
          password: 'correct-horse-1',
        })
      ).statusCode,
    ).toBe(429);
    vi.setSystemTime(start + 10 * 60_000);
    expect(
      (
        await mutate('auth%252Elogin', {
          loginName,
          password: 'correct-horse-1',
        })
      ).statusCode,
    ).toBe(200);
  },
);

test('account lock and IP limits have independent counters', async () => {
  for (let i = 0; i < 5; i++) {
    const res = await mutate(
      'auth.login',
      { loginName, password: 'wrong-password' },
      undefined,
      {},
      `192.0.2.${i + 1}`,
    );
    expect(res.statusCode).toBe(401);
  }
  const locked = await mutate(
    'auth.login',
    { loginName, password: 'correct-horse-1' },
    undefined,
    {},
    '192.0.2.100',
  );
  expect(locked.statusCode).toBe(401);
  expect((await login('zhangsan', 'correct-horse-1')).statusCode).toBe(200);
});

test('concurrent failures cannot lose account lock increments', async () => {
  const results = await Promise.all(
    Array.from({ length: 5 }, () => login(loginName, 'wrong-password')),
  );
  expect(results.map((res) => res.statusCode)).toEqual([
    401, 401, 401, 401, 401,
  ]);
  expect((await login()).statusCode).toBe(401);
  const [user] = await testDb()
    .select()
    .from(users)
    .where(eq(users.id, userId));
  expect(user?.failedLogins).toBe(5);
});

test('a user with must_change_password can only change password', async () => {
  await testDb()
    .update(users)
    .set({ mustChangePassword: true })
    .where(eq(users.id, userId));
  const cookie = cookieOf(await login());
  const blocked = await me(cookie);
  expect(blocked.statusCode).toBe(403);
  expect(errorOf(blocked).data.appCode).toBe('MUST_CHANGE_PASSWORD');
  expect(errorOf(await mutate('auth.totpBegin', {}, cookie)).data.appCode).toBe(
    'MUST_CHANGE_PASSWORD',
  );
  const changed = await mutate(
    'auth.changePassword',
    { currentPassword: 'correct-horse-1', newPassword: 'new-password-2' },
    cookie,
    { 'idempotency-key': 'change-password-once' },
  );
  expect(changed.statusCode).toBe(200);
  expect((await me(cookie)).statusCode).toBe(200);
  expect((await login(loginName, 'new-password-2')).statusCode).toBe(200);
  expect((await login()).statusCode).toBe(401);
  const [user] = await testDb()
    .select()
    .from(users)
    .where(eq(users.id, userId));
  expect(user?.mustChangePassword).toBe(false);
  expect(user?.passwordHash).toMatch(/^\$argon2id\$/);
  expect(await verifyPassword(user?.passwordHash ?? '', 'new-password-2')).toBe(
    true,
  );
  const receipts = await testDb()
    .select()
    .from(commandReceipts)
    .where(eq(commandReceipts.key, 'change-password-once'));
  expect(receipts).toHaveLength(1);
});

test('passwords shorter than 10 characters are rejected', async () => {
  const cookie = cookieOf(await login());
  const res = await mutate(
    'auth.changePassword',
    { currentPassword: 'correct-horse-1', newPassword: '123456789' },
    cookie,
  );
  expect(res.statusCode).toBe(400);
  expect(errorOf(res).data.appCode).toBe('VALIDATION');
  expect((await login()).statusCode).toBe(200);
});

test('changing password requires the current password', async () => {
  const cookie = cookieOf(await login());
  const res = await mutate(
    'auth.changePassword',
    { currentPassword: 'wrong-password', newPassword: 'new-password-2' },
    cookie,
  );
  expect(res.statusCode).toBe(401);
  expect((await login()).statusCode).toBe(200);
});

test('an admin without TOTP enabled must set it up before anything else', async () => {
  const account = await admin();
  const cookie = cookieOf(await login(account.loginName));
  const blocked = await me(cookie);
  expect(blocked.statusCode).toBe(403);
  expect(errorOf(blocked).data.appCode).toBe('TOTP_REQUIRED');
  const begin = await mutate('auth.totpBegin', {}, cookie);
  expect(begin.statusCode).toBe(200);
  const { secret, uri } = begin.json().result.data;
  expect(uri).toMatch(/^otpauth:\/\/totp\//);
  const [pending] = await testDb()
    .select()
    .from(users)
    .where(eq(users.id, account.actor.userId));
  expect(pending?.totpSecret).toBeNull();
  const enabled = await mutate(
    'auth.totpEnable',
    { secret, code: await generate({ secret }) },
    cookie,
  );
  expect(enabled.statusCode).toBe(200);
  expect((await me(cookie)).statusCode).toBe(200);
  const replacement = await mutate('auth.totpBegin', {}, cookie);
  expect(replacement.statusCode).toBe(400);
  expect(errorOf(replacement).data.appCode).toBe('INVALID_STATE');
});

test('TOTP setup percent-encodes a colon in the account label', async () => {
  const name = 'review:operator';
  await makeUser(testDb(), {
    loginName: name,
    passwordHash,
    mustChangePassword: false,
    roles: ['admin'],
  });
  const cookie = cookieOf(await login(name));
  const begin = await mutate('auth.totpBegin', {}, cookie);
  expect(begin.statusCode).toBe(200);
  const { secret, uri } = begin.json().result.data;
  const keyUri = new URL(uri);
  expect(keyUri.pathname).toBe('/TeamHub:review%3Aoperator');
  expect(decodeURIComponent(keyUri.pathname.split(':')[1] ?? '')).toBe(name);
  expect(keyUri.searchParams.get('issuer')).toBe('TeamHub');
  expect(keyUri.searchParams.get('secret') === secret).toBe(true);
});

test('an admin with TOTP must supply a valid code to log in', async () => {
  const secret = generateSecret();
  const account = await admin(secret);
  expect((await login(account.loginName)).statusCode).toBe(401);
  expect(
    (await login(account.loginName, 'correct-horse-1', 'wrong-code'))
      .statusCode,
  ).toBe(401);
  expect(
    (
      await login(
        account.loginName,
        'correct-horse-1',
        await generate({ secret }),
      )
    ).statusCode,
  ).toBe(200);
});

test('enabling TOTP revokes other sessions that have not passed the second factor', async () => {
  const account = await admin();
  const cookie = cookieOf(await login(account.loginName));
  const otherCookie = cookieOf(await login(account.loginName));
  const begin = await mutate('auth.totpBegin', {}, cookie);
  const { secret } = begin.json().result.data;
  const enabled = await mutate(
    'auth.totpEnable',
    { secret, code: await generate({ secret }) },
    cookie,
  );
  expect(enabled.statusCode).toBe(200);
  expect((await me(cookie)).statusCode).toBe(200);
  expect((await me(otherCookie)).statusCode).toBe(401);
});

test('TOTP cannot be enabled with an invalid code', async () => {
  const account = await admin();
  const cookie = cookieOf(await login(account.loginName));
  const res = await mutate(
    'auth.totpEnable',
    { secret: generateSecret(), code: 'wrong-code' },
    cookie,
  );
  expect(res.statusCode).toBe(400);
  expect(errorOf(res).data.appCode).toBe('VALIDATION');
  const [user] = await testDb()
    .select()
    .from(users)
    .where(eq(users.id, account.actor.userId));
  expect(user?.totpSecret).toBeNull();
});

test('the token is stored only as a hash', async () => {
  const cookie = cookieOf(await login());
  const token = cookie.slice(cookie.indexOf('=') + 1);
  const [session] = await testDb()
    .select()
    .from(sessions)
    .where(eq(sessions.userId, userId));
  expect(token.length).toBeGreaterThanOrEqual(43);
  expect(session?.tokenHash).not.toBe(token);
  expect(session?.tokenHash).toBe(
    createHash('sha256').update(token).digest('hex'),
  );
  const receipts = await testDb().select().from(commandReceipts);
  const audits = await testDb()
    .select()
    .from(auditEvents)
    .where(eq(auditEvents.actorId, userId));
  expect(audits.length).toBeGreaterThan(0);
  expect(
    audits.every((event) => event.before !== null && event.after !== null),
  ).toBe(true);
  const stored = JSON.stringify({ receipts, audits });
  expect(stored).not.toContain(token);
  expect(stored).not.toContain('correct-horse-1');
  expect(stored).not.toContain(passwordHash);
});

test('logout revokes the session and clears its cookie', async () => {
  const cookie = cookieOf(await login());
  const res = await mutate('auth.logout', {}, cookie);
  expect(res.statusCode).toBe(200);
  expect(res.headers['set-cookie']).toMatch(/Max-Age=0/);
  expect((await me(cookie)).statusCode).toBe(401);
});

test('expired, revoked, missing and departed sessions are rejected', async () => {
  expect((await me()).statusCode).toBe(401);
  const cookie = cookieOf(await login());
  await testDb()
    .update(sessions)
    .set({ expiresAt: new Date(0) })
    .where(eq(sessions.userId, userId));
  expect((await me(cookie)).statusCode).toBe(401);
  const newCookie = cookieOf(await login());
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, userId));
  expect((await me(newCookie)).statusCode).toBe(401);
  expect((await login()).statusCode).toBe(401);
});

test('COOKIE_SECURE controls the Secure attribute', async () => {
  vi.stubEnv('COOKIE_SECURE', 'true');
  const secure = await login();
  expect(secure.headers['set-cookie']).toMatch(/; Secure/);
  vi.stubEnv('COOKIE_SECURE', 'false');
  expect((await login()).headers['set-cookie']).not.toMatch(/; Secure/);
});

test('callerFor supplies actor, database and the idempotency key', async () => {
  const actor = { userId, roles: [] };
  const caller = callerFor(testDb(), actor, 'caller-password-once');
  expect(await caller.auth.me()).toMatchObject({ id: userId, loginName });
  const input = {
    currentPassword: 'correct-horse-1',
    newPassword: 'new-password-2',
  };
  await caller.auth.changePassword(input);
  await caller.auth.changePassword(input);
  const receipts = await testDb()
    .select()
    .from(commandReceipts)
    .where(eq(commandReceipts.key, 'caller-password-once'));
  expect(receipts).toHaveLength(1);
});
