import type { inferRouterOutputs } from '@trpc/server';
import { useEffect, useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError } from '../../components/ui/Form.js';
import { useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { riskStatuses } from '../risks/RiskDialog.js';
import { itemStatuses } from '../scopes/shared.js';
import { AlertRegisterDialog } from './AlertRegisterDialog.js';

export type Alert = inferRouterOutputs<AppRouter>['alert']['get'];

export const alertStatuses = {
  open: '进行中',
  registered: '已登记',
  resolved: '已解除',
  false_alarm: '判定误报',
  stale: '已过期',
};

const scenarios = {
  dependency_stalled: '前置依赖长时间未完成',
  acceptance_failed: '交付物验收不通过',
  resource_unavailable: '关键资源不可用',
  root_decision: '需要根负责人决策',
};

const aiReasons = {
  risk_assist_off: 'AI 未分析（风险辅助未开）',
  scope_external_disabled: 'AI 未分析（项目关闭了外发）',
  quota_exhausted: 'AI 未分析（今日额度已用完）',
  failed: 'AI 未分析（运行失败）',
};

const monthDay = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Shanghai',
  month: 'numeric',
  day: 'numeric',
});

export function alertMonthDay(date: string) {
  return monthDay.format(new Date(date)).replace('/', '-');
}

export function scenarioName(alert: Alert) {
  if (alert.scenario === 'key_node_schedule')
    return alert.stage === 'due'
      ? '关键节点临近截止，完成条件未满足'
      : '关键节点已逾期';
  return alert.scenario
    ? scenarios[alert.scenario]
    : `你负责的工作受一项 ${alert.level} 告警影响`;
}

function itemStatus(status: string) {
  return itemStatuses[status as keyof typeof itemStatuses] ?? '未知状态';
}

function RuleFacts({ alert }: { alert: Alert }) {
  const facts = alert.ruleFacts;
  if (!facts) return null;
  const counts = [
    ['unmetConditions', '必要验收条件', '项未满足'],
    ['blockingRisks', '判定为阻断的未关闭事项', '项'],
    ['undecidedRisks', '待判定是否阻断的未关闭事项', '项'],
    ['unmetUpstream', '未满足的前置依赖', '项'],
  ] as const;
  const lines = counts.flatMap(([key, label, unit]) =>
    typeof facts[key] === 'number' ? [`${label} ${facts[key]} ${unit}`] : [],
  );
  if (facts.openBlocker === true) lines.push('有未关闭的阻塞');
  if (facts.externalCommitment === true) lines.push('对外承诺节点');
  if (alert.scenario === 'acceptance_failed') lines.push('验收结论：不通过');
  const upstream = Array.isArray(facts.upstream) ? facts.upstream : [];
  return (
    <>
      <p>
        <strong>规则查得</strong>
        {lines.length ? `：${lines.join('；')}` : null}
      </p>
      {upstream.length > 0 && (
        <ul>
          {upstream.map((edge, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 脱敏后的对端没有 ID，且标题可重复。
            <li key={index}>
              {edge.canOpen && edge.id ? (
                <a href={`#/workitems/${edge.id}`}>{edge.title}</a>
              ) : (
                edge.title
              )}
              {edge.ownerName && ` · ${edge.ownerName}`}
              {edge.status && ` · ${itemStatus(edge.status)}`}
              {typeof edge.overdueWorkdays === 'number' &&
                ` · 已逾期 ${edge.overdueWorkdays} 个工作日`}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function AffectedItems({ items }: { items: Alert['affectedForMe'] }) {
  if (!items.length) return null;
  return (
    <section aria-label="受影响对象（系统查得）">
      <h4>受影响对象（系统查得）</h4>
      <ul>
        {items.map((item) => (
          <li key={item.id}>
            {item.canOpen ? (
              <a href={`#/workitems/${item.id}`}>{item.title}</a>
            ) : (
              item.title
            )}
            {item.ownerName && ` · ${item.ownerName}`}
            {item.status && ` · ${itemStatus(item.status)}`}
            {item.crossProject &&
              !item.canOpen &&
              item.status &&
              '（其他项目，依赖）'}
          </li>
        ))}
      </ul>
    </section>
  );
}

function AiExplanation({ alert }: { alert: Alert }) {
  const { ai } = alert;
  if (ai.status === 'hidden')
    return <p>AI 解释只对能看到全部依据的人显示（通常是根负责人）</p>;
  if (ai.status === 'pending') return <p>AI 分析中</p>;
  if (ai.status === 'none')
    return <p>{ai.reason ? aiReasons[ai.reason] : 'AI 未分析'}</p>;

  const content = ai.content;
  return (
    <section aria-label="AI 解释">
      <h3>AI 解释</h3>
      {alert.origin === 'model' && (
        <p className="feedback-text">{content.title}</p>
      )}
      <h4>触发原因</h4>
      <ul>
        {content.facts.map((fact, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 按模型给出的顺序展示，事实可以重复。
          <li key={index} className="feedback-text">
            {fact.text}
            {Array.from(
              new Map(fact.citations.map((cite) => [cite.id, cite])).values(),
            )
              .filter((cite) => cite.canOpen)
              .map((cite) => (
                <span key={cite.id}>
                  {' '}
                  {cite.type === 'risk' ? (
                    <a href={`#/risks/${cite.id}`}>事项</a>
                  ) : cite.type === 'item' ? (
                    <a href={`#/workitems/${cite.id}`}>工作项</a>
                  ) : (
                    '［日报］'
                  )}
                </span>
              ))}
          </li>
        ))}
      </ul>
      <dl>
        <dt>可能影响</dt>
        <dd className="feedback-text">{content.impact}</dd>
        <dt>建议动作</dt>
        <dd className="feedback-text">{content.suggestedResponse}</dd>
        <dt>需要响应</dt>
        <dd className="feedback-text">{content.respondBy}</dd>
        <dt>不确定</dt>
        <dd className="feedback-text">{content.unknowns}</dd>
      </dl>
      <AffectedItems items={content.affected} />
    </section>
  );
}

export function invalidateAlerts(trpc: ReturnType<typeof useTRPC>) {
  return queryClient.invalidateQueries(trpc.alert.pathFilter());
}

function FalseAlarmDialog({
  alert,
  onClose,
}: {
  alert: Alert;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const dialog = useRef<HTMLDialogElement>(null);
  const [reason, setReason] = useState('');
  const [version] = useState(alert.version);
  const mark = useCommand(
    trpc.alert.markFalseAlarm.mutationOptions({
      onSuccess: async () => {
        await invalidateAlerts(trpc);
        onClose();
      },
    }),
  );
  const input = {
    id: alert.id,
    expectedVersion: version,
    reason: reason.trim(),
  };
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      aria-label="判定误报"
      ref={dialog}
      onCancel={(event) => {
        event.preventDefault();
        if (!mark.isPending) onClose();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (input.reason) void mark.execute(input);
        }}
      >
        <h2>判定误报</h2>
        <p>判定误报要写明原因</p>
        <label>
          原因
          <textarea
            required
            maxLength={20000}
            value={reason}
            disabled={mark.isPending}
            onChange={(event) => setReason(event.target.value)}
          />
        </label>
        <div className="actions">
          <button type="submit" disabled={!input.reason || mark.isPending}>
            判定误报
          </button>
          <button type="button" disabled={mark.isPending} onClick={onClose}>
            取消
          </button>
        </div>
        <CommandError
          command={{
            ...mark,
            canRetry: mark.canRetry && mark.isAttemptFor(input),
          }}
        />
      </form>
    </dialog>
  );
}

export function AlertCard({
  alert,
  detail = false,
}: {
  alert: Alert;
  detail?: boolean;
}) {
  const trpc = useTRPC();
  const [dialog, setDialog] = useState<
    'false_alarm' | { aiStatus: Alert['ai']['status'] }
  >();
  if (
    (dialog === 'false_alarm' && !alert.can.falseAlarm) ||
    (typeof dialog === 'object' &&
      (!alert.can.register || dialog.aiStatus !== alert.ai.status))
  ) {
    setDialog(undefined);
  }
  const acknowledge = useCommand(
    trpc.alert.acknowledge.mutationOptions({
      onSuccess: () => invalidateAlerts(trpc),
    }),
  );
  const revoke = useCommand(
    trpc.alert.revokeFalseAlarm.mutationOptions({
      onSuccess: () => invalidateAlerts(trpc),
    }),
  );
  const pending = acknowledge.isPending || revoke.isPending;
  const restricted = alert.scenario === null;
  const object = alert.object;
  const overdue = alert.ruleFacts?.overdueWorkdays;
  const title = scenarioName(alert);
  return (
    <article className="card">
      <div className="ai-panel-header">
        <h2>{detail ? title : <a href={`#/alerts/${alert.id}`}>{title}</a>}</h2>
        {alert.origin === 'rule' && (
          <span className="ai-panel-state">规则告警</span>
        )}
        {alert.origin === 'rule' && alert.ai.status === 'ready' && (
          <span className="ai-panel-state">AI 解释 · 未经确认</span>
        )}
        {alert.origin === 'model' && (
          <span className="ai-panel-state">AI 发现 · 未经确认</span>
        )}
        <strong>{alert.level}</strong>
        <time dateTime={alert.createdAt}>{alertMonthDay(alert.createdAt)}</time>
      </div>
      {restricted ? (
        <AffectedItems items={alert.affectedForMe} />
      ) : (
        <div className="risk-candidate-layout">
          <div>
            {object && (
              <p>
                <a href={`#/workitems/${object.id}`}>{object.title}</a>
                {alert.scopeName && ` · ${alert.scopeName}`}
                {` · 负责人 ${object.ownerName}`}
                {object.plannedDue && ` · 计划 ${object.plannedDue}`}
                {typeof overdue === 'number' && ` · 已逾期 ${overdue} 个工作日`}
              </p>
            )}
            <RuleFacts alert={alert} />
            {alert.ai.status !== 'ready' && object?.plannedDue && (
              <p>需要响应：{object.plannedDue}</p>
            )}
          </div>
          <AiExplanation alert={alert} />
        </div>
      )}
      {Boolean(alert.wouldNotify?.length) && (
        <p>试运行：正式运行时会通知 {alert.wouldNotify?.join('、')}</p>
      )}
      {alert.rootOwnerNotice === 'blocked' && (
        <p>根负责人读不到全部依据，未通知</p>
      )}
      <p>
        处理状态：<span>{alertStatuses[alert.state]}</span>
        {restricted && alert.mine?.acknowledgedAt && ' · 已收到'}
        {alert.acknowledgements.map(({ name, at }, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 收件人可能同名并在同一时刻确认。
          <span key={index}>
            {' '}
            · {name} {alertMonthDay(at)} 已收到
          </span>
        ))}
        {alert.escalated && (
          <span>
            {' · '}已升级（{alertMonthDay(alert.escalated.at)}，扩大到
            {alert.escalated.to === 'L2' ? '里程碑负责人' : '根负责人'}）
          </span>
        )}
      </p>
      {alert.falseAlarm && (
        <p className="feedback-text">
          {alert.falseAlarm.byName} 判定误报：{alert.falseAlarm.reason}
        </p>
      )}
      {alert.risk && (
        <p>
          <a href={`#/risks/${alert.risk.id}`}>
            查看事项（
            {riskStatuses[alert.risk.status as keyof typeof riskStatuses] ??
              '未知状态'}
            ）
          </a>
        </p>
      )}
      <div className="actions">
        {alert.can.acknowledge && (
          <button
            type="button"
            disabled={pending}
            onClick={() => void acknowledge.execute({ id: alert.id })}
          >
            已收到
          </button>
        )}
        {alert.can.falseAlarm && (
          <button
            type="button"
            disabled={pending}
            onClick={() => setDialog('false_alarm')}
          >
            判定误报
          </button>
        )}
        {alert.can.revoke && (
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              void revoke.execute({
                id: alert.id,
                expectedVersion: alert.version,
              })
            }
          >
            撤销误报
          </button>
        )}
        {alert.can.register && (
          <button
            type="button"
            disabled={pending}
            onClick={() => setDialog({ aiStatus: alert.ai.status })}
          >
            登记为事项
          </button>
        )}
      </div>
      <CommandError command={acknowledge} />
      <CommandError command={revoke} />
      {dialog === 'false_alarm' && (
        <FalseAlarmDialog alert={alert} onClose={() => setDialog(undefined)} />
      )}
      {typeof dialog === 'object' && (
        <AlertRegisterDialog
          alert={alert}
          onClose={() => setDialog(undefined)}
        />
      )}
    </article>
  );
}
