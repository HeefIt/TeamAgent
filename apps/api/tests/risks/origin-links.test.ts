import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { expect, test } from 'vitest';
import { create, update } from '../../src/modules/risks/service.js';
import { scopeMembers } from '../../src/modules/scopes/schema.js';
import { callerFor } from '../helpers/caller.js';
import { testDb } from '../helpers/db.js';
import {
  makeProject,
  makeRelease,
  makeUser,
  makeWorkItem,
} from '../helpers/factory.js';

async function publication() {
  const db = testDb();
  const owner = await makeUser(db, { mustChangePassword: false });
  const api = callerFor(db, owner);
  const release = await makeRelease(db, {
    name: 'V1.0',
    status: 'active',
    rootOwnerId: owner.userId,
  });
  const target = { releaseId: release.id };
  const record = await api.delivery.publishRelease({
    ...target,
    expectedVersion: 1,
    conditionResults: [],
    note: '虚构发布说明',
  });
  const issue = {
    kind: 'issue' as const,
    title: '虚构签收问题',
    handlerId: owner.userId,
  };
  return { db, owner, api, release, target, record, issue };
}

test('AT-16 the release owner links an issue to the V1.0 publication and the publication stays', async () => {
  const { api, release, target, record, issue } = await publication();
  const [before] = await api.delivery.publications(target);
  const risk = await api.risk.create({
    ...issue,
    links: [{ releasePublicationId: record.id.toUpperCase() }],
  });
  expect((await api.risk.get(risk)).links).toMatchObject([
    {
      scopeId: release.id,
      workItemId: null,
      origin: {
        kind: 'release_publication',
        id: record.id,
        label: expect.stringMatching(/V1\.0.*发布记录.*\d{4}-\d{2}-\d{2}/),
      },
    },
  ]);
  expect(await api.delivery.publications(target)).toEqual([
    {
      ...before,
      linkedRisks: [
        {
          ...risk,
          title: issue.title,
          kind: 'issue',
          level: 'L1',
          status: 'open',
        },
      ],
    },
  ]);
});

test('issues link to a milestone closure and a project delivery the same way', async () => {
  const { db, api, owner, issue } = await publication();
  const project = await makeProject(db, {
    rootOwnerId: owner.userId,
    status: 'active',
  });
  const milestone = await makeWorkItem(db, {
    type: 'milestone',
    scopeId: project.id,
    ownerId: owner.userId,
    acceptanceOwnerId: owner.userId,
  });
  const target = { milestoneId: milestone.id };
  const request = await api.milestone.requestClose(target);
  await api.milestone.decideClose({
    requestId: request.id,
    snapshotHash: request.snapshotHash,
    decision: 'confirm',
    conditionResults: [],
  });
  const [closure] = (await api.milestone.closeStatus(target)).history;
  if (!closure) throw new Error('缺少关闭记录');
  await expect(
    api.risk.create({
      ...issue,
      links: [{ milestoneClosureId: closure.id, workItemId: randomUUID() }],
    }),
  ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  const projectTarget = { projectId: project.id };
  const delivery = await api.delivery.recordDelivery({
    ...projectTarget,
    expectedVersion: project.version,
    kind: 'complete',
    customerConclusion: '已签收',
    items: [],
    acknowledgedWarnings: [],
  });
  const [beforeDelivery] = (await api.delivery.listForProject(projectTarget))
    .deliveries;
  const risk = await api.risk.create({
    ...issue,
    links: [
      { scopeId: project.id, workItemId: milestone.id },
      { milestoneClosureId: closure.id },
      { projectDeliveryId: delivery.id },
    ],
  });
  const { links } = await api.risk.get(risk);
  expect(links).toHaveLength(2);
  expect(links).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        scopeId: project.id,
        workItemId: milestone.id,
        origin: expect.objectContaining({
          kind: 'milestone_closure',
          id: closure.id,
          label: expect.stringContaining(milestone.title),
        }),
      }),
      expect.objectContaining({
        scopeId: project.id,
        workItemId: null,
        origin: expect.objectContaining({
          kind: 'project_delivery',
          id: delivery.id,
          label: expect.stringContaining(project.name),
        }),
      }),
    ]),
  );
  await api.risk.judgeBlocking({
    ...risk,
    expectedVersion: 1,
    blocksClosure: true,
  });
  const status = await api.milestone.closeStatus(target);
  const summary = {
    ...risk,
    title: issue.title,
    kind: 'issue',
    level: 'L1',
    status: 'open',
  };
  expect(status.snapshot.risks).toContainEqual(expect.objectContaining(risk));
  expect(status.history).toEqual([{ ...closure, linkedRisks: [summary] }]);
  expect((await api.delivery.listForProject(projectTarget)).deliveries).toEqual(
    [{ ...beforeDelivery, linkedRisks: [summary] }],
  );
});

test('an origin id that does not match the given scope or work item is rejected', async () => {
  const { api, record, issue } = await publication();
  for (const other of [
    { scopeId: randomUUID() },
    { workItemId: randomUUID() },
    { projectDeliveryId: randomUUID() },
  ]) {
    await expect(
      api.risk.create({
        ...issue,
        links: [{ releasePublicationId: record.id, ...other }],
      }),
    ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  }
  await expect(
    api.risk.create({
      ...issue,
      links: [{ releasePublicationId: randomUUID() }],
    }),
  ).rejects.toMatchObject({ cause: { code: 'INACCESSIBLE' } });
});

test('readers who cannot see the scope cannot see the linked issue through the record', async () => {
  const { db, api, target, record, issue } = await publication();
  const outsider = await makeUser(db, { mustChangePassword: false });
  const reader = callerFor(db, outsider);
  const input = { ...issue, links: [{ releasePublicationId: record.id }] };
  const risk = await api.risk.create(input);
  for (const read of [
    () => reader.delivery.publications(target),
    () => reader.risk.get(risk),
    () => reader.risk.create(input),
  ]) {
    await expect(read()).rejects.toMatchObject({
      cause: { code: 'INACCESSIBLE' },
    });
  }
  await api.risk.assign({
    ...risk,
    expectedVersion: 1,
    handlerId: outsider.userId,
  });
  expect((await reader.risk.get(risk)).links).toMatchObject([
    {
      canOpenOrigin: false,
      origin: {
        kind: 'release_publication',
        id: record.id,
        label: '一条发布记录',
      },
    },
  ]);
});

test('replaying a registration after losing scope access checks the origin again', async () => {
  const { db, release, record, issue } = await publication();
  const member = await makeUser(db, { mustChangePassword: false });
  const [membership] = await db
    .insert(scopeMembers)
    .values({ scopeId: release.id, userId: member.userId })
    .returning();
  if (!membership) throw new Error('缺少测试成员');
  const api = callerFor(db, member, randomUUID());
  const input = {
    ...issue,
    handlerId: member.userId,
    links: [{ releasePublicationId: record.id }],
  };
  const risk = await api.risk.create(input);
  expect(await api.risk.create(input)).toEqual(risk);
  expect((await api.risk.get(risk)).links[0]?.canOpenOrigin).toBe(true);
  await db.delete(scopeMembers).where(eq(scopeMembers.id, membership.id));
  await expect(api.risk.create(input)).rejects.toMatchObject({
    cause: { code: 'INACCESSIBLE' },
  });
  expect((await api.risk.get(risk)).links[0]?.origin?.label).toBe(
    '一条发布记录',
  );
});

test.each(['plain', 'closure'])(
  'registration replay follows a moved milestone for a %s link',
  async (kind) => {
    const db = testDb();
    const owner = await makeUser(db, { mustChangePassword: false });
    const oldReader = await makeUser(db, { mustChangePassword: false });
    const newReader = await makeUser(db, { mustChangePassword: false });
    const a = await makeProject(db, { rootOwnerId: owner.userId });
    const b = await makeProject(db, { rootOwnerId: owner.userId });
    await db.insert(scopeMembers).values([
      { scopeId: a.id, userId: oldReader.userId },
      { scopeId: a.id, userId: newReader.userId },
      { scopeId: b.id, userId: newReader.userId },
    ]);
    const item = await makeWorkItem(db, {
      scopeId: a.id,
      type: 'milestone',
      ownerId: owner.userId,
      acceptanceOwnerId: owner.userId,
    });
    const api = callerFor(db, owner);
    const link: {
      scopeId: string;
      workItemId: string;
      milestoneClosureId?: string;
    } = { scopeId: a.id, workItemId: item.id };
    if (kind === 'closure') {
      const target = { milestoneId: item.id };
      const request = await api.milestone.requestClose(target);
      await api.milestone.decideClose({
        requestId: request.id,
        snapshotHash: request.snapshotHash,
        decision: 'confirm',
        conditionResults: [],
      });
      const [closure] = (await api.milestone.closeStatus(target)).history;
      if (!closure) throw new Error('缺少关闭记录');
      link.milestoneClosureId = closure.id;
    }
    const input = {
      kind: 'issue' as const,
      title: '虚构移交问题',
      handlerId: oldReader.userId,
      links: [link],
    };
    const lost = callerFor(db, oldReader, randomUUID());
    const kept = callerFor(db, newReader, randomUUID());
    await lost.risk.create(input);
    const receipt = await kept.risk.create(input);
    const current = await api.workItem.get({ id: item.id });
    await api.workItem.move({
      id: item.id,
      scopeId: b.id,
      expectedVersion: current.version,
      parentId: null,
    });
    await expect(lost.risk.create(input)).rejects.toMatchObject({
      cause: { code: 'INACCESSIBLE' },
    });
    expect(await kept.risk.create(input)).toEqual(receipt);
    await expect(
      callerFor(db, newReader).risk.create(input),
    ).rejects.toMatchObject({ cause: { code: 'VALIDATION' } });
  },
);

test('legacy uppercase UUID receipts replay through the risk router', async () => {
  const { db, owner, release, issue } = await publication();
  const key = randomUUID();
  const api = callerFor(db, owner, key);
  // 升级前 z.uuid() 把原大小写传给命令，按当时的输入建立真实回执。
  const input = {
    ...issue,
    level: 'L1' as const,
    links: [{ scopeId: release.id.toUpperCase() }],
  };
  const receipt = await create(db, owner, input, key);
  expect(await api.risk.create(input)).toEqual(receipt);
  const change = {
    id: receipt.id.toUpperCase(),
    expectedVersion: 1,
    title: '虚构更正',
  };
  await update(db, owner, change, key);
  expect(await api.risk.update(change)).toMatchObject({
    id: receipt.id,
    version: 2,
  });
});

test('uppercase scope IDs match lowercase publication origins and merge with ordinary links', async () => {
  const { api, release, record, issue } = await publication();
  const scopeId = release.id.toUpperCase();
  const risk = await api.risk.create({
    ...issue,
    links: [{ scopeId }, { scopeId, releasePublicationId: record.id }],
  });
  expect((await api.risk.get(risk)).links).toMatchObject([
    { scopeId: release.id, origin: { id: record.id } },
  ]);
});
