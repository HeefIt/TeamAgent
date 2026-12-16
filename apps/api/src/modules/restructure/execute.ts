import { and, eq, inArray, isNull, ne, sql } from 'drizzle-orm';
import { DatabaseError } from 'pg';
import { type Actor, authorize } from '../../core/authz.js';
import type { Db, Tx } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { userRoles } from '../auth/schema.js';
import { dependencies } from '../dependencies/schema.js';
import { create as createDependency } from '../dependencies/service.js';
import { users } from '../org/schema.js';
import { products, scopeMembers, scopes } from '../scopes/schema.js';
import {
  activateScope,
  addMember,
  createProduct,
  createScope,
  updateScope,
} from '../scopes/service.js';
import { workItems } from '../workitems/schema.js';
import {
  cancelItem,
  createItem,
  moveItem,
  setStatus,
  updateItem,
} from '../workitems/service.js';
import { type ResolvedPlan, readDefaultOaScopeId } from './plan.js';

type Step = ResolvedPlan['steps'][number];
type Ref = { id: string } | { key: string };
type Position = { scope: Ref; parent: Ref | null };
type Item = typeof workItems.$inferSelect;
type PostgresDiagnostic = { sqlState?: string; constraint?: string };
type ExecutionResult = {
  done: number;
  skipped: number;
  stepResults: ('done' | 'skipped' | 'failed')[];
  failedAt?: PostgresDiagnostic & {
    stepNumber: number;
    kind: Step['kind'];
    step: string;
    error: string;
  };
};

function stale(label: string): never {
  throw new AppError('STALE_VERSION', `${label}与预检时不同，请重新预检`);
}

function refId(ref: Ref, created: Map<string, string>) {
  if ('id' in ref) return ref.id;
  return created.get(ref.key) ?? stale(`引用「${ref.key}」`);
}

function byId<T extends { id: string }>(rows: T[]) {
  return new Map(rows.map((row) => [row.id, row]));
}

export function postgresDiagnostic(error: unknown): PostgresDiagnostic {
  if (
    error instanceof AppError &&
    error.code === 'OPERATION_CONFLICT' &&
    'sqlState' in error &&
    (error.sqlState === '40001' || error.sqlState === '40P01')
  ) {
    return { sqlState: error.sqlState };
  }
  // 只提取协议字段，避免输出 Drizzle 查询、参数或 PostgreSQL 错误正文。
  const seen = new Set<Error>();
  while (error instanceof Error && !seen.has(error)) {
    if (error instanceof DatabaseError && error.code) {
      return { sqlState: error.code, constraint: error.constraint };
    }
    seen.add(error);
    error = error.cause;
  }
  return {};
}

function errorMessage(error: unknown, sqlState: string | undefined) {
  if (error instanceof AppError) return error.message;
  if (sqlState === '40001' || sqlState === '40P01') {
    return '数据库状态发生并发变更，请重新预检';
  }
  return '命令执行失败，请核对执行表和数据库状态';
}

async function checkActor(tx: Tx, actor: Actor) {
  await authorize(tx, actor, async () => null);
  const [account] = await tx
    .select({ status: users.status })
    .from(users)
    .where(eq(users.id, actor.userId))
    .for('share');
  const roles = await tx
    .select({ role: userRoles.role })
    .from(userRoles)
    .where(eq(userRoles.userId, actor.userId))
    .for('share');
  if (account?.status !== 'active') stale('重组操作者状态');
  await authorize(
    tx,
    { userId: actor.userId, roles: roles.map(({ role }) => role) },
    async () => null,
  );
}

export async function executePlan(
  db: Db,
  actor: Actor,
  resolved: ResolvedPlan,
): Promise<ExecutionResult> {
  const { state } = resolved;
  const expectedItems = byId(state.items);
  const expectedScopes = byId(state.scopes);
  const expectedProducts = byId(state.products);
  const accounts = byId(state.accounts);
  const createdProducts = new Map<string, string>();
  const createdScopes = new Map<string, string>();
  const createdItems = new Map<string, string>();

  async function checkAccount(tx: Tx, id: string, role = '负责人') {
    const name = accounts.get(id)?.name ?? stale(role);
    const [account, duplicate] = await tx
      .select({ id: users.id, status: users.status })
      .from(users)
      .where(eq(users.displayName, name))
      .limit(2);
    if (duplicate || account?.id !== id || account.status !== 'active')
      stale(`${role}「${name}」`);
  }

  async function checkScope(tx: Tx, id: string) {
    const expected = expectedScopes.get(id) ?? stale('项目或版本引用');
    const rows = await tx
      .select()
      .from(scopes)
      .where(
        and(eq(scopes.kind, expected.kind), eq(scopes.name, expected.name)),
      );
    const scope = rows.find((row) => row.id === id);
    const matchingIds = [...expectedScopes.values()]
      .filter((row) => row.name === expected.name && row.kind === expected.kind)
      .map((row) => row.id);
    if (
      !scope ||
      scope.version !== expected.version ||
      scope.rootOwnerId !== expected.rootOwnerId ||
      rows.length !== matchingIds.length ||
      rows.some((row) => !matchingIds.includes(row.id))
    )
      stale(`项目或版本「${expected.name}」`);
    return scope;
  }

  function checkItem(row: Item | undefined, id: string): Item {
    const expected = expectedItems.get(id);
    if (
      !row ||
      !expected ||
      row.version !== expected.version ||
      row.scopeId !== expected.scopeId ||
      row.parentId !== expected.parentId ||
      row.title !== expected.title ||
      row.status !== expected.status ||
      row.source !== expected.source ||
      row.sourceId !== expected.sourceId
    )
      stale(`工作项「${expected?.title ?? id}」`);
    return row;
  }

  async function readItems(tx: Tx, ids: string[]) {
    return ids.length
      ? await tx.select().from(workItems).where(inArray(workItems.id, ids))
      : [];
  }

  async function checkItems(tx: Tx, ids: string[]) {
    const rows = byId(await readItems(tx, ids));
    return ids.map((id) => checkItem(rows.get(id), id));
  }

  function ancestorsOf(...parents: (string | null)[]) {
    const ancestors = new Set<string>();
    for (let parent of parents) {
      while (parent && !ancestors.has(parent)) {
        ancestors.add(parent);
        const ancestor = expectedItems.get(parent) ?? stale('父工作项引用');
        parent = ancestor.parentId;
      }
    }
    return [...ancestors];
  }

  async function checkPlacement(tx: Tx, position: Position, title: string) {
    const scopeId = refId(position.scope, createdScopes);
    const parentId = position.parent
      ? refId(position.parent, createdItems)
      : null;
    await checkScope(tx, scopeId);
    const matches = await tx
      .select()
      .from(workItems)
      .where(
        and(
          eq(workItems.scopeId, scopeId),
          parentId
            ? eq(workItems.parentId, parentId)
            : isNull(workItems.parentId),
          eq(workItems.title, title),
        ),
      );
    // 预检已验证最终位置。已知对象可能按计划稍后离开此位置。
    for (const match of matches) checkItem(match, match.id);
    return { scopeId, parentId };
  }

  async function apply(tx: Tx, step: Step): Promise<'done' | 'skipped'> {
    await checkActor(tx, actor);
    // 现有命令的事务在这里成为保存点，复核、命令和审计共用同一步的事务。
    const commandDb: Db = Object.assign(tx, { $client: db.$client });
    switch (step.kind) {
      case 'createProduct': {
        const [existing] = await tx
          .select({ id: products.id })
          .from(products)
          .where(eq(products.name, step.name))
          .limit(1);
        if (existing) stale(`产品「${step.name}」`);
        const product = await createProduct(commandDb, actor, {
          name: step.name,
          description: step.description,
        });
        createdProducts.set(step.key, product.id);
        expectedProducts.set(product.id, product);
        break;
      }
      case 'createScope': {
        const [existing] = await tx
          .select({ id: scopes.id })
          .from(scopes)
          .where(
            and(eq(scopes.kind, step.scopeKind), eq(scopes.name, step.name)),
          )
          .limit(1);
        if (existing) stale(`项目或版本「${step.name}」`);
        await checkAccount(tx, step.rootOwnerId);
        const productId = step.product && refId(step.product, createdProducts);
        if (productId) {
          const expected = expectedProducts.get(productId) ?? stale('产品引用');
          const [product, duplicate] = await tx
            .select()
            .from(products)
            .where(eq(products.name, expected.name))
            .limit(2);
          if (
            duplicate ||
            product?.id !== productId ||
            product.version !== expected.version
          )
            stale(`产品「${expected.name}」`);
        }
        const scope = await createScope(commandDb, actor, {
          kind: step.scopeKind,
          name: step.name,
          rootOwnerId: step.rootOwnerId,
          scopeText: step.scopeText,
          productId,
        });
        createdScopes.set(step.key, scope.id);
        expectedScopes.set(scope.id, scope);
        break;
      }
      case 'renameScope': {
        if ((await readDefaultOaScopeId(tx)) !== step.scopeId)
          stale('OA 导入器的默认项目');
        const scope = await checkScope(tx, step.scopeId);
        const names = await tx
          .select({ id: scopes.id })
          .from(scopes)
          .where(inArray(scopes.name, [step.previousName, step.name]));
        if (names.length !== 1 || names[0]?.id !== scope.id)
          stale(`项目或版本「${step.previousName}」的改名来源或目标`);
        const after = await updateScope(commandDb, actor, {
          id: scope.id,
          expectedVersion: scope.version,
          name: step.name,
        });
        expectedScopes.set(after.id, after);
        break;
      }
      case 'activateScope': {
        const scope = await checkScope(tx, refId(step.scope, createdScopes));
        await checkAccount(tx, scope.rootOwnerId);
        const after = await activateScope(commandDb, actor, {
          id: scope.id,
          expectedVersion: scope.version,
        });
        expectedScopes.set(after.id, after);
        break;
      }
      case 'addMember': {
        const scopeId = refId(step.scope, createdScopes);
        await checkScope(tx, scopeId);
        await checkAccount(tx, step.userId, '成员');
        const [existing] = await tx
          .select({ id: scopeMembers.id })
          .from(scopeMembers)
          .where(
            and(
              eq(scopeMembers.scopeId, scopeId),
              eq(scopeMembers.userId, step.userId),
            ),
          )
          .limit(1);
        if (existing) return 'skipped';
        await addMember(commandDb, actor, { scopeId, userId: step.userId });
        break;
      }
      case 'createItem': {
        const position = await checkPlacement(tx, step, step.fields.title);
        const ancestors = ancestorsOf(position.parentId);
        await checkItems(tx, ancestors);
        await checkAccount(tx, step.fields.ownerId);
        if (step.fields.acceptanceOwnerId)
          await checkAccount(tx, step.fields.acceptanceOwnerId);
        const item = await createItem(commandDb, actor, {
          ...step.fields,
          ...position,
        });
        createdItems.set(step.key, item.id);
        expectedItems.set(item.id, item);
        for (const ancestor of await readItems(tx, ancestors))
          expectedItems.set(ancestor.id, ancestor);
        break;
      }
      case 'moveItem': {
        const position = await checkPlacement(tx, step, step.title);
        const sourceScopeId = refId(step.from.scope, createdScopes);
        const sourceParentId = step.from.parent
          ? refId(step.from.parent, createdItems)
          : null;
        if (sourceScopeId !== position.scopeId)
          await checkScope(tx, sourceScopeId);
        const subtree = await tx.execute<{ id: string }>(sql`
          with recursive subtree as (
            select id from work_items where id = ${step.itemId}
            union
            select w.id from work_items w join subtree s on w.parent_id = s.id
          ) select id from subtree`);
        const expectedSubtree = new Set(step.subtreeIds);
        if (
          subtree.rows.length !== expectedSubtree.size ||
          subtree.rows.some(({ id }) => !expectedSubtree.has(id))
        )
          stale(`工作项「${step.title}」的子树`);
        const affected = [
          ...new Set([
            ...step.subtreeIds,
            ...ancestorsOf(sourceParentId, position.parentId),
          ]),
        ];
        const [item] = await checkItems(tx, affected);
        if (
          !item ||
          item.id !== step.itemId ||
          item.scopeId !== sourceScopeId ||
          item.parentId !== sourceParentId
        )
          stale(`工作项「${step.title}」的位置`);
        await moveItem(commandDb, actor, {
          ...position,
          id: item.id,
          expectedVersion: item.version,
        });
        for (const row of await readItems(tx, affected))
          expectedItems.set(row.id, row);
        break;
      }
      case 'updateItem': {
        const [item] = await checkItems(tx, [step.itemId]);
        if (!item) stale(`工作项「${step.title}」`);
        await checkPlacement(
          tx,
          step.position,
          step.fields.title ?? item.title,
        );
        if (
          Object.entries(step.before).some(
            ([field, value]) => item[field as keyof Item] !== value,
          )
        )
          stale(`工作项「${step.title}」的待修改字段`);
        if (step.fields.ownerId) await checkAccount(tx, step.fields.ownerId);
        if (step.fields.acceptanceOwnerId)
          await checkAccount(tx, step.fields.acceptanceOwnerId);
        const after = await updateItem(commandDb, actor, {
          id: item.id,
          expectedVersion: item.version,
          ...step.fields,
          reason: step.reason,
        });
        expectedItems.set(after.id, after);
        break;
      }
      case 'setStatus':
      case 'cancelItem': {
        const [item] = await checkItems(tx, [refId(step.item, createdItems)]);
        if (!item || item.status !== step.previousStatus)
          stale(`工作项「${step.key}」的状态`);
        await checkScope(tx, item.scopeId);
        if (step.kind === 'cancelItem' && state.archiveKeys.has(step.key)) {
          if (item.parentId === null) stale(`归档工作项「${step.key}」的位置`);
          await checkItems(tx, [item.parentId]);
          const [child] = await tx
            .select({ id: workItems.id })
            .from(workItems)
            .where(eq(workItems.parentId, item.id))
            .limit(1);
          if (child) stale(`归档工作项「${step.key}」的子项`);
        }
        const input = { id: item.id, expectedVersion: item.version };
        const after =
          step.kind === 'setStatus'
            ? await setStatus(commandDb, actor, {
                ...input,
                status: step.status,
              })
            : await cancelItem(commandDb, actor, {
                ...input,
                reason: step.reason,
              });
        expectedItems.set(after.id, after);
        break;
      }
      case 'createDependency': {
        const upstreamId = refId(step.upstream, createdItems);
        const downstreamId = refId(step.downstream, createdItems);
        const [upstream, downstream] = await checkItems(tx, [
          upstreamId,
          downstreamId,
        ]);
        if (!upstream || !downstream) stale('完成型依赖的工作项');
        const [existing] = await tx
          .select({ id: dependencies.id })
          .from(dependencies)
          .where(
            and(
              eq(dependencies.upstreamId, upstreamId),
              eq(dependencies.downstreamId, downstreamId),
              ne(dependencies.state, 'cancelled'),
            ),
          )
          .limit(1);
        if (existing) stale(`依赖「${step.upstreamKey} → ${step.key}」`);
        await createDependency(commandDb, actor, {
          upstreamId,
          downstreamId,
          kind: 'completion',
          expectedVersion: downstream.version,
        });
        break;
      }
    }
    return 'done';
  }

  const result: ExecutionResult = {
    done: 0,
    skipped: resolved.skipped,
    stepResults: [],
  };
  for (const [index, step] of resolved.steps.entries()) {
    const key =
      step.kind === 'createDependency'
        ? `${step.upstreamKey} → ${step.key}`
        : step.kind === 'addMember'
          ? `${step.key} → ${step.name}`
          : step.key;
    const label = `${step.kind}:${key}`;
    let outcome: 'done' | 'skipped';
    try {
      outcome = await db.transaction((tx) => apply(tx, step), {
        isolationLevel: 'serializable',
      });
    } catch (error) {
      const diagnostic = postgresDiagnostic(error);
      const stepNumber = index + 1;
      result.stepResults.push('failed');
      result.failedAt = {
        stepNumber,
        kind: step.kind,
        step: label,
        error: errorMessage(error, diagnostic.sqlState),
        ...diagnostic,
      };
      const { sqlState, constraint } = diagnostic;
      console.error(
        `第 ${stepNumber} 步失败 ${label}${sqlState ? `，SQLSTATE ${sqlState}` : ''}${constraint ? `，约束 ${JSON.stringify(constraint)}` : ''}`,
      );
      break;
    }
    result.stepResults.push(outcome);
    result[outcome]++;
    console.error(`${outcome === 'skipped' ? '已跳过' : '已完成'} ${label}`);
  }
  return result;
}
