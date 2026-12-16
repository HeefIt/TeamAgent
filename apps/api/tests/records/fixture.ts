import { eq } from 'drizzle-orm';
import type { Actor } from '../../src/core/authz.js';
import type { Db } from '../../src/core/db.js';
import { groups, users } from '../../src/modules/org/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopeMembers,
} from '../../src/modules/scopes/schema.js';
import { callerFor } from '../helpers/caller.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

export async function fixture(db: Db) {
  const owner = await makeUser(db, { mustChangePassword: false });
  const leader = await makeUser(db, { mustChangePassword: false });
  const root = await makeUser(db, { mustChangePassword: false });
  const unrelatedRoot = await makeUser(db, { mustChangePassword: false });
  const refRoot = await makeUser(db, { mustChangePassword: false });
  const member = await makeUser(db, { mustChangePassword: false });
  const outsider = await makeUser(db, { mustChangePassword: false });
  const manager = await makeUser(db, {
    mustChangePassword: false,
    roles: ['team_manager'],
  });
  const admin = await makeUser(db, {
    mustChangePassword: false,
    roles: ['admin'],
    totpSecret: 'TESTONLY',
  });
  const [group] = await db
    .insert(groups)
    .values({
      name: '虚构记录小组',
      leaderId: leader.userId,
    })
    .returning();
  if (!group) throw new Error('未创建小组');
  await db
    .update(users)
    .set({ groupId: group.id })
    .where(eq(users.id, owner.userId));
  const scope = await makeRelease(db, { rootOwnerId: root.userId });
  const unrelated = await makeProject(db, {
    rootOwnerId: unrelatedRoot.userId,
  });
  const refProject = await makeProject(db, { rootOwnerId: refRoot.userId });
  await db.insert(scopeMembers).values([
    { scopeId: scope.id, userId: owner.userId },
    { scopeId: scope.id, userId: member.userId },
    { scopeId: unrelated.id, userId: owner.userId },
  ]);
  const task = await makeWorkItem(db, {
    scopeId: scope.id,
    ownerId: owner.userId,
  });
  await db
    .insert(projectReleaseLinks)
    .values({ projectId: refProject.id, releaseId: scope.id });
  await db
    .insert(projectItemRefs)
    .values({ projectId: refProject.id, workItemId: task.id });
  const api = (actor: Actor = owner, key?: string) => callerFor(db, actor, key);
  const fields = () => ({
    workDate: '2026-11-01',
    workItemId: task.id,
    doneText: '虚构已完成内容',
  });
  const create = async (patch: Record<string, unknown> = {}) => {
    const { id } = await api().record.create({ ...fields(), ...patch });
    const page = await api().record.list({ ownerId: owner.userId });
    const record = page.items.find((r) => r.id === id);
    if (!record) throw new Error('未读到新建记录');
    return record;
  };
  return {
    owner,
    leader,
    root,
    unrelatedRoot,
    refRoot,
    member,
    outsider,
    manager,
    admin,
    scope,
    unrelated,
    refProject,
    task,
    group,
    api,
    fields,
    create,
  };
}
