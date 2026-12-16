import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { CommandError } from '../components/ui/Form.js';
import { commandMessage, useCommand } from '../lib/useCommand.js';
import { queryClient, useTRPC } from '../trpc.js';

export function notificationTarget(
  kind: string,
  type: string | null,
  id: string | null,
  feedback: { ownerId: string; date: string; recordId: string | null } | null,
  summaryDate: string | null,
  capabilityUserId: string | null,
) {
  if (kind === 'alert.digest') return '#/alerts';
  if (type === 'daily_summary' && summaryDate)
    return `#/summaries/${summaryDate}`;
  if (type === 'about_data') return '#/about-data';
  if (!id) return null;
  if (type === 'alert') return `#/alerts/${encodeURIComponent(id)}`;
  if (type === 'change_request')
    return `#/change-requests/${encodeURIComponent(id)}`;
  if (type === 'risk_item') return `#/risks/${encodeURIComponent(id)}`;
  if (type === 'scope') return `#/scopes/${encodeURIComponent(id)}`;
  if (type === 'work_item') return `#/workitems/${encodeURIComponent(id)}`;
  if (type === 'memo') return '#/memos';
  if (type === 'capability' && capabilityUserId)
    return `#/capabilities/users/${encodeURIComponent(capabilityUserId)}`;
  if (type === 'event') return '#/calendar';
  if ((type === 'work_record' || type === 'day_thread') && feedback) {
    return `#/records/feedback/${encodeURIComponent(feedback.ownerId)}/${feedback.date}${feedback.recordId ? `/${encodeURIComponent(feedback.recordId)}` : ''}`;
  }
  return null;
}
export function NotificationsPage() {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<{ createdAt: string; id: string }>();
  const [unreadOnly, setUnreadOnly] = useState(false);
  const query = useQuery(
    trpc.notification.list.queryOptions(
      {
        limit: 20,
        cursor,
        unreadOnly,
      },
      { refetchInterval: 60_000, gcTime: 0 },
    ),
  );
  const read = useCommand(
    trpc.notification.markRead.mutationOptions({
      onSuccess: () =>
        queryClient.invalidateQueries({
          queryKey: trpc.notification.pathKey(),
        }),
    }),
  );
  return (
    <section className="notifications">
      <div className="page-heading">
        <h1>通知中心</h1>
        <label className="inline">
          <input
            type="checkbox"
            checked={unreadOnly}
            onChange={(e) => {
              setUnreadOnly(e.target.checked);
              setCursor(undefined);
            }}
          />
          只看未读
        </label>
        <button
          type="button"
          className="text-action"
          disabled={query.isFetching}
          onClick={() =>
            void queryClient.invalidateQueries({
              queryKey: trpc.notification.pathKey(),
            })
          }
        >
          刷新通知
        </button>
      </div>
      <CommandError command={read} />
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.isPending && <p role="status">正在读取通知</p>}
      {query.isSuccess && query.data.items.length === 0 && (
        <p className="muted">{unreadOnly ? '暂无未读通知' : '暂无通知'}</p>
      )}
      <div className="notice-list">
        {query.isSuccess &&
          query.data.items.map((row) => {
            const href = notificationTarget(
              row.kind,
              row.objectType,
              row.objectId,
              row.feedbackTarget,
              row.summaryDate,
              row.capabilityUserId,
            );
            return (
              <article
                key={row.id}
                data-read={!!row.readAt}
                data-object-id={row.objectId}
              >
                <div>
                  <p>{href ? <a href={href}>{row.title}</a> : row.title}</p>
                  <p>
                    <time dateTime={row.createdAt}>
                      {new Date(row.createdAt).toLocaleString('zh-CN', {
                        timeZone: 'Asia/Shanghai',
                      })}
                    </time>
                    {' · '}
                    <span>{row.readAt ? '已读' : '未读'}</span>
                  </p>
                </div>
                {!row.readAt && (
                  <button
                    type="button"
                    className="text-action"
                    disabled={read.isPending}
                    onClick={() =>
                      void read.execute({
                        id: row.id,
                        expectedVersion: row.version,
                      })
                    }
                  >
                    标记已读
                  </button>
                )}
              </article>
            );
          })}
      </div>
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
