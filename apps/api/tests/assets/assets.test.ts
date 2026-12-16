import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { beforeEach, expect, test } from 'vitest';
import { auditEvents } from '../../src/core/schema.js';
import {
  assetReviewers,
  assetsForIntake,
  similarAssets,
} from '../../src/modules/assets/service.js';
import { users } from '../../src/modules/org/schema.js';
import { scopes } from '../../src/modules/scopes/schema.js';
import { agentSuggestions } from '../../src/modules/suggestions/schema.js';
import { ownerDb, testAgentDb, testDb } from '../helpers/db.js';
import { makeUser } from '../helpers/factory.js';
import { fixture } from '../records/fixture.js';

let f: Awaited<ReturnType<typeof fixture>>;
let evidenceId: string;
let assetName: string;
const candidate = () => ({
  name: assetName,
  category: '软件模块',
  purpose: '解析虚构设备的报文',
  scenarios: '下一个项目用它接入虚构设备',
  sourceScopeId: f.scope.id,
  sourceWorkItemId: f.task.id,
  evidenceIds: [evidenceId, f.task.id],
});
const approval = () => ({
  status: 'reusable' as const,
  productId: f.scope.productId,
  locationText: '人工填写的虚构成果位置',
  verificationText: '虚构协议测试通过',
  maturity: '经虚构项目验证',
  reuseText: '团队内部复用',
  confidentialityChecked: true,
});
async function propose(patch: Record<string, unknown> = {}, key?: string) {
  return f.api(f.owner, key).asset.propose({ ...candidate(), ...patch });
}
async function accept(
  patch: Record<string, unknown> = {},
  content: Record<string, unknown> = {},
) {
  const s = await propose(content);
  await f.api(f.root).suggestion.decide({
    id: s.id,
    expectedVersion: 1,
    action: 'accept_adjusted',
    reason: '虚构审核通过',
    adjusted: { ...approval(), ...patch },
  });
  const result = await f
    .api()
    .asset.list({ q: String(content.name ?? candidate().name) });
  const row = result.items.find(
    (r) => r.name === (content.name ?? candidate().name),
  );
  if (!row) throw new Error('未建立正式资产');
  return f.api().asset.get({ id: row.id });
}
async function inaccessible(p: Promise<unknown>) {
  await expect(p).rejects.toMatchObject({
    code: 'FORBIDDEN',
    cause: { code: 'INACCESSIBLE' },
  });
}
beforeEach(async () => {
  f = await fixture(testDb());
  assetName = `虚构协议解析模块-${randomUUID()}`;
  evidenceId = (await f.create()).id;
});

test('AT-03: a proposed asset waits as a candidate; the source root owner confirms it', async () => {
  const s = await propose({}, randomUUID());
  expect((await f.api().asset.list({ q: candidate().name })).items).toEqual([]);
  const shown = await f.api(f.root).suggestion.get({ id: s.id });
  expect(shown).toMatchObject({
    kind: 'asset_candidate',
    status: 'pending',
    content: candidate(),
  });
  await inaccessible(f.api(f.leader).suggestion.get({ id: s.id }));
  await f.api(f.root).suggestion.decide({
    id: s.id,
    expectedVersion: 1,
    action: 'accept_adjusted',
    reason: '虚构确认',
    adjusted: approval(),
  });
  const row = (await f.api().asset.list({ q: candidate().name })).items[0];
  expect(row).toMatchObject({
    name: candidate().name,
    status: 'reusable',
    version: 1,
  });
  const detail = await f.api(f.root).asset.get({ id: row?.id ?? '' });
  expect(detail).toMatchObject({
    locationText: '人工填写的虚构成果位置',
    ownerId: f.root.userId,
    reviews: [
      expect.objectContaining({
        reviewerId: f.root.userId,
        fromStatus: null,
        toStatus: 'reusable',
      }),
    ],
  });
  expect(
    await testDb()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, detail.id)),
  ).toEqual([
    expect.objectContaining({
      action: 'asset.accept',
      before: null,
      actorId: f.root.userId,
    }),
  ]);
});

test('all members see confirmed assets; the source scope name shows only to those who can read it', async () => {
  const row = await accept();
  const visible = await f.api(f.root).asset.get({ id: row.id });
  expect(visible.sourceScope).toMatchObject({
    id: f.scope.id,
    name: f.scope.name,
  });
  expect(visible.sourceWorkItem).toMatchObject({
    id: f.task.id,
    title: f.task.title,
  });
  const hidden = await f.api(f.outsider).asset.get({ id: row.id });
  expect(hidden.sourceScope).toBeNull();
  expect(hidden.sourceWorkItem).toBeNull();
  expect(hidden.evidence).toEqual([
    { restricted: true, text: '依据来自一条你无权查看的记录' },
    { restricted: true, text: '依据来自一条你无权查看的记录' },
  ]);
  const serialized = JSON.stringify(hidden);
  for (const secret of [
    f.scope.id,
    f.scope.name,
    f.task.id,
    f.task.title,
    evidenceId,
  ])
    expect(serialized).not.toContain(secret);
  const list = await f.api(f.outsider).asset.list({ q: candidate().name });
  expect(list.items).toHaveLength(1);
  expect(JSON.stringify(list)).not.toContain(f.scope.id);
  await inaccessible(f.api().asset.get({ id: randomUUID() }));
});

test('restricted requires restrictions text', async () => {
  const s = await propose();
  for (const restrictions of [undefined, '', '   ']) {
    await expect(
      f.api(f.root).suggestion.decide({
        id: s.id,
        expectedVersion: 1,
        action: 'accept_adjusted',
        reason: '',
        adjusted: {
          ...approval(),
          status: 'restricted',
          restrictionsText: restrictions,
        },
      }),
    ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  }
  expect((await f.api().asset.list({ q: assetName })).items).toEqual([]);
  const row = await accept({ status: 'recorded' });
  await expect(
    f.api(f.root).asset.review({
      id: row.id,
      expectedVersion: 1,
      toStatus: 'restricted',
      note: '虚构限制审核',
      restrictions: ' ',
      confidentialityChecked: true,
    }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  await f.api(f.root).asset.review({
    id: row.id,
    expectedVersion: 1,
    toStatus: 'restricted',
    note: '虚构限制审核',
    restrictions: '仅限虚构内部项目',
    confidentialityChecked: true,
  });
  expect(await f.api().asset.get({ id: row.id })).toMatchObject({
    status: 'restricted',
    restrictionsText: '仅限虚构内部项目',
  });
  expect(
    (await assetsForIntake(testDb())).find((a) => a.id === row.id),
  ).toEqual({
    id: row.id,
    name: assetName,
    productId: f.scope.productId,
    status: 'restricted',
    restrictions: '仅限虚构内部项目',
  });
});

test('only reviewers move an asset to reusable; the agent role cannot', async () => {
  const row = await accept({ status: 'pending_verification' });
  const input = {
    id: row.id,
    expectedVersion: 1,
    toStatus: 'reusable' as const,
    note: '虚构复用审核',
    confidentialityChecked: true,
  };
  await inaccessible(f.api().asset.review(input));
  await inaccessible(f.api(f.manager).asset.review(input));
  for (const statement of [
    sql`update assets set status = 'reusable' where id = ${row.id}`,
    sql`insert into assets (name, category, purpose, scenarios, owner_id) values ('虚构非法资产', '', '', '', ${f.owner.userId})`,
    sql`insert into asset_reviews (asset_id, reviewer_id, to_status, note) values (${row.id}, ${f.owner.userId}, 'reusable', '虚构非法审核')`,
    sql`update asset_reviews set note = '虚构修改' where asset_id = ${row.id}`,
    sql`delete from assets where id = ${row.id}`,
    sql`delete from asset_reviews where asset_id = ${row.id}`,
  ])
    await expect(testAgentDb().execute(statement)).rejects.toThrow(
      /permission denied/,
    );
  expect(
    (
      await testAgentDb().execute(
        sql`select id from assets where id = ${row.id}`,
      )
    ).rows,
  ).toHaveLength(1);
  await f.api(f.root).asset.review(input);
  expect(await f.api().asset.get({ id: row.id })).toMatchObject({
    status: 'reusable',
    version: 2,
  });
});

test('status changes append to asset_reviews', async () => {
  const row = await accept({ status: 'recorded' });
  await f.api(f.root).asset.review({
    id: row.id,
    expectedVersion: 1,
    toStatus: 'pending_verification',
    note: '需要补充虚构验证',
    confidentialityChecked: true,
  });
  const detail = await f.api().asset.get({ id: row.id });
  expect(detail.reviews).toEqual([
    expect.objectContaining({ fromStatus: null, toStatus: 'recorded' }),
    expect.objectContaining({
      fromStatus: 'recorded',
      toStatus: 'pending_verification',
      note: '需要补充虚构验证',
    }),
  ]);
  for (const statement of [
    sql`update asset_reviews set note = '篡改' where asset_id = ${row.id}`,
    sql`delete from asset_reviews where asset_id = ${row.id}`,
  ])
    await expect(ownerDb().execute(statement)).rejects.toThrow(/append-only/);
});

test('replacing keeps the history link both ways', async () => {
  const old = await accept();
  const replacement = await accept(
    {},
    { name: `虚构新版协议解析模块-${assetName}` },
  );
  await f
    .api(f.root)
    .asset.replace({ id: old.id, byId: replacement.id, expectedVersion: 1 });
  expect(await f.api().asset.get({ id: old.id })).toMatchObject({
    status: 'deprecated',
    replacedById: replacement.id,
    version: 2,
    replacedBy: {
      id: replacement.id,
      name: `虚构新版协议解析模块-${assetName}`,
    },
  });
  expect((await f.api().asset.get({ id: replacement.id })).replaces).toEqual([
    expect.objectContaining({ id: old.id, name: candidate().name }),
  ]);
  await expect(
    f.api(f.root).asset.replace({
      id: replacement.id,
      byId: old.id,
      expectedVersion: 1,
    }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  await expect(
    f.api(f.root).asset.replace({
      id: replacement.id,
      byId: replacement.id,
      expectedVersion: 1,
    }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
});

test('similar assets are shown when proposing a duplicate name', async () => {
  const row = await accept();
  const key = randomUUID();
  const first = await propose({}, key);
  expect(first.similarAssets).toEqual([
    { id: row.id, name: candidate().name, status: 'reusable' },
  ]);
  expect(await propose({}, key)).toEqual(first);
  expect(await similarAssets(testDb(), assetName)).toEqual(first.similarAssets);
  expect(await similarAssets(testDb(), ' ')).toEqual([]);
  expect(
    await testDb()
      .select()
      .from(agentSuggestions)
      .where(eq(agentSuggestions.id, first.id)),
  ).toHaveLength(1);
});

test('assets list groups by product', async () => {
  const row = await accept();
  const other = await accept(
    { productId: null },
    { name: `虚构未归类工具-${assetName}` },
  );
  const list = await f.api().asset.list({ q: assetName });
  expect(list.groups).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        productId: f.scope.productId,
        productName: '虚构产品',
        assets: [expect.objectContaining({ id: row.id })],
      }),
      expect.objectContaining({
        productId: null,
        productName: '未归类',
        assets: [expect.objectContaining({ id: other.id })],
      }),
    ]),
  );
  expect(
    (
      await f.api().asset.list({
        productId: f.scope.productId ?? undefined,
        status: 'reusable',
      })
    ).items,
  ).toEqual([expect.objectContaining({ id: row.id })]);
  expect(
    (await f.api().asset.list({ q: '接入虚构设备', limit: 1 })).nextCursor,
  ).toBeTruthy();
});

test('approval and review require confidentiality checks and preserve stale versions', async () => {
  const s = await propose();
  for (const adjusted of [
    { status: 'reusable' },
    { confidentialityChecked: true },
  ]) {
    await expect(
      f.api(f.root).suggestion.decide({
        id: s.id,
        expectedVersion: 1,
        action: 'accept_adjusted',
        reason: '',
        adjusted,
      }),
    ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  }
  const row = await accept({ status: 'recorded' });
  await expect(
    f.api(f.root).asset.review({
      id: row.id,
      expectedVersion: 1,
      toStatus: 'reusable',
      note: '',
    }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  await f.api(f.root).asset.review({
    id: row.id,
    expectedVersion: 1,
    toStatus: 'reusable',
    note: '',
    confidentialityChecked: true,
  });
  await expect(
    f.api(f.root).asset.review({
      id: row.id,
      expectedVersion: 1,
      toStatus: 'deprecated',
      note: '',
      confidentialityChecked: true,
    }),
  ).rejects.toMatchObject({ cause: { code: 'STALE_VERSION' } });
  expect((await f.api().asset.get({ id: row.id })).reviews).toHaveLength(2);
});

test('reviewers follow current roots and fall back to active managers without a source', async () => {
  expect(await assetReviewers(testDb(), f.scope.id)).toEqual([f.root.userId]);
  const s = await propose();
  await testDb()
    .update(scopes)
    .set({ rootOwnerId: f.member.userId })
    .where(eq(scopes.id, f.scope.id));
  await inaccessible(f.api(f.root).suggestion.get({ id: s.id }));
  expect((await f.api(f.member).suggestion.get({ id: s.id })).canDecide).toBe(
    true,
  );
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.member.userId));
  expect((await f.api(f.manager).suggestion.get({ id: s.id })).canDecide).toBe(
    true,
  );
  const noSource = await propose({
    sourceScopeId: null,
    sourceWorkItemId: null,
    evidenceIds: [],
  });
  await f.api(f.manager).suggestion.decide({
    id: noSource.id,
    expectedVersion: 1,
    action: 'accept_adjusted',
    reason: '',
    adjusted: approval(),
  });
  const departed = await makeUser(testDb(), {
    status: 'departed',
    mustChangePassword: false,
  });
  await expect(
    f.api(departed).asset.propose(candidate()),
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
});

test('a departed source root falls back to a manager and audits the actual acting role', async () => {
  const row = await accept({ status: 'recorded' });
  await testDb()
    .update(users)
    .set({ status: 'departed' })
    .where(eq(users.id, f.root.userId));
  expect(await assetReviewers(testDb(), f.scope.id)).toContain(
    f.manager.userId,
  );
  await f.api(f.manager).asset.review({
    id: row.id,
    expectedVersion: 1,
    toStatus: 'reusable',
    note: '',
    confidentialityChecked: true,
  });
  expect(
    await testDb()
      .select()
      .from(auditEvents)
      .where(eq(auditEvents.objectId, row.id)),
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        action: 'asset.review',
        actorId: f.manager.userId,
        actingAs: 'team_manager',
      }),
    ]),
  );
});

test('a candidate cannot hide extra content evidence outside its permission envelope', async () => {
  const s = await propose();
  await testDb()
    .update(agentSuggestions)
    .set({
      content: { ...candidate(), evidenceIds: [randomUUID()] },
    })
    .where(eq(agentSuggestions.id, s.id));
  await inaccessible(f.api(f.root).suggestion.get({ id: s.id }));
});

test('proposing cannot cite inaccessible or mismatched sources or assign a formal status', async () => {
  await inaccessible(f.api(f.outsider).asset.propose(candidate()));
  await inaccessible(propose({ sourceScopeId: randomUUID() }));
  await inaccessible(propose({ sourceScopeId: f.unrelated.id }));
  await inaccessible(propose({ evidenceIds: [randomUUID()] }));
  await expect(
    f.api().asset.propose({ ...candidate(), status: 'reusable' } as never),
  ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
});
