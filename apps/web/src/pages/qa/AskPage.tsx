import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import type { inferRouterOutputs } from '@trpc/server';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError } from '../../components/ui/Form.js';
import {
  canRetryCommandError,
  commandMessage,
  useCommand,
} from '../../lib/useCommand.js';
import { useTRPC, useTRPCClient } from '../../trpc.js';
import {
  Drawer,
  QuestionInput,
  type Skill,
  SkillPicker,
} from './SkillPicker.js';
import { SourceContent } from './SourceContent.js';

type Qa = inferRouterOutputs<AppRouter>['qa'];
type Question = Qa['conversation']['questions'][number];
type Draft = { text: string; skillId?: string };
type SubmittedQuestion = {
  conversationId: string;
  hintScopeId?: string;
  awaitingAnswer: boolean;
};
type Answer = NonNullable<Question['answer']>;
type Citation = Extract<
  Answer['segments'][number],
  { text: string }
>['citations'][number];

const toolNames: Readonly<Record<string, string>> = {
  search: '查找',
  people: '人和小组',
  scope: '项目和版本',
  work_item: '工作项',
  records: '日报和周计划',
  risks: '问题和风险',
  delivery: '交付和验收',
  baseline: '基线和变更',
  todos: '待办',
  calendar: '日程和备忘',
  summary: '汇总',
  knowledge: '能力和资产',
};

const sourcePages: Readonly<
  Record<string, { label: string; path?: (id: string) => string }>
> = {
  work_item: { label: '工作项', path: (id) => `#/workitems/${id}` },
  deliverable: { label: '交付物', path: (id) => `#/workitems/${id}` },
  milestone: { label: '里程碑', path: (id) => `#/workitems/${id}` },
  project: { label: '项目', path: (id) => `#/scopes/${id}` },
  release: { label: '版本', path: (id) => `#/scopes/${id}` },
  risk: { label: '问题和风险', path: (id) => `#/risks/${id}` },
  change_request: {
    label: '变更申请',
    path: (id) => `#/change-requests/${id}`,
  },
  asset: { label: '资产', path: (id) => `#/assets/${id}` },
  member_profile: { label: '成员', path: (id) => `#/members/${id}` },
  record: { label: '日报' },
  weekly_plan: { label: '周计划' },
  baseline_version: { label: '基线' },
  calendar_event: { label: '日程' },
  memo: { label: '备忘' },
  capability: { label: '能力' },
};
const answerStates: Readonly<Record<string, string>> = {
  context_limit: '这个问题涉及的资料太多，请缩小到某个项目或时间段',
  quota_exhausted: '今天的问答额度已用完，明天恢复',
  failed: '这次没有答出来，可以重试',
};
const pausedMessage = '问答已暂停';
const disclaimer = 'AI 回答仅供参考，以原始记录为准';

function isUnfinished(question: Question) {
  return question.status === 'queued' || question.status === 'running';
}

export function QaAnswer({
  answer,
  onRetry,
  retryDisabled,
}: {
  answer: Answer | null;
  onRetry?: () => void;
  retryDisabled?: boolean;
}) {
  const [sourceId, setSourceId] = useState<string>();
  const kind = answer?.kind ?? 'failed';
  const state = answerStates[kind];
  const notices = answer?.notices;
  const sources = new Map<string, { number: number; citation: Citation }>();
  for (const segment of answer?.segments ?? []) {
    if ('hidden' in segment) continue;
    for (const citation of segment.citations) {
      if (!sources.has(citation.id))
        sources.set(citation.id, { number: sources.size + 1, citation });
    }
  }

  const activeSource =
    sourceId && !state ? sources.get(sourceId)?.citation : undefined;
  const original = activeSource ? sourcePages[activeSource.type] : undefined;
  return (
    <>
      {activeSource && (
        <Drawer title="原始依据" onClose={() => setSourceId(undefined)}>
          <p className="muted">{original?.label ?? '资料'}</p>
          <h3>{activeSource.title}</h3>
          {original?.path ? (
            <a className="primary-link" href={original.path(activeSource.id)}>
              查看原始资料
            </a>
          ) : (
            <SourceContent key={activeSource.id} source={activeSource} />
          )}
        </Drawer>
      )}
      {kind === 'cannot_determine' && (
        <p className="muted">现有资料不足，无法判断</p>
      )}
      {!state && (
        <>
          {answer?.segments.map((segment, index) => (
            // 回答段落没有 ID，服务端会在同一个位置用隐去标记替换正文。
            // biome-ignore lint/suspicious/noArrayIndexKey: 段落在原回答中的位置固定。
            <p key={index}>
              {'hidden' in segment ? (
                <span className="muted">
                  这段引用的资料你现在无权查看，已隐去
                </span>
              ) : (
                <>
                  <span className="qa-text">{segment.text}</span>
                  {[...new Set(segment.citations.map(({ id }) => id))].map(
                    (id) => {
                      const source = sources.get(id);
                      if (!source) return null;
                      const { number, citation } = source;
                      const marker = `[${number}]`;
                      const href = sourcePages[citation.type]?.path?.(id);
                      return (
                        <sup key={id}>
                          {href ? (
                            <a href={href} title={citation.title}>
                              {marker}
                            </a>
                          ) : (
                            <button
                              type="button"
                              className="cite-button"
                              onClick={() => setSourceId(id)}
                            >
                              {marker}
                            </button>
                          )}
                        </sup>
                      );
                    },
                  )}
                </>
              )}
            </p>
          ))}
          {Boolean(answer?.unknowns.length) && (
            <div>
              <strong>不确定</strong>
              <ul>
                {answer?.unknowns.map((text, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 模型返回固定顺序且可能重复。
                  <li className="qa-text" key={index}>
                    {text}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {(state ||
        notices?.roundLimit ||
        Boolean(notices?.excludedScopeCount)) && (
        <aside role="note" className="qa-notice">
          {state && <p>{state}</p>}
          {kind === 'failed' && onRetry && (
            <button type="button" onClick={onRetry} disabled={retryDisabled}>
              重试
            </button>
          )}
          {notices?.roundLimit && <p>查询次数到上限，回答可能不全</p>}
          {Boolean(notices?.excludedScopeCount) && notices && (
            <>
              <p>
                有 {notices.excludedScopeCount} 个项目关闭了 AI 外发，没有交给
                AI
              </p>
              {notices.excludedScopes.length > 0 && (
                <ul>
                  {notices.excludedScopes.map(({ id, name }) => (
                    <li key={id}>{name}</li>
                  ))}
                </ul>
              )}
            </>
          )}
        </aside>
      )}
      {!state && sources.size > 0 && (
        <section className="qa-sources" aria-label="引用">
          <strong>引用</strong>
          <ul>
            {[...sources.values()].map(({ number, citation }) => {
              const source = sourcePages[citation.type];
              const href = source?.path?.(citation.id);
              const label = `[${number}] ${source?.label ?? '资料'} · ${citation.title}`;
              return (
                <li key={citation.id}>
                  {href ? <a href={href}>{label}</a> : label}{' '}
                  <button
                    type="button"
                    className="quiet"
                    onClick={() => setSourceId(citation.id)}
                  >
                    查看依据
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
    </>
  );
}

function ShareDialog({
  questionId,
  refresh,
  onClose,
}: {
  questionId: string;
  refresh: () => Promise<void>;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const [note, setNote] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const share = useCommand(
    trpc.qa.share.mutationOptions({
      onSuccess: async () => {
        await refresh();
        dialog.current?.close();
      },
    }),
  );
  const tooLong = Array.from(note.trim()).length > 500;
  return (
    <dialog
      ref={dialog}
      aria-label="交给管理员看"
      className="qa-share"
      onClose={onClose}
      onCancel={(event) => {
        if (share.isPending) event.preventDefault();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!tooLong && !share.isPending)
            void share.execute({ questionId, note: note.trim() || undefined });
        }}
      >
        <label>
          说明（可选）
          <textarea
            rows={3}
            value={note}
            disabled={share.isPending}
            onChange={(event) => setNote(event.currentTarget.value)}
          />
        </label>
        {tooLong && <p role="alert">说明不能超过 500 字</p>}
        <CommandError command={share} />
        <div className="actions">
          <button type="submit" disabled={tooLong || share.isPending}>
            交给管理员看
          </button>
          <button
            type="button"
            disabled={share.isPending}
            onClick={() => dialog.current?.close()}
          >
            取消
          </button>
        </div>
      </form>
    </dialog>
  );
}

function QuestionFeedback({
  question,
  refresh,
}: {
  question: Question;
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const [open, setOpen] = useState(false);
  const unshare = useCommand(
    trpc.qa.unshare.mutationOptions({ onSuccess: refresh }),
  );
  if (
    !question.answer ||
    ['failed', 'quota_exhausted'].includes(question.answer.kind)
  )
    return null;

  return (
    <details className="qa-feedback">
      <summary>{question.shared ? '已反馈' : '反馈'}</summary>
      {question.shared ? (
        <button
          type="button"
          disabled={unshare.isPending}
          onClick={() => void unshare.execute({ questionId: question.id })}
        >
          撤回
        </button>
      ) : (
        <button type="button" onClick={() => setOpen(true)}>
          答得不对，交给管理员看
        </button>
      )}
      <CommandError command={unshare} />
      {open && (
        <ShareDialog
          questionId={question.id}
          refresh={refresh}
          onClose={() => setOpen(false)}
        />
      )}
    </details>
  );
}

function SkillStamp({
  skill,
  items,
}: {
  skill: NonNullable<Question['skill']>;
  items: Skill[];
}) {
  return (
    <details className="qa-stamp">
      <summary>
        {items.find((item) => item.id === skill.id)?.label ?? skill.id}
      </summary>
      <span>版本：{skill.version}</span>
    </details>
  );
}
function Progress({ question }: { question: Question }) {
  const steps = question.progress.map(
    ({ tool, resultCount }) =>
      `${toolNames[tool] ?? '资料'}（${resultCount} 条）`,
  );
  return (
    <>
      {isUnfinished(question) && (
        <p role="status">正在查：{steps.at(-1) ?? '…'}</p>
      )}
      {steps.length > 0 && (
        <details className="qa-steps">
          <summary>查询步骤</summary>
          {steps.join(' → ')}
        </details>
      )}
    </>
  );
}
function Conversation({
  initialDraft,
  items,
  id,
  hintScopeId,
  path,
  submissions,
  pausedBySettings,
  showPaused,
  checking,
  onPaused,
  onAccepted,
  onRead,
  onCheckSettings,
}: {
  initialDraft?: Draft;
  items: Skill[];
  id?: string;
  hintScopeId?: string;
  path: string;
  submissions: Record<string, SubmittedQuestion>;
  pausedBySettings: boolean;
  showPaused: boolean;
  checking: boolean;
  onPaused: () => void;
  onAccepted: (
    result: Qa['ask'],
    hint: string | undefined,
    nextDraft?: Draft,
  ) => void;
  onRead: (questions: Question[]) => void;
  onCheckSettings?: () => void;
}) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const [draft, setDraft] = useState<Draft>(initialDraft ?? { text: '' });
  const { text, skillId } = draft;
  const [picker, setPicker] = useState(false);
  const [conflict, setConflict] = useState(false);
  const attemptDraft = useRef<typeof draft | undefined>(undefined);
  const log = useRef<HTMLDivElement>(null);
  const submittedIds = Object.entries(submissions)
    .filter(
      ([, submission]) =>
        submission.conversationId === id && submission.awaitingAnswer,
    )
    .map(([questionId]) => questionId);
  const awaitingAnswer = submittedIds.length > 0;
  const detail = useQuery(
    trpc.qa.conversation.queryOptions(
      { id: id ?? '' },
      {
        enabled: Boolean(id),
        gcTime: 0,
      },
    ),
  );
  const api = useTRPCClient();
  const awaitingIds = new Set([
    ...submittedIds,
    ...(detail.data?.questions
      .filter(isUnfinished)
      .map((question) => question.id) ?? []),
  ]);
  const status = useQuery<Qa['status']>({
    queryKey: trpc.qa.status.queryKey({ conversationId: id ?? '' }),
    enabled: Boolean(
      id &&
        awaitingIds.size &&
        (!detail.error || canRetryCommandError(detail.error)),
    ),
    gcTime: 0,
    refetchInterval: ({ state }) =>
      state.error && !canRetryCommandError(state.error) ? false : 2000,
    queryFn: async ({ signal }) => {
      let pending: Qa['status'];
      try {
        pending = await api.qa.status.query(
          { conversationId: id ?? '' },
          { signal },
        );
      } catch (error) {
        if (
          error instanceof TRPCClientError &&
          (error.data?.code === 'UNAUTHORIZED' ||
            error.data?.code === 'FORBIDDEN')
        ) {
          // 标题来自首问。先清掉列表和正文，等会话复查结束后再读取标题。
          const list = trpc.qa.conversations.infiniteQueryFilter({});
          client.getQueryCache().find(list)?.reset();
          await client.resetQueries(
            trpc.qa.conversation.queryFilter({ id: id ?? '' }),
          );
          await client.refetchQueries({ ...list, type: 'active' });
          return [];
        }
        throw error;
      }
      if (
        [...awaitingIds].some(
          (questionId) => !pending.some((row) => row.id === questionId),
        )
      )
        await client.invalidateQueries(
          trpc.qa.conversation.queryFilter({ id: id ?? '' }),
        );
      return pending;
    },
  });
  useEffect(() => {
    if (detail.data && detail.isFetchedAfterMount && !detail.error)
      onRead(detail.data.questions);
  }, [detail.data, detail.isFetchedAfterMount, detail.error, onRead]);
  const refresh = () =>
    client.invalidateQueries(
      trpc.qa.conversation.queryFilter({ id: id ?? '' }),
    );
  const ask = useCommand(
    trpc.qa.ask.mutationOptions({
      onSuccess: async (result, input) => {
        const submitted = attemptDraft.current;
        // 首题回执会换路由。网络重试期间新写的草稿不能被旧回执清除。
        const redirect =
          result.conversationId !== id && window.location.hash === `#${path}`;
        onAccepted(
          result,
          input.hintScopeId,
          redirect && draft !== submitted ? draft : undefined,
        );
        setDraft((current) => (current === submitted ? { text: '' } : current));
        setConflict(false);
        if (redirect) window.location.hash = `/ask/${result.conversationId}`;
        await Promise.all([
          client.invalidateQueries(trpc.qa.conversations.pathFilter()),
          client.invalidateQueries(
            trpc.qa.conversation.queryFilter({ id: result.conversationId }),
          ),
        ]);
      },
      onError: (error) => {
        setConflict(error.data?.appCode === 'OPERATION_CONFLICT');
        if (
          error.data?.appCode === 'VALIDATION' &&
          error.message === pausedMessage
        )
          onPaused();
      },
    }),
  );
  const questions =
    !detail.error && detail.isFetchedAfterMount
      ? (detail.data?.questions ?? []).map((question) => {
          const current =
            isUnfinished(question) &&
            status.data?.find((row) => row.id === question.id);
          return current ? { ...question, ...current } : question;
        })
      : [];
  const disabled =
    pausedBySettings ||
    checking ||
    ask.isPending ||
    awaitingAnswer ||
    Boolean(id && (!detail.isFetchedAfterMount || detail.error)) ||
    questions.some(isUnfinished);
  const trimmed = text.trim();
  const tooLong = Array.from(trimmed).length > 2000;
  const send = (retry?: Question) => {
    if (disabled || (!retry && (!trimmed || tooLong))) return;
    if (ask.error === pausedMessage) ask.discardAttempt();
    const selected = retry ? retry.skill?.id : skillId;
    attemptDraft.current = retry ? undefined : draft;
    setConflict(false);
    return ask.execute({
      conversationId: id,
      text: retry ? retry.text : trimmed,
      hintScopeId: retry ? submissions[retry.id]?.hintScopeId : hintScopeId,
      ...(selected ? { skillId: selected } : {}),
    });
  };
  const last = questions.at(-1);
  useEffect(() => {
    const box = log.current;
    if (!last?.id || !last.status || !box) return;
    const scroll = () => {
      box.scrollTop = box.scrollHeight;
    };
    scroll();
    const resize = new ResizeObserver(scroll);
    resize.observe(box);
    return () => resize.disconnect();
  }, [last?.id, last?.status]);
  const choose = (value?: string) => {
    if (!disabled) setDraft({ ...draft, skillId: value });
  };
  const skills = (
    <SkillPicker
      items={items}
      selected={skillId}
      disabled={disabled}
      onSelect={(value) => {
        choose(value);
        setPicker(false);
      }}
    />
  );
  return (
    <div className="qa-spread">
      <section className="qa-thread" aria-label="对话内容">
        <div className="qa-log" ref={log}>
          {!id && !questions.length && (
            <div className="qa-intro">
              <h2>工作助手</h2>
              <p className="muted">
                {hintScopeId
                  ? '已带入项目或版本上下文，可直接提问。'
                  : '输入工作问题，或选择技能整理进展、风险和待办。'}
              </p>
            </div>
          )}
          {id && !detail.isFetchedAfterMount && !detail.error && (
            <p role="status">正在读取对话</p>
          )}
          {detail.error && (
            <>
              <p role="alert">{commandMessage(detail.error)}</p>
              {canRetryCommandError(detail.error) && (
                <button
                  type="button"
                  disabled={detail.isFetching}
                  onClick={() => void detail.refetch()}
                >
                  刷新对话
                </button>
              )}
            </>
          )}
          {status.error && <p role="alert">{commandMessage(status.error)}</p>}
          {questions.map((question) => (
            <article className="qa-turn" key={question.id}>
              <div className="qa-question">
                {question.skill && (
                  <SkillStamp skill={question.skill} items={items} />
                )}
                <h2 className="qa-text">{question.text}</h2>
              </div>
              {isUnfinished(question) && <Progress question={question} />}
              {!isUnfinished(question) && (
                <>
                  <QaAnswer
                    answer={question.answer}
                    onRetry={() => void send(question)}
                    retryDisabled={disabled || ask.canRetry}
                  />
                  <div className="qa-actions">
                    <Progress question={question} />
                    <QuestionFeedback question={question} refresh={refresh} />
                  </div>
                </>
              )}
            </article>
          ))}
        </div>
        <form
          className="qa-composer"
          onSubmit={(event) => {
            event.preventDefault();
            if (!ask.canRetry) void send();
          }}
        >
          <QuestionInput
            text={text}
            items={items}
            disabled={disabled}
            onChange={(value) => setDraft({ ...draft, text: value })}
          />
          {showPaused && (
            <div className="qa-notice">
              <p role="status">{pausedMessage}</p>
              {onCheckSettings ? (
                <button
                  type="button"
                  onClick={onCheckSettings}
                  disabled={checking}
                >
                  刷新问答状态
                </button>
              ) : (
                <p>问答恢复后可再次提交。</p>
              )}
            </div>
          )}
          {tooLong && <p role="alert">问题不能超过 2000 字</p>}
          {conflict ? (
            <p role="alert">已有问题正在处理，请等回答完成后再提问</p>
          ) : (
            ask.error !== pausedMessage && <CommandError command={ask} />
          )}
          {ask.canRetry && (
            <button
              type="button"
              disabled={disabled}
              onClick={ask.discardAttempt}
            >
              放弃重试
            </button>
          )}
          <div className="qa-controls">
            {items.length > 0 && (
              <button
                className="qa-open-picker"
                type="button"
                disabled={disabled}
                onClick={() => setPicker(true)}
              >
                技能
              </button>
            )}
            {skillId ? (
              <button
                type="button"
                className="skill-chip"
                disabled={disabled}
                onClick={() => choose()}
              >
                {items.find((item) => item.id === skillId)?.label ?? skillId} ×
              </button>
            ) : (
              <span className="muted">普通问答</span>
            )}
            <button
              type="submit"
              disabled={disabled || ask.canRetry || !trimmed || tooLong}
            >
              提问
            </button>
          </div>
        </form>
        <p className="muted qa-disclosure">
          {disclaimer} <a href="#/about-data">AI 与数据说明</a>
        </p>
      </section>
      {items.length > 0 && (
        <aside className="qa-skills" aria-label="技能">
          <h2>可选技能</h2>
          <p className="muted">选中后用于下一次提问</p>
          {skills}
        </aside>
      )}
      {picker && (
        <Drawer title="技能" onClose={() => setPicker(false)}>
          {skills}
        </Drawer>
      )}
    </div>
  );
}

function ConversationHistory({
  conversationId,
  clearPause,
  onClose,
}: {
  conversationId?: string;
  clearPause: () => void;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const api = useTRPCClient();
  const conversations = useInfiniteQuery({
    gcTime: 0,
    queryKey: trpc.qa.conversations.infiniteQueryKey({}),
    initialPageParam: null as Qa['conversations']['nextCursor'],
    // 问答的严格输入只接受 cursor。
    queryFn: ({ pageParam, signal }) =>
      api.qa.conversations.query(
        { cursor: pageParam ?? undefined },
        { signal },
      ),
    getNextPageParam: (page) => page.nextCursor,
  });
  const items = conversations.error
    ? []
    : (conversations.data?.pages.flatMap((page) => page.items) ?? []);
  return (
    <Drawer title="历史" onClose={onClose}>
      {conversations.isPending && <p role="status">正在读取对话列表</p>}
      {conversations.error && (
        <p role="alert">{commandMessage(conversations.error)}</p>
      )}
      <ul className="qa-history">
        {items.map(({ id, title }) => (
          <li key={id}>
            <a
              onClick={(event) => {
                clearPause();
                event.currentTarget.closest('dialog')?.close();
              }}
              href={`#/ask/${id}`}
              aria-current={id === conversationId ? 'page' : undefined}
            >
              {title}
            </a>
          </li>
        ))}
      </ul>
      {conversations.hasNextPage && (
        <button
          type="button"
          disabled={conversations.isFetching}
          onClick={() => void conversations.fetchNextPage()}
        >
          更多对话
        </button>
      )}
      <p className="muted">对话保存 30 天</p>
    </Drawer>
  );
}

export function AskPage({
  admin,
  conversationId,
  hintScopeId,
  path,
}: {
  admin: boolean;
  conversationId?: string;
  hintScopeId?: string;
  path: string;
}) {
  const trpc = useTRPC();
  const [pauseObservedAt, setPauseObservedAt] = useState<number>();
  const [submissions, setSubmissions] = useState<
    Record<string, SubmittedQuestion>
  >({});
  const settings = useQuery(
    trpc.admin.aiSettings.get.queryOptions(undefined, { enabled: admin }),
  );
  const pausedBySettings = Boolean(
    admin &&
      settings.data?.some(
        ({ key, value }) =>
          (key === 'ai_enabled' || key === 'ai_feature_qa') && value !== 'true',
      ),
  );
  const showPaused =
    pausedBySettings ||
    // 管理员读到更新的设置后，先前提问返回的暂停提示就失效了。
    (pauseObservedAt !== undefined &&
      (!admin || pauseObservedAt === settings.dataUpdatedAt));
  const clearPause = () => setPauseObservedAt(undefined);
  const checkSettings = () => void settings.refetch();
  const [carry, setCarry] = useState<{ id: string; draft: Draft }>();
  useEffect(() => {
    if (carry && carry.id === conversationId) setCarry(undefined);
  }, [carry, conversationId]);
  const rememberSubmission = (
    { conversationId, questionId }: Qa['ask'],
    hintScopeId?: string,
    nextDraft?: Draft,
  ) => {
    if (nextDraft) setCarry({ id: conversationId, draft: nextDraft });
    clearPause();
    setSubmissions((current) => ({
      ...current,
      [questionId]: { conversationId, hintScopeId, awaitingAnswer: true },
    }));
  };
  const markFinished = useCallback((questions: Question[]) => {
    setSubmissions((current) => {
      let next = current;
      for (const question of questions) {
        const submission = current[question.id];
        if (!submission?.awaitingAnswer || isUnfinished(question)) continue;
        if (next === current) next = { ...current };
        next[question.id] = { ...submission, awaitingAnswer: false };
      }
      return next;
    });
  }, []);
  const [history, setHistory] = useState(false);
  const [fresh, setFresh] = useState(0);
  const skills = useQuery(trpc.qa.skills.queryOptions());
  return (
    <>
      <div className="qa-heading">
        <h1>问答</h1>
        <button type="button" onClick={() => setHistory(true)}>
          历史
        </button>
        {/* biome-ignore lint/a11y/useValidAnchor: 同路由下也需要清空新对话草稿。 */}
        <a
          href="#/ask"
          onClick={() => {
            clearPause();
            if (path === '/ask') setFresh((n) => n + 1);
          }}
        >
          新对话
        </a>
        <span className="muted">仅读取你有权查看的工作信息</span>
      </div>
      {skills.error && (
        <div className="qa-directory-error">
          技能读取失败{' '}
          <button
            type="button"
            disabled={skills.isFetching}
            onClick={() => void skills.refetch()}
          >
            重试读取技能
          </button>
        </div>
      )}
      {history && (
        <ConversationHistory
          conversationId={conversationId}
          clearPause={clearPause}
          onClose={() => setHistory(false)}
        />
      )}
      <Conversation
        initialDraft={
          carry && carry.id === conversationId ? carry.draft : undefined
        }
        items={skills.data?.items ?? []}
        key={`${path}:${fresh}`}
        id={conversationId}
        hintScopeId={hintScopeId}
        path={path}
        submissions={submissions}
        pausedBySettings={pausedBySettings}
        showPaused={showPaused}
        checking={admin && settings.isFetching}
        onPaused={() => {
          setPauseObservedAt(settings.dataUpdatedAt);
          if (admin) checkSettings();
        }}
        onAccepted={rememberSubmission}
        onRead={markFinished}
        onCheckSettings={admin ? checkSettings : undefined}
      />
    </>
  );
}
