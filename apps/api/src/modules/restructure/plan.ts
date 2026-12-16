import { readFileSync } from 'node:fs';
import { asc, count, desc, eq, ne } from 'drizzle-orm';
import { z } from 'zod';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { dependencies } from '../dependencies/schema.js';
import { importBatches } from '../files/schema.js';
import { defaultOaScopeName } from '../importer/run.js';
import { users } from '../org/schema.js';
import {
  products,
  projectItemRefs,
  scopeMembers,
  scopes,
} from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';
import type { ItemFields } from '../workitems/service.js';

const text = z.string().refine((value) => value.trim().length > 0, '不能为空');
const renameSourceError = `只允许改名 OA 导入器的默认项目「${defaultOaScopeName}」`;
const scopeSchema = z
  .strictObject({
    key: text,
    kind: z.enum(['project', 'release']),
    name: text,
    product: text.optional(),
    rootOwner: text,
    members: z.array(text).optional(),
    description: z.string().optional(),
    activate: z.boolean().optional(),
  })
  .refine(
    (scope) => (scope.kind === 'release') === (scope.product !== undefined),
    {
      path: ['product'],
      message: '版本必须指定产品，项目不能指定产品',
    },
  );

export const planSchema = z.strictObject({
  products: z.array(
    z.strictObject({
      key: text,
      name: text,
      description: z.string().optional(),
    }),
  ),
  scopes: z.array(scopeSchema),
  renameScopes: z.array(
    z.strictObject({
      existingName: text.refine(
        (name): boolean => name === defaultOaScopeName,
        renameSourceError,
      ),
      newName: text,
    }),
  ),
  items: z.array(
    z.strictObject({
      key: text,
      scope: text,
      parent: text.optional(),
      type: z.enum(['work_package', 'task', 'milestone', 'deliverable']),
      title: text,
      owner: text,
      acceptanceOwner: text.optional(),
      status: z.enum(['todo', 'in_progress', 'done', 'cancelled']).optional(),
      cancelReason: text.optional(),
      startDate: z.iso.date().optional(),
      dueDate: z.iso.date().optional(),
      description: z.string().optional(),
      oaTaskId: text.optional(),
    }),
  ),
  dependencies: z.array(z.strictObject({ upstream: text, downstream: text })),
});

export type RestructurePlan = z.infer<typeof planSchema>;
type PlanItem = RestructurePlan['items'][number];
type Scope = typeof scopes.$inferSelect;
type WorkItem = typeof workItems.$inferSelect;
type Ref = ({ id: string } | { key: string }) & { label?: string };
type Position = { scope: Ref; parent: Ref | null };
type CarriedItem = { itemId: string; title: string; from: Position };
type AccountRef = { id: string; name: string };
type StepSideEffects = {
  needsRecheck?: { itemId: string; title: string }[];
  projectItemRefsDeleted?: number;
  acceptanceOwnerNotification?: {
    kind: 'acceptance_owner_changed';
    recipient: AccountRef;
  };
};
type Fields = Pick<
  ItemFields,
  | 'type'
  | 'title'
  | 'ownerId'
  | 'description'
  | 'plannedStart'
  | 'plannedDue'
  | 'acceptanceOwnerId'
>;
type Step = { key: string } & (
  | { kind: 'createProduct'; name: string; description?: string }
  | {
      kind: 'createScope';
      scopeKind: Scope['kind'];
      name: string;
      rootOwnerId: string;
      product?: Ref;
      scopeText?: string;
    }
  | { kind: 'renameScope'; scopeId: string; previousName: string; name: string }
  | { kind: 'activateScope'; scope: Ref }
  | { kind: 'addMember'; scope: Ref; userId: string; name: string }
  | ({ kind: 'createItem'; fields: Fields } & Position)
  | ({
      kind: 'moveItem';
      itemId: string;
      from: Position;
      title: string;
      oaTaskId?: string;
      carriedItems?: CarriedItem[];
      subtreeIds: string[];
    } & Position)
  | {
      kind: 'updateItem';
      itemId: string;
      title: string;
      position: Position;
      before: Partial<Fields>;
      fields: Partial<Fields>;
      acceptanceOwnerId: string | null;
      reason?: string;
    }
  | {
      kind: 'setStatus';
      item: Ref;
      previousStatus: WorkItem['status'];
      status: Exclude<WorkItem['status'], 'cancelled'>;
    }
  | {
      kind: 'cancelItem';
      item: Ref;
      previousStatus: WorkItem['status'];
      reason: string;
    }
  | {
      kind: 'createDependency';
      upstream: Ref;
      upstreamKey: string;
      downstream: Ref;
    }
);
export type ResolvedPlan = {
  steps: Step[];
  preview: (ReturnType<typeof previewStep> & {
    sideEffects?: StepSideEffects;
  })[];
  skipped: number;
  state: {
    products: Pick<typeof products.$inferSelect, 'id' | 'name' | 'version'>[];
    scopes: Pick<Scope, 'id' | 'kind' | 'name' | 'version' | 'rootOwnerId'>[];
    items: WorkItem[];
    accounts: AccountRef[];
    archiveKeys: Set<string>;
  };
};

export function loadPlan(file: string): RestructurePlan {
  let input: unknown;
  try {
    input = JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    throw new AppError(
      'VALIDATION',
      '无法读取执行表，请检查文件路径和 JSON 格式',
    );
  }
  const parsed = planSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  throw new AppError(
    'VALIDATION',
    parsed.error.issues
      .map((issue) => `${issue.path.join('.') || '执行表'}：${issue.message}`)
      .join('\n'),
  );
}

function groupBy<T>(rows: T[], keyOf: (row: T) => string) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const key = keyOf(row);
    const group = groups.get(key);
    if (group) group.push(row);
    else groups.set(key, [row]);
  }
  return groups;
}

function unique<T extends { id: string }>(
  rows: T[] | undefined,
  label: string,
  errors: string[],
  candidate: (row: T) => string = (row) => row.id,
) {
  if (rows && rows.length > 1) {
    errors.push(`${label}同名或重复，候选：${rows.map(candidate).join('、')}`);
    return undefined;
  }
  return rows?.[0];
}

function checkDuplicates<T>(
  rows: T[],
  keyOf: (row: T) => string,
  label: (row: T) => string,
  candidate: (row: T) => string,
  errors: string[],
) {
  for (const group of groupBy(rows, keyOf).values()) {
    const first = group[0];
    if (first && group.length > 1) {
      errors.push(
        `${label(first)}重名或重复，候选：${group.map(candidate).join('、')}`,
      );
    }
  }
}

function refFor(key: string, existing?: { id: string }, label?: string): Ref {
  return existing ? { id: existing.id, label } : { key, label };
}

function identity(ref: Ref) {
  return 'id' in ref ? ref.id : `plan:${ref.key}`;
}

function ancestors<T>(
  start: T | undefined,
  parent: (node: T) => T | undefined,
) {
  const seen = new Set<T>();
  for (
    let node = start;
    node !== undefined && !seen.has(node);
    node = parent(node)
  ) {
    seen.add(node);
  }
  return seen;
}

function orderItems(
  items: Map<string, PlanItem>,
  prerequisites: Map<string, Set<string>>,
  errors: string[],
  label: string,
) {
  const dependents = new Map<string, string[]>();
  const pending = new Map<string, number>();
  const ready: string[] = [];
  for (const key of items.keys()) {
    const required = prerequisites.get(key) ?? new Set<string>();
    pending.set(key, required.size);
    if (required.size === 0) ready.push(key);
    for (const other of required) {
      const group = dependents.get(other);
      if (group) group.push(key);
      else dependents.set(other, [key]);
    }
  }
  for (const key of ready) {
    for (const dependent of dependents.get(key) ?? []) {
      const count = (pending.get(dependent) ?? 0) - 1;
      pending.set(dependent, count);
      if (count === 0) ready.push(dependent);
    }
  }
  if (ready.length !== items.size) {
    const blocked = [...pending]
      .filter(([, count]) => count > 0)
      .map(([key]) => key);
    errors.push(`${label}存在循环，涉及：${blocked.join('、')}`);
  }
  return ready;
}

type Placement = {
  id: string;
  scopeId: string;
  parentId: string | null;
  title: string;
  sourceId?: string | null;
};
function location(row: Placement) {
  return JSON.stringify([row.scopeId, row.parentId, row.title]);
}

function itemLabel(item: Placement) {
  return item.sourceId ? `${item.sourceId}（${item.id}）` : item.id;
}

function movesAcrossScopes(step: Extract<Step, { kind: 'moveItem' }>) {
  return identity(step.from.scope) !== identity(step.scope);
}

function reaches(
  edges: Map<string, Set<string>>,
  from: string,
  target: string,
) {
  const pending = [from];
  const seen = new Set<string>();
  for (const id of pending) {
    if (id === target) return true;
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of edges.get(id) ?? []) pending.push(next);
  }
  return false;
}

function previewStep(
  step: Step,
  account: (id: string) => AccountRef,
  finalPosition: (id: string) => Position,
) {
  function itemFields(fields: Partial<Fields>) {
    const { description, ownerId, acceptanceOwnerId, ...rest } = fields;
    return {
      ...rest,
      ...(description === undefined
        ? {}
        : { hasDescription: description.length > 0 }),
      ...(ownerId === undefined ? {} : { owner: account(ownerId) }),
      ...(acceptanceOwnerId === undefined
        ? {}
        : {
            acceptanceOwner: acceptanceOwnerId
              ? account(acceptanceOwnerId)
              : null,
          }),
    };
  }
  const { kind, key } = step;
  switch (step.kind) {
    case 'createProduct':
      return { kind, key, name: step.name };
    case 'createScope':
      return {
        kind,
        key,
        scopeKind: step.scopeKind,
        name: step.name,
        rootOwner: account(step.rootOwnerId),
        product: step.product,
        status: 'draft',
      };
    case 'renameScope':
      return {
        kind,
        key,
        scopeId: step.scopeId,
        from: step.previousName,
        to: step.name,
      };
    case 'activateScope':
      return {
        kind,
        key,
        scope: step.scope,
        previousStatus: 'draft',
        status: 'active',
      };
    case 'addMember':
      return { kind, key, scope: step.scope, member: account(step.userId) };
    case 'createItem':
      return {
        kind,
        key,
        to: { scope: step.scope, parent: step.parent },
        ...itemFields(step.fields),
        status: 'todo',
      };
    case 'moveItem':
      return {
        kind,
        key,
        itemId: step.itemId,
        title: step.title,
        oaTaskId: step.oaTaskId,
        from: step.from,
        to: { scope: step.scope, parent: step.parent },
        carriedItems: step.carriedItems?.map((item) => ({
          ...item,
          to: finalPosition(item.itemId),
        })),
      };
    case 'updateItem':
      return {
        kind,
        key,
        itemId: step.itemId,
        title: step.title,
        position: step.position,
        before: itemFields(step.before),
        after: itemFields(step.fields),
        descriptionChanged:
          step.fields.description === undefined ? undefined : true,
        acceptanceOwner: step.acceptanceOwnerId
          ? account(step.acceptanceOwnerId)
          : null,
        reason: step.reason,
      };
    case 'setStatus':
    case 'cancelItem':
      return {
        ...step,
        status: step.kind === 'cancelItem' ? 'cancelled' : step.status,
        position: finalPosition(identity(step.item)),
      };
    case 'createDependency':
      return { ...step, dependencyKind: 'completion' };
  }
}

function checkItemDates(
  item: PlanItem,
  existing: WorkItem | undefined,
  errors: string[],
) {
  const start = item.startDate ?? existing?.plannedStart;
  const due = item.dueDate ?? existing?.plannedDue;
  if (start && due && start > due) {
    errors.push(`工作项「${item.key}」计划截止日期不能早于开始日期`);
  }
}

export async function readDefaultOaScopeId(q: Queryable) {
  // 导入器沿用最近一次导入批次记录的默认项目。
  const [batch] = await q
    .select({ defaultScopeId: importBatches.defaultScopeId })
    .from(importBatches)
    .orderBy(desc(importBatches.createdAt), desc(importBatches.id))
    .limit(1);
  return batch?.defaultScopeId ?? null;
}

export async function resolvePlan(
  q: Queryable,
  plan: RestructurePlan,
): Promise<ResolvedPlan | { errors: string[] }> {
  const accounts = await q
    .select({
      id: users.id,
      displayName: users.displayName,
      loginName: users.loginName,
      status: users.status,
    })
    .from(users)
    .orderBy(asc(users.id));
  const productRows = await q
    .select({ id: products.id, name: products.name, version: products.version })
    .from(products)
    .orderBy(asc(products.id));
  const scopeRows = await q
    .select({
      id: scopes.id,
      version: scopes.version,
      kind: scopes.kind,
      name: scopes.name,
      rootOwnerId: scopes.rootOwnerId,
      status: scopes.status,
      productId: scopes.productId,
      currentBaselineVersionId: scopes.currentBaselineVersionId,
    })
    .from(scopes)
    .orderBy(asc(scopes.id));
  const defaultScopeId = plan.renameScopes.length
    ? await readDefaultOaScopeId(q)
    : null;
  const itemRows = await q.select().from(workItems).orderBy(asc(workItems.id));
  const dependencyRows = await q
    .select({
      upstreamId: dependencies.upstreamId,
      downstreamId: dependencies.downstreamId,
    })
    .from(dependencies)
    .where(ne(dependencies.state, 'cancelled'));
  const errors: string[] = [];
  const steps: Step[] = [];
  let skipped = 0;
  const accountsByName = groupBy(accounts, (row) => row.displayName);
  const accountsById = new Map(accounts.map((row) => [row.id, row]));
  function account(id: string): AccountRef {
    return { id, name: accountsById.get(id)?.displayName ?? id };
  }
  function accountLabel(id: string) {
    return `${account(id).name}（${id}）`;
  }
  function accountId(name: string, label: string) {
    const candidates = accountsByName.get(name);
    const account = unique(
      candidates,
      label,
      errors,
      (row) => `${row.loginName}（${row.id}）`,
    );
    if (!candidates) errors.push(`${label}不存在`);
    else if (account?.status === 'departed') {
      errors.push(
        `${label}已离职，候选：${account.loginName}（${account.id}）`,
      );
    }
    return account?.status === 'active' ? account.id : undefined;
  }
  const ownerCache = new Map<string, string | undefined>();
  function ownerId(name: string) {
    if (!ownerCache.has(name))
      ownerCache.set(name, accountId(name, `负责人「${name}」`));
    return ownerCache.get(name);
  }

  for (const [label, rows] of [
    ['产品', plan.products],
    ['项目或版本', plan.scopes],
    ['工作项', plan.items],
  ] as const) {
    checkDuplicates<{ key: string }>(
      [...rows],
      (row) => row.key,
      (row) => `${label}键「${row.key}」`,
      (row) => row.key,
      errors,
    );
  }
  checkDuplicates(
    plan.products,
    (row) => row.name,
    (row) => `产品「${row.name}」`,
    (row) => row.key,
    errors,
  );
  checkDuplicates(
    plan.scopes,
    (row) => JSON.stringify([row.kind, row.name]),
    (row) => `项目或版本「${row.name}」`,
    (row) => row.key,
    errors,
  );
  for (const field of ['existingName', 'newName'] as const) {
    checkDuplicates(
      plan.renameScopes,
      (row) => row[field],
      (row) => `项目或版本改名「${row[field]}」`,
      (row) => `${row.existingName} → ${row.newName}`,
      errors,
    );
  }

  const productsByName = groupBy(productRows, (row) => row.name);
  const productRefs = new Map<string, Ref>();
  for (const { key, name, description } of plan.products) {
    const existing = unique(
      productsByName.get(name),
      `产品「${name}」`,
      errors,
    );
    productRefs.set(key, refFor(key, existing, name));
    if (!existing)
      steps.push({ kind: 'createProduct', key, name, description });
    else skipped++;
  }

  const scopeRefs = new Map<string, Ref>();
  const scopeNames = new Map<string, string>();
  const existingScopes = new Map(scopeRows.map((row) => [row.id, row]));
  const scopesByName = groupBy(scopeRows, (row) => row.name);
  for (const { existingName, newName } of plan.renameScopes) {
    if (existingName !== defaultOaScopeName) {
      errors.push(renameSourceError);
      continue;
    }
    const row = defaultScopeId ? existingScopes.get(defaultScopeId) : undefined;
    if (
      row?.kind !== 'project' ||
      (row.name !== existingName && row.name !== newName)
    ) {
      errors.push(
        `无法按「${existingName} → ${newName}」确认导入批次记录的默认项目`,
      );
      continue;
    }
    if (row.name === existingName && existingName !== newName)
      unique(
        scopesByName.get(existingName),
        `项目或版本「${existingName}」`,
        errors,
      );
    const conflicts = (scopesByName.get(newName) ?? []).filter(
      (other) => other.id !== row.id,
    );
    if (conflicts.length) {
      errors.push(
        `项目或版本改名目标「${newName}」重名，候选：${[row, ...conflicts].map((candidate) => candidate.id).join('、')}`,
      );
    }
    const renamed = refFor(newName, row, newName);
    scopeRefs.set(newName, renamed);
    scopeNames.set(identity(renamed), newName);
    if (row.name !== newName)
      steps.push({
        kind: 'renameScope',
        key: newName,
        scopeId: row.id,
        previousName: row.name,
        name: newName,
      });
    else skipped++;
  }

  for (const scope of plan.scopes) {
    const { key, kind, name, product, rootOwner, description, activate } =
      scope;
    const rootOwnerId = ownerId(rootOwner);
    const productRef =
      product === undefined ? undefined : productRefs.get(product);
    if (product !== undefined && !productRef)
      errors.push(`项目或版本「${key}」引用的产品「${product}」不存在`);
    if (scopeRefs.has(key))
      errors.push(`项目或版本引用「${key}」重名，候选：scopes 和 renameScopes`);
    if (plan.renameScopes.some((rename) => rename.newName === name)) {
      errors.push(`项目或版本「${name}」与改名目标重名，候选：${key}、${name}`);
    }
    const existing = unique(
      scopesByName.get(name)?.filter((row) => row.kind === kind),
      `项目或版本「${name}」`,
      errors,
    );
    if (existing && productRef && existing.productId !== identity(productRef)) {
      errors.push(`版本「${name}」已存在，但所属产品与「${product}」不一致`);
    }
    if (existing && rootOwnerId && existing.rootOwnerId !== rootOwnerId) {
      errors.push(
        `项目或版本「${name}」根负责人不一致，执行表：${accountLabel(rootOwnerId)}，现有：${accountLabel(existing.rootOwnerId)}`,
      );
    }
    const ref = refFor(key, existing, name);
    scopeRefs.set(key, ref);
    const renamedTo = scopeNames.get(identity(ref));
    if (renamedTo && name !== renamedTo) {
      errors.push(
        `项目或版本「${name}」同时被引用和改名，候选：${key}、${renamedTo}`,
      );
    }
    if (!renamedTo) scopeNames.set(identity(ref), name);
    if (!existing && rootOwnerId) {
      steps.push({
        kind: 'createScope',
        key,
        scopeKind: kind,
        name,
        rootOwnerId,
        product: productRef,
        scopeText: description,
      });
    }
    if (activate && existing?.status !== 'active') {
      if (existing && existing.status !== 'draft')
        errors.push(`项目或版本「${name}」只有草稿可以启用`);
      else if (
        existing &&
        accountsById.get(existing.rootOwnerId)?.status !== 'active'
      ) {
        errors.push(`项目或版本「${name}」的现任根负责人已离职，无法启用`);
      } else steps.push({ kind: 'activateScope', key, scope: ref });
    } else if (existing) skipped++;

    if (!scope.members?.length) continue;
    const memberships = existing
      ? await q
          .select({ userId: scopeMembers.userId })
          .from(scopeMembers)
          .where(eq(scopeMembers.scopeId, existing.id))
      : [];
    const existingMembers = new Set(memberships.map(({ userId }) => userId));
    const listed = new Set<string>();
    for (const member of scope.members) {
      const label = `项目或版本「${name}」的成员「${member}」`;
      if (listed.has(member)) {
        errors.push(`${label}重复`);
        continue;
      }
      listed.add(member);
      const userId = accountId(member, label);
      if (!userId) continue;
      if (userId === rootOwnerId) errors.push(`${label}是根负责人`);
      else if (existingMembers.has(userId)) skipped++;
      else
        steps.push({
          kind: 'addMember',
          key,
          scope: ref,
          userId,
          name: member,
        });
    }
  }

  const items = new Map(plan.items.map((row) => [row.key, row]));
  const needed = new Map<string, Set<string>>();
  const imported = groupBy(
    itemRows.filter((row) => row.source === 'oa' && row.sourceId !== null),
    (row) => row.sourceId ?? '',
  );
  const originalItems = new Map(itemRows.map((row) => [row.id, row]));
  const itemOwners = new Map<string, string | undefined>();
  const requestedAcceptanceOwners = new Map<string, string | undefined>();
  const itemScopeIds = new Map<string, string>();
  const matched = new Map<string, WorkItem>();
  const archiveKeys = new Set<string>();
  for (const item of plan.items) {
    itemOwners.set(item.key, ownerId(item.owner));
    if (item.acceptanceOwner !== undefined) {
      if (item.type !== 'milestone') {
        errors.push(`工作项「${item.key}」只有里程碑可以指定验收负责人`);
      } else {
        requestedAcceptanceOwners.set(item.key, ownerId(item.acceptanceOwner));
      }
    }
    const scope = scopeRefs.get(item.scope);
    if (!scope)
      errors.push(
        `工作项「${item.key}」引用的项目或版本「${item.scope}」不存在`,
      );
    itemScopeIds.set(item.key, identity(scope ?? { key: item.scope }));
    if (item.parent) {
      const parent = items.get(item.parent);
      if (!parent)
        errors.push(`工作项「${item.key}」引用的父项「${item.parent}」不存在`);
      else {
        needed.set(item.key, new Set([parent.key]));
        const parentScope = scopeRefs.get(parent.scope);
        if (scope && parentScope && identity(scope) !== identity(parentScope)) {
          errors.push(
            `工作项「${item.key}」与父项「${parent.key}」必须属于同一项目或版本`,
          );
        }
        if (parent.type === 'work_package' && parent.title === '任务删除迁移') {
          archiveKeys.add(item.key);
          if (item.status !== 'cancelled') {
            errors.push(
              `工作项「${item.key}」归档时必须明确指定状态为 cancelled`,
            );
          }
        }
      }
    }
    if (item.oaTaskId) {
      const candidates = imported.get(item.oaTaskId);
      const existing = unique(
        candidates,
        `OA 任务「${item.oaTaskId}」`,
        errors,
      );
      if (!candidates)
        errors.push(
          `工作项「${item.key}」引用的 OA 任务「${item.oaTaskId}」未导入`,
        );
      if (existing) matched.set(item.key, existing);
    }
    checkItemDates(item, matched.get(item.key), errors);
  }
  checkDuplicates(
    plan.items.filter((item) => item.oaTaskId !== undefined),
    (item) => item.oaTaskId ?? '',
    (item) => `OA 任务「${item.oaTaskId}」`,
    (item) => item.key,
    errors,
  );
  checkDuplicates(
    plan.items,
    (item) =>
      JSON.stringify([itemScopeIds.get(item.key), item.parent, item.title]),
    (item) => `工作项「${item.title}」`,
    (item) => item.key,
    errors,
  );

  const parentOrder = orderItems(items, needed, errors, '工作项父子关系');
  // OA 行只按来源 ID 选中；留在目标位置的同名 OA 行由最终位置查重报告。
  const reusableItems = itemRows.filter((row) => row.source !== 'oa');
  const existingRoots = groupBy(
    reusableItems.filter((row) => row.parentId === null),
    location,
  );
  const existingChildren = groupBy(
    reusableItems.filter((row) => row.parentId !== null),
    (row) => JSON.stringify([row.parentId, row.title]),
  );
  for (const key of parentOrder) {
    const item = items.get(key);
    if (!item || item.oaTaskId) continue;
    const scopeId = itemScopeIds.get(key) ?? '';
    const parentId = item.parent
      ? identity(refFor(item.parent, matched.get(item.parent)))
      : null;
    const candidates = parentId
      ? existingChildren.get(JSON.stringify([parentId, item.title]))
      : existingRoots.get(
          location({ id: '', scopeId, parentId, title: item.title }),
        );
    const existing = unique(
      candidates,
      `工作项「${item.title}」`,
      errors,
      itemLabel,
    );
    if (existing) matched.set(key, existing);
    if (
      existing &&
      (item.startDate === undefined || item.dueDate === undefined)
    ) {
      checkItemDates(item, existing, errors);
    }
  }

  const planKeysById = new Map([...matched].map(([key, row]) => [row.id, key]));
  const itemRefs = new Map(
    plan.items.map((item) => [
      item.key,
      refFor(item.key, matched.get(item.key), item.title),
    ]),
  );
  const movingKeys = new Set<string>();
  for (const [key, row] of matched) {
    const parentKey = items.get(key)?.parent;
    const parent = parentKey ? itemRefs.get(parentKey) : undefined;
    const targetParentId = parent ? identity(parent) : null;
    // 父项不变时，由父项携带跨项目移动；该子项没有自己的移动命令。
    if (
      row.parentId !== targetParentId ||
      (targetParentId === null && row.scopeId !== itemScopeIds.get(key))
    ) {
      movingKeys.add(key);
    }
  }
  for (const [key, row] of matched) {
    const finalAncestors = ancestors(
      items.get(key)?.parent,
      (parent) => items.get(parent)?.parent,
    );
    for (const id of ancestors(
      row.parentId ?? undefined,
      (parent) => originalItems.get(parent)?.parentId ?? undefined,
    )) {
      const ancestorKey = planKeysById.get(id);
      if (
        !ancestorKey ||
        !movingKeys.has(ancestorKey) ||
        finalAncestors.has(ancestorKey)
      )
        continue;
      // 先分离原树中要另行安置的后代，moveItem 才不会把它们一并挪走。
      const required = needed.get(ancestorKey) ?? new Set<string>();
      required.add(key);
      needed.set(ancestorKey, required);
    }
  }

  const scopeRefsById = new Map(
    [...scopeRefs.values()].map((ref) => [identity(ref), ref]),
  );
  const itemRefsById = new Map(
    [...itemRefs.values()].map((ref) => [identity(ref), ref]),
  );
  const placements = new Map<string, Placement>(
    itemRows.map((row) => [row.id, { ...row }]),
  );
  const children = new Map<string, Set<string>>();
  function attach(parentId: string | null, id: string) {
    if (parentId === null) return;
    const links = children.get(parentId) ?? new Set<string>();
    links.add(id);
    children.set(parentId, links);
  }
  for (const row of itemRows) attach(row.parentId, row.id);
  function currentPosition(row: Placement): Position {
    const { scopeId, parentId } = row;
    return {
      scope: scopeRefsById.get(scopeId) ?? {
        id: scopeId,
        label: existingScopes.get(scopeId)?.name,
      },
      parent:
        parentId === null
          ? null
          : {
              ...(itemRefsById.get(parentId) ?? { id: parentId }),
              label: placements.get(parentId)?.title,
            },
    };
  }
  const projectOrder =
    parentOrder.length === items.size
      ? orderItems(items, needed, errors, '工作项移动顺序')
      : parentOrder;
  const changedPlacements = new Set<string>();
  const statusSteps: Step[] = [];
  const rechecksByStep = new Map<number, StepSideEffects['needsRecheck']>();
  function previewRechecks(
    itemIds: string[],
    parentIds: (string | null)[] = [],
  ) {
    const ids = new Set(itemIds);
    for (const parentId of parentIds) {
      for (const id of ancestors(
        parentId ?? undefined,
        (ancestor) => placements.get(ancestor)?.parentId ?? undefined,
      )) {
        ids.add(id);
      }
    }
    // 状态步骤在结构步骤之后，因此这里使用预检时的状态。
    const rechecks = [...ids].flatMap((id) => {
      const row = placements.get(id);
      return row && originalItems.get(id)?.status === 'done'
        ? [{ itemId: id, title: row.title }]
        : [];
    });
    if (rechecks.length) rechecksByStep.set(steps.length, rechecks);
  }
  for (const key of projectOrder) {
    const priorStepCount = steps.length;
    const item = items.get(key);
    if (!item) continue;
    const scope = scopeRefs.get(item.scope);
    const owner = itemOwners.get(key) ?? '';
    const ref = itemRefs.get(key);
    const existing = matched.get(key);
    if (!scope || !ref) continue;
    const scopeId = identity(scope);
    const parent = item.parent ? (itemRefs.get(item.parent) ?? null) : null;
    const parentId = parent ? identity(parent) : null;
    const id = identity(ref);
    const current = placements.get(id);
    let acceptanceOwnerId: string | null = null;
    if (item.type === 'milestone') {
      const appointed = existing?.acceptanceOwnerId;
      const requested = requestedAcceptanceOwners.get(key);
      if (!appointed && item.acceptanceOwner === undefined) {
        errors.push(
          `工作项「${key}」新建或转成里程碑时必须指定验收负责人 acceptanceOwner`,
        );
      }
      if (appointed && requested && appointed !== requested) {
        errors.push(
          `工作项「${key}」已有验收负责人 ${accountLabel(appointed)}，与执行表 ${accountLabel(requested)} 不一致`,
        );
      }
      acceptanceOwnerId = appointed ?? requested ?? null;
    }
    const fields: Fields = {
      type: item.type,
      title: item.title,
      ownerId: owner,
      description: item.description,
      plannedStart: item.startDate,
      plannedDue: item.dueDate,
      acceptanceOwnerId,
    };
    const hasBaseline = Boolean(
      existingScopes.get(scopeId)?.currentBaselineVersionId,
    );
    if (!existing || !current) {
      if (hasBaseline)
        errors.push(`工作项「${key}」不能在有正式基线的项目或版本中新建`);
      previewRechecks([], [parentId]);
      steps.push({ kind: 'createItem', key, scope, parent, fields });
      placements.set(id, { id, scopeId, parentId, title: item.title });
      attach(parentId, id);
    } else {
      if (current.scopeId !== scopeId || current.parentId !== parentId) {
        if (
          hasBaseline ||
          existingScopes.get(current.scopeId)?.currentBaselineVersionId
        ) {
          errors.push(`工作项「${key}」不能移入或移出有正式基线的项目或版本`);
        }
        if (
          ancestors(
            parentId ?? undefined,
            (ancestor) => placements.get(ancestor)?.parentId ?? undefined,
          ).has(id)
        ) {
          errors.push(`工作项「${key}」移动时父子关系会形成循环`);
          continue;
        }
        const carriedItems: CarriedItem[] | undefined =
          current.scopeId !== scopeId ? [] : undefined;
        const subtree = new Set([id]);
        for (const descendant of subtree) {
          for (const child of children.get(descendant) ?? [])
            subtree.add(child);
        }
        const subtreeIds = [...subtree];
        previewRechecks(
          subtreeIds.filter(
            (descendant) =>
              descendant === id ||
              placements.get(descendant)?.scopeId !== scopeId,
          ),
          [current.parentId, parentId],
        );
        steps.push({
          kind: 'moveItem',
          key,
          itemId: id,
          title: current.title,
          oaTaskId: item.oaTaskId,
          from: currentPosition(current),
          scope,
          parent,
          carriedItems,
          subtreeIds,
        });
        if (current.parentId !== null)
          children.get(current.parentId)?.delete(id);
        attach(parentId, id);
        current.parentId = parentId;
        if (carriedItems) {
          for (const descendant of subtreeIds) {
            const row = placements.get(descendant);
            if (row && row.scopeId !== scopeId) {
              if (descendant !== id && !planKeysById.has(descendant)) {
                carriedItems.push({
                  itemId: descendant,
                  title: row.title,
                  from: currentPosition(row),
                });
              }
              row.scopeId = scopeId;
            }
            changedPlacements.add(descendant);
          }
        }
      }
      const patch = Object.fromEntries(
        Object.entries(fields).filter(
          ([field, value]) =>
            value !== undefined && value !== existing[field as keyof Fields],
        ),
      ) as Partial<Fields>;
      if (Object.keys(patch).length > 0) {
        if (
          hasBaseline &&
          (patch.title !== undefined ||
            patch.type !== undefined ||
            patch.description !== undefined)
        ) {
          errors.push(`工作项「${key}」的变更涉及正式基线`);
        }
        if (
          existing.isExternalCommitment &&
          item.type !== 'milestone' &&
          item.type !== 'deliverable'
        ) {
          errors.push(`工作项「${key}」已标记对外承诺，只能是里程碑或交付物`);
        }
        const before = Object.fromEntries(
          (Object.keys(patch) as (keyof Fields)[]).map((field) => [
            field,
            existing[field],
          ]),
        ) as Partial<Fields>;
        if (
          patch.title !== undefined ||
          patch.type !== undefined ||
          patch.description !== undefined
        ) {
          previewRechecks([id]);
        }
        steps.push({
          kind: 'updateItem',
          key,
          itemId: id,
          title: current.title,
          position: { scope, parent },
          before,
          fields: patch,
          acceptanceOwnerId,
          reason:
            patch.acceptanceOwnerId !== undefined ? 'OA 任务重组' : undefined,
        });
      }
      current.title = item.title;
    }
    changedPlacements.add(id);
    const previousStatus = existing?.status ?? 'todo';
    if (item.status === undefined || item.status === previousStatus) {
      if (steps.length === priorStepCount) skipped++;
      continue;
    }
    if (item.status === 'cancelled') {
      if (hasBaseline)
        errors.push(`工作项「${key}」不能在有正式基线的项目或版本中取消`);
      statusSteps.push({
        kind: 'cancelItem',
        key,
        item: ref,
        previousStatus,
        reason: archiveKeys.has(key)
          ? 'OA 任务重组归档'
          : (item.cancelReason ?? 'OA 任务重组'),
      });
    } else if (existing?.status === 'cancelled') {
      errors.push(`工作项「${key}」已取消，不能直接更改状态`);
    } else {
      statusSteps.push({
        kind: 'setStatus',
        key,
        item: ref,
        previousStatus,
        status: item.status,
      });
    }
  }

  for (const group of groupBy([...placements.values()], location).values()) {
    const first = group[0];
    if (
      first &&
      group.length > 1 &&
      group.some((row) => changedPlacements.has(row.id))
    ) {
      errors.push(
        `工作项「${first.title}」在同一位置重名，候选：${group.map(itemLabel).join('、')}`,
      );
    }
  }
  for (const key of archiveKeys) {
    const ref = itemRefs.get(key);
    const row = ref && placements.get(identity(ref));
    const childIds = row && children.get(row.id);
    if (!childIds?.size) continue;
    const remaining = [...childIds]
      .map((id) => placements.get(id))
      .filter((child) => child !== undefined);
    errors.push(
      `工作项「${key}」归档前必须先挪走子项：${remaining.map(itemLabel).join('、')}`,
    );
  }

  // 结构变更会触发已完成祖先的复核；最后再设置表中要求的状态。
  steps.push(...statusSteps);
  const edges = new Map<string, Set<string>>();
  for (const [id, rows] of groupBy(dependencyRows, (row) => row.upstreamId)) {
    edges.set(id, new Set(rows.map((row) => row.downstreamId)));
  }
  checkDuplicates(
    plan.dependencies,
    (edge) => JSON.stringify([edge.upstream, edge.downstream]),
    (edge) => `依赖「${edge.upstream} → ${edge.downstream}」`,
    (edge) => `${edge.upstream} → ${edge.downstream}`,
    errors,
  );
  for (const edge of plan.dependencies) {
    const upstream = itemRefs.get(edge.upstream);
    const downstream = itemRefs.get(edge.downstream);
    if (!upstream) errors.push(`依赖的上游工作项「${edge.upstream}」不存在`);
    if (!downstream)
      errors.push(`依赖的下游工作项「${edge.downstream}」不存在`);
    if (!upstream || !downstream) continue;
    const cancelled = [edge.upstream, edge.downstream].filter(
      (key) =>
        (items.get(key)?.status ?? matched.get(key)?.status) === 'cancelled',
    );
    if (cancelled.length) {
      errors.push(
        `依赖「${edge.upstream} → ${edge.downstream}」的工作项「${cancelled.join('、')}」最终状态为 cancelled`,
      );
      continue;
    }
    const from = identity(upstream);
    const to = identity(downstream);
    const outgoing = edges.get(from) ?? new Set<string>();
    if (outgoing.has(to)) {
      skipped++;
      continue;
    }
    if (reaches(edges, to, from)) {
      errors.push(`依赖「${edge.upstream} → ${edge.downstream}」会形成循环`);
      continue;
    }
    outgoing.add(to);
    edges.set(from, outgoing);
    steps.push({
      kind: 'createDependency',
      key: edge.downstream,
      upstream,
      upstreamKey: edge.upstream,
      downstream,
    });
  }
  if (errors.length) return { errors };
  function finalPosition(id: string) {
    const row = placements.get(id);
    if (!row) throw new Error('无法预览工作项的生效位置');
    return currentPosition(row);
  }
  const refCounts = new Map<string, number>();
  if (
    steps.some((step) => step.kind === 'moveItem' && movesAcrossScopes(step))
  ) {
    const rows = await q
      .select({ itemId: projectItemRefs.workItemId, count: count() })
      .from(projectItemRefs)
      .groupBy(projectItemRefs.workItemId);
    for (const row of rows) refCounts.set(row.itemId, row.count);
  }
  const preview = steps.map((step, index) => {
    const entry = previewStep(step, account, finalPosition);
    const sideEffects: StepSideEffects = {};
    const rechecks = rechecksByStep.get(index);
    if (rechecks) sideEffects.needsRecheck = rechecks;
    if (step.kind === 'moveItem' && movesAcrossScopes(step)) {
      sideEffects.projectItemRefsDeleted = 0;
      for (const id of step.subtreeIds) {
        sideEffects.projectItemRefsDeleted += refCounts.get(id) ?? 0;
        refCounts.delete(id);
      }
    }
    if (step.kind === 'updateItem' && step.fields.acceptanceOwnerId) {
      sideEffects.acceptanceOwnerNotification = {
        kind: 'acceptance_owner_changed',
        recipient: account(step.fields.acceptanceOwnerId),
      };
    }
    return Object.keys(sideEffects).length ? { ...entry, sideEffects } : entry;
  });
  return {
    steps,
    preview,
    skipped,
    state: {
      products: productRows,
      scopes: scopeRows,
      items: itemRows,
      accounts: accounts.map((row) => account(row.id)),
      archiveKeys,
    },
  };
}
