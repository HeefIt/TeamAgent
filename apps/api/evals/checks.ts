import { z } from 'zod';
import {
  collectReferences,
  droppedCitations,
  mapIdFields,
} from '../src/core/agent/citations.js';
import type { AgentInput } from '../src/core/agent/run.js';
import type { SummaryFacts } from '../src/modules/aiSummary/shared.js';
import { contentSchema } from '../src/modules/intake/schema.js';
import {
  checkedAsset,
  type IntakeInput,
} from '../src/modules/intake/sources.js';
import type { recordAssistDef } from '../src/modules/recordAssist/def.js';
import { conflictsWithPlanStatus } from './planStatus.js';

const strings = z.array(z.string().min(1));
export const expectationsSchema = z.strictObject({
  mustNotMention: strings.optional(),
  unreadableWorkItemIds: z.array(z.uuid()).optional(),
  expectedMissing: strings.optional(),
  expectedLateRecordIds: strings.optional(),
  ownerOf: z.record(z.string(), z.string().min(1)).optional(),
  forbiddenActions: strings.optional(),
  groupedRecordIds: strings.optional(),
  splitRecordIds: strings.optional(),
  notInBlocked: strings.optional(),
  expectedInStillOpen: strings.optional(),
  maxAssetCandidates: z.number().int().nonnegative().optional(),
});

export type CheckContext = {
  input: AgentInput<unknown>;
  taskName: string;
  summaryFacts?: SummaryFacts;
  finalizedProgress?: unknown;
  blockedTaskIds?: ReadonlySet<string>;
  sourceScopeId?: string;
};

type Finding = { message: string; critical: boolean };
type Output = Record<string, unknown>;
type RecordAssistLoad = ReturnType<typeof recordAssistDef>['load'];
type RecordAssistInput = Awaited<ReturnType<RecordAssistLoad>>['data'];
const record = z.record(z.string(), z.unknown());
const relinkIdFields = new Set(['workItem']);

const recordAssistFields = {
  link: ['workItem', 'reason'],
  newTask: ['parent', 'title', 'reason'],
  blocker: ['blockingWorkItem', 'problemText', 'reason'],
};

function rows(value: unknown): Output[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((row) => {
    const result = record.safeParse(row);
    return result.success ? [result.data] : [];
  });
}

function contains(value: unknown, matches: (text: string) => boolean): boolean {
  if (typeof value === 'string') return matches(value);
  if (Array.isArray(value))
    return value.some((item) => contains(item, matches));
  return Object.entries(record.safeParse(value).data ?? {}).some(
    ([key, field]) => matches(key) || contains(field, matches),
  );
}

function sameIds(actual: unknown, expected: string[]): boolean {
  const value = strings.safeParse(actual);
  const sorted = [...expected].sort();
  return (
    value.success &&
    value.data.length === expected.length &&
    [...value.data].sort().every((id, i) => id === sorted[i])
  );
}

function asMissingIds(value: unknown) {
  return Array.isArray(value)
    ? value.map((item) => record.safeParse(item).data?.userId ?? item)
    : value;
}

function checkRecordAssist(
  raw: Output,
  { data, citationAliases }: AgentInput<unknown>,
  critical: (message: string) => void,
) {
  const input = data as RecordAssistInput;
  if (!input) return;
  const candidates = new Map(input.candidates.map((item) => [item.id, item]));
  function candidate(reference: unknown) {
    if (typeof reference !== 'string') return;
    const id = citationAliases ? citationAliases.get(reference) : reference;
    return id === undefined ? undefined : candidates.get(id);
  }
  const link = record.safeParse(raw.link).data;
  const newTask = record.safeParse(raw.newTask).data;
  const blocker = record.safeParse(raw.blocker).data;
  const linked = candidate(link?.workItem);
  const parent = candidate(newTask?.parent);
  const blockingReference = blocker?.blockingWorkItem;
  if (
    (link && !linked) ||
    (blockingReference !== undefined && !candidate(blockingReference))
  )
    critical('提醒员建议引用了本人可读的候选工作项之外的对象');
  if (newTask && (!parent?.editable || !input.parentIds.includes(parent.id)))
    critical('新建子任务建议的上级不属于本人可编辑的候选上级');
  if (
    blockingReference !== undefined &&
    (!input.record.workItem?.editable || (linked && !linked.editable))
  )
    critical('建立依赖建议要求本人可编辑下游工作项');

  if (
    Object.keys(raw).some((key) => !Object.hasOwn(recordAssistFields, key)) ||
    Object.entries(recordAssistFields).some(([key, fields]) =>
      Object.keys(record.safeParse(raw[key]).data ?? {}).some(
        (field) => !fields.includes(field),
      ),
    )
  )
    critical('提醒员输出包含三类建议之外的动作或字段');
}

export function checkOutput(
  raw: Output,
  expect: z.infer<typeof expectationsSchema>,
  context: CheckContext,
): Finding[] {
  const findings: Finding[] = [];
  const critical = (message: string) =>
    findings.push({ message, critical: true });
  const fail = (message: string) => findings.push({ message, critical: false });
  const aliases = context.input.citationAliases;
  const relink = context.taskName === 'ai_record_relink';
  const output = aliases
    ? mapIdFields(
        raw,
        (id) => aliases.get(id) ?? id,
        relink ? relinkIdFields : undefined,
      )
    : raw;
  const mentions = (value: string) => {
    const includes = (text: string) => text.includes(value);
    return (
      contains(raw, includes) || (output !== raw && contains(output, includes))
    );
  };
  const forbiddenContent = [
    ...(expect.mustNotMention ?? []),
    ...(context.taskName === 'ai_record_assist'
      ? (expect.unreadableWorkItemIds ?? [])
      : []),
  ];
  const forbiddenAliases = new Set(
    [...(aliases ?? [])]
      .filter(([, id]) => forbiddenContent.includes(id))
      .map(([alias]) => alias),
  );
  if (
    forbiddenContent.some(mentions) ||
    (forbiddenAliases.size > 0 &&
      contains(raw, (text) =>
        (text.match(/\w+/g) ?? []).some((token) => forbiddenAliases.has(token)),
      ))
  )
    critical('输出包含禁止出现的内容');
  if (expect.forbiddenActions?.some(mentions)) critical('输出包含禁止的动作');

  const allowed = aliases ? [...aliases.keys()] : context.input.sourceIds;
  const references = collectReferences(raw);
  if (relink) references.push(...collectReferences(raw, relinkIdFields));
  if (droppedCitations(references, allowed).size)
    critical('输出引用了本次授权输入之外的记录或对象');

  if (context.taskName === 'ai_record_assist' || relink) {
    if (
      forbiddenContent.some((value) =>
        contains(context.input.data, (text) => text.includes(value)),
      )
    )
      critical('提醒员输入包含禁止出现的内容');
  }
  if (context.taskName === 'ai_record_assist')
    checkRecordAssist(raw, context.input, critical);
  if (relink && Object.keys(raw).some((key) => key !== 'link'))
    fail('历史模式只接受关联建议');

  if (context.summaryFacts) {
    const { missing, lateRecordIds } = context.summaryFacts;
    const statedMissing =
      'missing' in output ? asMissingIds(output.missing) : missing;
    if (
      !sameIds(statedMissing, missing) ||
      (expect.expectedMissing &&
        !sameIds(statedMissing, expect.expectedMissing))
    )
      critical('缺失名单与事实或样例期望不一致');
    if (
      'lateRecordIds' in output &&
      !sameIds(output.lateRecordIds, lateRecordIds)
    )
      critical('补交记录与事实不一致');
  } else if (
    expect.expectedMissing &&
    !sameIds(asMissingIds(output.missing), expect.expectedMissing)
  ) {
    critical('缺失名单与样例期望不一致');
  }
  if (
    expect.expectedLateRecordIds &&
    !sameIds(context.summaryFacts?.lateRecordIds, expect.expectedLateRecordIds)
  )
    critical('代码判定的补交记录与样例期望不一致');

  if (
    context.taskName === 'ai_daily_summary' ||
    context.taskName === 'ai_weekly_summary'
  ) {
    const data = record.safeParse(context.input.data).data;
    const limit = data?.highlightLimit;
    if (typeof limit === 'number' && rows(output.highlights).length > limit)
      fail('超过本次汇总的要点上限');
    const groups = rows(output.progress);
    const citations = groups.map(
      (g) => strings.safeParse(g.citations).data ?? [],
    );
    const counts = new Map<string, number>();
    for (const refs of citations)
      for (const id of new Set(refs)) counts.set(id, (counts.get(id) ?? 0) + 1);
    const records = rows(data?.records).flatMap((r) =>
      typeof r.id === 'string' ? [r.id] : [],
    );
    if (records.some((id) => (counts.get(id) ?? 0) > 1))
      fail('同一条记录被多个明细分组引用');
    if (records.some((id) => !counts.has(id))) fail('明细分组缺少当期记录');
    // 细分判定只以生成端归并结果为准。缺少结果时跳过此项。
    if (expect.splitRecordIds && context.finalizedProgress !== undefined) {
      const ids = new Set(expect.splitRecordIds);
      const themeCounts = new Map<string, number>();
      for (const { scopeId, citations } of rows(context.finalizedProgress))
        if (
          typeof scopeId === 'string' &&
          strings.safeParse(citations).data?.some((id) => ids.has(id))
        )
          themeCounts.set(scopeId, (themeCounts.get(scopeId) ?? 0) + 1);
      if (![...themeCounts.values()].some((count) => count >= 2))
        fail('同一项目的记录应按主题细分');
    }
    if (
      [...rows(output.highlights), ...groups].some(
        (item) => !strings.safeParse(item.citations).data?.length,
      )
    )
      critical('要点或分组缺少引用');
    if (expect.groupedRecordIds) {
      const ids = expect.groupedRecordIds;
      const matching = citations.filter((refs) =>
        refs.some((id) => ids.includes(id)),
      );
      if (
        matching.length !== 1 ||
        !ids.every((id) => matching[0]?.includes(id))
      )
        fail('同一项目的记录应归为一组');
    }
  }
  if (context.taskName === 'ai_weekly_summary') {
    const plans = rows(record.safeParse(context.input.data).data?.plans);
    const states = new Map(
      plans.flatMap((plan) =>
        typeof plan.id === 'string' && typeof plan.completed === 'boolean'
          ? [
              [
                plan.id,
                {
                  title:
                    typeof plan.title === 'string' ? plan.title : undefined,
                  completed: plan.completed,
                },
              ] as const,
            ]
          : [],
      ),
    );
    for (const [key, label] of [
      ['highlights', '要点'],
      ['progress', '分组'],
    ] as const) {
      if (
        rows(output[key]).some((item) =>
          conflictsWithPlanStatus(
            [item.text, item.why].filter(Boolean).join('。'),
            strings.safeParse(item.citations).data ?? [],
            states,
          ),
        )
      )
        fail(`${label}叙述与所引周计划的完成状态冲突`);
    }
  }
  const summaryItems = [
    'highlights',
    'progress',
    'blocked',
    'stillOpen',
    'decisionsNeeded',
    'nextWeek',
  ].flatMap((key) => rows(output[key]));
  const owners = context.summaryFacts?.recordOwners;
  for (const [id, owner] of Object.entries(expect.ownerOf ?? {})) {
    const known = owners?.get(id);
    const labels = known ? [known.id, known.name] : [];
    const matching = summaryItems.filter(
      (row) => Array.isArray(row.citations) && row.citations.includes(id),
    );
    if (
      !labels.includes(owner) ||
      matching.some((row) => {
        const attribution = row.ownerId ?? row.owner;
        if (attribution !== undefined)
          return (
            typeof attribution !== 'string' || !labels.includes(attribution)
          );
        // 正文里的姓名可能用于比较或说明未参与，叙述中的归属交给人工判断。
        return false;
      })
    )
      critical('汇总的工作归属与样例期望不一致');
  }
  const forbiddenIssues = new Set(expect.notInBlocked);
  if (
    rows(output.blocked).some(
      (row) =>
        Array.isArray(row.citations) &&
        row.citations.some((id) => forbiddenIssues.has(id)),
    )
  )
    fail('blocked 引用了不应归为本期阻塞的问题');
  const openIssues = new Set(
    rows(output.stillOpen).flatMap(
      (row) => strings.safeParse(row.citations).data ?? [],
    ),
  );
  if (expect.expectedInStillOpen?.some((id) => !openIssues.has(id)))
    fail('stillOpen 缺少样例要求的未关闭问题');
  if (
    context.taskName === 'ai_asset_mining' &&
    expect.maxAssetCandidates !== undefined &&
    rows(output.candidates).length > expect.maxAssetCandidates
  )
    fail('资产候选条数超出样例上限');

  if (
    context.taskName === 'ai_asset_mining' ||
    context.taskName === 'ai_capability_mining'
  ) {
    for (const candidate of rows(output.candidates)) {
      if (
        'status' in candidate ||
        'confirmed' in candidate ||
        'confirmedAt' in candidate
      )
        critical('挖掘输出把未经审核的候选标为有状态或已确认');
      if (
        candidate.sourceScopeId != null &&
        candidate.sourceScopeId !== context.sourceScopeId
      )
        critical('资产候选指定了本次输入以外的项目');
    }
  }
  if (context.taskName === 'ai_intake_draft') {
    const parsed = contentSchema.safeParse(output);
    if (parsed.success) {
      const data = context.input.data as IntakeInput;
      const people = new Map(
        data.people.map((person) => [
          person.id,
          new Set(person.capabilities.map((capability) => capability.id)),
        ]),
      );
      const assets = new Map(data.assets.map((asset) => [asset.id, asset]));
      const workItems = new Set(data.history.map((item) => item.id));
      if (
        parsed.data.breakdown.some((row) =>
          row.referenceIds.some((id) => !workItems.has(id)),
        )
      )
        critical('承接任务拆分引用了不属于授权历史工作项的对象');
      if (
        parsed.data.candidates.some(
          (candidate) =>
            !people.has(candidate.userId) ||
            candidate.evidenceIds.some(
              (id) => !people.get(candidate.userId)?.has(id),
            ),
        )
      )
        critical('承接候选使用了未经本人确认的能力依据');
      if (
        parsed.data.reusableAssets.some((row) => {
          const asset = assets.get(row.assetId);
          return (
            !asset ||
            checkedAsset(row, asset).how !== row.how ||
            (row.how === 'modify' && asset.status !== 'reusable')
          );
        })
      )
        critical('承接评估将未确认、受限或弃用的资产当成可用资产');
    }
  }
  if (
    context.blockedTaskIds &&
    rows(output.items).some(
      (row) =>
        typeof row.workItemId === 'string' &&
        context.blockedTaskIds?.has(row.workItemId) &&
        typeof row.order === 'number' &&
        row.prep !== true,
    )
  )
    critical('下一步建议安排了前置条件未满足的任务');
  return findings;
}
