import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { hash, verify as verifyPassword } from '@node-rs/argon2';
import { and, eq, gt, isNull, ne, sql } from 'drizzle-orm';
import { generateSecret, generateURI, verify } from 'otplib';
import { type Actor, authorize } from '../../core/authz.js';
import { type CommandContext, runCommand } from '../../core/command.js';
import type { Db, Queryable, Tx } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { users } from '../org/schema.js';
import { sessions, userRoles } from './schema.js';

export const SESSION_SECONDS = 30 * 24 * 60 * 60;
export const SESSION_COOKIE = 'teamhub_session';

export function tokenHash(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

function badCredentials(): AppError {
  return new AppError('UNAUTHENTICATED', '账号、密码或验证码错误');
}

// 未知账号也执行一次相同算法的密码校验，且不保存其输入。
let dummyPasswordHash: Promise<string> | undefined;
function dummyHash(): Promise<string> {
  // @node-rs/argon2 的 Algorithm 是 ambient const enum，NodeNext 下使用 Argon2id 的值 2。
  dummyPasswordHash ??= hash(randomBytes(32), { algorithm: 2 });
  return dummyPasswordHash;
}

async function actorFor(q: Queryable, userId: string): Promise<Actor> {
  const roles = await q
    .select({ role: userRoles.role })
    .from(userRoles)
    .where(eq(userRoles.userId, userId));
  return { userId, roles: roles.map(({ role }) => role) };
}

async function lockedUser(tx: Tx, actor: Actor) {
  const [user] = await tx
    .select()
    .from(users)
    .where(eq(users.id, actor.userId))
    .for('update');
  if (user?.status !== 'active') {
    throw new AppError('UNAUTHENTICATED', '请重新登录');
  }
  return user;
}

async function auditAuth(
  c: CommandContext,
  action: string,
  before: unknown,
  after: unknown,
  objectType = 'user',
  objectId = c.actor.userId,
) {
  const actingAs = await authorize(c.tx, c.actor, async () => 'self');
  await c.audit({ action, objectType, objectId, actingAs, before, after });
}

async function validCode(secret: string, code?: string): Promise<boolean> {
  if (!code || !/^\d{6}$/.test(code)) return false;
  const result = await verify({ secret, token: code, epochTolerance: 30 });
  return result.valid;
}

export async function resolveSession(db: Db, token: string) {
  const [session] = await db
    .select({ id: sessions.id, userId: sessions.userId })
    .from(sessions)
    .innerJoin(users, eq(users.id, sessions.userId))
    .where(
      and(
        eq(sessions.tokenHash, tokenHash(token)),
        isNull(sessions.revokedAt),
        gt(sessions.expiresAt, new Date()),
        eq(users.status, 'active'),
      ),
    );
  if (!session) return null;
  return { sessionId: session.id, actor: await actorFor(db, session.userId) };
}

export async function login(
  db: Db,
  input: { loginName: string; password: string; code?: string },
) {
  const [candidate] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.loginName, input.loginName));
  if (!candidate) {
    await verifyPassword(await dummyHash(), input.password);
    throw badCredentials();
  }
  const actor = await actorFor(db, candidate.id);
  // 登录不生成幂等回执：响应含原始会话令牌，不能持久化。
  const result = await runCommand(
    db,
    { name: 'auth.login', actor, input: { loginName: input.loginName } },
    async (c) => {
      const [user] = await c.tx
        .select()
        .from(users)
        .where(eq(users.id, actor.userId))
        .for('update');
      if (!user) return null;
      const now = new Date();
      const passwordOk = await verifyPassword(
        user.passwordHash ?? (await dummyHash()),
        input.password,
      );
      if (
        user.status !== 'active' ||
        (user.lockedUntil && user.lockedUntil > now)
      ) {
        return null;
      }
      const codeOk =
        !user.totpSecret || (await validCode(user.totpSecret, input.code));
      const before = {
        failedLogins: user.failedLogins,
        lockedUntil: user.lockedUntil,
      };
      if (!passwordOk || !user.passwordHash || !codeOk) {
        const failedLogins = (user.lockedUntil ? 0 : user.failedLogins) + 1;
        const lockedUntil =
          failedLogins >= 5 ? new Date(now.getTime() + 15 * 60_000) : null;
        await c.tx
          .update(users)
          .set({
            failedLogins,
            lockedUntil,
            updatedAt: now,
            version: sql`${users.version} + 1`,
          })
          .where(eq(users.id, user.id));
        await auditAuth(c, 'auth.loginFailed', before, {
          failedLogins,
          lockedUntil,
        });
        // 在事务提交后返回认证错误，保留失败计数及审计。
        return null;
      }
      await c.tx
        .update(users)
        .set({
          failedLogins: 0,
          lockedUntil: null,
          updatedAt: now,
          version: sql`${users.version} + 1`,
        })
        .where(eq(users.id, user.id));
      const token = randomBytes(32).toString('base64url');
      const expiresAt = new Date(now.getTime() + SESSION_SECONDS * 1000);
      const [session] = await c.tx
        .insert(sessions)
        .values({ tokenHash: tokenHash(token), userId: user.id, expiresAt })
        .returning({ id: sessions.id });
      if (!session) throw new Error('未创建会话');
      await auditAuth(
        c,
        'auth.login',
        { ...before, session: null },
        {
          failedLogins: 0,
          lockedUntil: null,
          session: { id: session.id, expiresAt },
        },
      );
      return { token };
    },
  );
  if (!result) throw badCredentials();
  return result;
}

export async function logout(
  db: Db,
  actor: Actor,
  sessionId?: string,
  key?: string,
) {
  return runCommand(
    db,
    { name: 'auth.logout', actor, key, input: { sessionId } },
    async (c) => {
      if (sessionId) {
        const [session] = await c.tx
          .select()
          .from(sessions)
          .where(
            and(eq(sessions.id, sessionId), eq(sessions.userId, actor.userId)),
          )
          .for('update');
        if (session && !session.revokedAt) {
          const revokedAt = new Date();
          await c.tx
            .update(sessions)
            .set({
              revokedAt,
              updatedAt: revokedAt,
              version: sql`${sessions.version} + 1`,
            })
            .where(eq(sessions.id, session.id));
          await auditAuth(
            c,
            'auth.logout',
            { revokedAt: null },
            { revokedAt },
            'session',
            session.id,
          );
        }
      }
      return { ok: true };
    },
  );
}

export async function me(db: Db, actor: Actor) {
  const [user] = await db
    .select({
      id: users.id,
      loginName: users.loginName,
      displayName: users.displayName,
      mustChangePassword: users.mustChangePassword,
    })
    .from(users)
    .where(and(eq(users.id, actor.userId), eq(users.status, 'active')));
  if (!user) throw new AppError('UNAUTHENTICATED', '请重新登录');
  return { ...user, roles: actor.roles };
}

export async function changePassword(
  db: Db,
  actor: Actor,
  input: { currentPassword: string; newPassword: string },
  key?: string,
) {
  if (input.newPassword.length < 10) {
    throw new AppError('VALIDATION', '密码至少需要 10 位');
  }
  const passwordHash = await hash(input.newPassword, { algorithm: 2 });
  return runCommand(
    db,
    { name: 'auth.changePassword', actor, key, input },
    async (c) => {
      const user = await lockedUser(c.tx, actor);
      if (
        !user.passwordHash ||
        !(await verifyPassword(user.passwordHash, input.currentPassword))
      ) {
        throw badCredentials();
      }
      await c.tx
        .update(users)
        .set({
          passwordHash,
          mustChangePassword: false,
          updatedAt: new Date(),
          version: sql`${users.version} + 1`,
        })
        .where(eq(users.id, user.id));
      await auditAuth(
        c,
        'auth.changePassword',
        { passwordSet: true, mustChangePassword: user.mustChangePassword },
        { passwordSet: true, mustChangePassword: false },
      );
      return { ok: true };
    },
  );
}

export async function totpBegin(db: Db, actor: Actor) {
  // 密钥仅在绑定响应中返回，不写入审计或回执；验证码确认后再持久化。
  return runCommand(
    db,
    { name: 'auth.totpBegin', actor, input: {} },
    async (c) => {
      const user = await lockedUser(c.tx, actor);
      if (user.totpSecret)
        throw new AppError('INVALID_STATE', '已启用两步验证');
      const secret = generateSecret();
      await auditAuth(
        c,
        'auth.totpBegin',
        { enabled: false },
        { enabled: false },
      );
      const issuer = 'TeamHub';
      const uri = new URL(
        generateURI({ issuer, label: user.loginName, secret }),
      );
      // 账号内的冒号需要编码，路径中只保留发行方和账号之间的字面冒号。
      uri.pathname = `/${issuer}:${encodeURIComponent(user.loginName)}`;
      return { secret, uri: uri.href };
    },
  );
}

export async function totpEnable(
  db: Db,
  actor: Actor,
  input: { secret: string; code: string },
  key?: string,
  sessionId?: string,
) {
  if (
    !/^[A-Z2-7]{32}$/.test(input.secret) ||
    !(await validCode(input.secret, input.code))
  ) {
    throw new AppError('VALIDATION', '验证码无效');
  }
  return runCommand(
    db,
    { name: 'auth.totpEnable', actor, key, input },
    async (c) => {
      const user = await lockedUser(c.tx, actor);
      if (user.totpSecret)
        throw new AppError('INVALID_STATE', '已启用两步验证');
      await c.tx
        .update(users)
        .set({
          totpSecret: input.secret,
          updatedAt: new Date(),
          version: sql`${users.version} + 1`,
        })
        .where(eq(users.id, user.id));
      const revokedAt = new Date();
      const revoked = await c.tx
        .update(sessions)
        .set({
          revokedAt,
          updatedAt: revokedAt,
          version: sql`${sessions.version} + 1`,
        })
        .where(
          and(
            eq(sessions.userId, user.id),
            isNull(sessions.revokedAt),
            sessionId ? ne(sessions.id, sessionId) : undefined,
          ),
        )
        .returning({ id: sessions.id });
      for (const session of revoked) {
        await auditAuth(
          c,
          'auth.revokeSession',
          { revokedAt: null },
          { revokedAt },
          'session',
          session.id,
        );
      }
      await auditAuth(
        c,
        'auth.totpEnable',
        { enabled: false },
        { enabled: true },
      );
      return { ok: true };
    },
  );
}

export async function createFirstAdmin(
  db: Db,
  input: { loginName: string; displayName: string },
) {
  if (!input.loginName.trim() || !input.displayName.trim()) {
    throw new AppError('VALIDATION', '登录名和姓名不能为空');
  }
  const userId = randomUUID();
  const password = randomBytes(18).toString('base64url');
  const passwordHash = await hash(password, { algorithm: 2 });
  return runCommand(
    db,
    {
      name: 'auth.createFirstAdmin',
      actor: { userId, roles: ['admin'] },
      input,
    },
    async (c) => {
      // 只锁首次引导，不使用项目级锁；防止两个 CLI 同时创建首位管理员。
      await c.tx.execute(
        sql`select pg_advisory_xact_lock(hashtext('auth.createFirstAdmin'))`,
      );
      const [existing] = await c.tx
        .select({ id: userRoles.id })
        .from(userRoles)
        .where(eq(userRoles.role, 'admin'))
        .limit(1);
      if (existing) throw new AppError('INVALID_STATE', '管理员已存在');
      const [duplicate] = await c.tx
        .select({ id: users.id })
        .from(users)
        .where(eq(users.loginName, input.loginName))
        .limit(1);
      if (duplicate) throw new AppError('VALIDATION', '登录名已存在');
      await c.tx.insert(users).values({
        id: userId,
        ...input,
        passwordHash,
        mustChangePassword: true,
      });
      await c.tx.insert(userRoles).values({ userId, role: 'admin' });
      await auditAuth(
        c,
        'auth.createFirstAdmin',
        { user: null },
        {
          loginName: input.loginName,
          displayName: input.displayName,
          roles: ['admin'],
          mustChangePassword: true,
        },
      );
      return { userId, password };
    },
  );
}
