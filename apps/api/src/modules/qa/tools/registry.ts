import { isDeepStrictEqual } from 'node:util';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { mapIdFields } from '../../../core/agent/citations.js';
import { externalExcludedScopeIds } from '../../../core/agent/flags.js';
import { withTransaction } from '../../../core/agent/txContext.js';
import type { Actor } from '../../../core/authz.js';
import type { Db, Queryable } from '../../../core/db.js';
import { AppError } from '../../../core/errors.js';
import type { ToolCall, ToolSpec } from '../../../core/llm.js';
import { normalizedUuid } from '../../../core/uuid.js';
import { appRouter } from '../../../router.js';
import { currentActor } from '../../aiSummary/shared.js';
import { changeCursor } from '../../changes/pagination.js';
import {
  setQuestionStatementTimeout,
  withQuestionDeadline,
} from '../deadline.js';
import type { WorkloadRead } from '../schema.js';
import { registerBaselines } from './baselines.js';
import { registerCalendar } from './calendar.js';
import { registerCenter } from './center.js';
import { registerDelivery } from './delivery.js';
import { registerKnowledge } from './knowledge.js';
import { registerPeople } from './org.js';
import { registerRecords } from './records.js';
import { registerRisks } from './risks.js';
import { registerScopes } from './scopes.js';
import { searchTool } from './search.js';
import { registerSummary } from './summary.js';
import { registerWorkload } from './workload.js';

export type QaCaller = ReturnType<typeof appRouter.createCaller>;
export type ToolRow = { scopeIds: string[] };
type Row = Record<string, unknown> & ToolRow;
type Page = {
  rows: Row[];
  hasMore: boolean;
  nextPage?: unknown;
  workloadUserIds?: string[];
  excludedOccupiedCount?: number;
};
export type QaTool<A> = {
  name: string;
  description: string;
  args: z.ZodType<A>;
  run(caller: QaCaller, args: A, q: Queryable): Promise<Page>;
};
export type AliasMap = {
  toAlias(id: string): string;
  fromAlias(alias: string): string | undefined;
  savePage(page: SavedPage): string;
  readPage(token: string): SavedPage | undefined;
};
type SavedPage = { tool: string; args: unknown; position: unknown };
export type ToolLimits = ReadonlyMap<
  string,
  {
    description: string;
    args: z.ZodType;
    requireCitableRow?: boolean;
  }
>;
export type ToolRunContext = {
  db: Db;
  askerId: string;
  excludedScopeIds: Set<string>;
  allowedToolNames?: ReadonlySet<string>;
  toolLimits?: ToolLimits;
  aliases: AliasMap;
  deadline?: number;
  stop?: AbortSignal;
};
export type ToolOutcome = {
  content: string;
  resultIds: string[];
  sourceScopes: Record<string, string[]>;
  sourceScopeRefs: Record<string, string[]>;
  workloadRead?: WorkloadRead;
  excludedOccupiedCount?: number;
  argIds: string[];
  resultCount: number;
  excludedScopeIds: string[];
  businessScopeIds: string[];
};

export function createAliasMap(): AliasMap {
  const ids = new Map<string, string>();
  const aliases = new Map<string, string>();
  const pages = new Map<string, SavedPage>();
  return {
    toAlias(id) {
      const existing = aliases.get(id);
      if (existing) return existing;
      const alias = `r${ids.size + 1}`;
      ids.set(alias, id);
      aliases.set(id, alias);
      return alias;
    },
    fromAlias: (alias) => ids.get(alias),
    savePage(page) {
      const token = `p${pages.size + 1}`;
      pages.set(token, page);
      return token;
    },
    readPage: (token) => pages.get(token),
  };
}

export type ToolAccess = {
  actor: Actor;
  allows(scopeIds: Iterable<string>): boolean;
};
type AskerTool<A> = Omit<QaTool<A>, 'run'> & {
  run(
    caller: QaCaller,
    args: A,
    q: Queryable,
    access: ToolAccess,
  ): Promise<Page>;
};
const tools = new Map<string, AskerTool<unknown>>();
export function registerQaTool<A>(tool: AskerTool<A>) {
  if (tools.has(tool.name)) throw new Error(`工具名重复 ${tool.name}`);
  tools.set(tool.name, tool);
  return () => {
    if (tools.get(tool.name) === tool) tools.delete(tool.name);
  };
}
export function qaToolSpecs(limits?: ToolLimits): ToolSpec[] {
  return Array.from(tools.values(), (tool) => {
    const { description, args } = limits?.get(tool.name) ?? tool;
    return {
      name: tool.name,
      description,
      parameters: { type: 'object', ...z.toJSONSchema(args) },
    };
  });
}

export { aliasId, cursorArgs, pageArgs } from './args.js';
export function cursorPage(rows: Row[], cursor: string | null): Page {
  return {
    rows,
    hasMore: cursor !== null,
    nextPage: cursor ? { cursor } : undefined,
  };
}
export function arrayPage<T>(rows: T[], cursor?: string) {
  const offset = Number(cursor ?? 0);
  const hasMore = rows.length > offset + 50;
  return {
    rows: rows.slice(offset, offset + 50),
    hasMore,
    nextPage: hasMore ? { offset: offset + 50 } : undefined,
  };
}
const extraIds = new Set([
  'createdBy',
  'updatedBy',
  'judgedBy',
  'reviewedBy',
  'resolvedBy',
]);
// 这些资料可以由 canReadSource 按当前读者权限重新检查。附属行通过所属资料引用。
export const sourceTypes: ReadonlyMap<string, string> = new Map([
  ['work_item', '工作项'],
  ['milestone', '里程碑'],
  ['deliverable', '交付物'],
  ['scope', '项目或版本'],
  ['project', '项目'],
  ['release', '版本'],
  ['record', '日报'],
  ['risk', '问题或风险'],
  ['change_request', '变更申请'],
  ['baseline_version', '基线版本'],
  ['weekly_plan', '周计划'],
  ['calendar_event', '日程'],
  ['memo', '备忘'],
  ['capability', '能力'],
  ['asset', '资产'],
  ['member_profile', '成员档案'],
]);
// 投影附加的权限元数据不属于页面 JSON，也不交给模型。
export const businessScopes = Symbol('businessScopes');
export const reviewSourceId = Symbol('reviewSourceId');
export const memberTaskScopeRef = Symbol('memberTaskScopeRef');
export const occupiedWorkItemId = Symbol('occupiedWorkItemId');
// 只在条件字段实际进入投影时附加；这些外发依据与行的 scopeIds 一起传给子项。
export const fieldScopes = Symbol('fieldScopes');
// 各工具在页面投影上标记来源。先裁剪整条资料，再生成别名及允许引用的 ID。
function projectRows(rows: Row[], access: ToolAccess) {
  const scopesBySource = new Map<string, Set<string>>();
  const scopeRefs = new Map<string, Set<string>>();
  const businessIds = new Set<string>();
  const occupiedItemScopes: Record<string, string[]> = {};

  function visit(
    value: unknown,
    ancestors: ReadonlySet<string>,
    parentScopes: Set<string>,
    citedByParent?: Set<string>,
  ): unknown {
    if (Array.isArray(value))
      return value
        .map((v) => visit(v, ancestors, parentScopes, citedByParent))
        .filter((v) => v !== undefined);
    if (value === null || typeof value !== 'object') return value;
    if (value instanceof Date) return value.toJSON();
    const metadata = value as Record<string, unknown> & {
      [businessScopes]?: string[];
      [reviewSourceId]?: string;
      [memberTaskScopeRef]?: { memberId: string; taskId: string };
      [occupiedWorkItemId]?: string;
      [fieldScopes]?: Iterable<string>;
    };
    const { scopeIds, ...fields } = metadata;
    const localScopes = Array.isArray(scopeIds)
      ? [...scopeIds, ...(metadata[fieldScopes] ?? [])]
      : undefined;
    if (localScopes && !access.allows(localScopes)) return undefined;

    const path = localScopes
      ? new Set([...ancestors, ...localScopes])
      : ancestors;
    const covered = new Set(path);
    const sourceIds = new Set<string>();
    if (localScopes) {
      const occupiedId = metadata[occupiedWorkItemId];
      if (occupiedId) occupiedItemScopes[occupiedId] = [...path];
      if (
        fields.type === 'member_profile' &&
        typeof fields.id === 'string' &&
        !scopeRefs.has(fields.id)
      )
        scopeRefs.set(fields.id, new Set());
      const ref = metadata[memberTaskScopeRef];
      if (ref) scopeRefs.get(ref.memberId)?.add(ref.taskId);
      for (const scope of metadata[businessScopes] ?? [])
        businessIds.add(scope);
      if (metadata[reviewSourceId]) sourceIds.add(metadata[reviewSourceId]);
      if (
        typeof fields.type === 'string' &&
        sourceTypes.has(fields.type) &&
        typeof fields.id === 'string'
      )
        sourceIds.add(fields.id);
      for (const id of sourceIds)
        if (!scopesBySource.has(id)) scopesBySource.set(id, new Set());
    }
    // citation(s) 代表整条投影；普通子项只继承祖先，不继承兄弟条目的范围。
    const projected = Object.fromEntries(
      Object.entries(fields).map(([key, field]) => [
        key,
        visit(
          field,
          path,
          covered,
          key === 'citation' || key === 'citations' ? sourceIds : undefined,
        ),
      ]),
    );
    for (const id of sourceIds) {
      const saved = scopesBySource.get(id);
      for (const scope of covered) saved?.add(scope);
      citedByParent?.add(id);
    }
    for (const scope of covered) parentScopes.add(scope);
    return projected;
  }

  const visible = rows
    .map((row) => visit(row, new Set(), new Set()))
    .filter((row) => row !== undefined);
  return {
    rows: visible,
    occupiedItemScopes,
    resultIds: [...scopesBySource.keys()],
    sourceScopeRefs: Object.fromEntries(
      Array.from(scopeRefs, ([id, refs]) => [id, [...refs]]),
    ),
    sourceScopes: Object.fromEntries(
      Array.from(scopesBySource, ([id, scopes]) => [id, [...scopes]]),
    ),
    businessScopeIds: [...businessIds],
  };
}

const positionSchema = z.union([
  z.strictObject({ cursor: normalizedUuid, afterType: z.string().optional() }),
  z.strictObject({ changeCursor }),
  z.strictObject({ offset: z.number().int().nonnegative() }),
]);
// 令牌只限同次运行的同一个查询。原始 ID 游标及数组偏移都不进入模型消息或 argIds。
function decodeArgs(
  ctx: ToolRunContext,
  tool: string,
  input: Record<string, unknown>,
  argIds: Set<string>,
) {
  const { cursor, ...base } = input;
  const args = mapIdFields(
    base,
    (alias) => {
      const id = ctx.aliases.fromAlias(alias);
      if (!id) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
      const uuid = normalizedUuid.safeParse(id);
      if (!uuid.success) throw new AppError('VALIDATION', '参数无效');
      argIds.add(uuid.data);
      return uuid.data;
    },
    extraIds,
  );
  if (cursor === undefined) return { base, args };
  const saved =
    typeof cursor === 'string' ? ctx.aliases.readPage(cursor) : undefined;
  if (!saved || saved.tool !== tool || !isDeepStrictEqual(saved.args, base))
    throw new AppError('VALIDATION', '参数无效');
  const position = positionSchema.safeParse(saved.position);
  if (!position.success) throw new AppError('VALIDATION', '参数无效');
  const raw = position.data;
  return {
    base,
    args: {
      ...args,
      ...('offset' in raw
        ? { cursor: String(raw.offset) }
        : 'changeCursor' in raw
          ? { cursor: raw.changeCursor }
          : raw),
    },
  };
}

function readOnlyViolation(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    ('code' in error && error.code === '25006') ||
    readOnlyViolation(error.cause)
  );
}
export async function executeQaTool(
  ctx: ToolRunContext,
  call: ToolCall,
  argIds = new Set<string>(),
): Promise<ToolOutcome> {
  const failure = (error: string): ToolOutcome => ({
    content: JSON.stringify({ error }),
    argIds: [...argIds],
    resultIds: [],
    sourceScopes: {},
    sourceScopeRefs: {},
    resultCount: 0,
    excludedScopeIds: [],
    businessScopeIds: [],
  });
  if (ctx.allowedToolNames && !ctx.allowedToolNames.has(call.name))
    return failure('没有这个工具');
  const tool = tools.get(call.name);
  if (!tool) return failure('没有这个工具');
  let input: unknown;
  try {
    input = JSON.parse(call.arguments);
  } catch {
    return failure('参数无效');
  }
  // Skill 的约束只能进一步收窄，不能替代原工具的参数和权限检查。
  const limit = ctx.toolLimits?.get(call.name);
  if (limit && !limit.args.safeParse(input).success) return failure('参数无效');
  const parsed = tool.args.safeParse(input);
  if (
    !parsed.success ||
    !parsed.data ||
    typeof parsed.data !== 'object' ||
    Array.isArray(parsed.data)
  )
    return failure('参数无效');
  try {
    const { base, args } = decodeArgs(
      ctx,
      call.name,
      parsed.data as Record<string, unknown>,
      argIds,
    );
    return await withQuestionDeadline(
      ctx.deadline,
      () =>
        withTransaction(() =>
          ctx.db.transaction(
            async (tx) => {
              if (ctx.deadline !== undefined)
                await setQuestionStatementTimeout(tx, ctx.deadline);
              const actor = await currentActor(tx, ctx.askerId);
              const caller = appRouter.createCaller({
                db: tx as unknown as Db,
                actor,
              });
              const excluded = await externalExcludedScopeIds(tx);
              for (const id of ctx.excludedScopeIds) excluded.add(id);
              const dropped = new Set<string>();
              const access: ToolAccess = {
                actor,
                allows(ids) {
                  let allowed = true;
                  for (const id of ids)
                    if (excluded.has(id)) {
                      dropped.add(id);
                      allowed = false;
                    }
                  return allowed;
                },
              };
              const page = await tool.run(caller, args, tx, access);
              const {
                rows,
                resultIds,
                sourceScopes,
                sourceScopeRefs,
                businessScopeIds,
                occupiedItemScopes,
              } = projectRows(
                limit?.requireCitableRow
                  ? page.rows.filter(
                      (row) =>
                        typeof row.id === 'string' &&
                        typeof row.type === 'string' &&
                        sourceTypes.has(row.type),
                    )
                  : page.rows,
                access,
              );
              const content = JSON.stringify({
                rows: mapIdFields(rows, ctx.aliases.toAlias, extraIds),
                hasMore: page.hasMore,
                nextPage:
                  page.hasMore && page.nextPage !== undefined
                    ? {
                        cursor: ctx.aliases.savePage({
                          tool: call.name,
                          args: base,
                          position: page.nextPage,
                        }),
                      }
                    : undefined,
              });
              return {
                content,
                ...(page.excludedOccupiedCount && {
                  excludedOccupiedCount: page.excludedOccupiedCount,
                }),
                workloadRead: page.workloadUserIds && {
                  userIds: page.workloadUserIds,
                  itemIds: resultIds,
                  occupiedItemScopes,
                },
                resultIds,
                sourceScopes,
                sourceScopeRefs,
                argIds: [...argIds],
                resultCount: rows.length,
                excludedScopeIds: [...dropped],
                businessScopeIds,
              };
            },
            { accessMode: 'read only', isolationLevel: 'repeatable read' },
          ),
        ),
      ctx.stop,
    );
  } catch (error) {
    const cause = error instanceof TRPCError ? error.cause : error;
    if (
      error instanceof TRPCError &&
      error.code === 'BAD_REQUEST' &&
      cause instanceof z.ZodError
    )
      return failure('参数无效');
    if (cause instanceof AppError) {
      if (cause.code === 'VALIDATION') return failure('参数无效');
      if (
        [
          'INACCESSIBLE',
          'UNAUTHENTICATED',
          'MUST_CHANGE_PASSWORD',
          'TOTP_REQUIRED',
        ].includes(cause.code)
      )
        return failure('无权访问或对象不存在');
    }
    if (readOnlyViolation(error)) return failure('无权访问或对象不存在');
    throw error;
  }
}

registerQaTool(searchTool);
registerPeople();
registerScopes();
registerRecords();
registerRisks();
registerDelivery();
registerBaselines();
registerCenter();
registerCalendar();
registerSummary();
registerKnowledge();
registerWorkload();
