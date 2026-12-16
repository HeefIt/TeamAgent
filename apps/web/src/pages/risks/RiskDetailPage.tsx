import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { alertMonthDay } from '../alerts/AlertCard.js';
import { UserSelect, useUserNames } from '../scopes/shared.js';
import { RiskAnalysisPanel } from './RiskAnalysisPanel.js';
import {
  RiskLinkPicker,
  riskKinds,
  riskLevels,
  riskStatuses,
} from './RiskDialog.js';

type Risk = inferRouterOutputs<AppRouter>['risk']['get'];

function refreshRisk(trpc: ReturnType<typeof useTRPC>, id: string) {
  return Promise.all([
    queryClient.invalidateQueries(trpc.risk.pathFilter()),
    queryClient.invalidateQueries(
      trpc.riskAssist.analysis.queryFilter({ riskItemId: id }),
    ),
    queryClient.invalidateQueries(
      trpc.riskAssist.analysisAvailability.queryFilter({ riskItemId: id }),
    ),
  ]);
}

const actions: Record<string, string> = {
  'risk.create': '登记事项',
  'risk.update': '修改事项',
  'risk.assign': '改派负责人',
  'risk.setLevel': '调整等级',
  'risk.close': '关闭事项',
  'risk.reopen': '重新打开',
  'risk.defer': '暂缓事项',
  'risk.undefer': '取消暂缓',
  'risk.judgeBlocking': '判定阻断关闭',
  'risk.addComment': '添加留言',
  'risk.resumeDueDeferral': '到期恢复',
};
const historyFields: Record<string, string> = {
  title: '标题',
  impact: '影响',
  response: '应对措施',
  closeResult: '关闭结果',
  status: '状态',
  level: '等级',
  handlerId: '处理负责人',
  deferredUntil: '复查日期',
  occurred: '已实际发生',
  blocksClosure: '阻断关闭',
  judgedBy: '判定人',
  dueDate: '期望处理日期',
  dueReason: '日期依据',
  links: '关联对象',
  comments: '事项留言',
};
function History({ id }: { id: string }) {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<string>();
  const history = useQuery(
    trpc.risk.history.queryOptions({ id, cursor, limit: 20 }),
  );
  const names = useUserNames(
    history.data?.items.flatMap((e) => [
      e.actorId,
      ...[e.before, e.after].flatMap((s) =>
        [s?.handlerId, s?.judgedBy].filter(
          (v): v is string => typeof v === 'string',
        ),
      ),
    ]) ?? [],
  );
  function format(key: string, value: unknown): string {
    if (value == null || value === '') return '无';
    if (key === 'handlerId' || key === 'judgedBy')
      return names.name(String(value));
    if (key === 'status')
      return riskStatuses[value as keyof typeof riskStatuses] ?? '未知状态';
    if (key === 'level')
      return riskLevels[value as keyof typeof riskLevels] ?? '未知等级';
    if (typeof value === 'boolean') return value ? '是' : '否';
    if (key === 'links' && Array.isArray(value))
      return `${value.length} 个关联`;
    if (key === 'comments' && Array.isArray(value))
      return (
        value
          .map((v) =>
            typeof v === 'object' && v && 'text' in v ? String(v.text) : '',
          )
          .join('；') || '无'
      );
    return typeof value === 'object' ? '资料不可用' : String(value);
  }
  return (
    <section className="card" aria-label="处理历史">
      <h2>处理历史</h2>
      {history.isPending && <p role="status">正在读取历史</p>}
      {history.error && <p role="alert">{commandMessage(history.error)}</p>}
      {names.error && <p role="alert">{commandMessage(names.error)}</p>}
      <ol>
        {history.data?.items.map((e) => (
          <li key={e.id}>
            <p>
              <span>{actions[e.action] ?? '调整事项'}</span> ·{' '}
              {names.name(e.actorId)} ·{' '}
              {new Date(e.createdAt).toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
                hour12: false,
              })}
            </p>
            {e.reason && <p>接受依据：{e.reason}</p>}
            <ul>
              {Object.entries(historyFields)
                .filter(
                  ([k]) =>
                    JSON.stringify(e.before?.[k]) !==
                    JSON.stringify(e.after?.[k]),
                )
                .map(([k, label]) => (
                  <li key={k}>
                    {label}：{format(k, e.before?.[k])} →{' '}
                    {format(k, e.after?.[k])}
                  </li>
                ))}
            </ul>
          </li>
        ))}
      </ol>
      {cursor && (
        <button
          aria-label="处理历史：回到第一页"
          type="button"
          onClick={() => setCursor(undefined)}
        >
          回到第一页
        </button>
      )}
      {history.data?.nextCursor && (
        <button
          aria-label="处理历史：下一页"
          type="button"
          onClick={() => setCursor(history.data?.nextCursor ?? undefined)}
        >
          下一页
        </button>
      )}
    </section>
  );
}

// 各表单首次输入时冻结自己的值和版本；未编辑的表单继续显示服务端新值。
// 刷新/其他表单提交不重定基准，只在该表单成功或用户明确重载时重置。
function useRiskDraft<T extends object>(risk: Risk, fields: (risk: Risk) => T) {
  const [draft, setDraft] = useState<{ value: T; version: number } | null>(
    null,
  );
  return {
    value: draft?.value ?? fields(risk),
    versioned: { id: risk.id, expectedVersion: draft?.version ?? risk.version },
    change: (patch: Partial<T>) =>
      setDraft((current) => ({
        value: { ...(current?.value ?? fields(risk)), ...patch },
        version: current?.version ?? risk.version,
      })),
    reset: () => setDraft(null),
  };
}

function Editor({ risk }: { risk: Risk }) {
  const trpc = useTRPC();
  const v = { id: risk.id, expectedVersion: risk.version };
  const progressDraft = useRiskDraft(risk, (r) => ({
    title: r.title,
    impact: r.impact,
    response: r.response,
    occurred: r.occurred,
    status:
      r.status === 'in_progress' ? ('in_progress' as const) : ('open' as const),
    dueDate: r.dueDate ?? '',
    dueReason: r.dueReason ?? '',
  }));
  const levelDraft = useRiskDraft(risk, (r) => ({ level: r.level }));
  const handlerDraft = useRiskDraft(risk, (r) => ({ handlerId: r.handlerId }));
  const reviewDraft = useRiskDraft(risk, () => ({ review: '' }));
  const resultDraft = useRiskDraft(risk, () => ({ result: '' }));
  const commentDraft = useRiskDraft(risk, () => ({ text: '' }));
  const linksDraft = useRiskDraft(risk, () => ({}));
  const [linkRevision, setLinkRevision] = useState(0);
  const resetLinks = () => {
    linksDraft.reset();
    setLinkRevision((n) => n + 1);
  };
  const { title, impact, response, occurred, status, dueDate, dueReason } =
    progressDraft.value;
  const { level } = levelDraft.value;
  const { handlerId } = handlerDraft.value;
  const { review } = reviewDraft.value;
  const { result } = resultDraft.value;
  const { text } = commentDraft.value;
  const names = useUserNames([
    risk.handlerId,
    handlerId,
    risk.judgedBy,
    ...risk.comments.map((c) => c.authorId),
  ]);
  const onSuccess = async (
    updated: inferRouterOutputs<AppRouter>['risk']['update'],
  ) => {
    queryClient.setQueryData(trpc.risk.get.queryKey({ id: risk.id }), {
      ...updated,
      fromSuggestion: risk.fromSuggestion,
      fromAlert: risk.fromAlert,
      escalations: risk.escalations,
    });
    await refreshRisk(trpc, risk.id);
  };
  const update = useCommand(
    trpc.risk.update.mutationOptions({
      onSuccess: (updated) => {
        progressDraft.reset();
        return onSuccess(updated);
      },
    }),
  );
  const addLink = useCommand(
    trpc.risk.update.mutationOptions({
      onSuccess: (updated) => {
        resetLinks();
        return onSuccess(updated);
      },
    }),
  );
  const removeLink = useCommand(
    trpc.risk.update.mutationOptions({ onSuccess }),
  );
  const assign = useCommand(
    trpc.risk.assign.mutationOptions({
      onSuccess: (updated) => {
        handlerDraft.reset();
        return onSuccess(updated);
      },
    }),
  );
  const setRiskLevel = useCommand(
    trpc.risk.setLevel.mutationOptions({
      onSuccess: (updated) => {
        levelDraft.reset();
        return onSuccess(updated);
      },
    }),
  );
  const close = useCommand(
    trpc.risk.close.mutationOptions({
      onSuccess: (updated) => {
        resultDraft.reset();
        if ('comments' in updated) return onSuccess(updated);
        return queryClient.resetQueries({ queryKey: trpc.risk.pathKey() });
      },
    }),
  );
  const reopen = useCommand(trpc.risk.reopen.mutationOptions({ onSuccess }));
  const defer = useCommand(
    trpc.risk.defer.mutationOptions({
      onSuccess: (updated) => {
        reviewDraft.reset();
        return onSuccess(updated);
      },
    }),
  );
  const undefer = useCommand(trpc.risk.undefer.mutationOptions({ onSuccess }));
  const judge = useCommand(
    trpc.risk.judgeBlocking.mutationOptions({ onSuccess }),
  );
  const basisDraft = useRiskDraft(risk, () => ({ basis: '' }));
  const { basis } = basisDraft.value;
  const acceptLeftover = useCommand(
    trpc.risk.judgeBlocking.mutationOptions({
      onSuccess: async (updated) => {
        basisDraft.reset();
        await onSuccess(updated);
      },
    }),
  );
  const comment = useCommand(
    trpc.risk.addComment.mutationOptions({
      onSuccess: (updated) => {
        commentDraft.reset();
        return onSuccess(updated);
      },
    }),
  );
  const pending = [
    update,
    addLink,
    removeLink,
    assign,
    setRiskLevel,
    close,
    reopen,
    defer,
    undefer,
    judge,
    acceptLeftover,
    comment,
  ].some((c) => c.isPending);
  return (
    <>
      <p>类型：{riskKinds[risk.kind]}</p>
      <p>当前状态：{riskStatuses[risk.status]}</p>
      <p>当前等级：{riskLevels[risk.level]}</p>
      <p>处理负责人：{names.name(risk.handlerId)}</p>
      {risk.deferredUntil && <p>复查日期：{risk.deferredUntil}</p>}
      {risk.closeResult && <p>关闭结果：{risk.closeResult}</p>}
      {names.error && <p role="alert">{commandMessage(names.error)}</p>}
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          void update.execute({
            ...progressDraft.versioned,
            title,
            impact,
            response,
            occurred,
            dueDate: dueDate || null,
            dueReason: dueReason || null,
            ...(risk.status === 'open' || risk.status === 'in_progress'
              ? { status }
              : {}),
          });
        }}
      >
        <fieldset disabled={pending}>
          <legend>处理进展</legend>
          <Field
            label="标题"
            required
            maxLength={200}
            value={title}
            onChange={(e) => progressDraft.change({ title: e.target.value })}
          />
          <Field
            label="影响"
            maxLength={20000}
            value={impact}
            onChange={(e) => progressDraft.change({ impact: e.target.value })}
          />
          <Field
            label="应对措施"
            maxLength={20000}
            value={response}
            onChange={(e) => progressDraft.change({ response: e.target.value })}
          />
          <Field
            label="已实际发生"
            type="checkbox"
            checked={occurred}
            onChange={(e) =>
              progressDraft.change({ occurred: e.target.checked })
            }
          />
          <Field
            label="期望处理日期"
            type="date"
            value={dueDate}
            onChange={(e) => progressDraft.change({ dueDate: e.target.value })}
          />
          <Field
            label="日期依据"
            maxLength={20000}
            value={dueReason}
            onChange={(e) =>
              progressDraft.change({ dueReason: e.target.value })
            }
          />
          {(risk.status === 'open' || risk.status === 'in_progress') && (
            <label>
              处理状态
              <select
                aria-label="处理状态"
                value={status}
                onChange={(e) =>
                  progressDraft.change({
                    status: e.target.value as typeof status,
                  })
                }
              >
                <option value="open">待处理</option>
                <option value="in_progress">处理中</option>
              </select>
            </label>
          )}
          <button type="submit">保存进展</button>
          <button type="button" onClick={progressDraft.reset}>
            重载处理进展
          </button>
        </fieldset>
        <CommandError command={update} />
      </form>
      <section className="card">
        <h2>关联对象</h2>
        <ul>
          {risk.links.map((link, i) => (
            <li key={link.id}>
              {link.origin &&
                (link.canOpenOrigin ? (
                  <a
                    href={`#/${link.workItemId ? `workitems/${link.workItemId}` : `scopes/${link.scopeId}`}?record=${link.origin.id}`}
                  >
                    {link.origin.label}
                  </a>
                ) : (
                  <span>{link.origin.label}</span>
                ))}{' '}
              <a href={`#/scopes/${link.scopeId}`}>
                {link.workItemId
                  ? '所属项目或版本（关联工作项）'
                  : '关联项目或版本'}{' '}
                {i + 1}
              </a>
              <button
                type="button"
                disabled={pending}
                onClick={() =>
                  void removeLink.execute({
                    ...v,
                    removeLinks: [
                      { id: link.id, expectedVersion: link.version },
                    ],
                  })
                }
              >
                移除此关联
              </button>
            </li>
          ))}
        </ul>
        <RiskLinkPicker
          key={linkRevision}
          disabled={pending}
          onEdit={() => linksDraft.change({})}
          onAdd={({ scopeId, workItemId }) =>
            void addLink.execute({
              ...linksDraft.versioned,
              addLinks: [{ scopeId, workItemId }],
            })
          }
        />
        <button type="button" disabled={pending} onClick={resetLinks}>
          重载关联选择
        </button>
        <CommandError command={addLink} />
        <CommandError command={removeLink} />
      </section>
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          void assign.execute({ ...handlerDraft.versioned, handlerId });
        }}
      >
        <fieldset disabled={pending}>
          <legend>责任分派</legend>
          <UserSelect
            label="新处理负责人"
            value={handlerId}
            onChange={(handlerId) => handlerDraft.change({ handlerId })}
            selected={names.byId.get(handlerId)}
          />
          <button type="submit">改派</button>
          <button type="button" onClick={handlerDraft.reset}>
            重载责任分派
          </button>
        </fieldset>
        <CommandError command={assign} />
      </form>
      <form
        className="card"
        onSubmit={(e) => {
          e.preventDefault();
          void setRiskLevel.execute({ ...levelDraft.versioned, level });
        }}
      >
        <fieldset disabled={pending}>
          <legend>风险定级</legend>
          <label>
            风险等级
            <select
              aria-label="风险等级"
              value={level}
              onChange={(e) =>
                levelDraft.change({ level: e.target.value as typeof level })
              }
            >
              {Object.entries(riskLevels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <button type="submit">调整等级</button>
          <button type="button" onClick={levelDraft.reset}>
            重载风险定级
          </button>
        </fieldset>
        <CommandError command={setRiskLevel} />
      </form>
      {risk.status !== 'closed' && (
        <section className="card">
          <h2>暂缓与复查</h2>
          <p>仅处理负责人或管理员可暂缓；暂缓中的阻塞仍算未解决。</p>
          {risk.status === 'deferred' ? (
            <button
              type="button"
              disabled={pending}
              onClick={() => void undefer.execute(v)}
            >
              取消暂缓
            </button>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void defer.execute({
                  ...reviewDraft.versioned,
                  deferredUntil: review,
                });
              }}
            >
              <fieldset disabled={pending}>
                <legend>暂缓处理</legend>
                <Field
                  label="复查日期"
                  required
                  type="date"
                  value={review}
                  onChange={(e) =>
                    reviewDraft.change({ review: e.target.value })
                  }
                />
                <button type="submit">暂缓事项</button>
                <button type="button" onClick={reviewDraft.reset}>
                  重载暂缓处理
                </button>
              </fieldset>
            </form>
          )}
          <CommandError command={defer} />
          <CommandError command={undefer} />
        </section>
      )}
      {risk.links.some((l) => l.workItemId) && (
        <section className="card">
          <h2>里程碑关闭判定</h2>
          <p>只有关联里程碑的验收负责人或管理员可以判定。</p>
          <p>
            当前判定：
            {risk.blocksClosure === null
              ? '未判定'
              : risk.blocksClosure
                ? '阻断关闭'
                : '不阻断关闭'}
            {risk.judgedBy && `；判定人：${names.name(risk.judgedBy)}`}
          </p>
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              acceptLeftover.discardAttempt();
              void judge.execute({ ...v, blocksClosure: true });
            }}
          >
            判定阻断关闭
          </button>
          <Field
            label="接受遗留问题的依据"
            value={basis}
            disabled={pending}
            maxLength={20000}
            onChange={(e) => {
              judge.discardAttempt();
              acceptLeftover.discardAttempt();
              basisDraft.change({ basis: e.target.value });
            }}
          />
          <button
            type="button"
            disabled={pending || !basis.trim()}
            onClick={() => {
              judge.discardAttempt();
              void acceptLeftover.execute({
                ...basisDraft.versioned,
                blocksClosure: false,
                basis,
              });
            }}
          >
            判定不阻断关闭
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              acceptLeftover.discardAttempt();
              basisDraft.reset();
            }}
          >
            重载接受依据
          </button>
          <CommandError command={judge} />
          <CommandError command={acceptLeftover} />
        </section>
      )}
      <section className="card">
        <h2>关闭与重新打开</h2>
        {risk.status === 'closed' ? (
          <button
            type="button"
            disabled={pending}
            onClick={() => void reopen.execute(v)}
          >
            重新打开
          </button>
        ) : (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void close.execute({
                ...resultDraft.versioned,
                closeResult: result,
              });
            }}
          >
            <fieldset disabled={pending}>
              <legend>关闭事项</legend>
              <Field
                label="关闭结果"
                required
                maxLength={20000}
                value={result}
                onChange={(e) => resultDraft.change({ result: e.target.value })}
              />
              <button type="submit">关闭事项</button>
              <button type="button" onClick={resultDraft.reset}>
                重载关闭结果
              </button>
            </fieldset>
          </form>
        )}
        <CommandError command={close} />
        <CommandError command={reopen} />
      </section>
      <section className="card" aria-label="事项留言">
        <h2>事项留言</h2>
        <p>显示最近一百条留言，更早留言可在处理历史中查询。</p>
        <ul>
          {risk.comments.map((c) => (
            <li key={c.id}>
              <p>{names.name(c.authorId)}</p>
              <p>{c.text}</p>
            </li>
          ))}
        </ul>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void comment.execute({ ...commentDraft.versioned, text });
          }}
        >
          <fieldset disabled={pending}>
            <legend>添加留言</legend>
            <Field
              label="留言内容"
              required
              maxLength={20000}
              value={text}
              onChange={(e) => commentDraft.change({ text: e.target.value })}
            />
            <button type="submit">发送留言</button>
            <button type="button" onClick={commentDraft.reset}>
              重载留言
            </button>
          </fieldset>
          <CommandError command={comment} />
        </form>
      </section>
    </>
  );
}
export function RiskDetailPage({ id: routeId }: { id: string }) {
  const id = routeId.toLowerCase();
  const trpc = useTRPC();
  const risk = useQuery(trpc.risk.get.queryOptions({ id }));
  if (risk.isPending) return <p role="status">正在读取事项</p>;
  if (risk.error) return <p role="alert">{commandMessage(risk.error)}</p>;
  const { fromAlert } = risk.data;
  const alertSource =
    fromAlert && `由 AI 告警登记，经 ${fromAlert.registeredByName} 确认`;
  return (
    <>
      <a href="#/risks">返回风险与问题</a>
      <PageHeader title={risk.data.title} />
      {risk.data.fromSuggestion && (
        <p>
          <a href={`#/ai/suggestions/${risk.data.fromSuggestion.id}`}>
            由 AI 候选登记，经{' '}
            {risk.data.fromSuggestion.decidedByName ?? '未知成员'} 确认
          </a>
        </p>
      )}
      {fromAlert && (
        <p>
          {fromAlert.canOpen ? (
            <a href={`#/alerts/${fromAlert.id}`}>{alertSource}</a>
          ) : (
            alertSource
          )}
        </p>
      )}
      {risk.data.escalations.length > 0 && (
        <ul aria-label="升级历史">
          {risk.data.escalations.map(({ level, reason, createdAt }) => (
            <li key={level}>
              {reason === 'impact'
                ? `已升级：影响扩大（${alertMonthDay(createdAt)}）`
                : `已升级：${level} 事项未处理超过等待时间（${alertMonthDay(createdAt)}）`}
            </li>
          ))}
        </ul>
      )}
      <button type="button" onClick={() => void refreshRisk(trpc, id)}>
        刷新事项
      </button>
      <p>
        刷新不会丢弃未保存输入；各表单的“重载”会放弃该表单草稿并使用最新版本。
      </p>
      <RiskAnalysisPanel key={`analysis:${id}`} riskItemId={id} />
      <Editor key={risk.data.id} risk={risk.data} />
      <History id={id} />
    </>
  );
}
