import { TRPCError } from '@trpc/server';
import { eq } from 'drizzle-orm';
import { beforeAll, expect, test, vi } from 'vitest';
import { z } from 'zod';
import { externalExcludedScopeIds } from '../../src/core/agent/flags.js';
import { inTransaction } from '../../src/core/agent/txContext.js';
import type { Actor } from '../../src/core/authz.js';
import { AppError } from '../../src/core/errors.js';
import * as center from '../../src/modules/center/service.js';
import { dependencies } from '../../src/modules/dependencies/schema.js';
import { groups, users } from '../../src/modules/org/schema.js';
import {
  createAliasMap,
  executeQaTool,
  fieldScopes,
  qaToolSpecs,
  registerQaTool,
} from '../../src/modules/qa/tools/registry.js';
import { workRecords } from '../../src/modules/records/schema.js';
import { riskItemLinks, riskItems } from '../../src/modules/risks/schema.js';
import {
  projectItemRefs,
  projectReleaseLinks,
  scopeMembers,
} from '../../src/modules/scopes/schema.js';
import {
  resourceNeeds,
  workItems,
} from '../../src/modules/workitems/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

async function fixtures() {
  const db = testDb();
  const member = await makeUser(db, { mustChangePassword: false });
  const owner = await makeUser(db, { mustChangePassword: false });
  const business = await makeUser(db, {
    mustChangePassword: false,
    roles: ['business'],
  });
  const reader = await makeUser(db, { mustChangePassword: false });
  const open = await makeProject(db, {
    rootOwnerId: owner.userId,
    isExternal: true,
    name: '金雀公开项目',
    customerText: '虚构客户资料',
  });
  const closed = await makeProject(db, {
    rootOwnerId: owner.userId,
    name: '青葵保密项目',
    externalAiAllowed: false,
  });
  await db
    .insert(scopeMembers)
    .values({ scopeId: open.id, userId: reader.userId });
  async function source(scope: typeof open, title: string, recordOwner: Actor) {
    const item = await makeWorkItem(db, {
      scopeId: scope.id,
      ownerId: member.userId,
      title: `${title}任务`,
    });
    const [record] = await db
      .insert(workRecords)
      .values({
        ownerId: recordOwner.userId,
        workItemId: item.id,
        workDate: '2026-11-02',
        doneText: `${title}日报正文`,
        createdBy: recordOwner.userId,
        updatedBy: recordOwner.userId,
      })
      .returning();
    const [risk] = await db
      .insert(riskItems)
      .values({ kind: 'issue', handlerId: owner.userId, title: `${title}问题` })
      .returning();
    if (!record || !risk) throw new Error('缺少测试资料');
    await db
      .insert(riskItemLinks)
      .values({ riskItemId: risk.id, workItemId: item.id });
    return { item, record, risk };
  }
  const a = await source(open, '金雀', reader);
  const b = await source(closed, '青葵', member);
  const [need] = await db
    .insert(resourceNeeds)
    .values({ workItemId: a.item.id, kind: '虚构资源' })
    .returning();
  const [dependency] = await db
    .insert(dependencies)
    .values({
      createdBy: owner.userId,
      upstreamId: b.item.id,
      downstreamId: a.item.id,
    })
    .returning();
  if (!need || !dependency) throw new Error('缺少测试条目');
  const release = await makeRelease(db, { rootOwnerId: owner.userId });
  const parent = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: owner.userId,
    title: '白鹭祖先',
  });
  const ref = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: owner.userId,
    title: '白鹭引用',
    parentId: parent.id,
  });
  await db
    .insert(projectReleaseLinks)
    .values({ projectId: open.id, releaseId: release.id });
  await db
    .insert(projectItemRefs)
    .values({ projectId: open.id, workItemId: ref.id });
  return {
    open,
    closed,
    member,
    owner,
    business,
    reader,
    a,
    b,
    ref,
    need,
    dependency,
  };
}
let f: Awaited<ReturnType<typeof fixtures>>;
beforeAll(async () => {
  f = await fixtures();
});

async function session(actor: Actor) {
  const db = testDb();
  const aliases = createAliasMap();
  const ctx = {
    db,
    askerId: actor.userId,
    aliases,
    excludedScopeIds: await externalExcludedScopeIds(db),
  };
  return {
    alias: aliases.toAlias,
    run: (name: string, args: unknown) =>
      executeQaTool(ctx, { id: '调用', name, arguments: JSON.stringify(args) }),
    ctx,
  };
}

test('tools read as the asker and return exactly what the page procedure returns', async () => {
  const s = await session(f.member);
  const page = await callerFor(testDb(), f.member).workItem.get({
    id: f.a.item.id,
  });
  const out = await s.run('work_item', { action: 'get', id: s.alias(page.id) });
  const [row] = JSON.parse(out.content).rows;
  const back = JSON.parse(
    JSON.stringify(row, (_key, value) =>
      typeof value === 'string'
        ? (s.ctx.aliases.fromAlias(value) ?? value)
        : value,
    ),
  );
  const { type, itemType, dependencies: links, ...fields } = back;
  expect(links).toEqual([]);
  expect(type).toBe('work_item');
  expect({ ...fields, type: itemType }).toEqual(
    JSON.parse(JSON.stringify(page)),
  );
  expect(s.ctx.aliases.fromAlias(row.resourceNeeds[0].id)).toBe(f.need.id);
  expect(out.resultIds).toEqual([page.id]);
  expect(out.argIds).toEqual([page.id]);
});

test('a member never gets business fields through any core tool', async () => {
  for (const actor of [f.member, f.business]) {
    const s = await session(actor);
    for (const args of [
      { action: 'get', id: s.alias(f.open.id) },
      { action: 'list', search: f.open.name },
    ]) {
      const out = await s.run('scope', args);
      const [row] = JSON.parse(out.content).rows;
      expect(out.businessScopeIds).toEqual(
        actor === f.business ? [f.open.id] : [],
      );
      expect(out.content).not.toContain('businessScopeIds');
      if (actor === f.member) expect(row).not.toHaveProperty('customerText');
      else expect(row.customerText).toBe(f.open.customerText);
    }
  }
});

test('rows and nested entries from external-disabled scopes are dropped and counted', async () => {
  const s = await session(f.owner);
  for (const [name, args] of [
    ['records', { action: 'list' }],
    ['risks', { action: 'list' }],
    ['work_item', { action: 'get', id: s.alias(f.a.item.id) }],
  ] as const) {
    const out = await s.run(name, args);
    expect(out.excludedScopeIds).toEqual([f.closed.id]);
    expect(out.content).not.toContain('青葵');
    expect(out.content).not.toContain('scopeIds');
    expect(out.resultIds).not.toContain(f.dependency.id);
    expect(out.resultIds.length).toBeGreaterThan(0);
  }
});

test('search only finds scopes, items, records and risks the asker can read', async () => {
  const s = await session(f.reader);
  const hidden = await s.run('search', { keyword: '青葵' });
  expect(JSON.parse(hidden.content).rows).toEqual([]);
  expect(hidden.excludedScopeIds).toEqual([]);
  const visible = await s.run('search', { keyword: '金雀' });
  expect(visible.resultIds.sort()).toEqual(
    [f.open.id, f.a.item.id, f.a.record.id, f.a.risk.id].sort(),
  );
  expect(visible.content).not.toContain('日报正文');
  expect((await s.run('search', { keyword: '白鹭' })).resultIds).toEqual([
    f.ref.id,
  ]);
});

test('tool calls run in a read-only transaction', async () => {
  const s = await session(f.reader);
  let guarded = false;
  const undo = registerQaTool({
    name: 'test_write',
    description: '测试写入',
    args: z.strictObject({}),
    async run(_caller, _args, q) {
      guarded = inTransaction();
      await q
        .update(users)
        .set({ displayName: '不应写入' })
        .where(eq(users.id, f.reader.userId));
      return { rows: [], hasMore: false };
    },
  });
  try {
    expect(JSON.parse((await s.run('test_write', {})).content)).toHaveProperty(
      'error',
    );
    expect(guarded).toBe(true);
    const [reader] = await testDb()
      .select()
      .from(users)
      .where(eq(users.id, f.reader.userId));
    expect(reader?.displayName).toBe('虚构成员');
  } finally {
    undo();
  }
  expect(qaToolSpecs().map((t) => t.name)).not.toContain('test_write');
});

test('invalid arguments, unknown tools and inaccessible objects become error results', async () => {
  const s = await session(f.reader);
  expect((await s.run('scope', { action: 'get' })).content).toBe(
    '{"error":"参数无效"}',
  );
  expect(
    (await executeQaTool(s.ctx, { name: 'scope', id: '调用', arguments: '{' }))
      .content,
  ).toBe('{"error":"参数无效"}');
  expect((await s.run('missing', {})).content).toBe('{"error":"没有这个工具"}');
  expect(
    (await s.run('scope', { action: 'get', id: s.alias(f.closed.id) })).content,
  ).toBe('{"error":"无权访问或对象不存在"}');
  for (const opts of [
    { mustChangePassword: true },
    { mustChangePassword: false, roles: ['admin'] as ['admin'] },
    { status: 'departed' as const },
  ]) {
    const restricted = await session(await makeUser(testDb(), opts));
    expect((await restricted.run('search', { keyword: '金雀' })).content).toBe(
      '{"error":"无权访问或对象不存在"}',
    );
  }
});

test('aliases round-trip and unknown aliases are treated as missing', async () => {
  const s = await session(f.reader);
  expect(s.alias(f.open.id)).toBe('r1');
  expect(
    (await s.run('scope', { action: 'get', id: 'r1' })).resultIds,
  ).toContain(f.open.id);
  for (const id of ['r999', f.open.id])
    expect((await s.run('scope', { action: 'get', id })).content).toBe(
      '{"error":"无权访问或对象不存在"}',
    );
});

test('only visible sources supported by answer review are citable', async () => {
  const s = await session(f.member);
  const undo = registerQaTool({
    name: 'test_nested',
    description: '虚构嵌套资料',
    args: z.strictObject({}),
    async run() {
      return {
        hasMore: false,
        rows: [
          {
            id: f.open.id,
            type: 'scope',
            ownerId: f.owner.userId,
            scopeIds: [f.open.id],
            missing: [
              { id: f.a.item.id, type: 'work_item', scopeIds: [f.open.id] },
              { id: f.b.item.id, type: 'work_item', scopeIds: [f.closed.id] },
              { id: f.member.userId, type: 'user', scopeIds: [] },
            ],
          },
        ],
      };
    },
  });
  try {
    const out = await s.run('test_nested', {});
    expect(out.resultIds.sort()).toEqual([f.open.id, f.a.item.id].sort());
    expect(out.sourceScopes).toEqual({
      [f.open.id]: [f.open.id],
      [f.a.item.id]: [f.open.id],
    });
    expect(out.content).not.toContain('sourceScopes');
    expect(JSON.parse(out.content).rows[0].missing).toEqual([
      { id: s.alias(f.a.item.id), type: 'work_item' },
      { id: s.alias(f.member.userId), type: 'user' },
    ]);
  } finally {
    undo();
  }
});

test('people rejects listGroups and returns the directory group name through listUsers', async () => {
  const db = testDb(),
    manager = await makeUser(db, {
      mustChangePassword: false,
      roles: ['team_manager'],
    });
  const [group] = await db
    .insert(groups)
    .values({ name: '虚构目录小组', leaderId: manager.userId })
    .returning();
  expect.assert(group);
  const member = await makeUser(db, {
    groupId: group.id,
    mustChangePassword: false,
  });
  const outsider = await session(f.reader);
  const otherGroup = await outsider.run('people', {
    action: 'listUsers',
    id: outsider.alias(member.userId),
  });
  expect(JSON.parse(otherGroup.content).rows[0]).not.toHaveProperty(
    'groupName',
  );
  expect(
    (await callerFor(db, manager).org.listUsers({ id: member.userId }))
      .items[0],
  ).not.toHaveProperty('groupName');
  expect(JSON.parse(otherGroup.content).rows[0].groupId).toBe(
    outsider.alias(group.id),
  );
  // 此人可以作为组长打开另一组成员档案，但自己没有加入该组。
  await db
    .update(groups)
    .set({ leaderId: f.reader.userId })
    .where(eq(groups.id, group.id));
  const profile = await outsider.run('people', {
    action: 'memberProfile',
    userId: outsider.alias(member.userId),
  });
  expect(JSON.parse(profile.content).rows[0]).toMatchObject({
    groupId: outsider.alias(group.id),
  });
  expect(profile.content).not.toContain(group.name);
  const s = await session(manager);
  const managed = await s.run('people', {
    action: 'listUsers',
    id: s.alias(member.userId),
  });
  expect(JSON.parse(managed.content).rows[0].groupName).toBe(group.name);
  const rejected = await s.run('people', { action: 'listGroups' });
  expect.soft(JSON.parse(rejected.content)).toEqual({ error: '参数无效' });
  const directory = await session(member);
  const listed = await directory.run('people', {
    action: 'listUsers',
    id: directory.alias(member.userId),
  });
  expect(JSON.parse(listed.content).rows[0]).toMatchObject({
    groupName: group.name,
  });
  for (const field of ['leaderId', 'version', 'canMarkDeparted'])
    expect(JSON.parse(listed.content).rows[0]).not.toHaveProperty(field);
  expect(listed.resultIds).toEqual([]);
  expect(rejected.sourceScopes).toEqual({});
});

test('source snapshots propagate through citations and merge repeated IDs without mixing sibling rows', async () => {
  const s = await session(f.member);
  const a = f.open.id,
    b = f.ref.scopeId,
    c = f.closed.id;
  const parent = f.a.item.id,
    first = f.a.record.id,
    second = f.ref.id;
  const undo = registerQaTool({
    name: 'test_provenance',
    description: '虚构嵌套结果',
    args: z.strictObject({}),
    async run() {
      return {
        hasMore: false,
        rows: [
          {
            scopeIds: [a],
            citation: { id: parent, type: 'work_item', scopeIds: [] },
            parts: [
              { scopeIds: [b], id: first, type: 'record' },
              { scopeIds: [c], id: f.b.item.id, type: 'work_item' },
            ],
          },
          { scopeIds: [b], id: second, type: 'work_item' },
          { scopeIds: [], id: first, type: 'record' },
        ],
      };
    },
  });
  try {
    const out = await s.run('test_provenance', {});
    expect(out.sourceScopes).toEqual({
      [parent]: [a, b],
      [first]: [a, b],
      [second]: [b],
    });
    expect(out.resultIds.sort()).toEqual([parent, first, second].sort());
  } finally {
    undo();
  }
});

test('a source two levels deep inherits the top row and intermediate export requirements', async () => {
  const s = await session(f.member);
  const middle = await makeProject(testDb(), { rootOwnerId: f.owner.userId });
  const undo = registerQaTool({
    name: 'test_nested_scopes',
    description: '虚构分层投影',
    args: z.strictObject({}),
    async run() {
      return {
        hasMore: false,
        rows: [
          {
            scopeIds: [f.open.id],
            [fieldScopes]: [f.ref.scopeId],
            groups: [
              {
                scopeIds: [middle.id],
                entries: [{ id: f.a.item.id, type: 'work_item', scopeIds: [] }],
              },
            ],
          },
        ],
      };
    },
  });
  try {
    const out = await s.run('test_nested_scopes', {});
    expect(out.resultIds).toEqual([f.a.item.id]);
    expect(out.sourceScopes[f.a.item.id]?.slice().sort()).toEqual(
      [f.open.id, f.ref.scopeId, middle.id].sort(),
    );
  } finally {
    undo();
  }
});

test('lists page at 50 rows and report hasMore', async () => {
  const s = await session(f.member);
  await testDb()
    .insert(workRecords)
    .values(
      Array.from({ length: 51 }, (_, i) => ({
        ownerId: f.member.userId,
        workDate: '2026-11-03',
        doneText: `虚构记录${i}`,
        createdBy: f.member.userId,
        updatedBy: f.member.userId,
      })),
    );
  const args = { action: 'list', dateFrom: '2026-11-03', dateTo: '2026-11-03' };
  const first = await s.run('records', args);
  const page = JSON.parse(first.content);
  expect(page.rows).toHaveLength(50);
  expect(page.hasMore).toBe(true);
  expect(s.ctx.aliases.fromAlias(page.nextPage.cursor)).toBeUndefined();
  const last = await s.run('records', { ...args, ...page.nextPage });
  expect(JSON.parse(last.content)).toMatchObject({
    hasMore: false,
    rows: [{ type: 'record' }],
  });
  expect(new Set([...first.resultIds, ...last.resultIds]).size).toBe(51);
});

test('profile task cards with identical projections keep only the externally allowed entry', async () => {
  const original = center.memberProfile;
  const reordered = vi
    .spyOn(center, 'memberProfile')
    .mockImplementation(async (...args) => {
      const profile = await original(...args);
      profile.tasks.items.reverse();
      return profile;
    });
  try {
    const title = '同名任务卡';
    for (const scope of [f.open, f.closed])
      await makeWorkItem(testDb(), {
        scopeId: scope.id,
        ownerId: f.member.userId,
        title,
      });
    const s = await session(f.member);
    const out = await s.run('people', {
      action: 'memberProfile',
      userId: s.alias(f.member.userId),
      section: 'tasks',
    });
    const [profile] = JSON.parse(out.content).rows;
    expect(
      profile.tasks.filter((task: { title: string }) => task.title === title),
    ).toHaveLength(1);
    expect(out.excludedScopeIds).toEqual([f.closed.id]);
    expect(out.content).not.toContain('青葵任务');
  } finally {
    reordered.mockRestore();
  }
});

test('referenced release items are excluded in scope items, search, plans and record feedback', async () => {
  const db = testDb();
  const release = await makeRelease(db, { rootOwnerId: f.owner.userId });
  const item = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: f.member.userId,
    title: '黑鹳引用资料',
  });
  await db.insert(projectReleaseLinks).values(
    [f.closed, f.open].map((p) => ({
      projectId: p.id,
      releaseId: release.id,
    })),
  );
  await db
    .insert(projectItemRefs)
    .values(
      [f.closed, f.open].map((p) => ({ projectId: p.id, workItemId: item.id })),
    );
  const caller = callerFor(db, f.member, crypto.randomUUID());
  await caller.plan.create({
    workItemId: item.id,
    weekStart: '2026-11-01',
    detail: '黑鹳计划',
  });
  const s = await session(f.member);
  for (const [name, args] of [
    ['scope', { action: 'items', id: s.alias(f.open.id) }],
    ['search', { keyword: '黑鹳' }],
    ['records', { action: 'listMine', weekStart: '2026-11-01' }],
    ['records', { action: 'getDay', recordId: s.alias(f.b.record.id) }],
  ] as const) {
    const out = await s.run(name, args);
    expect(out.excludedScopeIds).toEqual([f.closed.id]);
    expect(out.resultIds).not.toContain(item.id);
    expect(out.content).not.toContain('黑鹳');
  }
});

test('a filtered last row yields only a run-local pagination token', async () => {
  const s = await session(f.owner);
  const [hidden, visible] = await testDb()
    .insert(workRecords)
    .values(
      [f.closed, f.open].map((scope, i) => ({
        id: `11111111-0000-4000-8000-00000000000${i}`,
        ownerId: f.owner.userId,
        scopeId: scope.id,
        createdBy: f.owner.userId,
        updatedBy: f.owner.userId,
        workDate: '2026-11-04',
        doneText: '翻页边界',
      })),
    )
    .returning();
  if (!hidden || !visible) throw new Error('缺少测试日报');
  const args = {
    action: 'list',
    limit: 1,
    dateFrom: '2026-11-04',
    dateTo: '2026-11-04',
  };
  const first = await s.run('records', args);
  expect(first.excludedScopeIds).toEqual([f.closed.id]);
  const { rows, hasMore, nextPage } = JSON.parse(first.content);
  expect(rows).toEqual([]);
  expect(hasMore).toBe(true);
  expect(typeof nextPage.cursor).toBe('string');
  expect(s.ctx.aliases.fromAlias(nextPage.cursor)).toBeUndefined();
  const second = await s.run('records', { ...args, ...nextPage });
  expect(second.resultIds).toEqual([visible.id]);
  expect(second.argIds).not.toContain(hidden.id);
  for (const cursor of [nextPage.cursor, 'p9999']) {
    const fresh = await session(f.owner);
    expect((await fresh.run('records', { ...args, cursor })).content).toBe(
      '{"error":"参数无效"}',
    );
  }
});

async function referencedFamily(restrict: 'parent' | 'leaf') {
  const db = testDb();
  const release = await makeRelease(db, { rootOwnerId: f.owner.userId });
  const parent = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: f.owner.userId,
  });
  const child = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: f.owner.userId,
    parentId: parent.id,
  });
  const leaf = await makeWorkItem(db, {
    scopeId: release.id,
    ownerId: f.owner.userId,
    parentId: child.id,
  });
  await db
    .insert(projectReleaseLinks)
    .values({ projectId: f.closed.id, releaseId: release.id });
  await db.insert(projectItemRefs).values({
    projectId: f.closed.id,
    workItemId: restrict === 'parent' ? parent.id : leaf.id,
  });
  return { parent, child, leaf, release };
}

test('a readable child omits an external-disabled or unreadable parent', async () => {
  const { parent, child } = await referencedFamily('parent');
  const s = await session(f.owner);
  const out = await s.run('work_item', {
    action: 'get',
    id: s.alias(child.id),
  });
  const [row] = JSON.parse(out.content).rows;
  expect(row.id).toBe(s.alias(child.id));
  expect(row).not.toHaveProperty('parentId');
  expect(row.progress).toBe(0);
  expect(out.excludedScopeIds).toEqual([f.closed.id]);
  expect(out.resultIds).not.toContain(parent.id);
  const reader = await session(f.reader);
  const referenced = await reader.run('work_item', {
    action: 'get',
    id: reader.alias(f.ref.id),
  });
  expect(JSON.parse(referenced.content).rows[0]).not.toHaveProperty('parentId');
});

test('tree-derived progress is absent when even a deeper descendant is excluded', async () => {
  const { parent, leaf, release } = await referencedFamily('leaf');
  const s = await session(f.owner);
  for (const status of ['todo', 'done'] as const) {
    await testDb()
      .update(workItems)
      .set({ status })
      .where(eq(workItems.id, leaf.id));
    const raw = await callerFor(testDb(), f.owner).workItem.get({
      id: parent.id,
    });
    expect(raw.progress).toBe(status === 'done' ? 100 : 0);
    const result = await s.run('work_item', {
      action: 'get',
      id: s.alias(parent.id),
    });
    expect(JSON.parse(result.content).rows[0]).not.toHaveProperty('progress');
    expect(result.excludedScopeIds).toEqual([f.closed.id]);
  }
  const out = await s.run('work_item', {
    action: 'tree',
    scopeId: s.alias(release.id),
  });
  expect(
    JSON.parse(out.content).rows.every((row: object) => !('progress' in row)),
  ).toBe(true);
  const other = await makeProject(testDb(), { rootOwnerId: f.owner.userId });
  await testDb()
    .insert(projectReleaseLinks)
    .values({ projectId: other.id, releaseId: release.id });
  await testDb()
    .update(projectItemRefs)
    .set({ projectId: other.id })
    .where(eq(projectItemRefs.workItemId, leaf.id));
  const exported = await s.run('work_item', {
    action: 'get',
    id: s.alias(parent.id),
  });
  expect(JSON.parse(exported.content).rows[0]).toHaveProperty('progress');
  expect(exported.sourceScopes?.[parent.id]).toContain(other.id);
});

test('a parent omitted because of its replacement cannot be used as a parent reference', async () => {
  const db = testDb();
  const parent = await makeWorkItem(db, {
    scopeId: f.open.id,
    ownerId: f.owner.userId,
    status: 'cancelled',
    cancelReason: '虚构替换',
    replacedById: f.b.item.id,
  });
  const child = await makeWorkItem(db, {
    scopeId: f.open.id,
    ownerId: f.owner.userId,
    parentId: parent.id,
  });
  const s = await session(f.owner);
  const parentOut = await s.run('work_item', {
    action: 'get',
    id: s.alias(parent.id),
  });
  expect(JSON.parse(parentOut.content).rows).toEqual([]);
  const childOut = await s.run('work_item', {
    action: 'get',
    id: s.alias(child.id),
  });
  expect(JSON.parse(childOut.content).rows[0]).not.toHaveProperty('parentId');
});

test('search reaches item 201 across the 200-candidate boundary', async () => {
  const db = testDb();
  const scope = await makeProject(db, { rootOwnerId: f.owner.userId });
  const items = await db
    .insert(workItems)
    .values(
      Array.from({ length: 201 }, (_, i) => ({
        title: `查找边界${i}`,
        scopeId: scope.id,
        ownerId: f.owner.userId,
        type: 'task' as const,
      })),
    )
    .returning({ id: workItems.id });
  const s = await session(f.owner);
  let nextPage = {};
  const found: string[] = [];
  for (let i = 0; i < 5; i++) {
    const result = await s.run('search', { keyword: '查找边界', ...nextPage });
    const page = JSON.parse(result.content);
    found.push(...result.resultIds);
    expect(page.hasMore).toBe(i < 4);
    nextPage = page.nextPage;
  }
  expect(found.sort()).toEqual(items.map((item) => item.id).sort());
  const treeArgs = { action: 'tree', scopeId: s.alias(scope.id) };
  const tree = JSON.parse((await s.run('work_item', treeArgs)).content);
  expect(Object.values(tree.nextPage)).toEqual([expect.any(String)]);
  const nextTree = JSON.parse(
    (await s.run('work_item', { ...treeArgs, ...tree.nextPage })).content,
  );
  expect(nextTree.rows).toHaveLength(50);
  expect(nextTree.rows[0].id).not.toBe(tree.rows[0].id);
});

test('an imported text ID is invalid as either a database ID or a search cursor', async () => {
  const item = await makeWorkItem(testDb(), {
    scopeId: f.open.id,
    ownerId: f.owner.userId,
    source: 'oa',
    sourceId: 'task-root',
  });
  const s = await session(f.owner);
  const { sourceId } = JSON.parse(
    (await s.run('work_item', { action: 'get', id: s.alias(item.id) })).content,
  ).rows[0];
  expect(s.ctx.aliases.fromAlias(sourceId)).toBe('task-root');
  expect(
    (
      await s.run('search', {
        keyword: '查找',
        afterType: 'scope',
        cursor: sourceId,
      })
    ).content,
  ).toBe('{"error":"参数无效"}');
  expect(
    (await s.run('work_item', { action: 'get', id: sourceId })).content,
  ).toBe('{"error":"参数无效"}');
  let calls = 0;
  const undo = registerQaTool({
    name: 'test_bad_cursor',
    description: '虚构游标',
    args: z.object({ cursor: z.string().optional() }),
    async run() {
      calls++;
      return { rows: [], hasMore: true, nextPage: { cursor: 'task-root' } };
    },
  });
  try {
    const page = JSON.parse((await s.run('test_bad_cursor', {})).content);
    expect((await s.run('test_bad_cursor', page.nextPage)).content).toBe(
      '{"error":"参数无效"}',
    );
    expect(calls).toBe(1);
  } finally {
    undo();
  }
});

test('only business rejections become tool errors and internal failures retain their identity', async () => {
  const s = await session(f.member);
  const internal = new TRPCError({
    code: 'INTERNAL_SERVER_ERROR',
    cause: new Error('虚构查询故障'),
  });
  const invalid = new TRPCError({
    code: 'BAD_REQUEST',
    cause: new AppError('VALIDATION', '虚构参数错误'),
  });
  const undo = registerQaTool({
    name: 'test_errors',
    description: '虚构异常',
    args: z.object({ invalid: z.boolean() }),
    async run(_caller, args) {
      throw args.invalid ? invalid : internal;
    },
  });
  try {
    await expect(s.run('test_errors', { invalid: false })).rejects.toBe(
      internal,
    );
    expect((await s.run('test_errors', { invalid: true })).content).toBe(
      '{"error":"参数无效"}',
    );
  } finally {
    undo();
  }
});

test('work item audit snapshots expose only readable, exportable work item references', async () => {
  const db = testDb();
  const release = await makeRelease(db, { rootOwnerId: f.owner.userId });
  const makeRelated = () =>
    makeWorkItem(db, { scopeId: release.id, ownerId: f.owner.userId });
  const parent = await makeRelated();
  const replacement = await makeRelated();
  const api = () => callerFor(db, f.owner, crypto.randomUUID()).workItem;
  const child = await api().create({
    type: 'task',
    title: '虚构子项',
    ownerId: f.owner.userId,
    scopeId: release.id,
    parentId: parent.id,
    resourceNeeds: [{ kind: '设备', description: '虚构需求' }],
  });
  await api().cancel({
    id: child.id,
    expectedVersion: child.version,
    reason: '虚构取消',
    replacedById: replacement.id,
  });
  await db.insert(projectReleaseLinks).values(
    [f.open, f.closed].map((p) => ({
      projectId: p.id,
      releaseId: release.id,
    })),
  );
  await db
    .insert(projectItemRefs)
    .values({ projectId: f.open.id, workItemId: child.id });
  const readerApi = callerFor(db, f.reader).workItem;
  await expect(readerApi.get({ id: parent.id })).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
  const page = await readerApi.history({ id: child.id });
  expect(
    page.items.find((row) => row.action === 'workItem.create')?.after,
  ).toMatchObject({ parentId: parent.id });
  expect(
    page.items.find((row) => row.action === 'workItem.cancel'),
  ).toMatchObject({
    before: { parentId: parent.id },
    after: { parentId: parent.id, replacedById: replacement.id },
  });
  async function history(actor: Actor) {
    const s = await session(actor);
    const out = await s.run('work_item', {
      action: 'history',
      id: s.alias(child.id),
    });
    const rows = JSON.parse(out.content).rows;
    const find = (action: string) =>
      rows.find((row: { action: string }) => row.action === action);
    expect(out.resultIds).toEqual([child.id]);
    return {
      s,
      out,
      created: find('workItem.create'),
      cancelled: find('workItem.cancel'),
    };
  }
  const owner = await history(f.owner);
  expect(owner.cancelled.after).toMatchObject({
    parentId: owner.s.alias(parent.id),
    replacedById: owner.s.alias(replacement.id),
  });
  function expectRedacted({
    created,
    cancelled,
  }: Awaited<ReturnType<typeof history>>) {
    expect(created.after).toMatchObject({
      title: '虚构子项',
      resourceNeeds: [{ description: '虚构需求' }],
    });
    for (const snapshot of [created.after, cancelled.before, cancelled.after])
      expect(snapshot).not.toHaveProperty('parentId');
    expect(cancelled.after).not.toHaveProperty('replacedById');
  }
  const reader = await history(f.reader);
  expectRedacted(reader);
  expect(reader.created.after.resourceNeeds[0].workItemId).toBe(
    reader.s.alias(child.id),
  );
  await db.insert(projectItemRefs).values(
    [parent, replacement].map((item) => ({
      projectId: f.closed.id,
      workItemId: item.id,
    })),
  );
  const restricted = await history(f.owner);
  expectRedacted(restricted);
  expect(restricted.out.excludedScopeIds).toEqual([f.closed.id]);
});

test('feedback exposes only record comments even while the asker leads the group and after that role is removed', async () => {
  const db = testDb();
  const [group] = await db
    .insert(groups)
    .values({ name: '虚构反馈小组', leaderId: f.owner.userId })
    .returning();
  if (!group) throw new Error('缺少测试小组');
  const author = await makeUser(db, {
    mustChangePassword: false,
    groupId: group.id,
  });
  const day = { ownerId: author.userId, date: '2026-11-05' };
  const [record] = await db
    .insert(workRecords)
    .values({
      ownerId: author.userId,
      scopeId: f.open.id,
      workDate: day.date,
      doneText: '虚构当天唯一日报',
      createdBy: author.userId,
      updatedBy: author.userId,
    })
    .returning();
  if (!record) throw new Error('缺少测试日报');
  const recordId = record.id;
  const feedback = () => callerFor(db, f.owner, crypto.randomUUID()).feedback;
  await feedback().commentDay({ ...day, text: '只给整天读者的留言' });
  await feedback().toggleReaction({ ...day, emoji: '👍' });
  await feedback().commentRecord({
    recordId,
    text: '单条日报下的留言',
  });
  const page = await feedback().getDay(day);
  expect(page.comments).toMatchObject([{ text: '只给整天读者的留言' }]);
  expect(page.reactions).toContainEqual({
    emoji: '👍',
    active: true,
    mine: true,
  });
  const s = await session(f.owner);
  const dayArgs = {
    action: 'getDay',
    ownerId: s.alias(author.userId),
    date: day.date,
  };
  async function checkTool() {
    const wholeDay = await s.run('records', dayArgs);
    expect(JSON.parse(wholeDay.content)).toEqual({ error: '参数无效' });
    expect(wholeDay.resultIds).toEqual([]);
    const single = await s.run('records', {
      action: 'getDay',
      recordId: s.alias(recordId),
    });
    expect(JSON.parse(single.content).rows).toMatchObject([
      {
        comments: [{ text: '单条日报下的留言' }],
        citations: [{ type: 'record', id: s.alias(recordId) }],
      },
    ]);
    expect(single.content).not.toContain('只给整天读者的留言');
    expect(single.content).not.toContain('reactions');
    expect(single.resultIds).toEqual([recordId]);
  }
  await checkTool();
  await db
    .update(groups)
    .set({ leaderId: null })
    .where(eq(groups.id, group.id));
  await expect(feedback().getDay(day)).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
  expect((await feedback().getDay({ recordId })).comments).toMatchObject([
    { text: '单条日报下的留言' },
  ]);
  await checkTool();
});
