import { useQuery } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { RecordTarget } from './RecordRow.js';

type Target = { ownerId: string; date: string; recordId?: string };

export function DayFeedback({
  ownerId,
  date,
  recordId,
  viewerId,
  admin,
  commentListLabel = recordId ? '关联记录留言' : '当天留言',
}: Target & { viewerId: string; admin: boolean; commentListLabel?: string }) {
  const trpc = useTRPC();
  const textId = useId();
  const [cursor, setCursor] = useState<string>();
  const [draft, setDraft] = useState({ text: '' });
  const draftRef = useRef(draft);
  const submitted = useRef(draft);
  const input = recordId ? { recordId } : { ownerId, date };
  const feedback = useQuery(
    trpc.feedback.getDay.queryOptions({ ...input, cursor, limit: 20 }),
  );
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: trpc.feedback.pathKey() });
  async function saved() {
    if (draftRef.current === submitted.current) {
      const empty = { text: '' };
      draftRef.current = empty;
      setDraft(empty);
    }
    await refresh();
  }
  const commentDay = useCommand(
    trpc.feedback.commentDay.mutationOptions({ onSuccess: saved }),
  );
  const commentRecord = useCommand(
    trpc.feedback.commentRecord.mutationOptions({ onSuccess: saved }),
  );
  const remove = useCommand(
    trpc.feedback.deleteComment.mutationOptions({ onSuccess: refresh }),
  );
  const reaction = useCommand(
    trpc.feedback.toggleReaction.mutationOptions({ onSuccess: refresh }),
  );
  const seen = useCommand(
    trpc.feedback.markSeen.mutationOptions({
      onSuccess: () =>
        queryClient.invalidateQueries({
          queryKey: trpc.feedback.unseenForMe.pathKey(),
        }),
    }),
  );
  const mark = useRef(seen.execute);
  mark.current = seen.execute;
  const marked = useRef(new Set<string>());
  useEffect(() => {
    // 上一页确认仍在途时，下一页留到空闲后发送，避免 useCommand 合并掉不同批次。
    if (seen.isPending || seen.error) return;
    const view = feedback.data?.seen;
    if (!view) return;
    const key = JSON.stringify(view);
    if (marked.current.has(key)) return;
    marked.current.add(key);
    void mark.current(view);
  }, [feedback.data, seen.isPending, seen.error]);
  const command = recordId ? commentRecord : commentDay;
  const pending = command.isPending || remove.isPending || reaction.isPending;
  return (
    <section
      className="card feedback"
      aria-label={recordId ? '记录反馈' : '当天反馈'}
    >
      <h2>{recordId ? '记录反馈' : '当天反馈'}</h2>
      <button
        type="button"
        disabled={feedback.isFetching}
        onClick={() => void feedback.refetch()}
      >
        刷新反馈
      </button>
      {feedback.isPending && <p>正在读取反馈</p>}
      {feedback.error && <p role="alert">{commandMessage(feedback.error)}</p>}
      {!feedback.error && feedback.data && (
        <>
          <ul>
            {feedback.data.comments.map((comment) => (
              <li key={comment.id}>
                <p>{comment.authorName}</p>
                <p className="feedback-text">
                  {comment.deleted ? '已删除' : comment.text}
                </p>
                {!comment.deleted &&
                  (comment.authorId === viewerId || admin) && (
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() =>
                        void remove.execute({
                          id: comment.id,
                          expectedVersion: comment.version,
                        })
                      }
                    >
                      删除留言
                    </button>
                  )}
              </li>
            ))}
          </ul>
          {cursor && (
            <button
              aria-label={`${commentListLabel}：回到第一页`}
              type="button"
              onClick={() => setCursor(undefined)}
            >
              回到第一页
            </button>
          )}
          {feedback.data.nextCursor && (
            <button
              aria-label={`${commentListLabel}：下一页`}
              type="button"
              disabled={feedback.isFetching}
              onClick={() => setCursor(feedback.data.nextCursor ?? undefined)}
            >
              下一页
            </button>
          )}
          {!recordId && (
            <fieldset className="actions">
              <legend>表情回应</legend>
              {feedback.data.reactions.map((state) => (
                <div key={state.emoji}>
                  <button
                    type="button"
                    aria-label={state.emoji}
                    aria-pressed={state.mine}
                    disabled={pending}
                    onClick={() =>
                      void reaction.execute({
                        ownerId,
                        date,
                        emoji: state.emoji,
                      })
                    }
                  >
                    {state.emoji}
                  </button>
                  {state.active && <span>已收到回应</span>}
                </div>
              ))}
            </fieldset>
          )}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (!draftRef.current.text.trim()) return;
              submitted.current = draftRef.current;
              if (recordId)
                void commentRecord.execute({
                  recordId,
                  text: submitted.current.text,
                });
              else
                void commentDay.execute({
                  ownerId,
                  date,
                  text: submitted.current.text,
                });
            }}
          >
            <label htmlFor={textId}>留言内容</label>
            <textarea
              id={textId}
              required
              maxLength={20000}
              rows={3}
              value={draft.text}
              disabled={command.isPending}
              onChange={(event) => {
                const next = { text: event.target.value };
                draftRef.current = next;
                setDraft(next);
              }}
            />
            <button type="submit" disabled={pending || !draft.text.trim()}>
              发送留言
            </button>
          </form>
          <CommandError command={command} />
          <CommandError command={remove} />
          <CommandError command={reaction} />
          <CommandError command={seen} />
        </>
      )}
    </section>
  );
}

export function NewFeedback() {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<string>();
  const unseen = useQuery(
    trpc.feedback.unseenForMe.queryOptions(
      { cursor, limit: 20 },
      {
        refetchInterval: 60_000,
      },
    ),
  );
  return (
    <section aria-label="新反馈">
      <h2>新反馈</h2>
      {unseen.error && <p role="alert">{commandMessage(unseen.error)}</p>}
      {unseen.data?.items.length === 0 && <p>暂无新反馈</p>}
      <ul>
        {unseen.data?.items.map((item) => (
          <li key={item.id}>
            <a href={`#/records/feedback/${item.ownerId}/${item.date}`}>
              {item.date} 的新反馈
            </a>
          </li>
        ))}
      </ul>
      {cursor && (
        <button
          aria-label="新反馈：回到第一页"
          type="button"
          onClick={() => setCursor(undefined)}
        >
          回到第一页
        </button>
      )}
      {unseen.data?.nextCursor && (
        <button
          aria-label="新反馈：下一页"
          type="button"
          disabled={unseen.isFetching}
          onClick={() => setCursor(unseen.data.nextCursor ?? undefined)}
        >
          下一页
        </button>
      )}
    </section>
  );
}

export function FeedbackPage({
  viewerId,
  admin,
  initialOwnerId,
  initialDate,
  initialRecordId,
}: {
  viewerId: string;
  admin: boolean;
  initialOwnerId?: string;
  initialDate?: string;
  initialRecordId?: string;
}) {
  const trpc = useTRPC();
  const [ownerId, setOwnerId] = useState(initialOwnerId ?? viewerId);
  const [recordId, setRecordId] = useState(initialRecordId);
  const [date, setDate] = useState(
    initialDate ??
      new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Shanghai',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).format(new Date()),
  );
  const [search, setSearch] = useState('');
  const [userCursor, setUserCursor] = useState<string>();
  const [recordCursor, setRecordCursor] = useState<string>();
  const users = useQuery(
    trpc.org.listUsers.queryOptions({ search, cursor: userCursor, limit: 20 }),
  );
  const records = useQuery(
    trpc.record.listDay.queryOptions(
      {
        ownerId,
        workDate: date,
        cursor: recordCursor,
        limit: 20,
      },
      { enabled: !recordId },
    ),
  );
  return (
    <>
      <PageHeader title="工作记录反馈">
        <a href="#/records/list">记录列表</a>
      </PageHeader>
      <NewFeedback />
      <div className="filter-bar">
        <Field
          label="搜索反馈成员"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setUserCursor(undefined);
          }}
        />
        <label>
          反馈成员
          <select
            aria-label="反馈成员"
            value={ownerId}
            onChange={(event) => {
              setOwnerId(event.target.value);
              setRecordId(undefined);
              setRecordCursor(undefined);
            }}
          >
            {!users.data?.items.some((user) => user.id === ownerId) && (
              <option value={ownerId}>
                {ownerId === viewerId ? '本人' : '当前成员'}
              </option>
            )}
            {users.data?.items.map((user) => (
              <option key={user.id} value={user.id}>
                {user.displayName}（{user.loginName}）
              </option>
            ))}
          </select>
        </label>
        {users.error && <p role="alert">{commandMessage(users.error)}</p>}
        {userCursor && (
          <button
            aria-label="反馈成员：回到第一页"
            type="button"
            onClick={() => setUserCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {users.data?.nextCursor && (
          <button
            aria-label="反馈成员：下一页"
            type="button"
            onClick={() => setUserCursor(users.data.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
        <Field
          label="反馈日期"
          type="date"
          value={date}
          onChange={(event) => {
            if (event.target.value) {
              setDate(event.target.value);
              setRecordId(undefined);
              setRecordCursor(undefined);
            }
          }}
        />
      </div>
      {recordId ? (
        <>
          <h2>通知关联的记录</h2>
          {/* 直接按记录 ID 读取反馈，不依赖当天记录在第几页。权限仍由 feedback.getDay 校验。 */}
          <DayFeedback
            key={recordId}
            ownerId={ownerId}
            date={date}
            recordId={recordId}
            viewerId={viewerId}
            admin={admin}
          />
          <button type="button" onClick={() => setRecordId(undefined)}>
            查看当天全部反馈
          </button>
        </>
      ) : (
        <>
          <DayFeedback
            key={`${ownerId}:${date}`}
            ownerId={ownerId}
            date={date}
            viewerId={viewerId}
            admin={admin}
          />
          <h2>可见的工作记录</h2>
          {records.error && <p role="alert">{commandMessage(records.error)}</p>}
          {records.data?.items.map((record, index) => (
            <article className="card record-row" key={record.id}>
              <h3>
                <RecordTarget record={record} />
              </h3>
              {record.late && <p>补交</p>}
              <dl>
                {(
                  [
                    ['做了什么', record.doneText],
                    ['进展', record.progressText],
                    ['成果', record.outputText],
                    ['问题', record.problemText],
                    ['所需协助', record.helpText],
                    ['下一步', record.nextText],
                    ['工时', record.hours === null ? '' : String(record.hours)],
                  ] as const
                )
                  .filter(([, value]) => value !== '')
                  .map(([label, value]) => (
                    <div key={label}>
                      <dt>{label}</dt>
                      <dd>{value}</dd>
                    </div>
                  ))}
              </dl>
              <DayFeedback
                ownerId={ownerId}
                date={date}
                recordId={record.id}
                commentListLabel={`第 ${index + 1} 条记录的留言`}
                viewerId={viewerId}
                admin={admin}
              />
            </article>
          ))}
          {recordCursor && (
            <button
              aria-label="可见的工作记录：回到第一页"
              type="button"
              onClick={() => setRecordCursor(undefined)}
            >
              回到第一页
            </button>
          )}
          {records.data?.nextCursor && (
            <button
              aria-label="可见的工作记录：下一页"
              type="button"
              disabled={records.isFetching}
              onClick={() =>
                setRecordCursor(records.data.nextCursor ?? undefined)
              }
            >
              下一页
            </button>
          )}
        </>
      )}
    </>
  );
}
