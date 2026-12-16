import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { itemStatuses } from '../scopes/shared.js';
import type { Draft } from './BaselineDraftEditor.js';

type Detail = inferRouterOutputs<AppRouter>['changeRequest']['get'];
const states = {
  pending: '待决',
  effective: '已生效',
  rejected: '已拒绝',
  withdrawn: '已撤回',
  ended_baseline_changed: '基线已变化',
};
const via = {
  dependency: '依赖',
  reference: '项目引用',
  moved_reference: '移动后引用失效',
};
export async function refreshChanges(trpc: ReturnType<typeof useTRPC>) {
  await Promise.all([
    queryClient.invalidateQueries(trpc.changeRequest.pathFilter()),
    queryClient.invalidateQueries(trpc.notification.pathFilter()),
    queryClient.invalidateQueries(trpc.baseline.pathFilter()),
    queryClient.invalidateQueries(trpc.scope.pathFilter()),
    queryClient.invalidateQueries(trpc.workItem.pathFilter()),
    queryClient.invalidateQueries(trpc.delivery.pathFilter()),
  ]);
}
export function AffectedList({
  rows,
  include,
}: {
  rows: Detail['affected'];
  include?: (id: string) => void;
}) {
  return (
    <section aria-label="受影响范围">
      <h2>受影响范围</h2>
      {!rows.length && <p>无下游影响</p>}
      {rows.map((r) => (
        <article key={r.scope.id}>
          <h3>
            {r.scope.canOpen ? (
              <a href={`#/scopes/${r.scope.id}`}>{r.scope.name}</a>
            ) : (
              (r.scope.name ?? '其他范围')
            )}{' '}
            · {r.requiresConfirmation ? '须确认' : '仅提示'}
          </h3>
          {include && r.requiresConfirmation && r.scope.canOpen && (
            <button type="button" onClick={() => include(r.scope.id)}>
              纳入本次变更
            </button>
          )}
          <ul>
            {r.items.map((i) => (
              <li key={`${i.id}-${i.via}`}>
                {i.canOpen ? (
                  <a href={`#/workitems/${i.id}`}>{i.title}</a>
                ) : (
                  i.title
                )}{' '}
                · {i.ownerName} ·{' '}
                {itemStatuses[i.status as keyof typeof itemStatuses]} ·{' '}
                {via[i.via]}
              </li>
            ))}
          </ul>
        </article>
      ))}
    </section>
  );
}
function comparisonRows(draft: Draft | null) {
  const rows = new Map<string, { name: string; value: string }>();
  if (!draft) return rows;
  const add = (key: string, name: string, value: string) =>
    rows.set(key, { name, value });
  add('goal', '目标', draft.goal);
  add('scopeText', '范围', draft.scopeText);
  add('acceptanceRequirements', '主要验收要求', draft.acceptanceRequirements);
  const conditions = (items: Draft['releaseConditions']) =>
    items.map((c) => c.text).join('\n');
  function item(
    row: Draft['deliverables'][number] | Draft['milestones'][number],
    parent: string,
  ) {
    const id = row.workItemId;
    add(id, '工作项标题', row.title);
    add(
      `${id}-flag`,
      `${row.title} · 对外承诺标记`,
      row.isExternalCommitment ? '是' : '否',
    );
    if ('targetDate' in row) {
      add(`${id}-date`, `${row.title} · 计划日期`, row.targetDate);
      add(
        `${id}-conditions`,
        `${row.title} · 必要条件`,
        conditions(row.requiredConditions),
      );
      for (const child of row.deliverables) item(child, row.title);
    } else {
      add(`${id}-group`, `${row.title} · 所属里程碑`, parent);
      add(
        `${id}-conditions`,
        `${row.title} · 验收条件`,
        conditions(row.conditions),
      );
    }
  }
  for (const row of [...draft.milestones, ...draft.deliverables])
    item(row, '根级');
  add('release', '发布条件', conditions(draft.releaseConditions));
  add(
    'resources',
    '关键资源承诺',
    draft.resources
      .map(
        (r) =>
          `${r.text}${r.workItemId ? `（${rows.get(r.workItemId)?.value ?? r.workItemId}）` : ''}`,
      )
      .join('\n'),
  );
  if (draft.externalCommitments)
    add(
      'external',
      '对外承诺',
      draft.externalCommitments
        .map((r) => [r.text, r.customer, r.dueDate].filter(Boolean).join(' · '))
        .join('\n'),
    );
  return rows;
}
function TargetDiff({
  target,
}: {
  target: Detail['currentRevision']['targets'][number];
}) {
  const { scope, base, draft, diff } = target;
  const before = comparisonRows(base);
  const next = comparisonRows(
    draft
      ? {
          ...draft,
          externalCommitments:
            draft.externalCommitments ?? base?.externalCommitments,
        }
      : null,
  );
  const changed = new Set<string>(diff?.scopeFields);
  if (diff?.resources) changed.add('resources');
  if (diff?.externalCommitments) changed.add('external');
  if (diff?.releaseConditions) changed.add('release');
  const suffix = {
    title: '',
    targetDate: '-date',
    isExternalCommitment: '-flag',
    grouping: '-group',
    conditions: '-conditions',
  };
  for (const row of diff?.changed ?? []) {
    for (const field of row.fields) changed.add(row.workItemId + suffix[field]);
  }
  for (const id of [...(diff?.added ?? []), ...(diff?.removed ?? [])]) {
    for (const field of Object.values(suffix)) changed.add(id + field);
  }
  // 条件文字相同也可能更换了条件记录。哪些行有改动以服务端的草稿差异为准。
  const keys = [...new Set([...before.keys(), ...next.keys()])].filter((key) =>
    changed.has(key),
  );
  return (
    <section>
      <h3>
        {scope.canOpen ? (
          <a href={`#/scopes/${scope.id}`}>{scope.name}</a>
        ) : (
          (scope.name ?? '不可查看的目标')
        )}
      </h3>
      {diff &&
        (keys.length ? (
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>改动项</th>
                  <th>原基线</th>
                  <th>申请内容</th>
                </tr>
              </thead>
              <tbody>
                {keys.map((k) => (
                  <tr key={k}>
                    <th>{next.get(k)?.name ?? before.get(k)?.name}</th>
                    <td style={{ whiteSpace: 'pre-line' }}>
                      {before.get(k)?.value || '—'}
                    </td>
                    <td style={{ whiteSpace: 'pre-line' }}>
                      {next.get(k)?.value || '—'}
                      {before.has(k) &&
                        before.get(k)?.value === next.get(k)?.value &&
                        '（关联记录已变更）'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        ) : (
          !target.outstandingRemovals?.length && (
            <p>{base ? '基线内容无改动' : '无基线，接收移动项'}</p>
          )
        ))}
      {!!target.outstandingRemovals?.length && (
        <>
          <h4>拟调出的未完成内容</h4>
          <ul>
            {target.outstandingRemovals.map((item) => (
              <li key={item.id}>
                {item.text} · 责任人：{item.ownerName}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
const decisions = {
  approve: '批准',
  reject: '拒绝',
  no_impact: '不受影响',
  require_inclusion: '要求纳入',
};
const forms = { email: '邮件', screenshot: '聊天记录截图', oral: '口头确认' };
type DecisionKind = keyof typeof decisions;
type SideDraft = { comment: string; marksExternal: boolean };
type ExternalDraft = {
  form: keyof typeof forms;
  confirmer: string;
  confirmedOn: string;
  content: string;
};
const emptyExternal: ExternalDraft = {
  form: 'email',
  confirmer: '',
  confirmedOn: '',
  content: '',
};
function DecisionButton({
  row,
  scopeId,
  kind,
  draft,
}: {
  row: Detail;
  scopeId: string;
  kind: DecisionKind;
  draft: SideDraft;
}) {
  const trpc = useTRPC();
  const command = useCommand(
    trpc.changeRequest.decide.mutationOptions({
      onSuccess: () => refreshChanges(trpc),
    }),
  );
  const needsComment = kind === 'reject' || kind === 'require_inclusion';
  return (
    <fieldset aria-label={`${decisions[kind]}操作`}>
      <button
        type="button"
        disabled={
          command.canRetry ||
          command.isPending ||
          (needsComment && !draft.comment.trim())
        }
        onClick={() =>
          void command.execute({
            id: row.id,
            revisionId: row.currentRevision.id,
            scopeId,
            kind,
            comment: draft.comment.trim() || undefined,
            marksExternal: kind === 'approve' && draft.marksExternal,
          })
        }
      >
        {decisions[kind]}
      </button>
      <CommandError command={command} />
    </fieldset>
  );
}
function Side({
  row,
  scopeId,
  target,
  draft,
  onDraft,
}: {
  row: Detail;
  scopeId: string;
  target: boolean;
  draft: SideDraft;
  onDraft: (value: SideDraft) => void;
}) {
  const scope = target
    ? row.currentRevision.targets.find((t) => t.scope.id === scopeId)?.scope
    : row.affected.find((t) => t.scope.id === scopeId)?.scope;
  const decision = row.decisions.find((d) => d.scopeId === scopeId);
  const side = (target ? row.status.targets : row.status.downstream).find(
    (d) => d.scopeId === scopeId,
  );
  const result = decision?.kind ?? side?.decision;
  const actions: DecisionKind[] = target
    ? ['approve', 'reject']
    : ['no_impact', 'require_inclusion'];
  return (
    <li>
      <strong>{scope?.name ?? '其他范围'}</strong> ·{' '}
      {target ? '目标' : side ? '须确认' : '下游'} ·{' '}
      {result ? decisions[result] : target ? '待批准' : '待确认'}
      {decision && (
        <p>
          {decision.actorName}（
          {decision.actingAs === 'admin'
            ? '管理员'
            : decision.actingAs === 'delegate'
              ? '代理'
              : '根负责人'}
          ）{' '}
          <time dateTime={decision.createdAt}>
            {new Date(decision.createdAt).toLocaleString('zh-CN', {
              timeZone: 'Asia/Shanghai',
            })}
          </time>{' '}
          {decision.isSelfApproval ? '申请人自批' : ''}{' '}
          {decision.marksExternal ? '涉及对外承诺' : ''} {decision.comment}
        </p>
      )}
      {row.canDecideScopes.includes(scopeId) && (
        <div>
          <label>
            意见
            <textarea
              value={draft.comment}
              onChange={(e) => onDraft({ ...draft, comment: e.target.value })}
            />
          </label>
          {target && (
            <label>
              <input
                type="checkbox"
                checked={draft.marksExternal}
                onChange={(e) =>
                  onDraft({ ...draft, marksExternal: e.target.checked })
                }
              />
              涉及对外承诺
            </label>
          )}
          {actions.map((kind) => (
            <DecisionButton
              key={kind}
              row={row}
              scopeId={scopeId}
              kind={kind}
              draft={draft}
            />
          ))}{' '}
        </div>
      )}
    </li>
  );
}
function ExternalRecords({
  row,
  draft,
  onDraft,
}: {
  row: Detail;
  draft: ExternalDraft;
  onDraft: (value: ExternalDraft) => void;
}) {
  const trpc = useTRPC();
  const command = useCommand(
    trpc.changeRequest.recordExternalConfirmation.mutationOptions({
      onSuccess: async () => {
        onDraft(emptyExternal);
        await refreshChanges(trpc);
      },
    }),
  );

  return (
    <section>
      <h2>对外确认</h2>
      <p>
        对外确认：
        {row.status.external.confirmed
          ? `已登记 ${row.status.external.count} 条`
          : '未登记'}
      </p>
      {row.externalConfirmations && row.externalConfirmations.length > 0 && (
        <ul>
          {row.externalConfirmations.map((r) => (
            <li key={r.id}>
              {forms[r.form]} · {r.confirmer} · {r.confirmedOn}
              <p>{r.content}</p>
            </li>
          ))}
        </ul>
      )}
      {row.canRecordExternal && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void command.execute({
              id: row.id,
              revisionId: row.currentRevision.id,
              ...draft,
            });
          }}
        >
          <label>
            形式
            <select
              value={draft.form}
              onChange={(e) =>
                onDraft({
                  ...draft,
                  form: e.target.value as ExternalDraft['form'],
                })
              }
            >
              {Object.entries(forms).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <label>
            确认人
            <input
              required
              value={draft.confirmer}
              onChange={(e) => onDraft({ ...draft, confirmer: e.target.value })}
            />
          </label>
          <label>
            确认日期
            <input
              required
              type="date"
              value={draft.confirmedOn}
              onChange={(e) =>
                onDraft({ ...draft, confirmedOn: e.target.value })
              }
            />
          </label>
          <label>
            内容
            <textarea
              required
              value={draft.content}
              onChange={(e) => onDraft({ ...draft, content: e.target.value })}
              aria-describedby="external-source"
            />
          </label>
          <p id="external-source">截图或邮件请写明出处</p>
          <button
            type="submit"
            disabled={command.isPending || command.canRetry}
          >
            登记对外确认
          </button>
          <CommandError command={command} />
        </form>
      )}
    </section>
  );
}
function ApplyReadyButton({
  id,
  revisionId,
}: {
  id: string;
  revisionId: string;
}) {
  const trpc = useTRPC();
  const apply = useCommand(
    trpc.changeRequest.applyIfReady.mutationOptions({
      onSuccess: () => refreshChanges(trpc),
      onError: (error) => {
        if (
          error.data?.appCode === 'INVALID_STATE' ||
          error.data?.appCode === 'STALE_VERSION'
        )
          return refreshChanges(trpc);
      },
    }),
  );
  return (
    <>
      <button
        type="button"
        disabled={apply.isPending || apply.canRetry}
        onClick={() => void apply.execute({ id, revisionId })}
      >
        条件已满足，确认生效
      </button>
      <CommandError command={apply} />
    </>
  );
}
function remaining(row: Detail) {
  const { status } = row;
  return [
    ...status.targets
      .filter((s) => !s.decision)
      .map(
        (s) =>
          `${row.currentRevision.targets.find((t) => t.scope.id === s.scopeId)?.scope.name ?? '其他目标'}批准`,
      ),
    ...status.downstream
      .filter((s) => s.decision !== 'no_impact')
      .map(
        (s) =>
          `${row.affected.find((t) => t.scope.id === s.scopeId)?.scope.name ?? '下游范围'}${s.decision === 'require_inclusion' ? '要求纳入，请修改申请' : '确认'}`,
      ),
    ...(status.external.required && !status.external.confirmed
      ? ['对外确认']
      : []),
    ...status.contentProblems,
  ];
}
export function ChangeRequestPage({ id }: { id: string }) {
  const trpc = useTRPC();
  const query = useQuery(
    trpc.changeRequest.get.queryOptions({ id: id.toLowerCase() }),
  );
  // 编辑内容独立于读取结果，修订变化后使用新修订自己的草稿。
  const [opinions, setOpinions] = useState<Record<string, SideDraft>>({});
  const [external, setExternal] = useState<Record<string, ExternalDraft>>({});
  const withdraw = useCommand(
    trpc.changeRequest.withdraw.mutationOptions({
      onSuccess: () => refreshChanges(trpc),
    }),
  );
  const readError = query.error && (
    <p role="alert">
      {commandMessage(query.error)}{' '}
      <button type="button" onClick={() => void query.refetch()}>
        重新读取申请
      </button>
    </p>
  );
  const row = query.data;
  if (!row || (query.error?.data?.httpStatus ?? 500) < 500)
    return readError ?? <p>正在读取变更申请</p>;
  const r = row.currentRevision;
  const downstreamIds = new Set(row.status.downstream.map((s) => s.scopeId));
  for (const decision of row.decisions) {
    if (decision.kind === 'no_impact' || decision.kind === 'require_inclusion')
      downstreamIds.add(decision.scopeId);
  }
  // 临时读取失败时保留已发出的命令及幂等键，重新取得详情前隐藏全部操作。
  return (
    <>
      {readError}
      <article className="card" hidden={!!query.error}>
        <PageHeader title={row.title} />
        <p>
          状态 · <strong>{states[row.state]}</strong>
        </p>
        {row.state === 'pending' && (
          <p>还差：{remaining(row).join('、') || '无'}</p>
        )}
        {row.canApplyIfReady && (
          <ApplyReadyButton
            key={`apply:${r.id}`}
            id={row.id}
            revisionId={r.id}
          />
        )}
        <p>申请人 · {row.applicant?.name}</p>
        <h2>第 {r.revisionNo} 次修订</h2>
        <dl>
          <dt>申请原因</dt>
          <dd>{r.reason}</dd>
          <dt>影响说明</dt>
          <dd>{r.impact}</dd>
          <dt>涉及对外承诺</dt>
          <dd>{row.status.external.required ? '是' : '否'}</dd>
        </dl>
        <h2>各目标改动对比</h2>
        {r.targets.map((t) => (
          <TargetDiff key={t.scope.id} target={t} />
        ))}
        {r.moves.length > 0 && (
          <section>
            <h3>工作项移动</h3>
            <ul>
              {r.moves.map((m) => (
                <li key={m.workItemId}>
                  {m.workItemId} →{' '}
                  {
                    r.targets.find((t) => t.scope.id === m.toScopeId)?.scope
                      .name
                  }{' '}
                  · {m.toParentId ?? '根级'}
                </li>
              ))}
            </ul>
          </section>
        )}
        <AffectedList rows={row.affected} />
        <h2>各方决定</h2>
        <ul>
          {[
            ...row.status.targets.map((s) => ({ ...s, target: true })),
            ...Array.from(downstreamIds, (scopeId) => ({
              scopeId,
              target: false,
            })),
          ].map(({ scopeId, target }) => {
            const key = `${r.id}:${scopeId}`;
            return (
              <Side
                key={key}
                scopeId={scopeId}
                target={target}
                row={row}
                draft={opinions[key] ?? { comment: '', marksExternal: false }}
                onDraft={(value) =>
                  setOpinions((old) => ({ ...old, [key]: value }))
                }
              />
            );
          })}
        </ul>
        <ExternalRecords
          key={`external:${r.id}`}
          row={row}
          draft={external[r.id] ?? emptyExternal}
          onDraft={(value) => setExternal((old) => ({ ...old, [r.id]: value }))}
        />
        <h2>修订列表</h2>
        <ul>
          {row.revisions.map((v) => (
            <li key={v.id}>
              第 {v.revisionNo} 次修订 ·{' '}
              {new Date(v.createdAt).toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
              })}
            </li>
          ))}
        </ul>
        {row.canManage && row.state === 'pending' && (
          <div className="actions">
            <a href={`#/change-requests/${id}/revise`}>修改申请</a>
            <button
              type="button"
              disabled={withdraw.isPending}
              onClick={() =>
                void withdraw.execute({ id, expectedVersion: row.version })
              }
            >
              撤回
            </button>
          </div>
        )}
        <CommandError command={withdraw} />
      </article>
    </>
  );
}
export function ScopeChanges({
  scopeId,
  finished,
}: {
  scopeId: string;
  finished: boolean;
}) {
  const trpc = useTRPC();
  const query = useInfiniteQuery(
    trpc.changeRequest.listForScope.infiniteQueryOptions(
      { scopeId },
      { getNextPageParam: (p) => p.nextCursor ?? undefined },
    ),
  );
  return (
    <section className="card" aria-label="变更申请">
      <h2>变更申请</h2>
      {!finished && (
        <a href={`#/scopes/${scopeId}/change-requests/new`}>发起变更申请</a>
      )}
      {query.error ? (
        <p role="alert">
          {commandMessage(query.error)}{' '}
          <button type="button" onClick={() => void query.refetch()}>
            重新读取申请列表
          </button>
        </p>
      ) : (
        <ul>
          {query.data?.pages
            .flatMap((p) => p.items)
            .map((r) => (
              <li key={r.id}>
                <a href={`#/change-requests/${r.id}`}>{r.title}</a> ·{' '}
                {states[r.state]}
              </li>
            ))}
        </ul>
      )}
      {query.hasNextPage && (
        <button type="button" onClick={() => void query.fetchNextPage()}>
          更多申请
        </button>
      )}
    </section>
  );
}
