import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  and,
  desc,
  eq,
  getTableColumns,
  getTableName,
  type InferInsertModel,
  type InferSelectModel,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import type { PgTable } from 'drizzle-orm/pg-core';
import { type Actor, authorize } from '../../core/authz.js';
import { todayInShanghai } from '../../core/calendar.js';
import { runCommand } from '../../core/command.js';
import type { Db, Tx } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import {
  eventOccurrenceStates,
  eventParticipants,
  events,
} from '../calendar/schema.js';
import { comments, dayThreads, reactions } from '../feedback/schema.js';
import { attachments, importBatches, type RowState } from '../files/schema.js';
import { sha256, stageArchive } from '../files/service.js';
import { memoMentions, memos } from '../memos/schema.js';
import { users } from '../org/schema.js';
import { weeklyPlanItems } from '../plans/schema.js';
import { workRecords } from '../records/schema.js';
import { riskItemLinks, riskItems } from '../risks/schema.js';
import { scopes } from '../scopes/schema.js';
import { workItems } from '../workitems/schema.js';
import { mappingSchema, type OaMapping, weekIdToWeekStart } from './mapping.js';
import {
  type Anomaly,
  type OaComment,
  type OaExport,
  parseOa,
} from './oa-schema.js';

export const defaultOaScopeName = 'OA 迁入';

export type ImportReport = {
  dryRun: boolean;
  counts: Record<string, number>;
  perOwner: Record<string, Record<string, number>>;
  anomalies: Anomaly[];
};
function canonical(value: unknown): string {
  return JSON.stringify(
    JSON.parse(JSON.stringify(value)),
    (_key, v: unknown) =>
      v !== null && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(
            Object.entries(v).sort(([a], [b]) => a.localeCompare(b)),
          )
        : v,
  );
}
const fingerprint = (value: unknown) => sha256(canonical(value));
const date = (value: string | null | undefined) =>
  value ? new Date(value) : null;
function normalizeEventTime(value: string): string {
  const hours = Number(value.slice(0, 2));
  const minutes = Number(value.slice(3, 5));
  const seconds = value.length === 5 ? 0 : Number(value.slice(6));
  const totalSeconds = hours * 3600 + minutes * 60 + seconds;
  // PostgreSQL accepts a 60th second. Leave out-of-range inputs for it to reject.
  if (minutes > 59 || seconds > 60 || totalSeconds > 24 * 3600) return value;
  return [
    Math.floor(totalSeconds / 3600),
    Math.floor(totalSeconds / 60) % 60,
    totalSeconds % 60,
  ]
    .map((part) => String(part).padStart(2, '0'))
    .join(':');
}
const stateKey = (table: PgTable, ref: string) =>
  JSON.stringify([getTableName(table), ref]);
type Saved<T extends PgTable> = {
  row: InferSelectModel<T>;
  blocked: boolean;
  applied: boolean;
  exists: boolean;
  created: boolean;
};

function missingUserReferences(data: OaExport) {
  const known = new Set(data.users.map((person) => person.id));
  const missing = new Map<string, Map<string, number>>();
  function reference(value: unknown, path: string) {
    if (typeof value !== 'string' || !value || known.has(value)) return;
    const fields = missing.get(value) ?? new Map<string, number>();
    fields.set(path, (fields.get(path) ?? 0) + 1);
    missing.set(value, fields);
  }
  // 只统计用户引用；taskId、parentId、entityId 和正文都不是用户引用。
  // 即使某个字段仅留档、不写业务表，也不能遗漏其中缺失的历史用户。
  for (const collection of [
    'tasks',
    'dailyReports',
    'weeklyPlans',
    'memos',
    'events',
    'dayThreads',
    'aiReminders',
    'auditLog',
  ] as const)
    for (const row of data[collection])
      for (const field of [
        'ownerId',
        'createdById',
        'updatedById',
        'resolvedById',
        'completedById',
        'approvedById',
        'actorId',
      ])
        reference(row[field], `${collection}.${field}`);
  for (const person of data.users)
    if (Array.isArray(person.visiblePeerIds))
      for (const id of person.visiblePeerIds)
        reference(id, 'users.visiblePeerIds');
  for (const collection of ['dailyReports', 'memos', 'dayThreads'] as const)
    for (const row of data[collection])
      for (const comment of row.comments)
        reference(comment.authorId, `${collection}.comments.authorId`);
  for (const memo of data.memos)
    for (const field of [
      'mentionUserIds',
      'dismissedMentionByIds',
      'mentionDoneByIds',
    ] as const)
      for (const id of memo[field]) reference(id, `memos.${field}`);
  for (const event of data.events) {
    for (const field of ['participantIds', 'dismissedByIds'] as const)
      for (const id of event[field]) reference(id, `events.${field}`);
    for (const field of [
      'doneMentionDatesByUser',
      'dismissedMentionDatesByUser',
    ] as const)
      for (const id of Object.keys(event[field]))
        reference(id, `events.${field}`);
  }
  for (const thread of data.dayThreads)
    for (const [emoji, ids] of Object.entries(thread.reactions))
      for (const id of ids) reference(id, `dayThreads.reactions.${emoji}`);
  return missing;
}

// 同一引擎用于 dry-run 和真正导入；dry-run 仅查询及内存映射，绝不插入再回滚。
class ImportWriter {
  constructor(
    readonly tx: Tx,
    readonly write: boolean,
    readonly now: Date,
    readonly previousAt: Date | undefined,
    readonly states: Record<string, RowState>,
    readonly report: ImportReport,
  ) {}
  anomaly(kind: string, ref: string, note: string) {
    this.report.anomalies.push({ kind, ref, note });
  }
  async save<T extends PgTable>(
    table: T,
    ref: string,
    values: InferInsertModel<T>,
    updatedAt?: string,
    natural?: SQL,
  ): Promise<Saved<T>> {
    const columns = getTableColumns(table);
    const idColumn = columns.id;
    if (!idColumn) throw new Error('导入目标缺少主键');
    const key = stateKey(table, ref);
    const previous = this.states[key];
    const condition = previous
      ? eq(idColumn, previous.id)
      : (natural ??
        (columns.source && columns.sourceId
          ? and(eq(columns.source, 'oa'), eq(columns.sourceId, ref))
          : undefined));
    const [existing] = condition
      ? await this.tx
          .select()
          .from(table as PgTable)
          .where(condition)
          .for('update')
      : [];
    if (previous && !existing) {
      // 不复活已在 TeamHub 删除的子项。依赖它的父行不存在时停止，而不造悬空外键。
      this.anomaly(
        'local_modified',
        ref,
        `${getTableName(table)} 已在 TeamHub 删除`,
      );
      return {
        row: { ...values, id: previous.id } as InferSelectModel<T>,
        blocked: true,
        applied: false,
        exists: false,
        created: false,
      };
    }
    // 现有在职账号的离职必须经过 org.markDeparted；报告不受本地修改或 OA 时间门槛影响。
    if (
      (table as PgTable) === users &&
      existing?.status === 'active' &&
      (values as typeof users.$inferInsert).status === 'departed'
    ) {
      this.anomaly(
        'user_departed_in_oa',
        ref,
        'OA 已标记离职，保留 TeamHub 在职状态，请管理员通过 org.markDeparted 移交',
      );
      values = {
        ...values,
        status: existing.status,
        departedAt: existing.departedAt,
      };
    }
    if (
      existing &&
      (!previous || fingerprint(existing) !== previous.fingerprint)
    ) {
      this.anomaly(
        'local_modified',
        ref,
        `${getTableName(table)} 已在 TeamHub 修改，保留现值`,
      );
      return {
        row: existing as InferSelectModel<T>,
        blocked: true,
        applied: false,
        exists: true,
        created: false,
      };
    }
    // 改派只作用于未完成/未关闭事项；即使是未被本地修改的历史基线，
    // 也不能被 OA 的 active / resolved 映射重新打开，或丢失暂缓状态。
    if (
      (table as PgTable) === workItems &&
      existing &&
      ['done', 'cancelled'].includes(String(existing.status))
    )
      values = {
        ...values,
        status: existing.status,
        ownerId: existing.ownerId,
      };
    if ((table as PgTable) === riskItems && existing) {
      if (existing.status === 'closed')
        values = {
          ...values,
          status: existing.status,
          handlerId: existing.handlerId,
          closeResult: existing.closeResult,
          resolvedBy: existing.resolvedBy,
          resolvedAt: existing.resolvedAt,
        };
      else if (existing.status === 'deferred')
        values =
          (values as typeof riskItems.$inferInsert).status === 'closed'
            ? { ...values, deferredUntil: null, deferredFrom: null }
            : { ...values, status: 'deferred' };
    }
    if (
      existing &&
      (!updatedAt || !this.previousAt || new Date(updatedAt) <= this.previousAt)
    ) {
      const changed = Object.entries(values).some(
        ([name, value]) =>
          canonical(value) !== canonical(existing[name] ?? null),
      );
      if (changed)
        this.anomaly(
          'oa_not_newer',
          ref,
          `${getTableName(table)} 的 OA 更新时间未晚于上次批次`,
        );
      return {
        row: existing as InferSelectModel<T>,
        blocked: false,
        applied: false,
        exists: true,
        created: false,
      };
    }
    const source = columns.source ? { source: 'oa', sourceId: ref } : {};
    const metadata = {
      ...(columns.version
        ? { version: existing ? Number(existing.version) + 1 : 1 }
        : {}),
      ...(columns.createdAt && !existing ? { createdAt: this.now } : {}),
      ...(columns.updatedAt ? { updatedAt: this.now } : {}),
    };
    const data = { ...source, ...metadata, ...values };
    let saved: Record<string, unknown>;
    if (this.write) {
      const rows = existing
        ? await this.tx
            .update(table as PgTable)
            .set(data)
            .where(eq(idColumn, existing.id))
            .returning()
        : await this.tx
            .insert(table as PgTable)
            .values(data)
            .returning();
      if (!rows[0]) throw new Error('未保存导入行');
      saved = rows[0];
    } else {
      saved = { id: existing?.id ?? randomUUID(), ...existing, ...data };
    }
    this.states[key] = {
      id: String(saved.id),
      fingerprint: fingerprint(saved),
      importedAt: this.now.toISOString(),
    };
    return {
      row: saved as InferSelectModel<T>,
      blocked: false,
      applied: true,
      exists: true,
      created: !existing,
    };
  }
  async syncRelations<
    T extends
      | typeof eventParticipants
      | typeof eventOccurrenceStates
      | typeof memoMentions,
  >(
    table: T,
    parent: { ref: string; created: boolean; updatedAt?: string },
    condition: SQL,
    desired: { ref: string; values: InferInsertModel<T>; natural: SQL }[],
  ) {
    const before = await this.tx
      .select()
      .from(table as PgTable)
      .where(condition)
      .for('update');
    const wanted = new Set(desired.map((entry) => entry.ref));
    // 只管理 OA 子行；本地新建的子行从来不属于导入撤回的目标。
    const removed = before.filter(
      (row) =>
        row.source === 'oa' &&
        typeof row.sourceId === 'string' &&
        !wanted.has(row.sourceId) &&
        !(table === eventParticipants && row.active === false),
    );
    const newer =
      parent.created ||
      (parent.updatedAt !== undefined &&
        this.previousAt !== undefined &&
        new Date(parent.updatedAt) > this.previousAt);
    if (!newer) {
      // 对整个派生集合检查时间，不让尚无数据库行的新状态绕过门槛。
      const changed =
        removed.length > 0 ||
        desired.some((entry) => {
          const row = before.find(
            (row) => row.source === 'oa' && row.sourceId === entry.ref,
          );
          return (
            !row ||
            Object.entries(entry.values).some(
              ([name, value]) =>
                canonical(value) !== canonical(row[name] ?? null),
            )
          );
        });
      if (changed)
        this.anomaly(
          'oa_not_newer',
          parent.ref,
          `${getTableName(table)} 的 OA 更新时间未晚于上次批次，保留关联集合`,
        );
      return;
    }
    for (const entry of desired) {
      await this.save(
        table,
        entry.ref,
        entry.values,
        parent.updatedAt,
        entry.natural,
      );
    }
    for (const row of removed) {
      const ref = String(row.sourceId);
      const key = stateKey(table, ref);
      const previous = this.states[key];
      if (
        !previous ||
        previous.id !== row.id ||
        fingerprint(row) !== previous.fingerprint
      ) {
        this.anomaly(
          'local_modified',
          ref,
          `${getTableName(table)} 已在 TeamHub 修改，不撤回`,
        );
        continue;
      }
      if (table === eventParticipants) {
        // 沿用日程服务的停用语义，保留参与历史；再次加入时显式恢复 active。
        await this.save(
          eventParticipants,
          ref,
          {
            eventId: String(row.eventId),
            userId: String(row.userId),
            active: false,
          },
          parent.updatedAt,
        );
      } else {
        const columns = getTableColumns(table);
        if (this.write)
          await this.tx.delete(table as PgTable).where(eq(columns.id, row.id));
        // 导入主动撤回不等于本地删除；后续更新允许重新加入。
        delete this.states[key];
      }
    }
  }
  async removeLink(ref: string, updatedAt?: string) {
    const key = stateKey(riskItemLinks, ref);
    const previous = this.states[key];
    if (!previous) return;
    const [link] = await this.tx
      .select()
      .from(riskItemLinks)
      .where(eq(riskItemLinks.id, previous.id))
      .for('update');
    if (!link || fingerprint(link) !== previous.fingerprint) {
      this.anomaly(
        'local_modified',
        ref,
        '问题链接已在 TeamHub 修改，保留现值',
      );
      return;
    }
    if (
      !updatedAt ||
      !this.previousAt ||
      new Date(updatedAt) <= this.previousAt
    )
      return;
    if (this.write)
      await this.tx
        .delete(riskItemLinks)
        .where(eq(riskItemLinks.id, previous.id));
    delete this.states[key];
  }
}

async function importData(
  w: ImportWriter,
  data: OaExport,
  mapping: OaMapping,
  defaultScopeId: string | null,
) {
  const [rootOwner] = await w.tx
    .select()
    .from(users)
    .where(
      or(
        eq(users.loginName, mapping.defaultRootOwner),
        sql`${users.id}::text = ${mapping.defaultRootOwner}`,
      ),
    );
  if (rootOwner?.status !== 'active')
    throw new AppError('VALIDATION', '默认根负责人必须是现有在职 TeamHub 账号');
  const rootOwnerId = rootOwner.id;
  const people = new Map<string, string>();
  const peopleById = new Map([[rootOwnerId, rootOwner]]);
  const activePeople: string[] = [];
  const departedPeople = new Set<string>();
  const existingUsers = await w.tx.select().from(users);
  const importedUsers = new Map(
    existingUsers
      .filter((person) => person.source === 'oa' && person.sourceId)
      .map((person) => [person.sourceId, person]),
  );
  const missing = missingUserReferences(data);
  const sourcePeople: OaExport['users'] = [...data.users];
  for (const [id, fields] of missing) {
    sourcePeople.push({ id, name: `未知 OA 用户（${id}）` });
    const total = [...fields.values()].reduce((sum, n) => sum + n, 0);
    const references = [...fields]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([path, count]) => `${path}（${count} 次）`)
      .join('、');
    w.anomaly(
      'user_missing',
      id,
      `OA 用户未在 users 中导出，共 ${total} 次引用：${references}；按 OA id 复用账号，不存在则建立已离职占位账号`,
    );
  }
  const loginNames = new Set(existingUsers.map((person) => person.loginName));
  const exportedNames = new Set(sourcePeople.map((person) => person.name));
  // 固定分配顺序，并保留已导入账号的登录名；重新排序或增量导出不会换号。
  for (const person of sourcePeople.sort((a, b) => a.id.localeCompare(b.id))) {
    const existing = importedUsers.get(person.id);
    let loginName = existing?.loginName ?? person.name;
    if (!existing) {
      let suffix = 2;
      while (
        loginNames.has(loginName) ||
        (loginName !== person.name && exportedNames.has(loginName))
      )
        loginName = `${person.name}_${suffix++}`;
    }
    const previous = w.states[stateKey(users, person.id)];
    if (
      loginName !== person.name &&
      (!existing || !previous || fingerprint(existing) === previous.fingerprint)
    )
      w.anomaly(
        'login_name_collision',
        person.id,
        `姓名对应的登录名需区分，使用 ${loginName}；已导入账号保留原登录名`,
      );
    loginNames.add(loginName);
    const { row } = await w.save(
      users,
      person.id,
      {
        loginName,
        displayName: person.name,
        status:
          missing.has(person.id) || person.deletedAt ? 'departed' : 'active',
        departedAt: date(person.deletedAt),
        // 不复制 OA 密码，导入新账号依赖表默认值：password_hash=NULL、must_change_password=true。
      },
      person.updatedAt,
    );
    people.set(person.id, row.id);
    peopleById.set(row.id, row);
    if (row.status === 'active') activePeople.push(person.id);
    else departedPeople.add(row.id);
  }
  const user = (id: string | undefined | null): string => {
    const mapped = id ? people.get(id) : undefined;
    if (!mapped)
      throw new AppError(
        'VALIDATION',
        'OA 用户引用不存在，请先修正合成样本或映射',
      );
    return mapped;
  };
  const sourceOwners = new Map(
    [...people].map(([sourceId, targetId]) => [targetId, sourceId]),
  );
  sourceOwners.set(rootOwnerId, mapping.defaultRootOwner);
  async function person(id: string) {
    const cached = peopleById.get(id);
    if (cached) return cached;
    const [row] = await w.tx.select().from(users).where(eq(users.id, id));
    if (!row) throw new AppError('VALIDATION', '负责人账号不存在');
    peopleById.set(id, row);
    return row;
  }
  async function activeOwner(id: string) {
    return (await person(id)).status === 'active';
  }
  async function ownerLabel(id: string) {
    const row = await person(id);
    const sourceId = sourceOwners.get(id);
    const original = data.users.find((entry) => entry.id === sourceId);
    return original
      ? `${original.name}（OA id: ${original.id}）`
      : `${row.displayName}（${sourceId ?? row.loginName}）`;
  }
  async function reportDeparture(
    kind: 'owner_departed' | 'handler_departed',
    ref: string,
    originalId: string,
    currentId: string,
    replacementId: string,
    blocked: boolean,
  ) {
    const original = await ownerLabel(originalId);
    const replacement = await ownerLabel(replacementId);
    w.anomaly(
      kind,
      ref,
      !blocked && currentId === replacementId
        ? `原负责人 ${original} 已离职，改派为 ${replacement}`
        : `原负责人 ${original} 已离职；未改派，保留 ${await ownerLabel(currentId)}（本地修改或 OA 更新时间保护），建议改派为 ${replacement}`,
    );
  }
  let fallbackScope: typeof scopes.$inferSelect | undefined;
  async function defaultScope() {
    if (fallbackScope) return fallbackScope;
    if (defaultScopeId) {
      [fallbackScope] = await w.tx
        .select()
        .from(scopes)
        .where(eq(scopes.id, defaultScopeId));
      if (!fallbackScope)
        throw new AppError('VALIDATION', '原导入项目已不存在');
    } else {
      const values = {
        name: defaultOaScopeName,
        kind: 'project' as const,
        rootOwnerId,
        status: 'active' as const,
        isExternal: false,
      };
      if (w.write)
        [fallbackScope] = await w.tx.insert(scopes).values(values).returning();
      else
        fallbackScope = {
          ...values,
          id: randomUUID(),
        } as typeof scopes.$inferSelect;
    }
    if (!fallbackScope) throw new Error('未取得默认导入项目');
    return fallbackScope;
  }
  const taskMap = new Map(data.tasks.map((task) => [task.id, task]));
  const items = new Map<string, typeof workItems.$inferSelect>();
  const itemsById = new Map<string, typeof workItems.$inferSelect>();
  async function itemById(id: string | null) {
    if (!id) return null;
    const cached = itemsById.get(id);
    if (cached) return cached;
    const [row] = await w.tx
      .select()
      .from(workItems)
      .where(eq(workItems.id, id));
    if (!row) throw new AppError('VALIDATION', '关联工作项不存在');
    itemsById.set(id, row);
    return row;
  }
  // 缺负责人、离职负责人、问题处理人共用这一条链；读取实际保存的父链，
  // 包括 TeamHub 本地移动过的祖先，不把父节点负责人误当作项目根负责人。
  async function fallbackOwner(
    item: typeof workItems.$inferSelect | null,
    scopeId: string | null = item?.scopeId ?? null,
  ): Promise<string> {
    const visited = new Set<string>();
    while (item) {
      if (visited.has(item.id))
        throw new AppError('VALIDATION', '工作项层级存在循环');
      visited.add(item.id);
      if (await activeOwner(item.ownerId)) return item.ownerId;
      item = await itemById(item.parentId);
    }
    if (!scopeId) return rootOwnerId;
    const scope =
      fallbackScope?.id === scopeId
        ? fallbackScope
        : (await w.tx.select().from(scopes).where(eq(scopes.id, scopeId)))[0];
    if (!scope) throw new AppError('VALIDATION', '所属项目或版本不存在');
    return (await activeOwner(scope.rootOwnerId))
      ? scope.rootOwnerId
      : rootOwnerId;
  }
  const visiting = new Set<string>();
  async function importTask(
    id: string,
  ): Promise<typeof workItems.$inferSelect> {
    const saved = items.get(id);
    if (saved) return saved;
    if (visiting.has(id))
      throw new AppError('VALIDATION', 'OA 任务层级存在循环');
    const task = taskMap.get(id);
    if (!task) throw new AppError('VALIDATION', 'OA 任务父节点不存在');
    visiting.add(id);
    const parent = task.parentId ? await importTask(task.parentId) : null;
    let scope: { id: string };
    const mappedScopeId = mapping.roots[id];
    if (parent) {
      scope = { id: parent.scopeId };
    } else if (mappedScopeId) {
      const [mapped] = await w.tx
        .select()
        .from(scopes)
        .where(eq(scopes.id, mappedScopeId));
      if (!mapped || !['draft', 'active'].includes(mapped.status))
        throw new AppError('VALIDATION', '映射项目或版本不存在或已结束');
      scope = mapped;
    } else scope = await defaultScope();
    const originalOwnerId = task.ownerId ? user(task.ownerId) : null;
    const ownerId =
      originalOwnerId && (await activeOwner(originalOwnerId))
        ? originalOwnerId
        : await fallbackOwner(parent, scope.id);
    const { row, blocked } = await w.save(
      workItems,
      task.id,
      {
        title: task.title,
        description: task.description,
        type: parent ? 'task' : 'work_package',
        parentId: parent?.id ?? null,
        scopeId: scope.id,
        ownerId,
        status: 'in_progress',
      },
      task.updatedAt,
    );
    if (!originalOwnerId)
      w.anomaly(
        'owner_missing',
        task.id,
        `OA 未填写负责人，按祖先、项目根负责人和默认负责人顺序推断为 ${await ownerLabel(ownerId)}；实际保留 ${await ownerLabel(row.ownerId)}`,
      );
    if (!['done', 'cancelled'].includes(row.status)) {
      const departedOwnerId = !(await activeOwner(row.ownerId))
        ? row.ownerId
        : originalOwnerId && !(await activeOwner(originalOwnerId))
          ? originalOwnerId
          : null;
      if (departedOwnerId)
        await reportDeparture(
          'owner_departed',
          task.id,
          departedOwnerId,
          row.ownerId,
          await fallbackOwner(await itemById(row.parentId), row.scopeId),
          blocked,
        );
    }
    items.set(id, row);
    itemsById.set(row.id, row);
    const ownerRef = sourceOwners.get(row.ownerId) ?? row.ownerId;
    const ownerCounts = Object.hasOwn(w.report.perOwner, ownerRef)
      ? (w.report.perOwner[ownerRef] ?? {})
      : {};
    ownerCounts.tasks = (ownerCounts.tasks ?? 0) + 1;
    Object.defineProperty(w.report.perOwner, ownerRef, {
      value: ownerCounts,
      enumerable: true,
      configurable: true,
      writable: true,
    });
    visiting.delete(id);
    return row;
  }
  for (const task of data.tasks) await importTask(task.id);
  for (const rootId of Object.keys(mapping.roots)) {
    if (!taskMap.has(rootId) || taskMap.get(rootId)?.parentId)
      throw new AppError('VALIDATION', '映射只能指向存在的第一层 OA 任务');
  }
  async function importComments(
    list: OaComment[],
    target: Partial<typeof comments.$inferInsert>,
  ) {
    for (const c of list) {
      await w.save(
        comments,
        c.id,
        {
          ...target,
          authorId: user(c.authorId),
          text: c.text,
          deletedAt: date(c.deletedAt),
          ...(c.createdAt ? { createdAt: new Date(c.createdAt) } : {}),
        },
        c.updatedAt,
      );
    }
  }
  const workItem = (
    taskId: string | null | undefined,
    ref: string,
    kind: string,
  ) => {
    const item = taskId ? items.get(taskId) : undefined;
    if (taskId && !item)
      w.anomaly(kind, ref, '未找到 OA 工作项，保留为不关联工作项');
    return item?.id ?? null;
  };
  for (const r of data.dailyReports) {
    const itemId = workItem(r.taskId, r.id, 'record_task_missing');
    if (r.hours != null && r.hours > 24)
      w.anomaly('hours_over_24', r.id, '单条工时超过 24 小时，原样保留');
    if (!r.detail.trim())
      w.anomaly(
        'empty_detail',
        r.id,
        '日报正文为空，映射为「（OA 原文为空）」',
      );
    if (r.resolved && !r.solution.trim())
      w.anomaly(
        'resolved_without_solution',
        r.id,
        'OA 已标记解决但没有解决说明，关闭结果映射为「（OA 中已标记解决，未填写解决说明）」',
      );
    // 先保护记录，避免已经手改的记录被间接关联到新的 OA 问题。
    const record = await w.save(
      workRecords,
      r.id,
      {
        ownerId: user(r.ownerId),
        workDate: r.date,
        workItemId: itemId,
        scopeId: null,
        doneText: r.detail.trim() ? r.detail : '（OA 原文为空）',
        problemText: r.notes,
        hours: r.hours ?? null,
        submittedAt: new Date(r.createdAt),
        createdAt: new Date(r.createdAt),
        createdBy: user(r.createdById ?? r.ownerId),
        updatedBy: user(r.updatedById ?? r.ownerId),
      },
      r.updatedAt,
    );
    let reportedIssue: typeof riskItems.$inferSelect | undefined;
    let issueBlocked = record.blocked;
    if (
      !record.blocked &&
      r.notes.trim() &&
      (record.applied || record.row.riskItemId)
    ) {
      const issue = await w.save(
        riskItems,
        r.id,
        {
          kind: 'issue',
          title: r.notes,
          impact: r.notes,
          handlerId:
            !r.resolved && !(await activeOwner(user(r.ownerId)))
              ? await fallbackOwner(await itemById(record.row.workItemId))
              : user(r.ownerId),
          status: r.resolved ? 'closed' : 'open',
          closeResult: r.resolved
            ? r.solution.trim()
              ? r.solution
              : '（OA 中已标记解决，未填写解决说明）'
            : null,
          resolvedBy: r.resolved ? user(r.resolvedById) : null,
          resolvedAt: r.resolved ? date(r.resolvedAt) : null,
        },
        r.updatedAt,
      );
      if (issue.exists) reportedIssue = issue.row;
      issueBlocked = issue.blocked;
      if (!issue.blocked) {
        if (record.row.workItemId)
          await w.save(
            riskItemLinks,
            r.id,
            {
              riskItemId: issue.row.id,
              workItemId: record.row.workItemId,
              scopeId: null,
            },
            r.updatedAt,
          );
        else await w.removeLink(r.id, r.updatedAt);
        if (!record.row.riskItemId) {
          // 同一次导入事务内补循环关系，之后刷新指纹；不是第二条审计或业务命令。
          if (w.write) {
            const [linked] = await w.tx
              .update(workRecords)
              .set({ riskItemId: issue.row.id })
              .where(eq(workRecords.id, record.row.id))
              .returning();
            if (!linked) throw new Error('未建立记录问题关系');
            w.states[stateKey(workRecords, r.id)] = {
              id: linked.id,
              fingerprint: fingerprint(linked),
              importedAt: w.now.toISOString(),
            };
          }
        }
      }
    }
    // 本地修改阻止同步，但不能阻止报告仍然存在的未关闭问题。
    if (!reportedIssue && record.exists && record.row.riskItemId)
      [reportedIssue] = await w.tx
        .select()
        .from(riskItems)
        .where(eq(riskItems.id, record.row.riskItemId));
    if (reportedIssue && reportedIssue.status !== 'closed') {
      const departedHandlerId = !(await activeOwner(reportedIssue.handlerId))
        ? reportedIssue.handlerId
        : !(await activeOwner(user(r.ownerId)))
          ? user(r.ownerId)
          : null;
      if (departedHandlerId)
        await reportDeparture(
          'handler_departed',
          r.id,
          departedHandlerId,
          reportedIssue.handlerId,
          await fallbackOwner(await itemById(record.row.workItemId)),
          issueBlocked,
        );
    }
    if (record.exists)
      await importComments(r.comments, { workRecordId: record.row.id });
  }
  for (const p of data.weeklyPlans) {
    if (!p.detail.trim())
      w.anomaly(
        'empty_detail',
        p.id,
        '周计划正文为空，映射为「（OA 原文为空）」',
      );
    const completedAt = p.completed
      ? (date(p.completedAt ?? p.updatedAt ?? p.createdAt) ?? w.now)
      : null;
    if (completedAt && !p.completedAt)
      w.anomaly(
        'plan_completed_at_inferred',
        p.id,
        `OA 没有完成时间，按更新时间、创建时间、导入时间顺序推断为 ${completedAt.toISOString()}`,
      );
    if (
      p.createdAt &&
      new Date(
        `${todayInShanghai(new Date(p.createdAt))}T00:00:00Z`,
      ).getUTCDay() === 0
    )
      w.anomaly(
        'plan_created_on_sunday',
        p.id,
        '周日创建的计划，保留 OA 周分组',
      );
    await w.save(
      weeklyPlanItems,
      p.id,
      {
        ownerId: user(p.ownerId),
        workItemId: workItem(p.taskId, p.id, 'plan_task_missing'),
        weekStart: weekIdToWeekStart(p.weekId),
        detail: p.detail.trim() ? p.detail : '（OA 原文为空）',
        completed: p.completed,
        completedAt,
        confirmed: p.approved,
        reviewComment: p.comment,
        reviewedBy: p.approvedById ? user(p.approvedById) : null,
        reviewedAt: date(p.approvedAt),
        ...(p.createdAt ? { createdAt: new Date(p.createdAt) } : {}),
      },
      p.updatedAt,
    );
  }
  for (const m of data.memos) {
    const completedBy = m.completed
      ? user(m.completedById ?? m.createdById)
      : null;
    const completedAt = m.completed
      ? (date(m.completedAt ?? m.updatedAt ?? m.createdAt) ?? w.now)
      : null;
    if (m.completed && (!m.completedById || !m.completedAt))
      w.anomaly(
        'memo_completion_inferred',
        m.id,
        [
          !m.completedById
            ? `缺 completedById，按 createdById 推断完成人为 ${await ownerLabel(user(m.createdById))}`
            : '',
          !m.completedAt
            ? `缺 completedAt，按更新时间、创建时间、导入时间顺序推断为 ${completedAt?.toISOString()}`
            : '',
        ]
          .filter(Boolean)
          .join('；'),
      );
    const memo = await w.save(
      memos,
      m.id,
      {
        kind: m.scope === 'longTerm' ? 'long_term' : 'weekly',
        weekStart:
          m.scope === 'longTerm' ? null : weekIdToWeekStart(m.weekId ?? ''),
        text: m.text,
        color: m.color,
        priority: m.priority,
        mentionAll: m.mentionAll,
        createdBy: user(m.createdById),
        completed: m.completed,
        completedBy,
        completedAt,
      },
      m.updatedAt,
    );
    if (!memo.exists) continue;
    await w.syncRelations(
      memoMentions,
      { ref: m.id, created: memo.created, updatedAt: m.updatedAt },
      eq(memoMentions.memoId, memo.row.id),
      [...new Set(m.mentionAll ? activePeople : m.mentionUserIds)].map(
        (person) => ({
          ref: JSON.stringify([m.id, person]),
          values: {
            memoId: memo.row.id,
            userId: user(person),
            state: m.mentionDoneByIds.includes(person)
              ? 'done'
              : m.dismissedMentionByIds.includes(person)
                ? 'dismissed'
                : 'pending',
          },
          natural: and(
            eq(memoMentions.memoId, memo.row.id),
            eq(memoMentions.userId, user(person)),
          ) as SQL,
        }),
      ),
    );
    await importComments(m.comments, { memoId: memo.row.id });
  }
  for (const e of data.events) {
    const { startTime, endTime } = e;
    const timeMissing = !startTime || !endTime;
    if (timeMissing)
      w.anomaly(
        'event_time_missing',
        e.id,
        'OA 缺开始或结束时间，按全天导入为 00:00–23:59',
      );
    if (e.dismissedByIds.length)
      w.anomaly(
        'event_dismissed_ignored',
        e.id,
        'dismissedByIds 不导入，按每次日程的状态处理',
      );
    const event = await w.save(
      events,
      e.id,
      {
        title: e.title,
        startDate: e.startDate,
        startTime: timeMissing ? '00:00:00' : normalizeEventTime(startTime),
        endTime: timeMissing ? '23:59:00' : normalizeEventTime(endTime),
        location: e.location,
        meetingUrl: e.meetingLink,
        description: e.notes,
        recurrence: e.recurrence,
        recurrenceEnd: e.recurrenceEnd ?? null,
        createdBy: user(e.createdById),
      },
      e.updatedAt,
    );
    if (!event.exists) continue;
    const parent = {
      ref: e.id,
      created: event.created,
      updatedAt: e.updatedAt,
    };
    await w.syncRelations(
      eventParticipants,
      parent,
      eq(eventParticipants.eventId, event.row.id),
      [...new Set(e.participantIds)].map((person) => ({
        ref: JSON.stringify([e.id, person]),
        values: {
          eventId: event.row.id,
          userId: user(person),
          active: !departedPeople.has(user(person)),
        },
        natural: and(
          eq(eventParticipants.eventId, event.row.id),
          eq(eventParticipants.userId, user(person)),
        ) as SQL,
      })),
    );
    const occurrenceValues: {
      ref: string;
      values: typeof eventOccurrenceStates.$inferInsert;
      natural: SQL;
    }[] = [];
    // 处理历史不授予参与资格，与当前参与人集合独立映射。
    for (const person of new Set([
      ...Object.keys(e.doneMentionDatesByUser),
      ...Object.keys(e.dismissedMentionDatesByUser),
    ])) {
      const done = new Set(e.doneMentionDatesByUser[person] ?? []);
      for (const occurrence of new Set([
        ...done,
        ...(e.dismissedMentionDatesByUser[person] ?? []),
      ])) {
        occurrenceValues.push({
          ref: JSON.stringify([e.id, person, occurrence]),
          values: {
            eventId: event.row.id,
            userId: user(person),
            date: occurrence,
            state: done.has(occurrence) ? 'done' : 'dismissed',
          },
          natural: and(
            eq(eventOccurrenceStates.eventId, event.row.id),
            eq(eventOccurrenceStates.userId, user(person)),
            eq(eventOccurrenceStates.date, occurrence),
          ) as SQL,
        });
      }
    }
    await w.syncRelations(
      eventOccurrenceStates,
      parent,
      eq(eventOccurrenceStates.eventId, event.row.id),
      occurrenceValues,
    );
  }
  for (const d of data.dayThreads) {
    const thread = await w.save(
      dayThreads,
      d.id,
      {
        ownerId: user(d.ownerId),
        workDate: d.date,
        ownerSeenAt: date(d.ownerSeenAt),
        sourceId: d.id,
      },
      d.updatedAt,
      and(
        eq(dayThreads.ownerId, user(d.ownerId)),
        eq(dayThreads.workDate, d.date),
      ),
    );
    if (!thread.exists) continue;
    await importComments(d.comments, { dayThreadId: thread.row.id });
    for (const [emoji, people] of Object.entries(d.reactions))
      for (const person of new Set(people))
        await w.save(
          reactions,
          JSON.stringify([d.id, emoji, person]),
          {
            dayThreadId: thread.row.id,
            emoji,
            userId: user(person),
          },
          d.updatedAt,
          and(
            eq(reactions.dayThreadId, thread.row.id),
            eq(reactions.emoji, emoji),
            eq(reactions.userId, user(person)),
          ),
        );
  }
  return fallbackScope?.id ?? defaultScopeId;
}

export async function runImport(
  db: Db,
  o: {
    file: string;
    mapping: OaMapping;
    dryRun: boolean;
    actor: Actor;
    synthetic?: boolean;
  },
): Promise<ImportReport> {
  await authorize(db, o.actor, async () => null);
  if (o.mapping.isSynthetic === true && o.synthetic !== true)
    throw new AppError(
      'VALIDATION',
      '映射文件里的 isSynthetic 不起作用；导入虚构数据请在命令里加 --synthetic',
    );
  // 只有本次显式声明才视为虚构；旧映射字段不能使未标记的导入绕过外发锁。
  // 有效标记仍参与映射指纹，重导不能改写或复用另一种分类的历史批次。
  const mapping = {
    ...mappingSchema.parse(o.mapping),
    isSynthetic: o.synthetic === true,
  };
  const raw = await readFile(o.file);
  const report: ImportReport = {
    dryRun: o.dryRun,
    counts: {},
    perOwner: {},
    anomalies: [],
  };
  const perOwner = new Map<string, Record<string, number>>();
  const data = parseOa(JSON.parse(raw.toString('utf8')), report.anomalies);
  for (const kind of [
    'users',
    'tasks',
    'dailyReports',
    'weeklyPlans',
    'memos',
    'events',
    'dayThreads',
  ] as const) {
    report.counts[kind] = data[kind].length;
    for (const row of data[kind]) {
      const owner =
        kind === 'tasks'
          ? null
          : kind === 'users'
            ? row.id
            : (kind === 'memos' || kind === 'events') &&
                typeof row.createdById === 'string'
              ? row.createdById
              : typeof row.ownerId === 'string'
                ? row.ownerId
                : null;
      if (owner) {
        const counts = perOwner.get(owner) ?? {};
        counts[kind] = (counts[kind] ?? 0) + 1;
        perOwner.set(owner, counts);
      }
    }
  }
  report.perOwner = Object.fromEntries(perOwner);
  const sourceFileSha256 = sha256(raw);
  const mappingSha256 = fingerprint(mapping);
  const staged = o.dryRun ? null : await stageArchive(raw, o.file, o.actor);
  try {
    return await runCommand(
      db,
      {
        name: 'import.oa',
        actor: o.actor,
        input: { sourceFileSha256, mappingSha256, dryRun: o.dryRun },
      },
      async (c) => {
        const actingAs = await authorize(c.tx, c.actor, async () => null);
        // 导入专用锁，既不锁项目也不影响项目级版本；串行分配 source_id 和默认项目。
        await c.tx.execute(
          sql`select pg_advisory_xact_lock(hashtext('teamhub:oa-import'))`,
        );
        const [previous] = await c.tx
          .select()
          .from(importBatches)
          .orderBy(desc(importBatches.createdAt), desc(importBatches.id))
          .limit(1);
        const [same] = await c.tx
          .select({ id: importBatches.id })
          .from(importBatches)
          .where(
            and(
              eq(importBatches.sourceFileSha256, sourceFileSha256),
              eq(importBatches.mappingSha256, mappingSha256),
            ),
          );
        const now = new Date();
        const writer = new ImportWriter(
          c.tx,
          !o.dryRun && !same,
          now,
          previous?.createdAt,
          structuredClone(previous?.rowStates ?? {}),
          report,
        );
        const defaultScopeId = await importData(
          writer,
          data,
          mapping,
          previous?.defaultScopeId ?? null,
        );
        if (!writer.write || !staged) return report;
        const [attachment] = await c.tx
          .insert(attachments)
          .values(staged.values)
          .returning();
        if (!attachment) throw new Error('未保存导入归档');
        const [batch] = await c.tx
          .insert(importBatches)
          .values({
            sourceFileSha256,
            mappingSha256,
            attachmentId: attachment.id,
            counts: report.counts,
            perOwner: report.perOwner,
            anomalies: report.anomalies,
            rowStates: writer.states,
            defaultScopeId,
            isSynthetic: mapping.isSynthetic,
            createdBy: c.actor.userId,
            createdAt: now,
          })
          .returning({ id: importBatches.id });
        if (!batch) throw new Error('未保存导入批次');
        await c.audit({
          action: 'import.oa',
          objectType: 'import_batch',
          objectId: batch.id,
          actingAs,
          before: null,
          after: {
            counts: report.counts,
            anomalies: report.anomalies,
            isSynthetic: mapping.isSynthetic,
          },
        });
        return report;
      },
    );
  } finally {
    // 是否真正引用附件以数据库为准，包含重复批次以及提交失败两种情况。
    if (staged) {
      const [stored] = await db
        .select({ id: attachments.id })
        .from(attachments)
        .where(eq(attachments.storageKey, staged.values.storageKey));
      if (!stored) await staged.discard();
    }
  }
}
