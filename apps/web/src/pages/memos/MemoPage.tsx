import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useId, useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC, useTRPCClient } from '../../trpc.js';

type Memo = inferRouterOutputs<AppRouter>['memo']['list']['items'][number];
type Fields = Pick<Memo, 'kind' | 'weekStart' | 'text' | 'color' | 'priority'>;
type EditDraft = { fields: Fields; version: number };
type CommentDraft = { text: string };
type MemoDraft = { edit: EditDraft | null; comment: CommentDraft };
type ChangeDraft = (change: (current: MemoDraft) => MemoDraft) => void;
const emptyMemoDraft: MemoDraft = { edit: null, comment: { text: '' } };
function fieldsOf(memo: Fields): Fields {
  return {
    kind: memo.kind,
    weekStart: memo.weekStart,
    text: memo.text,
    color: memo.color,
    priority: memo.priority,
  };
}
const priorities = { low: '低', normal: '普通', high: '高' };
function currentWeek() {
  const today = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
  const date = new Date(`${today}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() - date.getUTCDay());
  return date.toISOString().slice(0, 10);
}
const empty = (): Fields => ({
  kind: 'weekly',
  weekStart: currentWeek(),
  text: '',
  color: '#fff3cd',
  priority: 'normal',
});

function MemoFields({
  value,
  change,
}: {
  value: Fields;
  change: (patch: Partial<Fields>) => void;
}) {
  const textId = useId();
  return (
    <>
      <label>
        备忘类型
        <select
          value={value.kind}
          onChange={(e) => {
            const kind = e.target.value as Fields['kind'];
            change({
              kind,
              weekStart: kind === 'weekly' ? currentWeek() : null,
            });
          }}
        >
          <option value="weekly">本周备忘</option>
          <option value="long_term">长期备忘</option>
        </select>
      </label>
      {value.kind === 'weekly' && (
        <Field
          label="周起始日期（周日）"
          type="date"
          required
          value={value.weekStart ?? ''}
          onChange={(e) => change({ weekStart: e.target.value })}
        />
      )}
      <div>
        <label htmlFor={textId}>备忘内容</label>
        <textarea
          id={textId}
          required
          rows={3}
          maxLength={20000}
          value={value.text}
          onChange={(e) => change({ text: e.target.value })}
        />
      </div>
      <Field
        label="颜色"
        type="color"
        value={value.color}
        onChange={(e) => change({ color: e.target.value })}
      />
      <label>
        优先级
        <select
          value={value.priority}
          onChange={(e) =>
            change({ priority: e.target.value as Fields['priority'] })
          }
        >
          {Object.entries(priorities).map(([value, label]) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

function MentionPicker({
  selected,
  onChange,
}: {
  selected: { id: string; name: string }[];
  onChange: (selected: { id: string; name: string }[]) => void;
}) {
  const trpc = useTRPC();
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const users = useQuery(
    trpc.org.listUsers.queryOptions({
      status: 'active',
      search,
      cursor,
      limit: 20,
    }),
  );
  return (
    <fieldset>
      <legend>提及成员</legend>
      <Field
        label="搜索提及成员"
        type="search"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          setCursor(undefined);
        }}
      />
      {selected.length > 0 && (
        <div className="actions">
          {selected.map((user) => (
            <button
              key={user.id}
              type="button"
              onClick={() => onChange(selected.filter((u) => u.id !== user.id))}
            >
              移除提及：{user.name}
            </button>
          ))}
        </div>
      )}
      {users.data?.items.map((user) => (
        <label key={user.id} className="inline">
          <input
            type="checkbox"
            checked={selected.some((u) => u.id === user.id)}
            disabled={
              selected.length >= 100 && !selected.some((u) => u.id === user.id)
            }
            onChange={(e) =>
              onChange(
                e.target.checked
                  ? [...selected, { id: user.id, name: user.displayName }]
                  : selected.filter((u) => u.id !== user.id),
              )
            }
          />
          {user.displayName}（{user.loginName}）
        </label>
      ))}
      {users.error && <p role="alert">{commandMessage(users.error)}</p>}
      <div className="actions">
        {cursor && (
          <button
            aria-label="提及候选成员：回到第一页"
            type="button"
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {users.data?.nextCursor && (
          <button
            aria-label="提及候选成员：下一页"
            type="button"
            disabled={users.isFetching}
            onClick={() => setCursor(users.data.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </fieldset>
  );
}

function PublishMemo() {
  const trpc = useTRPC();
  const initial = () => ({
    fields: empty(),
    mentionAll: false,
    selected: [] as { id: string; name: string }[],
  });
  const [draft, setDraft] = useState(initial);
  const draftRef = useRef(draft);
  const submitted = useRef(draft);
  const create = useCommand(
    trpc.memo.create.mutationOptions({
      onSuccess: async () => {
        if (draftRef.current === submitted.current) change(initial());
        await queryClient.invalidateQueries({ queryKey: trpc.memo.pathKey() });
      },
    }),
  );
  function change(next: typeof draft) {
    draftRef.current = next;
    setDraft(next);
  }
  return (
    <form
      className="card"
      aria-label="发布备忘"
      onSubmit={(e) => {
        e.preventDefault();
        if (!draftRef.current.fields.text.trim()) return;
        submitted.current = draftRef.current;
        void create.execute({
          ...submitted.current.fields,
          mentionAll: submitted.current.mentionAll,
          mentionUserIds: submitted.current.mentionAll
            ? []
            : submitted.current.selected.map((u) => u.id),
        });
      }}
    >
      <h2>发布备忘</h2>
      <p>全团队可见，不要放报价、合同和保密资料</p>
      <fieldset disabled={create.isPending}>
        <MemoFields
          value={draft.fields}
          change={(patch) =>
            change({
              ...draftRef.current,
              fields: { ...draftRef.current.fields, ...patch },
            })
          }
        />
        <Field
          label="提及全部在职成员"
          type="checkbox"
          checked={draft.mentionAll}
          onChange={(e) =>
            change({ ...draftRef.current, mentionAll: e.target.checked })
          }
        />
        {!draft.mentionAll && (
          <MentionPicker
            selected={draft.selected}
            onChange={(selected) => change({ ...draftRef.current, selected })}
          />
        )}
        <button type="submit" disabled={!draft.fields.text.trim()}>
          发布备忘
        </button>
      </fieldset>
      <CommandError command={create} />
    </form>
  );
}

function MentionActions({ memo }: { memo: Memo }) {
  const trpc = useTRPC();
  const state = useCommand(
    trpc.memo.setMentionState.mutationOptions({
      onSuccess: () =>
        queryClient.invalidateQueries({ queryKey: trpc.memo.pathKey() }),
    }),
  );
  if (memo.mention?.state !== 'pending' || memo.completed) return null;
  return (
    <>
      <div className="actions">
        <button
          type="button"
          disabled={state.isPending}
          onClick={() =>
            void state.execute({
              memoId: memo.id,
              expectedVersion: memo.mention?.version ?? 0,
              state: 'done',
            })
          }
        >
          已处理
        </button>
        <button
          type="button"
          disabled={state.isPending}
          onClick={() =>
            void state.execute({
              memoId: memo.id,
              expectedVersion: memo.mention?.version ?? 0,
              state: 'dismissed',
            })
          }
        >
          忽略
        </button>
      </div>
      <CommandError command={state} />
    </>
  );
}

function MemoComments({
  memoId,
  paginationLabel,
  draft,
  changeDraft,
}: {
  memoId: string;
  paginationLabel: string;
  draft: CommentDraft;
  changeDraft: (change: (current: CommentDraft) => CommentDraft) => void;
}) {
  const trpc = useTRPC();
  const textId = useId();
  const [cursor, setCursor] = useState<string>();
  const submitted = useRef(draft);
  const query = useQuery(
    trpc.memo.list.queryOptions(
      { id: memoId, commentCursor: cursor, commentLimit: 20 },
      { refetchInterval: 60_000 },
    ),
  );
  const memo = query.data?.items[0];
  const comment = useCommand(
    trpc.memo.addComment.mutationOptions({
      onSuccess: async () => {
        const saved = submitted.current;
        changeDraft((current) => (current === saved ? { text: '' } : current));
        await queryClient.invalidateQueries({ queryKey: trpc.memo.pathKey() });
      },
    }),
  );
  return (
    <section aria-label="备忘留言">
      <h3>留言</h3>
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      <ul>
        {memo?.comments.map((c) => (
          <li key={c.id}>
            <p>{c.authorName}</p>
            <p className="feedback-text">{c.deleted ? '已删除' : c.text}</p>
          </li>
        ))}
      </ul>
      <div className="actions">
        {cursor && (
          <button
            aria-label={`${paginationLabel}：回到第一页`}
            type="button"
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {memo?.nextCommentCursor && (
          <button
            aria-label={`${paginationLabel}：下一页`}
            type="button"
            disabled={query.isFetching}
            onClick={() => setCursor(memo.nextCommentCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!draft.text.trim()) return;
          submitted.current = draft;
          void comment.execute({ memoId, text: submitted.current.text });
        }}
      >
        <label htmlFor={textId}>留言内容</label>
        <textarea
          id={textId}
          required
          rows={2}
          maxLength={20000}
          disabled={comment.isPending}
          value={draft.text}
          onChange={(e) => {
            const next = { text: e.target.value };
            changeDraft(() => next);
          }}
        />
        <button
          type="submit"
          disabled={comment.isPending || !draft.text.trim()}
        >
          发送留言
        </button>
      </form>
      <CommandError command={comment} />
    </section>
  );
}

function MemoCard({
  memo,
  editable,
  commentListLabel,
  drafts,
  changeDraft,
}: {
  memo: Memo;
  editable: boolean;
  commentListLabel: string;
  drafts: MemoDraft;
  changeDraft: ChangeDraft;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const draft = drafts.edit;
  const submitted = useRef<EditDraft | null>(null);
  function setDraft(change: (current: EditDraft | null) => EditDraft | null) {
    changeDraft((current) => ({ ...current, edit: change(current.edit) }));
  }
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState('');
  const [showError, setShowError] = useState(true);
  const update = useCommand(
    trpc.memo.update.mutationOptions({
      onSuccess: async (after) => {
        const saved = submitted.current;
        // 重试仍提交旧快照；保留失败之后的新输入，并衔接这次成功的版本。
        setDraft((current) =>
          current === saved
            ? null
            : current
              ? { ...current, version: after.version }
              : null,
        );
        await queryClient.invalidateQueries({ queryKey: trpc.memo.pathKey() });
      },
    }),
  );
  const complete = useCommand(
    trpc.memo.complete.mutationOptions({
      onSuccess: () =>
        queryClient.invalidateQueries({ queryKey: trpc.memo.pathKey() }),
    }),
  );
  async function reload() {
    setReloading(true);
    setReloadError('');
    try {
      const latest = (await client.memo.list.query({ id: memo.id })).items[0];
      if (!latest) throw new Error('未读取备忘');
      setDraft(() => ({ fields: fieldsOf(latest), version: latest.version }));
      setShowError(false);
      await queryClient.invalidateQueries({ queryKey: trpc.memo.pathKey() });
    } catch (error) {
      setReloadError(commandMessage(error));
    } finally {
      setReloading(false);
    }
  }
  return (
    <article
      className="card"
      data-memo-id={memo.id}
      style={{ borderLeft: `6px solid ${memo.color}` }}
    >
      <p>
        {memo.authorName} ·{' '}
        {memo.kind === 'weekly' ? `${memo.weekStart} 本周备忘` : '长期备忘'} ·
        优先级：{priorities[memo.priority]} ·{' '}
        {memo.completed ? '已完成' : '未完成'}
      </p>
      {memo.mentionAll && <p>已提及发布时的全部在职成员</p>}
      <p className="feedback-text">{memo.text}</p>
      {editable && (
        <>
          {draft ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                if (!draft.fields.text.trim()) return;
                submitted.current = draft;
                setShowError(true);
                void update.execute({
                  id: memo.id,
                  expectedVersion: draft.version,
                  ...draft.fields,
                });
              }}
            >
              <fieldset disabled={update.isPending || reloading}>
                <MemoFields
                  value={draft.fields}
                  change={(patch) =>
                    setDraft((current) =>
                      current
                        ? {
                            ...current,
                            fields: { ...current.fields, ...patch },
                          }
                        : current,
                    )
                  }
                />
                <div className="actions">
                  <button type="submit">保存备忘</button>
                  <button type="button" onClick={() => void reload()}>
                    重载备忘
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setDraft(() => null);
                      setShowError(false);
                    }}
                  >
                    取消编辑
                  </button>
                </div>
              </fieldset>
            </form>
          ) : (
            <div className="actions">
              <button
                type="button"
                onClick={() => {
                  setDraft(() => ({
                    fields: fieldsOf(memo),
                    version: memo.version,
                  }));
                  setShowError(false);
                }}
              >
                编辑备忘
              </button>
              {!memo.completed && (
                <button
                  type="button"
                  disabled={complete.isPending}
                  onClick={() =>
                    void complete.execute({
                      id: memo.id,
                      expectedVersion: memo.version,
                    })
                  }
                >
                  标记完成
                </button>
              )}
            </div>
          )}
          {showError && <CommandError command={update} />}
          {reloadError && <p role="alert">{reloadError}</p>}
          <CommandError command={complete} />
        </>
      )}
      <MentionActions memo={memo} />
      <MemoComments
        memoId={memo.id}
        paginationLabel={commentListLabel}
        draft={drafts.comment}
        changeDraft={(change) =>
          changeDraft((current) => ({
            ...current,
            comment: change(current.comment),
          }))
        }
      />
    </article>
  );
}

function MemoList({
  viewerId,
  admin,
  drafts,
  changeDraft,
}: {
  viewerId: string;
  admin: boolean;
  drafts: Map<string, MemoDraft>;
  changeDraft: (id: string, change: (current: MemoDraft) => MemoDraft) => void;
}) {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<string>();
  const [mentionCursor, setMentionCursor] = useState<string>();
  const [kind, setKind] = useState<'' | 'weekly' | 'long_term'>('');
  const [week, setWeek] = useState(currentWeek);
  const memos = useQuery(
    trpc.memo.list.queryOptions(
      {
        limit: 10,
        cursor,
        kind: kind || undefined,
        weekStart: kind === 'weekly' ? week : undefined,
      },
      { refetchInterval: 60_000 },
    ),
  );
  const mentions = useQuery(
    trpc.memo.mentionsForMe.queryOptions(
      { limit: 20, cursor: mentionCursor },
      { refetchInterval: 60_000 },
    ),
  );
  return (
    <div className="memos">
      <PageHeader title="备忘" />
      <div className="panel mention-summary">
        <section aria-label="提及我的备忘">
          <h2>提及我的备忘</h2>
          {mentions.error && (
            <p role="alert">{commandMessage(mentions.error)}</p>
          )}
          {mentions.data?.items.length === 0 && <p>暂无待处理的提及</p>}
          {mentions.data?.items.map((memo) => (
            <article key={memo.id} className="card">
              <p className="feedback-text">{memo.text}</p>
              <MentionActions memo={memo} />
            </article>
          ))}
          {mentionCursor && (
            <button
              aria-label="提及我的备忘：回到第一页"
              type="button"
              onClick={() => setMentionCursor(undefined)}
            >
              回到第一页
            </button>
          )}
          {mentions.data?.nextCursor && (
            <button
              aria-label="提及我的备忘：下一页"
              type="button"
              disabled={mentions.isFetching}
              onClick={() =>
                setMentionCursor(mentions.data.nextCursor ?? undefined)
              }
            >
              下一页
            </button>
          )}
        </section>
      </div>
      <div className="compose-grid">
        <PublishMemo />
        <section aria-label="团队备忘">
          <h2>团队备忘</h2>
          <button
            type="button"
            disabled={memos.isFetching || mentions.isFetching}
            onClick={() =>
              void queryClient.invalidateQueries({
                queryKey: trpc.memo.pathKey(),
              })
            }
          >
            刷新备忘
          </button>
          <label>
            筛选备忘类型
            <select
              value={kind}
              onChange={(e) => {
                setKind(e.target.value as typeof kind);
                setCursor(undefined);
              }}
            >
              <option value="">全部类型</option>
              <option value="weekly">本周备忘</option>
              <option value="long_term">长期备忘</option>
            </select>
          </label>
          {kind === 'weekly' && (
            <Field
              label="筛选周起始日期（周日）"
              type="date"
              value={week}
              onChange={(e) => {
                setWeek(e.target.value);
                setCursor(undefined);
              }}
            />
          )}
          {memos.error && <p role="alert">{commandMessage(memos.error)}</p>}
          {memos.isPending && <p>正在读取备忘</p>}
          {memos.data?.items.length === 0 && <p>暂无备忘</p>}
          {memos.data?.items.map((memo, index) => (
            <MemoCard
              key={memo.id}
              memo={memo}
              editable={admin || memo.createdBy === viewerId}
              commentListLabel={`第 ${index + 1} 条备忘的留言`}
              drafts={drafts.get(memo.id) ?? emptyMemoDraft}
              changeDraft={(change) => changeDraft(memo.id, change)}
            />
          ))}
          <div className="actions">
            {cursor && (
              <button
                aria-label="备忘：回到第一页"
                type="button"
                onClick={() => setCursor(undefined)}
              >
                回到第一页
              </button>
            )}
            {memos.data?.nextCursor && (
              <button
                aria-label="备忘：下一页"
                type="button"
                disabled={memos.isFetching}
                onClick={() => setCursor(memos.data.nextCursor ?? undefined)}
              >
                下一页
              </button>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}

export function MemoPage({
  viewerId,
  admin,
}: {
  viewerId: string;
  admin: boolean;
}) {
  // 草稿属于页面，独立于分页查询结果及卡片挂载周期；切页后仍保留编辑起始版本。
  const [drafts, setDrafts] = useState(() => new Map<string, MemoDraft>());
  function changeDraft(id: string, change: (current: MemoDraft) => MemoDraft) {
    setDrafts((current) => {
      const next = new Map(current);
      next.set(id, change(current.get(id) ?? emptyMemoDraft));
      return next;
    });
  }
  return (
    <MemoList
      viewerId={viewerId}
      admin={admin}
      drafts={drafts}
      changeDraft={changeDraft}
    />
  );
}
