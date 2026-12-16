import { useQuery } from '@tanstack/react-query';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import { useEffect, useRef, useState } from 'react';
import type { riskCandidateAdjustedSchema } from '../../../../api/src/modules/riskAssist/candidates.js';
import type { RiskCandidateContent } from '../../../../api/src/modules/riskAssist/scan.js';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { RiskLinkPicker, riskKinds, riskLevels } from '../risks/RiskDialog.js';
import { itemStatuses, UserSelect } from '../scopes/shared.js';

type Suggestion = inferRouterOutputs<AppRouter>['suggestion']['get'];
type View = NonNullable<Suggestion['riskCandidate']>;
type Target = View['targets'][number];
type Adjusted = ReturnType<typeof riskCandidateAdjustedSchema.parse>;
type Decision = inferRouterInputs<AppRouter>['suggestion']['decide'];
type ReviewAction = 'register' | 'reject' | 'defer';

const statuses = {
  pending: '待处理',
  accepted: '已采纳',
  accepted_adjusted: '调整后采纳',
  rejected: '已驳回',
  deferred: '暂缓',
  stale: '已失效',
};
const actionNames = { register: '登记为事项', reject: '驳回', defer: '暂缓' };

function useRiskCandidateDecision(s: Suggestion, onClose: () => void) {
  const trpc = useTRPC();
  // 打开表单时保留版本，期间的后台刷新不会替换这次审核的乐观锁。
  const [expectedVersion] = useState(s.version);
  const refreshCandidates = () =>
    Promise.all([
      queryClient.invalidateQueries(trpc.suggestion.pathFilter()),
      queryClient.invalidateQueries(
        trpc.riskAssist.candidateCount.queryFilter(),
      ),
    ]);
  const command = useCommand(
    trpc.suggestion.decide.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          refreshCandidates(),
          queryClient.invalidateQueries(trpc.risk.list.queryFilter()),
        ]);
        onClose();
      },
      onError: async (error) => {
        const code = error.data?.appCode;
        if (
          code === 'INACCESSIBLE' ||
          (code === 'INVALID_STATE' &&
            error.message === '建议已经处理或失效，请刷新')
        ) {
          await refreshCandidates();
        }
      },
    }),
  );
  return { command, base: { id: s.id, expectedVersion } };
}

function targetKey(target: Target) {
  return `${target.type}:${target.id}`;
}

function AdjustedLinkName({ link }: { link: Adjusted['links'][number] }) {
  const trpc = useTRPC();
  const isScope = 'scopeId' in link;
  const scope = useQuery(
    trpc.scope.get.queryOptions(
      { id: isScope ? link.scopeId : '' },
      { enabled: isScope },
    ),
  );
  const item = useQuery(
    trpc.workItem.get.queryOptions(
      { id: isScope ? '' : link.workItemId },
      { enabled: !isScope },
    ),
  );
  const query = isScope ? scope : item;
  if (query.error) return commandMessage(query.error);
  return (isScope ? scope.data?.name : item.data?.title) ?? '正在读取关联对象';
}

function AdjustedContent({
  adjusted,
  targets,
}: {
  adjusted: Adjusted;
  targets: Target[];
}) {
  const trpc = useTRPC();
  const handler = useQuery(
    trpc.org.listUsers.queryOptions({ id: adjusted.handlerId, limit: 1 }),
  );
  return (
    <section aria-label="调整后内容">
      <h3>调整后内容</h3>
      <dl className="feedback-text">
        <dt>类型</dt>
        <dd>{riskKinds[adjusted.kind]}</dd>
        <dt>标题</dt>
        <dd>{adjusted.title}</dd>
        <dt>影响描述</dt>
        <dd>{adjusted.impact || '未填写'}</dd>
        <dt>等级</dt>
        <dd>{adjusted.level}</dd>
        <dt>处理人</dt>
        <dd>
          {handler.error
            ? commandMessage(handler.error)
            : (handler.data?.items[0]?.displayName ?? adjusted.handlerId)}
        </dd>
        <dt>应对措施</dt>
        <dd>{adjusted.response || '未填写'}</dd>
        <dt>关联对象</dt>
        <dd>
          <ul>
            {adjusted.links.map((link) => {
              const key =
                'scopeId' in link
                  ? `scope:${link.scopeId}`
                  : `work_item:${link.workItemId}`;
              const target = targets.find((entry) => targetKey(entry) === key);
              return (
                <li key={key}>
                  {target?.title ?? <AdjustedLinkName link={link} />}
                </li>
              );
            })}
          </ul>
        </dd>
      </dl>
    </section>
  );
}

function RegisterCandidate({
  suggestion,
  content,
  targets,
  viewerId,
  onClose,
}: {
  suggestion: Suggestion;
  content: RiskCandidateContent;
  targets: Target[];
  viewerId: string;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const dialog = useRef<HTMLDialogElement>(null);
  const [initial] = useState(() => ({
    kind: content.kind,
    title: content.title,
    impact: content.impact,
    level: content.suggestedLevel,
    handlerId: viewerId,
    response: content.suggestedResponse,
    targets,
  }));
  const [draft, setDraft] = useState(initial);
  const { command, base } = useRiskCandidateDecision(suggestion, onClose);
  const handler = useQuery(
    trpc.org.listUsers.queryOptions(
      { id: draft.handlerId, status: 'active', limit: 1 },
      { enabled: Boolean(draft.handlerId) },
    ),
  );
  const changed =
    draft.kind !== initial.kind ||
    draft.title !== initial.title ||
    draft.impact !== initial.impact ||
    draft.level !== initial.level ||
    draft.handlerId !== initial.handlerId ||
    draft.response !== initial.response ||
    draft.targets.length !== initial.targets.length ||
    draft.targets.some(
      (target) =>
        !initial.targets.some(
          (original) => targetKey(target) === targetKey(original),
        ),
    );
  const { targets: draftTargets, ...fields } = draft;
  const input: Decision = {
    ...base,
    reason: '',
    ...(changed
      ? {
          action: 'accept_adjusted',
          adjusted: {
            ...fields,
            links: draftTargets.map((target) =>
              target.type === 'scope'
                ? { scopeId: target.id }
                : { workItemId: target.id },
            ),
          },
        }
      : { action: 'accept' }),
  };
  const canSubmit =
    Boolean(draft.title.trim() && draft.handlerId) &&
    draftTargets.length > 0 &&
    draftTargets.length <= 100;

  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-label="登记为事项"
      onCancel={(event) => {
        event.preventDefault();
        if (!command.isPending) onClose();
      }}
    >
      <h2>登记为事项</h2>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (canSubmit) void command.execute(input);
        }}
      >
        <fieldset disabled={command.isPending}>
          <legend>事项内容</legend>
          <label>
            类型
            <select
              value={draft.kind}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  kind: event.target.value as typeof draft.kind,
                })
              }
            >
              {Object.entries(riskKinds).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <Field
            label="标题"
            required
            maxLength={200}
            value={draft.title}
            onChange={(event) =>
              setDraft({ ...draft, title: event.target.value })
            }
          />
          <label>
            影响描述
            <textarea
              maxLength={20000}
              value={draft.impact}
              onChange={(event) =>
                setDraft({ ...draft, impact: event.target.value })
              }
            />
          </label>
          <label>
            等级
            <select
              value={draft.level}
              onChange={(event) =>
                setDraft({
                  ...draft,
                  level: event.target.value as typeof draft.level,
                })
              }
            >
              {Object.entries(riskLevels).map(([value, label]) => (
                <option key={value} value={value}>
                  {value} · {label}
                </option>
              ))}
            </select>
          </label>
          <UserSelect
            label="处理人"
            value={draft.handlerId}
            selected={handler.data?.items[0]}
            onChange={(handlerId) => setDraft({ ...draft, handlerId })}
          />
          <label>
            应对措施
            <textarea
              maxLength={20000}
              value={draft.response}
              onChange={(event) =>
                setDraft({ ...draft, response: event.target.value })
              }
            />
          </label>
          <RiskLinkPicker
            disabled={draftTargets.length >= 100}
            onAdd={(link) => {
              const target: Target = link.workItemId
                ? { type: 'work_item', id: link.workItemId, title: link.label }
                : { type: 'scope', id: link.scopeId, title: link.label };
              setDraft((current) =>
                current.targets.some(
                  (original) => targetKey(target) === targetKey(original),
                )
                  ? current
                  : { ...current, targets: [...current.targets, target] },
              );
            }}
          />
          <ul aria-label="已选关联对象">
            {draftTargets.map((target) => (
              <li key={targetKey(target)}>
                {target.title}{' '}
                <button
                  type="button"
                  onClick={() =>
                    setDraft((current) => ({
                      ...current,
                      targets: current.targets.filter(
                        (original) => original !== target,
                      ),
                    }))
                  }
                >
                  移除待登记关联
                </button>
              </li>
            ))}
          </ul>
          {!draftTargets.length && <p>请至少添加一个关联对象</p>}
          <div className="actions">
            <button type="submit" disabled={!canSubmit}>
              登记
            </button>
            <button type="button" onClick={onClose}>
              取消
            </button>
          </div>
        </fieldset>
        <CommandError
          command={{
            ...command,
            canRetry: command.canRetry && command.isAttemptFor(input),
          }}
        />
      </form>
    </dialog>
  );
}

function ReviewCandidate({
  suggestion,
  action,
  onClose,
}: {
  suggestion: Suggestion;
  action: 'reject' | 'defer';
  onClose: () => void;
}) {
  const [reason, setReason] = useState('');
  const [deferUntil, setDeferUntil] = useState('');
  const { command, base } = useRiskCandidateDecision(suggestion, onClose);
  const rejecting = action === 'reject';
  const tomorrow = new Date(Date.now() + 24 * 60 * 60_000).toLocaleDateString(
    'en-CA',
    {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    },
  );
  const input: Decision = rejecting
    ? { ...base, action, reason }
    : { ...base, action, reason: '', deferUntil };
  return (
    <form
      aria-label={`${actionNames[action]}风险候选`}
      onSubmit={(event) => {
        event.preventDefault();
        if (rejecting ? reason.trim() : deferUntil >= tomorrow) {
          void command.execute(input);
        }
      }}
    >
      <fieldset disabled={command.isPending}>
        <legend>{actionNames[action]}风险候选</legend>
        {rejecting ? (
          <label>
            决定原因
            <textarea
              required
              maxLength={20000}
              value={reason}
              onChange={(event) => {
                setReason(event.target.value);
                event.target.setCustomValidity(
                  event.target.value && !event.target.value.trim()
                    ? '请填写驳回原因'
                    : '',
                );
              }}
            />
          </label>
        ) : (
          <Field
            label="复查日期"
            type="date"
            value={deferUntil}
            min={tomorrow}
            required
            onChange={(event) => setDeferUntil(event.target.value)}
          />
        )}
        <div className="actions">
          <button type="submit">{actionNames[action]}</button>
          <button type="button" onClick={onClose}>
            取消
          </button>
        </div>
      </fieldset>
      <CommandError
        command={{
          ...command,
          canRetry: command.canRetry && command.isAttemptFor(input),
        }}
      />
    </form>
  );
}

export function RiskCandidateCard({
  suggestion: s,
  viewerId,
}: {
  suggestion: Suggestion;
  viewerId: string;
}) {
  const [action, setAction] = useState<ReviewAction>();
  const view = s.riskCandidate;
  if (!view) return null;
  const content = s.content as RiskCandidateContent;
  const evidence = new Map(
    s.evidence.map((source, index) => [
      source.id,
      {
        href: source.href,
        label: `依据 ${index + 1}`,
      },
    ]),
  );
  const close = () => setAction(undefined);
  return (
    <article className="card">
      <p>
        <a href={`#/ai/suggestions/${s.id}`}>风险候选</a>
        {' · '}
        <span className="ai-panel-state">AI 候选 · 未经确认</span>
        {' · '}
        {riskKinds[content.kind]}
        {' · '}
        <span>建议等级 {content.suggestedLevel}</span>
      </p>
      <h2 className="feedback-text">{content.title}</h2>
      <p>
        {statuses[s.status]}
        {s.deferUntil ? `，复查日期：${s.deferUntil}` : ''}
      </p>
      {s.aiPaused && (
        <p className="ai-panel-state" data-state="paused">
          AI 已暂停
        </p>
      )}
      <div className="risk-candidate-layout">
        <div>
          <section aria-label="相关事实">
            <h3>相关事实</h3>
            <ul>
              {content.facts.map((fact, index) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: 候选事实按原顺序展示，允许重复。
                <li key={`${index}:${fact.text}`}>
                  <span className="feedback-text">{fact.text}</span>
                  {[...new Set(fact.citations)].map((id) => {
                    const source = evidence.get(id);
                    return source?.href ? (
                      <span key={id}>
                        {' '}
                        <a href={source.href}>{source.label}</a>
                      </span>
                    ) : null;
                  })}
                </li>
              ))}
            </ul>
          </section>
          <dl>
            <dt>可能影响</dt>
            <dd className="feedback-text">{content.impact}</dd>
            <dt>建议等级理由</dt>
            <dd className="feedback-text">{content.levelReason}</dd>
            <dt>建议应对</dt>
            <dd className="feedback-text">{content.suggestedResponse}</dd>
            <dt>不确定</dt>
            <dd className="feedback-text">{content.unknowns}</dd>
          </dl>
        </div>
        <section aria-label="受影响对象（系统查得）">
          <h3>受影响对象（系统查得）</h3>
          {view.affected.length ? (
            <ul>
              {view.affected.map((item) => (
                <li key={item.id} className="feedback-text">
                  {item.canOpen && item.scopeName !== null ? (
                    <a href={`#/workitems/${item.id}`}>{item.title}</a>
                  ) : (
                    item.title
                  )}
                  {item.ownerName && ` · 负责人 ${item.ownerName}`}
                  {item.canOpen &&
                    item.plannedDue &&
                    ` · 计划 ${item.plannedDue}`}
                  {item.status &&
                    ` · ${itemStatuses[item.status as keyof typeof itemStatuses] ?? item.status}`}
                  {!item.canOpen && item.crossProject && item.status
                    ? '（其他项目，依赖）'
                    : null}
                  {item.canOpen && item.scopeName && ` · ${item.scopeName}`}
                </li>
              ))}
            </ul>
          ) : (
            <p>暂无受影响对象</p>
          )}
        </section>
      </div>
      {s.status === 'accepted_adjusted' && s.adjustedContent != null && (
        <AdjustedContent
          adjusted={s.adjustedContent as Adjusted}
          targets={view.targets}
        />
      )}
      {s.reason && <p className="feedback-text">决定原因：{s.reason}</p>}
      {s.canDecide &&
        (s.status === 'pending' || s.status === 'deferred') &&
        (action === 'register' ? (
          <RegisterCandidate
            suggestion={s}
            content={content}
            targets={view.targets}
            viewerId={viewerId}
            onClose={close}
          />
        ) : action ? (
          <ReviewCandidate
            key={action}
            suggestion={s}
            action={action}
            onClose={close}
          />
        ) : (
          <div className="actions">
            {(['register', 'reject', 'defer'] as const).map((choice) => (
              <button
                key={choice}
                type="button"
                onClick={() => setAction(choice)}
              >
                {actionNames[choice]}
              </button>
            ))}
          </div>
        ))}
    </article>
  );
}
