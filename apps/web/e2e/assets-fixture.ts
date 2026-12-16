import type { Db } from '../../api/src/core/db.js';
import { assets } from '../../api/src/modules/assets/schema.js';
import { sessions, userRoles } from '../../api/src/modules/auth/schema.js';
import { tokenHash } from '../../api/src/modules/auth/service.js';
import { users } from '../../api/src/modules/org/schema.js';
import {
  products,
  scopeMembers,
  scopes,
} from '../../api/src/modules/scopes/schema.js';
import { workItems } from '../../api/src/modules/workitems/schema.js';

export const assetSessions = {
  member: 'fictional-asset-member-session',
  reviewer: 'fictional-asset-reviewer-session',
  outsider: 'fictional-asset-outsider-session',
};
export async function seedAssets(db: Db) {
  const [member, reviewer, outsider] = await db
    .insert(users)
    .values([
      {
        loginName: 'fictional-asset-member',
        displayName: '虚构资产成员',
        mustChangePassword: false,
      },
      {
        loginName: 'fictional-asset-reviewer',
        displayName: '虚构资产审核人',
        mustChangePassword: false,
      },
      {
        loginName: 'fictional-asset-outsider',
        displayName: '虚构资产旁观者',
        mustChangePassword: false,
      },
    ])
    .returning();
  if (!member || !reviewer || !outsider) throw new Error('未建立虚构资产成员');
  await db
    .insert(userRoles)
    .values({ userId: reviewer.id, role: 'team_manager' });
  await db.insert(sessions).values(
    [
      { userId: member.id, tokenHash: tokenHash(assetSessions.member) },
      { userId: reviewer.id, tokenHash: tokenHash(assetSessions.reviewer) },
      { userId: outsider.id, tokenHash: tokenHash(assetSessions.outsider) },
    ].map((s) => ({ ...s, expiresAt: new Date(Date.now() + 86400000) })),
  );
  const [product] = await db
    .insert(products)
    .values({ name: '虚构资产产品' })
    .returning();
  const [scope] = await db
    .insert(scopes)
    .values({
      name: '虚构资产来源项目',
      kind: 'project',
      rootOwnerId: reviewer.id,
    })
    .returning();
  if (!product || !scope) throw new Error('未建立虚构资产来源');
  await db
    .insert(scopeMembers)
    .values({ scopeId: scope.id, userId: member.id });
  const [item] = await db
    .insert(workItems)
    .values({
      title: '虚构资产来源工作项',
      type: 'task',
      scopeId: scope.id,
      ownerId: member.id,
    })
    .returning();
  if (!item) throw new Error('未建立虚构资产来源工作项');
  await db.insert(assets).values([
    {
      name: '虚构已有资产',
      productId: product.id,
      category: '软件模块',
      purpose: '解析虚构协议',
      scenarios: '下个虚构项目接入设备',
      ownerId: reviewer.id,
      status: 'reusable',
      sourceScopeId: scope.id,
      sourceWorkItemId: item.id,
      evidenceIds: [item.id],
    },
    {
      name: '虚构待复核资产',
      productId: product.id,
      category: '软件模块',
      purpose: '虚构数据转换',
      scenarios: '下个虚构项目转换数据',
      ownerId: reviewer.id,
      status: 'recorded',
      sourceScopeId: scope.id,
      sourceWorkItemId: item.id,
      evidenceIds: [item.id],
    },
  ]);
}
