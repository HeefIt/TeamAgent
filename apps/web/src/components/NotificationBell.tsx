import { useQuery } from '@tanstack/react-query';
import { useCommand } from '../lib/useCommand.js';
import { invalidateAlerts, scenarioName } from '../pages/alerts/AlertCard.js';
import { notificationTarget } from '../pages/NotificationsPage.js';
import { useTRPC } from '../trpc.js';
import { Popup } from './Popup.js';
import { CommandError } from './ui/Form.js';

// Popup 展开才挂载。只预览当前用户仍可读取的内容，打开面板不改变已读状态。
function UnreadPreview() {
  const trpc = useTRPC();
  const notices = useQuery(
    trpc.notification.list.queryOptions(
      { unreadOnly: true, limit: 3 },
      { gcTime: 0, refetchInterval: 60000 },
    ),
  );
  if (notices.error) return <p>未读通知读取失败，请进入通知中心重试。</p>;
  if (notices.isPending || !notices.isFetchedAfterMount)
    return <p role="status">正在读取通知</p>;
  return (
    <section aria-label="未读通知" className="bell-preview">
      {notices.data.items.map((n) => {
        const href = notificationTarget(
          n.kind,
          n.objectType,
          n.objectId,
          n.feedbackTarget,
          n.summaryDate,
          n.capabilityUserId,
        );
        return (
          <div key={n.id}>
            {href ? <a href={href}>{n.title}</a> : n.title}
            <time dateTime={n.createdAt}>
              {new Date(n.createdAt).toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
              })}
            </time>
          </div>
        );
      })}
    </section>
  );
}
function PendingAlerts() {
  const trpc = useTRPC();
  const alerts = useQuery(
    trpc.alert.list.queryOptions(
      { tab: 'mine', state: 'active', limit: 10 },
      { gcTime: 0, refetchInterval: 60000 },
    ),
  );
  const confirm = useCommand(
    trpc.alert.acknowledge.mutationOptions({
      onSuccess: () => invalidateAlerts(trpc),
    }),
  );
  if (alerts.error) return <p>告警读取失败，请进入告警页重试。</p>;
  if (alerts.isPending || !alerts.isFetchedAfterMount)
    return <p role="status">正在读取告警</p>;
  const items = alerts.data.items.filter((a) => a.can.acknowledge).slice(0, 3);
  return (
    <section aria-label="待确认告警" className="bell-preview">
      {items.map((a) => (
        <div key={a.id}>
          <a href={`#/alerts/${a.id}`}>
            {a.level} · {scenarioName(a)}
          </a>
          {a.scenario && a.object && <small>{a.object.title}</small>}
          <button
            type="button"
            disabled={confirm.isPending}
            onClick={() => void confirm.execute({ id: a.id })}
          >
            已收到
          </button>
        </div>
      ))}
      {!items.length && <p>进入告警页查看全部待确认事项</p>}
      <CommandError command={confirm} />
    </section>
  );
}
export function NotificationBell({ path }: { path: string }) {
  const trpc = useTRPC();
  const unread = useQuery(
    trpc.notification.unreadCount.queryOptions(undefined, {
      refetchInterval: 60_000,
    }),
  );
  const alerts = useQuery(
    trpc.alert.unacknowledgedCount.queryOptions(undefined, {
      refetchInterval: 60_000,
    }),
  );
  const items = [
    { href: '/notifications', name: '通知', state: '未读', query: unread },
    { href: '/alerts', name: '告警', state: '未确认', query: alerts },
  ].map(({ query, ...item }) => ({
    ...item,
    count: query.error
      ? '读取失败'
      : query.data === undefined
        ? '读取中'
        : query.data,
  }));
  const label = items
    .map(
      ({ name, state, count }) =>
        `${name}，${state} ${count}${typeof count === 'number' ? ' 条' : ''}`,
    )
    .join('；');
  return (
    <div className="bell">
      <Popup
        label={label}
        trigger={
          <>
            <svg
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.7"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M5.5 10a6.5 6.5 0 0 1 13 0c0 4 2 5 2 7h-17c0-2 2-3 2-7M10 20a2.5 2.5 0 0 0 4 0" />
            </svg>
            {items.some(
              ({ count }) => typeof count === 'number' && count > 0,
            ) && (
              <span className="bell-dot">
                {items.every((i) => typeof i.count === 'number')
                  ? items.reduce((n, i) => n + Number(i.count), 0)
                  : '•'}
              </span>
            )}
            {items.some(({ count }) => count === '读取失败') && (
              <span className="bell-error">!</span>
            )}
          </>
        }
      >
        <h2>通知与告警</h2>
        {items.map(({ href, name, state, count }) => (
          <div className="bell-group" key={href}>
            <a
              href={`#${href}`}
              aria-current={
                path === href || path.startsWith(`${href}/`)
                  ? 'page'
                  : undefined
              }
            >
              {name}
              {count !== 0 && (
                <span>
                  {typeof count === 'number' ? `${state} ${count}` : count}
                </span>
              )}
            </a>
            {typeof count === 'number' &&
              count > 0 &&
              (href === '/notifications' ? (
                <UnreadPreview />
              ) : (
                <PendingAlerts />
              ))}
          </div>
        ))}
      </Popup>
    </div>
  );
}
