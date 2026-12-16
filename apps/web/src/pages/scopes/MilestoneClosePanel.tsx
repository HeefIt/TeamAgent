import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { RecordIssues } from '../risks/RecordIssues.js';
import { riskKinds, riskLevels, riskStatuses } from '../risks/RiskDialog.js';
import { deliverableStates } from './DeliverablePanel.js';
import { closureStates } from './MilestoneLine.js';

type Status = inferRouterOutputs<AppRouter>['milestone']['closeStatus'];
type Role = Status['canDecideAs'][number];
const roleNames = { acceptance_owner: '验收负责人', root_owner: '根负责人' };
const actions = { confirm: '确认关闭', return: '退回申请', reject: '拒绝关闭' };
type Action = keyof typeof actions;

function DecisionForm({
  data,
  action,
  onSuccess,
}: {
  data: Status;
  action: Action;
  onSuccess: (result: { snapshotChanged: boolean }) => Promise<void>;
}) {
  const trpc = useTRPC();
  const command = useCommand(
    trpc.milestone.decideClose.mutationOptions({ onSuccess }),
  );
  const [selected, setSelected] = useState<Role[]>(
    data.admin ? [] : data.canDecideAs,
  );
  const [results, setResults] = useState<Record<string, 'met' | 'unmet'>>({});
  const [exception, setException] = useState(false);
  const [reason, setReason] = useState('');
  const accept = action === 'confirm' && selected.includes('acceptance_owner');
  const request = data.request;
  if (!request) return null;
  return (
    <form
      onChange={() => command.discardAttempt()}
      onSubmit={(e) => {
        e.preventDefault();
        void command.execute({
          requestId: request.id,
          snapshotHash: data.snapshotHash,
          decision: action,
          asRoles: data.admin ? selected : undefined,
          conditionResults: accept
            ? Object.entries(results).map(([conditionVersionId, result]) => ({
                conditionVersionId,
                result,
              }))
            : undefined,
          isException: action === 'confirm' && exception,
          reason: action !== 'confirm' || exception ? reason.trim() : undefined,
        });
      }}
    >
      <fieldset disabled={command.isPending}>
        <legend>{actions[action]}</legend>
        {data.admin && (
          <fieldset>
            <legend>管理员代办角色</legend>
            {data.canDecideAs.map((role) => (
              <label key={role}>
                <input
                  type="checkbox"
                  checked={selected.includes(role)}
                  onChange={(e) =>
                    setSelected(
                      e.target.checked
                        ? [...selected, role]
                        : selected.filter((r) => r !== role),
                    )
                  }
                />
                {roleNames[role]}
              </label>
            ))}
          </fieldset>
        )}
        {accept &&
          data.snapshot.conditions.map((c) => (
            <label key={c.versionId}>
              {c.text}
              <select
                required
                value={results[c.versionId] ?? ''}
                onChange={(e) =>
                  setResults({
                    ...results,
                    [c.versionId]: e.target.value as 'met' | 'unmet',
                  })
                }
              >
                <option value="">请选择判定</option>
                <option value="met">满足</option>
                <option value="unmet">不满足</option>
              </select>
            </label>
          ))}
        {action === 'confirm' && (
          <label>
            <input
              type="checkbox"
              checked={exception}
              onChange={(e) => setException(e.target.checked)}
            />
            例外关闭
          </label>
        )}
        {(action !== 'confirm' || exception) && (
          <Field
            label={exception ? '例外原因' : '处理原因'}
            required
            maxLength={20000}
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
        )}
        <button type="submit" disabled={!selected.length}>
          {actions[action]}
        </button>
      </fieldset>
      <CommandError command={command} />
    </form>
  );
}
function CloseActions({
  milestoneId,
  data,
  refresh,
  report,
}: {
  milestoneId: string;
  data: Status;
  refresh: () => Promise<void>;
  report: (text: string) => void;
}) {
  const trpc = useTRPC();
  const [action, setAction] = useState<Action>('confirm');
  const [riskItemId, setRisk] = useState('');
  const [reason, setReason] = useState('');
  const request = useCommand(
    trpc.milestone.requestClose.mutationOptions({ onSuccess: refresh }),
  );
  const withdraw = useCommand(
    trpc.milestone.withdrawClose.mutationOptions({ onSuccess: refresh }),
  );
  const reopen = useCommand(
    trpc.milestone.reopen.mutationOptions({ onSuccess: refresh }),
  );
  const [editingDecision, setEditingDecision] = useState(true);
  const requestId = data.request?.id;
  return (
    <>
      {data.canRequest && (
        <>
          <button
            type="button"
            disabled={request.isPending}
            onClick={() => void request.execute({ milestoneId })}
          >
            申请关闭
          </button>
          <CommandError command={request} />
        </>
      )}
      {data.canDecideAs.length > 0 && editingDecision && (
        <>
          <label>
            关闭申请操作
            <select
              value={action}
              onChange={(e) => setAction(e.target.value as Action)}
            >
              {(Object.keys(actions) as Action[]).map((a) => (
                <option key={a} value={a}>
                  {actions[a]}
                </option>
              ))}
            </select>
          </label>
          <DecisionForm
            key={action}
            action={action}
            data={data}
            onSuccess={async (result) => {
              report(
                result.snapshotChanged
                  ? '清单已更新，本次决定未计入，请重新核对。'
                  : '',
              );
              await refresh();
            }}
          />
        </>
      )}
      {data.canWithdraw && requestId && (
        <>
          <button
            type="button"
            disabled={withdraw.isPending}
            onClick={() => {
              setEditingDecision(false);
              void withdraw.execute({ requestId });
            }}
          >
            撤回申请
          </button>
          <CommandError command={withdraw} />
          {!editingDecision && withdraw.error && (
            <button
              type="button"
              onClick={() => {
                withdraw.discardAttempt();
                setEditingDecision(true);
              }}
            >
              返回
            </button>
          )}
        </>
      )}
      {data.canReopen && (
        <form
          onChange={() => reopen.discardAttempt()}
          onSubmit={(e) => {
            e.preventDefault();
            void reopen.execute({ milestoneId, riskItemId, reason });
          }}
        >
          <fieldset disabled={reopen.isPending}>
            <legend>重新打开里程碑</legend>
            <label>
              关联事项
              <select
                required
                value={riskItemId}
                onChange={(e) => setRisk(e.target.value)}
              >
                <option value="">请选择事项</option>
                {data.reopenOptions.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.title}
                  </option>
                ))}
              </select>
            </label>
            <Field
              label="重新打开原因"
              required
              value={reason}
              maxLength={20000}
              onChange={(e) => setReason(e.target.value)}
            />
            <button type="submit">重新打开</button>
          </fieldset>
          <CommandError command={reopen} />
        </form>
      )}
    </>
  );
}
export function MilestoneClosePanel({ milestoneId }: { milestoneId: string }) {
  const trpc = useTRPC();
  const options = trpc.milestone.closeStatus.queryOptions({ milestoneId });
  const query = useQuery(options);
  const [message, report] = useState('');
  const data = query.data;
  const results = new Map(
    data?.decisions
      .find((d) => d.role === 'acceptance_owner')
      ?.conditionResults?.map((c) => [c.conditionVersionId, c.result]),
  );
  async function refresh() {
    await Promise.all(
      [
        options.queryKey,
        trpc.condition.list.queryKey({ workItemId: milestoneId }),
        trpc.workItem.get.queryKey({ id: milestoneId }),
        trpc.scope.items.queryKey(),
      ].map((queryKey) => queryClient.invalidateQueries({ queryKey })),
    );
  }
  return (
    <section aria-label="里程碑关闭" className="card">
      <h2>里程碑关闭</h2>
      <button
        type="button"
        disabled={query.isFetching}
        onClick={() => void refresh()}
      >
        刷新关闭清单
      </button>
      {query.isPending && <p role="status">正在读取关闭清单</p>}
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {data && !query.error && (
        <>
          <p>{data.closureState && closureStates[data.closureState]}</p>
          {!data.limited && (
            <>
              {data.request?.state === 'pending' && data.snapshotChanged && (
                <p role="status">申请时的清单已变化，下次决定将更新清单。</p>
              )}
              {message && <p role="status">{message}</p>}
              <h3>交付物</h3>
              {data.snapshot.deliverables.length ? (
                <ul>
                  {data.snapshot.deliverables.includes(null) && (
                    <li>有交付物无权查看</li>
                  )}
                  {data.snapshot.deliverables.map(
                    (d) =>
                      d && (
                        <li key={d.id}>
                          <a href={`#/workitems/${d.id}`}>{d.title}</a> ·{' '}
                          {deliverableStates[d.state]} {d.revisionLabel}
                        </li>
                      ),
                  )}
                </ul>
              ) : (
                <p>暂无交付物</p>
              )}
              <h3>必要条件</h3>
              {data.snapshot.conditions.length ? (
                <ul>
                  {data.snapshot.conditions.map((c) => (
                    <li key={c.versionId}>
                      {c.text}
                      {results.has(c.versionId) &&
                        (results.get(c.versionId) === 'met'
                          ? ' · 满足'
                          : ' · 不满足')}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>暂无必要条件</p>
              )}
              <h3>未关闭事项</h3>
              {data.snapshot.risks.length ? (
                <ul>
                  {data.snapshot.risks.includes(null) && (
                    <li>有事项无权查看</li>
                  )}
                  {data.snapshot.risks.map(
                    (r) =>
                      r && (
                        <li key={r.id}>
                          {r.title} ·{' '}
                          {riskKinds[r.kind as keyof typeof riskKinds]} ·{' '}
                          {riskLevels[r.level as keyof typeof riskLevels]} ·{' '}
                          {riskStatuses[r.status as keyof typeof riskStatuses]}{' '}
                          ·{' '}
                          {r.blocksClosure === null ? (
                            <>
                              未判定{' '}
                              {data.adminJudgementRiskIds.includes(r.id) &&
                                '关联了多个验收负责人不同的里程碑，需管理员判定'}
                              {(!data.adminJudgementRiskIds.includes(r.id) ||
                                data.admin) && (
                                <a href={`#/risks/${r.id}`}>判定</a>
                              )}
                            </>
                          ) : r.blocksClosure ? (
                            '阻断关闭'
                          ) : (
                            '不阻断关闭'
                          )}
                        </li>
                      ),
                  )}
                </ul>
              ) : (
                <p>暂无未关闭事项</p>
              )}
              {data.decisions.map((d) => (
                <p key={d.id}>
                  {roleNames[d.role]}
                  {d.decision === 'confirm'
                    ? '已确认'
                    : d.decision === 'return'
                      ? '已退回'
                      : '已拒绝'}
                  {d.isException ? '（例外）' : ''}
                  {d.reason && ` · ${d.reason}`}
                  {data.needsException &&
                    !d.isException &&
                    ` · ${roleNames[d.role]}需按例外重新确认`}
                </p>
              ))}
              <CloseActions
                key={`${data.request?.id}:${data.request?.state}:${data.request?.snapshotVersion}:${data.snapshotHash}:${data.decisions.map((d) => d.id).join()}:${data.canDecideAs.join()}:${data.closureState}`}
                data={data}
                milestoneId={milestoneId}
                refresh={refresh}
                report={report}
              />
              <h3>关闭历史</h3>
              {data.history.length ? (
                <ol>
                  {data.history.map((h) => (
                    <li key={h.id}>
                      {new Date(h.closedAt).toLocaleString('zh-CN', {
                        timeZone: 'Asia/Shanghai',
                      })}{' '}
                      已关闭
                      {h.reopenedAt && (
                        <>
                          {' '}
                          ·{' '}
                          {new Date(h.reopenedAt).toLocaleString('zh-CN', {
                            timeZone: 'Asia/Shanghai',
                          })}{' '}
                          已重新打开 · {h.reopenReason} ·{' '}
                          {h.riskItemId ? (
                            <a href={`#/risks/${h.riskItemId}`}>关联事项</a>
                          ) : (
                            '关联事项无权查看'
                          )}
                        </>
                      )}
                      <RecordIssues
                        origin={{ milestoneClosureId: h.id }}
                        label={`${new Date(h.closedAt).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}的关闭记录`}
                        risks={h.linkedRisks}
                      />
                    </li>
                  ))}
                </ol>
              ) : (
                <p>暂无关闭记录</p>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
