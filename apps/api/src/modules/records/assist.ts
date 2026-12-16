import {
  and,
  desc,
  eq,
  exists,
  gte,
  inArray,
  lte,
  max,
  or,
  type SQLWrapper,
  sql,
} from 'drizzle-orm';
import { type Actor, authorize } from '../../core/authz.js';
import {
  addDays,
  previousWorkday,
  todayInShanghai,
} from '../../core/calendar.js';
import type { Queryable } from '../../core/db.js';
import { AppError } from '../../core/errors.js';
import { activeMember } from '../assets/rules.js';
import { assets } from '../assets/schema.js';
import { users } from '../org/schema.js';
import { weeklyPlanItems as plans } from '../plans/schema.js';
import { plansInWeekWhere } from '../plans/service.js';
import { resolvedRiskLinks } from '../risks/links.js';
import { visibleRisksWhere } from '../risks/rules.js';
import { riskItems } from '../risks/schema.js';
import { products } from '../scopes/schema.js';
import { canEditItem, canReadItem } from '../workitems/rules.js';
import { workItems } from '../workitems/schema.js';
import { workRecords } from './schema.js';
import { visibleOwnerWhere, visibleRecordsWhere } from './visibility.js';

export const completionFields = [
  'doneText',
  'progressText',
  'nextText',
] as const;
const limit = 8;
const recentDays = 30;
const blockedWords = ['卡住', '等待', '阻塞', '依赖于'] as const;
const completedWords = ['完成', '已完成', '搞定'] as const;
const negatedCompletionPhrases = [
  '未完成',
  '未能完成',
  '没完成',
  '没能完成',
  '没有完成',
  '未搞定',
  '未能搞定',
  '没搞定',
  '没能搞定',
  '没有搞定',
] as const;
const negatedCompletionPattern = new RegExp(
  negatedCompletionPhrases.join('|'),
  'g',
);
const dailyHoursLimit = 24;

function candidateText(column: SQLWrapper) {
  return sql<string>`btrim(${column})`;
}

async function previousDate(q: Queryable, today: string) {
  try {
    return await previousWorkday(q, today);
  } catch (error) {
    if (error instanceof AppError && error.code === 'INVALID_STATE')
      return null;
    throw error;
  }
}

export async function completions(
  q: Queryable,
  actor: Actor,
  input: {
    workItemId: string | null;
    field: (typeof completionFields)[number];
    prefix: string;
  },
): Promise<string[]> {
  const prefix = input.prefix.trimStart();
  const { workItemId } = input;
  const matches = (text: SQLWrapper) =>
    sql<boolean>`starts_with(lower(${text}), lower(${prefix}))`;
  const candidates = new Set<string>();
  const add = (rows: { text: string }[]) => {
    for (const { text } of rows) candidates.add(text);
  };

  if (workItemId) {
    await authorize(q, actor, canReadItem(workItemId));
    const title = candidateText(workItems.title);
    const [item] = await q
      .select({ text: title, matches: matches(title) })
      .from(workItems)
      .where(eq(workItems.id, workItemId));
    if (!item) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
    if (!prefix) return [];
    if (item.matches) candidates.add(item.text);

    const today = todayInShanghai();
    const previous = await previousDate(q, today);
    const ownRecords = and(
      await visibleRecordsWhere(q, actor),
      eq(workRecords.ownerId, actor.userId),
      eq(workRecords.workItemId, workItemId),
    );
    if (previous) {
      const text = candidateText(workRecords.nextText);
      add(
        await q
          .selectDistinct({ text })
          .from(workRecords)
          .where(
            and(ownRecords, eq(workRecords.workDate, previous), matches(text)),
          )
          .orderBy(text)
          .limit(limit),
      );
    }

    const text = candidateText(workRecords[input.field]);
    add(
      await q
        .select({ text })
        .from(workRecords)
        .where(
          and(
            ownRecords,
            gte(workRecords.workDate, addDays(today, -recentDays + 1)),
            lte(workRecords.workDate, today),
            matches(text),
          ),
        )
        .groupBy(text)
        .orderBy(desc(max(workRecords.workDate)), text)
        .limit(limit),
    );

    const detail = candidateText(plans.detail);
    add(
      await q
        .selectDistinct({ text: detail })
        .from(plans)
        .where(
          and(
            await visibleOwnerWhere(q, actor, plans.ownerId, plans.workItemId),
            eq(plans.workItemId, workItemId),
            plansInWeekWhere(today),
            matches(detail),
          ),
        )
        .orderBy(detail)
        .limit(limit),
    );
  }

  if (!prefix || candidates.size >= limit)
    return [...candidates].slice(0, limit);
  // 目录条目名称按产品、资产列表的规则可见。这里只查询名称。
  await authorize(q, actor, activeMember);
  const productName = candidateText(products.name);
  add(
    await q
      .selectDistinct({ text: productName })
      .from(products)
      .where(matches(productName))
      .orderBy(productName)
      .limit(limit),
  );
  const assetName = candidateText(assets.name);
  add(
    await q
      .selectDistinct({ text: assetName })
      .from(assets)
      .where(matches(assetName))
      .orderBy(assetName)
      .limit(limit),
  );
  return [...candidates].slice(0, limit);
}

async function ownRecord(q: Queryable, actor: Actor, recordId: string) {
  const [row] = await q
    .select({
      record: workRecords,
      item: {
        id: workItems.id,
        parentId: workItems.parentId,
        scopeId: workItems.scopeId,
        status: workItems.status,
      },
    })
    .from(workRecords)
    .leftJoin(workItems, eq(workItems.id, workRecords.workItemId))
    .where(
      and(eq(workRecords.id, recordId), eq(workRecords.ownerId, actor.userId)),
    );
  if (!row) throw new AppError('INACCESSIBLE', '无权访问或对象不存在');
  return row;
}

export async function relatedIssues(
  q: Queryable,
  actor: Actor,
  recordId: string,
): Promise<
  {
    id: string;
    title: string;
    status: string;
    handlerName: string;
    closeResult: string | null;
    source: string | null;
  }[]
> {
  const { record, item } = await ownRecord(q, actor, recordId);
  const scopeId = item?.scopeId ?? record.scopeId;
  if (!scopeId) return [];

  const links = resolvedRiskLinks(q);
  const parentId = item?.parentId;
  const siblings = parentId
    ? q
        .select({ id: workItems.id })
        .from(workItems)
        .where(eq(workItems.parentId, parentId))
    : undefined;
  const relatedLinks = q
    .select({ id: links.id })
    .from(links)
    .where(
      and(
        eq(links.riskItemId, riskItems.id),
        or(
          eq(links.scopeId, scopeId),
          item ? eq(links.workItemId, item.id) : undefined,
          parentId ? eq(links.workItemId, parentId) : undefined,
          siblings ? inArray(links.workItemId, siblings) : undefined,
        ),
      ),
    );
  return q
    .select({
      id: riskItems.id,
      title: riskItems.title,
      status: riskItems.status,
      handlerName: users.displayName,
      closeResult: riskItems.closeResult,
      source: riskItems.source,
    })
    .from(riskItems)
    .innerJoin(users, eq(users.id, riskItems.handlerId))
    .where(
      and(
        eq(riskItems.kind, 'issue'),
        await visibleRisksWhere(q, actor),
        exists(relatedLinks),
      ),
    )
    .orderBy(desc(riskItems.updatedAt), riskItems.id);
}

export async function hints(
  q: Queryable,
  actor: Actor,
  recordId: string,
): Promise<('register_problem' | 'update_status' | 'hours_over_24')[]> {
  const { record, item } = await ownRecord(q, actor, recordId);
  const result: ('register_problem' | 'update_status' | 'hours_over_24')[] = [];
  const reportedWork = [
    record.doneText,
    record.progressText,
    record.outputText,
  ];
  if (
    !record.problemText.trim() &&
    [...reportedWork, record.helpText, record.nextText].some((text) =>
      blockedWords.some((word) => text.includes(word)),
    )
  ) {
    result.push('register_problem');
  }
  if (
    item &&
    item.status !== 'done' &&
    item.status !== 'cancelled' &&
    reportedWork.some((text) => {
      const remaining = text.replace(negatedCompletionPattern, ' ');
      return completedWords.some((word) => remaining.includes(word));
    })
  ) {
    try {
      await authorize(q, actor, canEditItem(item.id));
      result.push('update_status');
    } catch (error) {
      if (!(error instanceof AppError && error.code === 'INACCESSIBLE'))
        throw error;
    }
  }
  // 按每条工时的十进制表示求和，避免浮点累加误过阈值。
  const [day] = await q
    .select({
      overLimit: sql<boolean>`sum(${workRecords.hours}::text::numeric) > ${dailyHoursLimit}`,
    })
    .from(workRecords)
    .where(
      and(
        eq(workRecords.ownerId, actor.userId),
        eq(workRecords.workDate, record.workDate),
      ),
    );
  if (day?.overLimit) result.push('hours_over_24');
  return result;
}
