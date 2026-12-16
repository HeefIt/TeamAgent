import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC, useTRPCClient } from '../../trpc.js';

type Event =
  inferRouterOutputs<AppRouter>['event']['listRange']['items'][number];
type Fields = {
  title: string;
  startDate: string;
  startTime: string;
  endTime: string;
  location: string;
  meetingUrl: string;
  description: string;
  recurrence: 'none' | 'weekly';
  recurrenceEnd: string | null;
  participantUserIds: string[];
};
type Draft = { fields: Fields; version: number };
type ChangeDraft = (change: (current: Draft | null) => Draft | null) => void;
function shanghaiToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}
function weekOf(date: string) {
  const start = new Date(`${date}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - start.getUTCDay());
  const end = new Date(start);
  end.setUTCDate(end.getUTCDate() + 6);
  return {
    from: start.toISOString().slice(0, 10),
    to: end.toISOString().slice(0, 10),
  };
}
const empty = (): Fields => ({
  title: '',
  startDate: shanghaiToday(),
  startTime: '09:00',
  endTime: '10:00',
  location: '',
  meetingUrl: '',
  description: '',
  recurrence: 'none',
  recurrenceEnd: null,
  participantUserIds: [],
});
function fieldsOf(event: Event): Fields {
  return {
    title: event.title,
    startDate: event.startDate,
    startTime: event.startTime.slice(0, 5),
    endTime: event.endTime.slice(0, 5),
    location: event.location,
    meetingUrl: event.meetingUrl,
    description: event.description,
    recurrence: event.recurrence,
    recurrenceEnd: event.recurrenceEnd,
    participantUserIds: event.participants.map((p) => p.userId),
  };
}
function Participants({
  selected,
  names,
  change,
  paginationLabel,
}: {
  selected: string[];
  names: Event['participants'];
  change: (ids: string[]) => void;
  paginationLabel: string;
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
      <legend>参与人</legend>
      <Field
        label="搜索参与人"
        type="search"
        value={search}
        onChange={(e) => {
          setSearch(e.target.value);
          setCursor(undefined);
        }}
      />
      {selected.map((id) => (
        <button
          key={id}
          type="button"
          onClick={() => change(selected.filter((value) => value !== id))}
        >
          移除参与人：
          {names.find((p) => p.userId === id)?.displayName ??
            users.data?.items.find((u) => u.id === id)?.displayName ??
            '已选成员'}
        </button>
      ))}
      {users.data?.items.map((user) => (
        <label key={user.id} className="inline">
          <input
            type="checkbox"
            checked={selected.includes(user.id)}
            disabled={selected.length >= 100 && !selected.includes(user.id)}
            onChange={(e) =>
              change(
                e.target.checked
                  ? [...selected, user.id]
                  : selected.filter((id) => id !== user.id),
              )
            }
          />
          {user.displayName}（{user.loginName}）
        </label>
      ))}
      {users.error && <p role="alert">{commandMessage(users.error)}</p>}
      {cursor && (
        <button
          aria-label={`${paginationLabel}：回到第一页`}
          type="button"
          onClick={() => setCursor(undefined)}
        >
          回到第一页
        </button>
      )}
      {users.data?.nextCursor && (
        <button
          aria-label={`${paginationLabel}：下一页`}
          type="button"
          disabled={users.isFetching}
          onClick={() => setCursor(users.data.nextCursor ?? undefined)}
        >
          下一页
        </button>
      )}
    </fieldset>
  );
}
function EventFields({
  value,
  change,
  names = [],
  participantListLabel,
}: {
  value: Fields;
  change: (patch: Partial<Fields>) => void;
  names?: Event['participants'];
  participantListLabel: string;
}) {
  return (
    <>
      <Field
        label="标题"
        required
        maxLength={200}
        value={value.title}
        onChange={(e) => change({ title: e.target.value })}
      />
      <Field
        label="日期"
        type="date"
        required
        value={value.startDate}
        onChange={(e) => change({ startDate: e.target.value })}
      />
      <Field
        label="开始时间"
        type="time"
        required
        value={value.startTime}
        onChange={(e) => change({ startTime: e.target.value })}
      />
      <Field
        label="结束时间"
        type="time"
        required
        value={value.endTime}
        onChange={(e) => change({ endTime: e.target.value })}
      />
      <Field
        label="地点"
        maxLength={500}
        value={value.location}
        onChange={(e) => change({ location: e.target.value })}
      />
      <Field
        label="会议链接"
        type="url"
        maxLength={2000}
        value={value.meetingUrl}
        onChange={(e) => change({ meetingUrl: e.target.value })}
      />
      <label>
        说明
        <textarea
          rows={3}
          maxLength={20000}
          value={value.description}
          onChange={(e) => change({ description: e.target.value })}
        />
      </label>
      <label>
        重复方式
        <select
          value={value.recurrence}
          onChange={(e) =>
            change({
              recurrence: e.target.value as Fields['recurrence'],
              recurrenceEnd: null,
            })
          }
        >
          <option value="none">不重复</option>
          <option value="weekly">每周重复</option>
        </select>
      </label>
      {value.recurrence === 'weekly' && (
        <Field
          label="重复结束日期"
          type="date"
          min={value.startDate}
          value={value.recurrenceEnd ?? ''}
          onChange={(e) => change({ recurrenceEnd: e.target.value || null })}
        />
      )}
      <Participants
        selected={value.participantUserIds}
        names={names}
        paginationLabel={participantListLabel}
        change={(participantUserIds) => change({ participantUserIds })}
      />
    </>
  );
}
function CreateEvent() {
  const trpc = useTRPC();
  const [draft, setDraft] = useState(empty);
  const draftRef = useRef(draft);
  function change(next: Fields) {
    draftRef.current = next;
    setDraft(next);
  }
  const create = useCommand(
    trpc.event.create.mutationOptions({
      onSuccess: async (_, input) => {
        // 回调核对这次请求的快照；失败后继续输入的草稿不会被旧请求清空。
        if (JSON.stringify(draftRef.current) === JSON.stringify(input))
          change(empty());
        await queryClient.invalidateQueries({ queryKey: trpc.event.pathKey() });
      },
    }),
  );
  return (
    <form
      className="card"
      aria-label="创建日程"
      onSubmit={(e) => {
        e.preventDefault();
        void create.execute({ ...draftRef.current });
      }}
    >
      <h2>创建日程</h2>
      <p>全团队可见，不要放保密资料</p>
      <fieldset disabled={create.isPending}>
        <EventFields
          value={draft}
          participantListLabel="新建日程的参与人"
          change={(patch) => change({ ...draftRef.current, ...patch })}
        />
        <button type="submit" disabled={!draft.title.trim()}>
          创建日程
        </button>
      </fieldset>
      <CommandError command={create} />
    </form>
  );
}
function Occurrence({
  event,
  occurrence,
  participant,
}: {
  event: Event;
  occurrence: Event['occurrences'][number];
  participant: boolean;
}) {
  const trpc = useTRPC();
  const command = useCommand(
    trpc.event.setOccurrenceState.mutationOptions({
      onSuccess: () =>
        queryClient.invalidateQueries({ queryKey: trpc.event.pathKey() }),
    }),
  );
  return (
    <li data-date={occurrence.date}>
      <span>{occurrence.date}</span> · {event.startTime.slice(0, 5)}—
      {event.endTime.slice(0, 5)}
      {participant && (
        <>
          <p>
            {
              { pending: '待处理', done: '已处理', dismissed: '已忽略' }[
                occurrence.state
              ]
            }
          </p>
          {(['done', 'dismissed'] as const)
            .filter((state) => state !== occurrence.state)
            .map((state) => (
              <button
                key={state}
                type="button"
                disabled={command.isPending}
                onClick={() =>
                  void command.execute({
                    eventId: event.id,
                    date: occurrence.date,
                    expectedVersion: occurrence.version,
                    state,
                  })
                }
              >
                {state === 'done' ? '已处理' : '忽略'}
              </button>
            ))}
          <CommandError command={command} />
        </>
      )}
    </li>
  );
}
function EventCard({
  event,
  viewerId,
  editable = false,
  participantListLabel = '日程参与人',
  draft = null,
  changeDraft,
}: {
  event: Event;
  viewerId: string;
  editable?: boolean;
  participantListLabel?: string;
  draft?: Draft | null;
  changeDraft?: ChangeDraft;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const [reloadError, setReloadError] = useState('');
  const [reloading, setReloading] = useState(false);
  const [showError, setShowError] = useState(true);
  const update = useCommand(
    trpc.event.update.mutationOptions({
      onSuccess: async (after, input) => {
        const { id: _, expectedVersion, ...saved } = input;
        changeDraft?.((current) => {
          if (!current || current.version !== expectedVersion) return current;
          return JSON.stringify(current.fields) === JSON.stringify(saved)
            ? null
            : { ...current, version: after.version };
        });
        await queryClient.invalidateQueries({ queryKey: trpc.event.pathKey() });
      },
    }),
  );
  const cancel = useCommand(
    trpc.event.cancel.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: trpc.event.pathKey() });
      },
    }),
  );
  async function reload() {
    setReloadError('');
    setReloading(true);
    try {
      const latest = (
        await client.event.listRange.query({
          ...weekOf(event.occurrences[0]?.date ?? event.startDate),
          id: event.id,
        })
      ).items[0];
      if (!latest) throw new Error('未读取日程');
      changeDraft?.(() => ({
        fields: fieldsOf(latest),
        version: latest.version,
      }));
      setShowError(false);
      await queryClient.invalidateQueries({ queryKey: trpc.event.pathKey() });
    } catch (error) {
      setReloadError(commandMessage(error));
    } finally {
      setReloading(false);
    }
  }
  return (
    <article className="card" data-event-id={event.id}>
      <h3>{event.title}</h3>
      <p>{event.location}</p>
      {event.meetingUrl && (
        <p>
          <a href={event.meetingUrl} target="_blank" rel="noreferrer">
            打开会议链接
          </a>
        </p>
      )}
      <p className="feedback-text">{event.description}</p>
      <p>
        {event.recurrence === 'weekly'
          ? `每周重复${event.recurrenceEnd ? `，至 ${event.recurrenceEnd}（含当天）` : ''}`
          : '不重复'}
      </p>
      <p>
        参与人：
        {event.participants.map((p) => p.displayName).join('、') || '无'}
      </p>
      <ul>
        {event.occurrences.map((occurrence) => (
          <Occurrence
            key={occurrence.date}
            event={event}
            occurrence={occurrence}
            participant={event.participants.some((p) => p.userId === viewerId)}
          />
        ))}
      </ul>
      {editable && (
        <>
          {draft ? (
            <form
              aria-label="编辑日程"
              onSubmit={(e) => {
                e.preventDefault();
                setShowError(true);
                void update.execute({
                  id: event.id,
                  expectedVersion: draft.version,
                  ...draft.fields,
                });
              }}
            >
              <fieldset disabled={update.isPending || reloading}>
                <EventFields
                  value={draft.fields}
                  names={event.participants}
                  participantListLabel={participantListLabel}
                  change={(patch) =>
                    changeDraft?.((current) =>
                      current
                        ? {
                            ...current,
                            fields: { ...current.fields, ...patch },
                          }
                        : null,
                    )
                  }
                />
                <button type="submit">保存日程</button>
                <button type="button" onClick={() => void reload()}>
                  重载日程
                </button>
                <button type="button" onClick={() => changeDraft?.(() => null)}>
                  放弃编辑
                </button>
              </fieldset>
              {showError && <CommandError command={update} />}
              {reloadError && <p role="alert">{reloadError}</p>}
            </form>
          ) : (
            <button
              type="button"
              onClick={() => {
                setShowError(false);
                changeDraft?.(() => ({
                  fields: fieldsOf(event),
                  version: event.version,
                }));
              }}
            >
              编辑日程
            </button>
          )}
          <button
            type="button"
            disabled={cancel.isPending || update.isPending}
            onClick={() =>
              void cancel.execute({
                id: event.id,
                expectedVersion: event.version,
              })
            }
          >
            取消日程
          </button>
          <CommandError command={cancel} />
        </>
      )}
    </article>
  );
}
export function TodayEvents({ viewerId }: { viewerId: string }) {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<string>();
  const today = useQuery(
    trpc.event.today.queryOptions(
      { limit: 10, cursor },
      { refetchInterval: 60_000 },
    ),
  );

  return (
    <section aria-label="今日日程">
      <h2>今日日程</h2>
      <a href="#/calendar">查看团队日程</a>
      {today.error && <p role="alert">{commandMessage(today.error)}</p>}
      {today.isPending && <p role="status">正在读取今日日程</p>}
      {today.data?.items.length === 0 && <p>今天没有日程</p>}
      {today.data?.items.map((event) => (
        <EventCard key={event.id} event={event} viewerId={viewerId} />
      ))}
      {cursor && (
        <button
          aria-label="今日日程：回到第一页"
          type="button"
          onClick={() => setCursor(undefined)}
        >
          回到第一页
        </button>
      )}
      {today.data?.nextCursor && (
        <button
          aria-label="今日日程：下一页"
          type="button"
          disabled={today.isFetching}
          onClick={() => setCursor(today.data.nextCursor ?? undefined)}
        >
          下一页
        </button>
      )}
    </section>
  );
}
export function CalendarPage({
  viewerId,
  admin,
}: {
  viewerId: string;
  admin: boolean;
}) {
  const trpc = useTRPC();
  const [date, setDate] = useState(shanghaiToday);
  const [cursor, setCursor] = useState<string>();
  const [drafts, setDrafts] = useState<Record<string, Draft | null>>({});
  const draftRef = useRef(drafts);
  function changeDraft(id: string, change: Parameters<ChangeDraft>[0]) {
    const next = {
      ...draftRef.current,
      [id]: change(draftRef.current[id] ?? null),
    };
    draftRef.current = next;
    setDrafts(next);
  }
  const range = weekOf(date);
  const query = useQuery(
    trpc.event.listRange.queryOptions(
      {
        ...range,
        cursor,
        limit: 10,
      },
      { refetchInterval: 60_000 },
    ),
  );
  return (
    <>
      <PageHeader title="日程" />
      <div className="compose-grid">
        <CreateEvent />
        <section aria-label="团队周日程">
          <h2>团队周日程</h2>
          <Field
            label="查看日期"
            type="date"
            required
            value={date}
            onChange={(e) => {
              if (e.target.value) {
                setDate(e.target.value);
                setCursor(undefined);
              }
            }}
          />
          <p>
            周日开始：{range.from} 至 {range.to}
          </p>
          <button
            type="button"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            刷新日程
          </button>
          {query.error && <p role="alert">{commandMessage(query.error)}</p>}
          {query.isPending && <p role="status">正在读取日程</p>}
          {query.data?.items.length === 0 && <p>本周没有日程</p>}
          {query.data?.items.map((event, index) => (
            <EventCard
              key={event.id}
              event={event}
              viewerId={viewerId}
              editable={admin || event.createdBy === viewerId}
              participantListLabel={`第 ${index + 1} 项日程的参与人`}
              draft={drafts[event.id]}
              changeDraft={(change) => changeDraft(event.id, change)}
            />
          ))}
          {cursor && (
            <button
              aria-label="团队周日程：回到第一页"
              type="button"
              onClick={() => setCursor(undefined)}
            >
              回到第一页
            </button>
          )}
          {query.data?.nextCursor && (
            <button
              aria-label="团队周日程：下一页"
              type="button"
              disabled={query.isFetching}
              onClick={() => setCursor(query.data.nextCursor ?? undefined)}
            >
              下一页
            </button>
          )}
        </section>
      </div>
    </>
  );
}
