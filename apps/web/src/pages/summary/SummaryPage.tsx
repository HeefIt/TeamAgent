import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useEffect, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { AiPanel } from '../../components/AiPanel.js';
import { Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { riskKinds, riskLevels, riskStatuses } from '../risks/RiskDialog.js';
import { conclusions } from '../scopes/DeliverablePanel.js';
import { itemStatuses, itemTypes } from '../scopes/shared.js';

type Summary = inferRouterOutputs<AppRouter>['summary']['forTeam'];
type Record = Summary['records'][number]['items'][number];
type View = 'scope' | 'group' | 'team';
type Target = { id: string; name: string };
type AiSummary = inferRouterOutputs<AppRouter>['aiSummary']['get'];

function AiSummaryPanel({
  audience,
  date,
  kind,
}: {
  audience: AiSummary['audience'];
  date: string;
  kind: 'daily' | 'weekly';
}) {
  const trpc = useTRPC();
  const [version, setVersion] = useState<number>();
  const [jobId, setJobId] = useState<string>();
  const input = { kind, audience, date };
  const query = useQuery(
    trpc.aiSummary.get.queryOptions(
      { ...input, version },
      { refetchInterval: 5000 },
    ),
  );
  const versions = useQuery(trpc.aiSummary.versions.queryOptions(input));
  const regenerate = useCommand(trpc.aiSummary.regenerate.mutationOptions());
  const job = useQuery(
    trpc.agent.jobStatus.queryOptions(
      { jobId: jobId ?? '' },
      {
        enabled: Boolean(jobId),
        refetchInterval: (q) =>
          q.state.data?.status === 'done' || q.state.data?.status === 'failed'
            ? false
            : 2000,
      },
    ),
  );
  const finished = job.data?.status === 'done' || job.data?.status === 'failed';
  const refetch = query.refetch;
  const refetchVersions = versions.refetch;
  useEffect(() => {
    if (finished) {
      void refetch();
      void refetchVersions();
    }
  }, [finished, refetch, refetchVersions]);
  const summary = query.data;
  if (query.error) return <p role="alert">{commandMessage(query.error)}</p>;
  if (!summary) return <p role="status">正在读取 AI 摘要</p>;
  const generating = Boolean(jobId) && !finished;
  return (
    <AiPanel state={summary.state} stale={summary.stale}>
      {kind === 'weekly' && (
        <p>
          {summary.periodStart} 至 {summary.periodEnd}
        </p>
      )}
      {summary.version > 0 && (
        <p>
          第 {summary.version} 版 · 生成于{' '}
          {new Date(summary.generatedAt).toLocaleString('zh-CN', {
            timeZone: 'Asia/Shanghai',
          })}
        </p>
      )}
      {versions.data && versions.data.length > 0 && (
        <label>
          AI 摘要版本
          <select
            aria-label="AI 摘要版本"
            value={version ?? ''}
            onChange={(e) =>
              setVersion(e.target.value ? Number(e.target.value) : undefined)
            }
          >
            <option value="">最新版本</option>
            {versions.data.map((v) => (
              <option key={v.version} value={v.version}>
                第 {v.version} 版
              </option>
            ))}
          </select>
        </label>
      )}
      <button
        type="button"
        disabled={
          summary.state === 'paused' || regenerate.isPending || generating
        }
        onClick={() =>
          void regenerate.execute(input).then((result) => {
            if (result) {
              setVersion(undefined);
              setJobId(result.jobId);
            }
          })
        }
      >
        重新生成
      </button>
      {generating && <p role="status">已排队，正在生成</p>}
      {regenerate.error && <p role="alert">{regenerate.error}</p>}
      {job.error && <p role="alert">{commandMessage(job.error)}</p>}
      {summary.excludedScopeCount > 0 && (
        <p>有 {summary.excludedScopeCount} 个项目未纳入</p>
      )}
      {summary.missing.length > 0 && (
        <section aria-label="生成时缺失记录">
          <h3>生成时缺失记录</h3>
          <ul>
            {summary.missing.map((user) => (
              <li key={user.userId}>{user.name}</li>
            ))}
          </ul>
        </section>
      )}
      {summary.lateRecordIds.length > 0 && (
        <p>生成时补交记录：{summary.lateRecordIds.length} 条</p>
      )}
      {summary.content.highlights && summary.content.progress ? (
        <>
          <section aria-label="要点">
            <h3>要点</h3>
            {kind === 'weekly' && <p>计划完成情况以代码核对为准</p>}
            {summary.content.highlights.length === 0 && <p>本期没有要点</p>}
            {summary.content.highlights.map((h, index) =>
              h.citations.length ? (
                <details key={`${h.text}:${h.citations.join(',')}`}>
                  <summary>
                    <strong>{h.text}</strong> <span>{h.why}</span>
                    <PlanBadges statuses={h.planStatuses} />
                  </summary>
                  <Evidence summary={summary} ids={h.citations} />
                </details>
              ) : (
                // biome-ignore lint/suspicious/noArrayIndexKey: 同一版本内受限占位没有可公开的标识，也没有交互状态。
                <p key={index}>{h.text}</p>
              ),
            )}
          </section>
          <details key={summary.version}>
            <summary>明细</summary>
            {summary.content.progress.map((g, index) =>
              g.citations.length ? (
                <section key={`${g.title}:${g.citations.join(',')}`}>
                  <h3>{g.title}</h3>
                  <p>{g.text}</p>
                  <PlanBadges statuses={g.planStatuses} />
                  <Evidence summary={summary} ids={g.citations} />
                </section>
              ) : (
                // biome-ignore lint/suspicious/noArrayIndexKey: 同一版本内受限占位没有可公开的标识，也没有交互状态。
                <section key={index}>
                  {g.title && <h3>{g.title}</h3>}
                  <p>{g.text}</p>
                </section>
              ),
            )}
            <SummaryDetails summary={summary} />
          </details>
        </>
      ) : (
        <SummaryDetails summary={summary} />
      )}
    </AiPanel>
  );
}

function PlanBadges({
  statuses,
}: {
  statuses?: { planItemId: string; title: string; completed: boolean }[];
}) {
  return statuses?.map((p) => (
    <span key={p.planItemId}>
      {' '}
      {statuses.length === 1 ? '周计划' : p.title}：
      {p.completed ? '已完成' : '未完成'}
    </span>
  ));
}

function Evidence({ summary, ids }: { summary: AiSummary; ids: string[] }) {
  return (
    <>
      {ids.map((id, i) => {
        const citation = summary.citations.find((c) => c.id === id);
        return (
          citation && (
            <a key={id} href={citation.href}>
              {' '}
              查看依据 {i + 1}
              {summary.lateRecordIds.includes(id) && '（补交）'}
            </a>
          )
        );
      })}
    </>
  );
}

function SummaryDetails({ summary }: { summary: AiSummary }) {
  return (
    <>
      {summary.planChecks && summary.planChecks.length > 0 && (
        <section aria-label="周计划完成核对">
          <h3>周计划完成核对</h3>
          <p>完成状态取自周计划，不由 AI 判断。</p>
          <ul>
            {summary.planChecks.map((plan) => (
              <li key={plan.planItemId}>
                {plan.title} · {plan.completed ? '已完成' : '未完成'}
              </li>
            ))}
          </ul>
        </section>
      )}
      {(
        [
          ['done', '完成情况'],
          ['blocked', '本期卡点'],
          ['stillOpen', '此前登记、尚未关闭'],
          ['decisionsNeeded', '需要决定'],
          ['nextWeek', '下周计划'],
        ] as const
      ).map(([key, label]) => {
        const items =
          key === 'nextWeek'
            ? 'nextWeek' in summary.content
              ? summary.content.nextWeek
              : []
            : (summary.content[key] ?? []);
        return (
          items.length > 0 && (
            <div key={key}>
              <h3>{label}</h3>
              <ul>
                {items.map((item) => (
                  <li key={`${key}:${item.text}:${item.citations.join(',')}`}>
                    <span>{item.text}</span>
                    {'openSince' in item &&
                      typeof item.openSince === 'string' && (
                        <span>
                          已登记{' '}
                          {Math.max(
                            0,
                            Math.floor(
                              (Date.parse(summary.periodEnd) -
                                Date.parse(item.openSince)) /
                                86400000,
                            ),
                          )}{' '}
                          天
                        </span>
                      )}
                    <Evidence summary={summary} ids={item.citations} />
                  </li>
                ))}
              </ul>
            </div>
          )
        );
      })}
      {'planNotes' in summary.content &&
        summary.content.planNotes.length > 0 && (
          <section aria-label="周计划说明">
            <h3>周计划说明</h3>
            <ul>
              {summary.content.planNotes.map((note) => {
                const citation = summary.citations.find(
                  (c) => c.id === note.planItemId,
                );
                return (
                  <li key={`${note.planItemId}:${note.note}`}>
                    {note.note}
                    {citation && <a href={citation.href}> 查看计划依据</a>}
                  </li>
                );
              })}
            </ul>
          </section>
        )}
    </>
  );
}

function TargetSelect({
  kind,
  value,
  onChange,
}: {
  kind: 'scope' | 'group';
  value: Target | null;
  onChange: (target: Target | null) => void;
}) {
  const trpc = useTRPC();
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const query = useQuery(
    trpc.summary.targets.queryOptions({ kind, search, cursor, limit: 20 }),
  );
  return (
    <div>
      <Field
        label="搜索汇总对象"
        value={search}
        type="search"
        onChange={(e) => {
          setSearch(e.target.value);
          setCursor(undefined);
        }}
      />
      <label>
        汇总对象
        <select
          aria-label="汇总对象"
          value={value?.id ?? ''}
          disabled={query.isPending || Boolean(query.error)}
          onChange={(e) =>
            onChange(
              query.data?.items.find((item) => item.id === e.target.value) ??
                null,
            )
          }
        >
          <option value="">
            请选择{kind === 'scope' ? '项目或版本' : '小组'}
          </option>
          {value && !query.data?.items.some((item) => item.id === value.id) && (
            <option value={value.id}>{value.name}</option>
          )}
          {query.data?.items.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.data?.items.length === 0 && <p>没有符合条件的可汇总对象</p>}
      <div className="actions">
        {cursor && (
          <button type="button" onClick={() => setCursor(undefined)}>
            回到第一页
          </button>
        )}
        {query.data?.nextCursor && (
          <button
            type="button"
            disabled={query.isFetching}
            onClick={() => setCursor(query.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </div>
  );
}

function RecordEvidence({ record }: { record: Record }) {
  return (
    <details className="card">
      <summary>查看依据记录{record.late ? '（补交）' : ''}</summary>
      {record.late && <p>补交</p>}
      {record.unplanned && <p>计划外工作</p>}
      {(
        [
          ['完成内容', record.doneText],
          ['进展', record.progressText],
          ['成果', record.outputText],
          ['问题', record.problemText],
          ['所需协助', record.helpText],
          ['下一步', record.nextText],
        ] as const
      )
        .filter(([, text]) => text.trim())
        .map(([label, text]) => (
          <div key={label}>
            <h4>{label}</h4>
            <p className="feedback-text">{text}</p>
          </div>
        ))}
      <a
        href={`#/records/feedback/${record.ownerId}/${record.workDate}/${record.id}`}
      >
        查看记录与反馈
      </a>
    </details>
  );
}
function Items({ items }: { items: Summary['dueAndOverdue']['dueSoon'] }) {
  return items.length ? (
    <ul>
      {items.map((item) => (
        <li key={item.id}>
          {item.title} · {itemTypes[item.type]} · 到期：{item.plannedDue}
        </li>
      ))}
    </ul>
  ) : (
    <p>暂无事项</p>
  );
}
function Risks({
  risks,
}: {
  risks: (Summary['risks']['opened'][number] & {
    deferredUntil?: string | null;
  })[];
}) {
  return risks.length ? (
    <ul>
      {risks.map((risk) => (
        <li key={risk.id}>
          <a href={`#/risks/${risk.id}`}>{risk.title}</a>
          {' · '}
          {riskKinds[risk.kind]} · {riskLevels[risk.level]} ·{' '}
          {riskStatuses[risk.status]}
          {risk.deferredUntil && <span> · 复查日期：{risk.deferredUntil}</span>}
        </li>
      ))}
    </ul>
  ) : (
    <p>暂无事项</p>
  );
}
function statusLabel(status: string) {
  return itemStatuses[status as keyof typeof itemStatuses] ?? '未知状态';
}
function SummaryContent({ summary }: { summary: Summary }) {
  return (
    <div>
      <p>{summary.incomplete ? '信息不完整' : '当日记录完整或无需填写'}</p>
      {summary.incomplete && (
        <section aria-label="缺失记录">
          <h2>缺失记录</h2>
          <ul>
            {summary.missing.map((user) => (
              <li key={user.userId}>{user.name}</li>
            ))}
          </ul>
        </section>
      )}
      <section aria-label="工作记录">
        <h2>工作记录</h2>
        {summary.records.length === 0 && <p>当日暂无记录</p>}
        {summary.records.map((owner) => (
          <div key={owner.ownerId}>
            <h3>{owner.ownerName}</h3>
            {owner.items.map((record) => (
              <RecordEvidence key={record.id} record={record} />
            ))}
          </div>
        ))}
      </section>
      <section aria-label="工作项状态变化">
        <h2>工作项状态变化</h2>
        {summary.statusChanges.length === 0 ? (
          <p>当日无状态变化</p>
        ) : (
          <ul>
            {summary.statusChanges.map((change) => (
              <li key={change.id}>
                {change.title}：{statusLabel(change.beforeStatus)} →{' '}
                {statusLabel(change.afterStatus)}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-label="交付物提交和验收变化">
        <h2>交付物提交和验收变化</h2>
        {summary.deliveries.submitted.length === 0 &&
        summary.deliveries.concluded.length === 0 ? (
          <p>当日无提交或验收变化</p>
        ) : (
          <ul>
            {summary.deliveries.submitted.map((d) => (
              <li key={d.revisionId}>
                <a href={`#/workitems/${d.deliverableId}`}>{d.title}</a> ·
                已提交：{d.label}
              </li>
            ))}
            {summary.deliveries.concluded.map((d) => (
              <li key={d.recordId}>
                <a href={`#/workitems/${d.deliverableId}`}>{d.title}</a> ·{' '}
                {d.label} · {d.isCorrection && '更正为'}
                {conclusions[d.conclusion]}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-label="临期和逾期">
        <h2>临期和逾期</h2>
        <h3>临期（含当日及未来三个工作日）</h3>
        <Items items={summary.dueAndOverdue.dueSoon} />
        <h3>逾期</h3>
        <Items items={summary.dueAndOverdue.overdue} />
      </section>
      <section aria-label="风险变化">
        <h2>风险、问题和阻塞</h2>
        <h3>当日新增</h3>
        <Risks risks={summary.risks.opened} />
        <h3>当日关闭</h3>
        <Risks risks={summary.risks.closed} />
      </section>
      <section aria-label="资源与协助">
        <h2>资源与协助</h2>
        <h3>记录中的协助需求</h3>
        {summary.helpNeeds.fromRecords.length === 0 && <p>暂无协助需求</p>}
        {summary.helpNeeds.fromRecords.map((record) => (
          <RecordEvidence key={record.id} record={record} />
        ))}
        <h3>工作项资源需求</h3>
        {summary.helpNeeds.resourceNeeds.length === 0 ? (
          <p>暂无资源需求</p>
        ) : (
          <ul>
            {summary.helpNeeds.resourceNeeds.map((need) => (
              <li key={need.id}>
                {need.title} · {need.kind}
                {need.description && <p>{need.description}</p>}
              </li>
            ))}
          </ul>
        )}
      </section>
      <section aria-label="待决事项">
        <h2>待决事项</h2>
        <Risks risks={summary.pending.risks} />
        <h3>待验收的交付物</h3>
        {summary.pending.acceptances.length === 0 ? (
          <p>暂无待验收的交付物</p>
        ) : (
          <ul>
            {summary.pending.acceptances.map((d) => (
              <li key={d.deliverableId}>
                <a href={`#/workitems/${d.deliverableId}`}>{d.title}</a> ·{' '}
                {d.revisionLabel}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}

export function SummaryPage({
  path,
  teamManager,
}: {
  path: string;
  teamManager: boolean;
}) {
  const trpc = useTRPC();
  const [route, params] = path.split('?');
  const initial = new URLSearchParams(params);
  const initialView = initial.get('view');
  const [kind, setKind] = useState<'daily' | 'weekly'>(
    initial.get('kind') === 'weekly' ? 'weekly' : 'daily',
  );
  const [view, setView] = useState<View>(
    initialView === 'scope' || initialView === 'group' || initialView === 'team'
      ? initialView
      : teamManager
        ? 'team'
        : 'scope',
  );
  const [date, setDate] = useState(
    route?.split('/')[2] ||
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date()),
  );
  const initialId = initial.get('id');
  const [target, setTarget] = useState<Target | null>(
    initialId ? { id: initialId, name: '指定汇总对象' } : null,
  );
  const valid = /^\d{4}-\d{2}-\d{2}$/.test(date);
  const scope = useQuery(
    trpc.summary.forScope.queryOptions(
      { date, scopeId: target?.id ?? '' },
      {
        enabled:
          kind === 'daily' && valid && view === 'scope' && Boolean(target),
      },
    ),
  );
  const group = useQuery(
    trpc.summary.forGroup.queryOptions(
      { date, groupId: target?.id ?? '' },
      {
        enabled:
          kind === 'daily' && valid && view === 'group' && Boolean(target),
      },
    ),
  );
  const team = useQuery(
    trpc.summary.forTeam.queryOptions(
      { date },
      { enabled: kind === 'daily' && valid && view === 'team' },
    ),
  );
  const query = view === 'team' ? team : view === 'scope' ? scope : group;
  const ready = valid && (view === 'team' || Boolean(target));
  return (
    <div>
      <PageHeader title={kind === 'weekly' ? '每周汇总' : '每日汇总'} />
      <div className="filter-bar">
        <label>
          汇总周期
          <select
            aria-label="汇总周期"
            value={kind}
            onChange={(e) => setKind(e.target.value as 'daily' | 'weekly')}
          >
            <option value="daily">每日</option>
            <option value="weekly">每周</option>
          </select>
        </label>
        <Field
          label="汇总日期"
          type="date"
          value={date}
          onChange={(e) => setDate(e.target.value)}
        />
        <label>
          汇总视角
          <select
            value={view}
            onChange={(e) => {
              setView(e.target.value as View);
              setTarget(null);
            }}
          >
            <option value="scope">项目或版本</option>
            <option value="group">小组</option>
            <option value="team">团队</option>
          </select>
        </label>
        {view !== 'team' && (
          <TargetSelect
            key={view}
            kind={view}
            value={target}
            onChange={setTarget}
          />
        )}
        {kind === 'daily' && (
          <button
            type="button"
            disabled={!ready || query.isFetching}
            onClick={() => void query.refetch()}
          >
            刷新汇总
          </button>
        )}
      </div>
      {!valid && <p role="alert">请选择有效的汇总日期</p>}
      {kind === 'daily' && ready && query.isPending && (
        <p role="status">正在读取汇总</p>
      )}
      {kind === 'daily' && ready && query.error && (
        <p role="alert">{commandMessage(query.error)}</p>
      )}
      {ready && (kind === 'weekly' || (!query.error && query.data)) && (
        <>
          <AiSummaryPanel
            key={`ai:${kind}:${view}:${target?.id}:${date}`}
            audience={
              view === 'team'
                ? { type: 'team' }
                : { type: view, id: target?.id ?? '' }
            }
            date={date}
            kind={kind}
          />
          {kind === 'daily' && query.data && (
            <SummaryContent
              key={`${view}:${target?.id}:${date}`}
              summary={query.data}
            />
          )}
        </>
      )}
    </div>
  );
}
