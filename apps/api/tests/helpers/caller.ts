import type { Actor } from '../../src/core/authz.js';
import type { Db } from '../../src/core/db.js';
import { appRouter } from '../../src/router.js';

export function callerFor(db: Db, actor: Actor, key?: string) {
  return appRouter.createCaller({ db, actor, idempotencyKey: key });
}
