import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { CommandError } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';

const names: Record<string, string> = {
  record_auto_link: '日报默认绑定',
  summary_ready: '汇总就绪',
  reminders: '待办催办',
  defer_expiry: '暂缓到期',
  cleanup: '过期数据清理',
  capability_recheck: '能力复核提醒',
  ai_daily_summary: 'AI 每日汇总',
  ai_weekly_summary: 'AI 每周汇总',
  ai_mining: 'AI 能力和资产挖掘',
  ai_next_day: 'AI 下一步工作建议',
  ai_risk_scan: 'AI 风险扫描',
  alert_rules: '告警规则检查',
  alert_dispatch: '告警发送',
  about_data_notice: 'AI 与数据说明更新通知',
};
const agentNames: Record<string, string> = {
  ...names,
  ai_capability_mining: 'AI 能力挖掘',
  ai_asset_mining: 'AI 资产挖掘',
  ai_intake_draft: 'AI 承接评估草稿',
  ai_risk_analysis: 'AI 风险影响分析',
};
const agentStatuses = {
  succeeded: '成功',
  partial: '部分完成',
  failed: '失败',
  skipped: '已跳过',
  unfinished: '尚未结束',
};
const agentReasons: Record<string, string> = {
  ai_disabled: 'AI 已暂停',
  external_disabled: '外部调用已关闭',
  real_data_locked: '真实数据护栏未放行',
  interrupted: '运行中断',
  check_failed: '检查运行条件失败',
  load_failed: '读取来源失败',
  model_failed: '模型调用失败',
  model_timeout: '模型调用超时',
  model_http: '模型服务请求失败',
  model_network: '模型服务连接或响应异常',
  invalid_json: '模型返回的内容不是有效的 JSON',
  invalid_schema: '模型返回的字段不符合要求',
  invalid_citations: '引用校验失败',
  dropped_citations: '已移除不属于输入的引用',
  save_failed: '保存结果失败',
  feature_mismatch: '任务与功能配置不匹配',
  unknown_job_kind: '无法识别任务类型',
  no_changes: '无新资料',
  quota_exhausted: '今日额度已用完',
  scope_external_disabled: '项目关闭了外发',
  scope_inactive: '项目不在进行中',
  daily_limit: '今天的分析次数已用完',
  生成期间来源权限变化: '生成期间来源权限变化',
};
const statuses = {
  queued: '待重跑',
  running: '运行中',
  succeeded: '成功',
  failed: '失败',
};
function time(value: string | null) {
  return value
    ? new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
    : '尚未结束';
}

function ScheduledRuns() {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<{ startedAt: string; id: string }>();
  const [status, setStatus] = useState<keyof typeof statuses | ''>('');
  const query = useQuery(
    trpc.job.list.queryOptions(
      {
        limit: 20,
        cursor,
        status: status || undefined,
      },
      { refetchInterval: 60_000 },
    ),
  );
  // 命令属于页面，不随行卸载；重试沿用原输入快照和幂等键，不自动换用轮询后的版本。
  const rerun = useCommand(
    trpc.job.rerun.mutationOptions({
      onSuccess: () =>
        queryClient.invalidateQueries({ queryKey: trpc.job.pathKey() }),
    }),
  );
  return (
    <section>
      <PageHeader title="定时任务" />
      <div className="actions">
        <label>
          任务状态
          <select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as typeof status);
              setCursor(undefined);
            }}
          >
            <option value="">全部状态</option>
            {Object.entries(statuses).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          刷新任务
        </button>
      </div>
      <CommandError command={rerun} />
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.isPending && <p role="status">正在读取任务</p>}
      {query.data?.items.length === 0 && <p>暂无任务运行记录</p>}
      {query.data?.items.map((row) => (
        <article key={row.id} className="card">
          <h2>{names[row.job] ?? '未知任务'}</h2>
          <p>运行批次：{row.runKey.replace('schedule:', '调度检查：')}</p>
          <p>
            状态：
            <span>
              {statuses[row.status as keyof typeof statuses] ?? '未知状态'}
            </span>
          </p>
          <p>
            开始：{time(row.startedAt)} · 结束：{time(row.finishedAt)}
          </p>
          {row.error && <p>{row.error}</p>}
          {row.status === 'failed' && (
            <button
              type="button"
              disabled={rerun.isPending}
              onClick={() =>
                void rerun.execute({
                  id: row.id,
                  expectedVersion: row.version,
                })
              }
            >
              重跑
            </button>
          )}
        </article>
      ))}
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
            onClick={() => setCursor(query.data.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </section>
  );
}

function QaUsage() {
  const trpc = useTRPC();
  const [period, setPeriod] = useState<'today' | 'week'>('today');
  const date = new Date().toLocaleDateString('en-CA', {
    timeZone: 'Asia/Shanghai',
  });
  const query = useQuery(
    trpc.admin.agentRuns.qaUsage.queryOptions(
      { date },
      { refetchInterval: 60_000 },
    ),
  );
  const rows = query.data?.[period];
  return (
    <section aria-label="问答用量" aria-busy={query.isFetching}>
      <h2>问答用量</h2>
      <fieldset className="tabs" aria-label="用量统计时段">
        <button
          type="button"
          aria-pressed={period === 'today'}
          onClick={() => setPeriod('today')}
        >
          今天
        </button>
        <button
          type="button"
          aria-pressed={period === 'week'}
          onClick={() => setPeriod('week')}
        >
          本周（周日至周四）
        </button>
      </fieldset>
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.isPending && <p role="status">正在读取问答用量</p>}
      {rows?.length === 0 && <p>暂无问答用量</p>}
      {rows && rows.length > 0 && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>成员</th>
                <th>问题数</th>
                <th>token</th>
                <th>约合 USD</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.userId}>
                  <td>{row.displayName}</td>
                  <td>{row.questions}</td>
                  <td>
                    {(row.inputTokens + row.outputTokens).toLocaleString(
                      'zh-CN',
                    )}
                  </td>
                  <td>
                    {row.usd === null ? '未设置单价' : row.usd.toFixed(2)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <p>
        按开始时间计；包括失败、中断和因额度或暂停跳过的问题；正在处理的问题结束后计入
      </p>
    </section>
  );
}

function AgentRuns() {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<{ startedAt: string; id: string }>();
  const [status, setStatus] = useState<keyof typeof agentStatuses | ''>('');
  const query = useQuery(
    trpc.admin.agentRuns.list.queryOptions(
      { limit: 20, cursor, status: status || undefined },
      { refetchInterval: 60_000 },
    ),
  );
  return (
    <section aria-label="AI 运行记录">
      <PageHeader title="AI 运行记录" />
      <div className="actions">
        <label>
          AI 运行状态
          <select
            value={status}
            onChange={(event) => {
              setStatus(event.currentTarget.value as typeof status);
              setCursor(undefined);
            }}
          >
            <option value="">全部状态</option>
            {Object.entries(agentStatuses).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          刷新 AI 运行记录
        </button>
      </div>
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.isPending && <p role="status">正在读取 AI 运行记录</p>}
      {query.data?.items.length === 0 && <p>暂无 AI 运行记录</p>}
      {query.data?.items.map((run) => (
        <article key={run.id} className="card">
          <h2>
            {run.feature === 'qa'
              ? '问答'
              : (agentNames[run.taskName] ?? 'AI 任务')}
          </h2>
          <p>
            状态：{agentStatuses[run.finishedAt ? run.status : 'unfinished']}
          </p>
          <p>
            开始：{time(run.startedAt)} · 结束：{time(run.finishedAt)}
          </p>
          {run.feature !== 'qa' && run.finishedAt && run.reason && (
            <p>
              {agentReasons[run.reason.split(' (')[0] ?? ''] ??
                '请检查 AI 运行配置'}
            </p>
          )}
          {'toolCalls' in run ? (
            <>
              <p>发起人：{run.initiatorName ?? '未知成员'}</p>
              <p>
                工具调用 {run.toolCalls} 次 · 输入 {run.inputTokens ?? 0} token
                · 输出 {run.outputTokens ?? 0} token
              </p>
              {run.reason?.split(' ').includes('context_over_half') && (
                <p>上下文用量已超过一半</p>
              )}
            </>
          ) : (
            <p>
              来源 {run.sourceIds.length} 条 · 未纳入项目{' '}
              {run.excludedScopeCount} 个 · 已移除引用{' '}
              {run.droppedCitations.length} 条
            </p>
          )}
        </article>
      ))}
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
            onClick={() => setCursor(query.data.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </section>
  );
}

export function JobRunsPage() {
  const [agent, setAgent] = useState(false);
  return (
    <>
      <section className="tabs" aria-label="任务记录类型">
        <button
          type="button"
          aria-pressed={!agent}
          onClick={() => setAgent(false)}
        >
          定时任务记录
        </button>
        <button
          type="button"
          aria-pressed={agent}
          onClick={() => setAgent(true)}
        >
          AI 运行记录
        </button>
      </section>
      {agent ? (
        <>
          <QaUsage />
          <AgentRuns />
        </>
      ) : (
        <ScheduledRuns />
      )}
    </>
  );
}
