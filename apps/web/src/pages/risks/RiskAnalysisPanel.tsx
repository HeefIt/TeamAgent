import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useEffect, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { itemStatuses } from '../scopes/shared.js';

type RiskAssist = inferRouterOutputs<AppRouter>['riskAssist'];
type ReadyAnalysis = Extract<RiskAssist['analysis'], { state: 'ready' }>;
type Citation = ReadyAnalysis['content']['facts'][number]['citations'][number];

const unavailableReasons = {
  paused: '风险辅助已暂停',
  all_scopes_external_disabled: '关联的项目都关闭了外发，不能分析',
  daily_limit: '今天的分析次数已用完',
  quota_exhausted: '今天的风险辅助额度已用完',
} satisfies Record<
  NonNullable<RiskAssist['analysisAvailability']['reason']>,
  string
>;

const retryLater = '可以稍后重试';

function skippedAnalysisReason(reason: string | null) {
  switch (reason?.split(' (')[0]) {
    case 'daily_limit':
      return '今天的分析次数已用完';
    case 'quota_exhausted':
      return '今日额度已用完';
    case 'ai_disabled':
    case 'external_disabled':
    case 'real_data_locked':
      return 'AI 暂时不可用';
    case 'scope_external_disabled':
    case 'scope_inactive':
    case 'no_changes':
    case 'no_reviewer':
    case 'record_changed':
    case 'record_unavailable':
      return retryLater;
  }
}

function CitationLinks({ citations }: { citations: Citation[] }) {
  const readable = [
    ...new Map(citations.map((citation) => [citation.id, citation])).values(),
  ].filter((citation) => citation.href);
  return readable.map((citation, index) => (
    <span key={citation.id}>
      {' '}
      <a href={citation.href ?? undefined}>依据 {index + 1}</a>
    </span>
  ));
}

function AnalysisResult({ analysis }: { analysis: ReadyAnalysis }) {
  const { content, createdAt, excludedScopeCount } = analysis;
  const time = new Date(createdAt)
    .toLocaleString('zh-CN', {
      timeZone: 'Asia/Shanghai',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    })
    .replace('/', '-');
  return (
    <article>
      <h2>AI 影响分析（仅你可见 · {time} · 未经确认）</h2>
      <h3>结论</h3>
      <p className="feedback-text">{content.conclusion}</p>
      {content.facts.length > 0 && (
        <>
          <h3>相关事实</h3>
          <ul>
            {content.facts.map((fact, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: 模型事实按原顺序展示，允许重复。
              <li key={`${index}:${fact.text}`} className="feedback-text">
                {fact.text}
                <CitationLinks citations={fact.citations} />
              </li>
            ))}
          </ul>
        </>
      )}
      {content.affected.length > 0 && (
        <div className="risk-candidate-layout">
          <section aria-label="受影响的后续工作">
            <h3>受影响的后续工作</h3>
            <ol>
              {content.affected.map((item, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: 两组列表按分析顺序对应，工作项可以重复。
                <li key={`${index}:${item.id}`} className="feedback-text">
                  <span>{item.why}</span>
                  <CitationLinks citations={item.citations} />
                </li>
              ))}
            </ol>
          </section>
          <section aria-label="受影响对象（系统查得）">
            <h3>受影响对象（系统查得）</h3>
            <ol>
              {content.affected.map((item, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: 两组列表按分析顺序对应，工作项可以重复。
                <li key={`${index}:${item.id}`} className="feedback-text">
                  {item.canOpen ? (
                    <a href={`#/workitems/${item.id}`}>{item.title}</a>
                  ) : (
                    item.title
                  )}
                  {item.ownerName && ` · 负责人 ${item.ownerName}`}
                  {item.status &&
                    ` · ${itemStatuses[item.status as keyof typeof itemStatuses] ?? '未知状态'}`}
                  {!item.canOpen &&
                    item.crossProject &&
                    item.status &&
                    '（其他项目，依赖）'}
                  {item.canOpen &&
                    item.plannedDue &&
                    ` · 计划 ${item.plannedDue}`}
                  {item.canOpen && item.scopeName && ` · ${item.scopeName}`}
                </li>
              ))}
            </ol>
          </section>
        </div>
      )}
      <h3>可能的偏差</h3>
      <p className="feedback-text">{content.deviation}</p>
      {content.suggestions.length > 0 && (
        <>
          <h3>处理建议</h3>
          <ul>
            {content.suggestions.map((suggestion, index) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: 模型建议按原顺序展示，允许重复。
              <li key={`${index}:${suggestion.text}`} className="feedback-text">
                {suggestion.text}（需{suggestion.confirmBy}确认）
              </li>
            ))}
          </ul>
        </>
      )}
      <h3>不确定</h3>
      <p className="feedback-text">{content.unknowns}</p>
      {excludedScopeCount > 0 && (
        <p>有 {excludedScopeCount} 个项目关闭了外发，未纳入分析。</p>
      )}
    </article>
  );
}

export function RiskAnalysisPanel({ riskItemId }: { riskItemId: string }) {
  const trpc = useTRPC();
  const [jobId, setJobId] = useState<string>();
  const [jobWithoutResult, setJobWithoutResult] = useState<string>();
  const input = { riskItemId };
  const availability = useQuery(
    trpc.riskAssist.analysisAvailability.queryOptions(input),
  );
  const analysis = useQuery(trpc.riskAssist.analysis.queryOptions(input));
  const pendingJobId = availability.data?.pendingJobId;
  // 可用性查询只返回在途任务。记住 ID，直到读到这条任务的终态。
  useEffect(() => {
    if (pendingJobId) setJobId(pendingJobId);
  }, [pendingJobId]);
  const refreshAvailability = availability.refetch;
  const refreshAnalysis = analysis.refetch;
  const request = useCommand(
    trpc.riskAssist.requestAnalysis.mutationOptions({
      onSuccess: ({ jobId }) => setJobId(jobId),
      onError: () => {
        void refreshAvailability();
      },
    }),
  );
  const pollingId = jobId ?? pendingJobId;
  const job = useQuery(
    trpc.agent.jobStatus.queryOptions(
      { jobId: pollingId ?? '' },
      {
        enabled: Boolean(pollingId),
        refetchInterval: ({ state }) =>
          state.data?.status === 'done' || state.data?.status === 'failed'
            ? false
            : 2000,
      },
    ),
  );
  const currentJob = job.data;
  const status = currentJob?.status;
  const skipReason =
    currentJob?.status === 'done'
      ? skippedAnalysisReason(currentJob.reason)
      : undefined;
  useEffect(() => {
    if (currentJob?.status !== 'done' && currentJob?.status !== 'failed')
      return;
    void refreshAvailability();
    let active = true;
    void refreshAnalysis().then(({ isSuccess, data }) => {
      if (!active || currentJob.status !== 'done' || !isSuccess || skipReason)
        return;
      // Job 和分析的时间戳均来自服务端，刷新页面续接轮询时也能比较。
      if (!data || new Date(data.createdAt) < new Date(currentJob.createdAt))
        setJobWithoutResult(currentJob.id);
    });
    return () => {
      active = false;
    };
  }, [currentJob, skipReason, refreshAvailability, refreshAnalysis]);

  const inProgress =
    Boolean(pollingId) && status !== 'done' && status !== 'failed';
  const canRequest =
    availability.data?.available &&
    !availability.isFetching &&
    !availability.error &&
    !inProgress &&
    !request.isPending;
  const error = availability.error ?? analysis.error ?? job.error;
  const reason = availability.data?.reason;
  const noNewAnalysis =
    currentJob?.status === 'done' &&
    (skipReason ??
      (jobWithoutResult === currentJob.id ? retryLater : undefined));
  // 等本次权限校验完成后再显示正文，避免在刷新期间展示上次结果。
  const result =
    analysis.isSuccess && analysis.fetchStatus === 'idle'
      ? analysis.data
      : null;
  return (
    <section className="card" aria-label="AI 影响分析">
      <button
        type="button"
        disabled={!canRequest}
        onClick={() => void request.execute(input)}
      >
        AI 分析影响
      </button>
      {reason && <p>{unavailableReasons[reason]}</p>}
      {inProgress && (
        <p role="status">{status === 'running' ? '分析中' : '排队中'}</p>
      )}
      {status === 'failed' && !request.isPending && (
        <p role="status">这次没有分析出来，可以重试</p>
      )}
      {noNewAnalysis && !request.isPending && (
        <p role="status">这次没有生成新的分析（{noNewAnalysis}）</p>
      )}
      {error && <p role="alert">{commandMessage(error)}</p>}
      <CommandError
        command={{
          ...request,
          canRetry: request.canRetry && Boolean(canRequest),
        }}
      />
      {result?.state === 'hidden' && <p>资料权限已变化，请重新分析</p>}
      {result?.state === 'ready' && <AnalysisResult analysis={result} />}
    </section>
  );
}
