import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { baselineKinds, effectiveDate } from './BaselinePanel.js';
import { useUserNames } from './shared.js';

const actions: Record<string, string> = {
  'scope.create': '创建项目或版本',
  'scope.update': '修改范围资料',
  'scope.changeRootOwner': '更换根负责人',
  'scope.activate': '启用',
  'scope.close': '结项',
  'scope.cancel': '取消',
  'scope.setExternalAi': '调整资料外发设置',
  'delegation.create': '指定代理',
  'delegation.end': '结束代理',
  'baseline.confirm': '确认初始基线',
  'baseline.writeVersion': '更新基线',
  'delivery.publishRelease': '发布版本',
  'delivery.recordDelivery': '登记交付',
};
const roles: Record<string, string> = {
  admin: '管理员',
  root_owner: '根负责人',
  delegate: '代理人',
  team_manager: '团队管理者',
  member: '成员',
  business: '商务',
  self: '本人',
  owner: '负责人',
  acceptance_owner: '验收负责人',
  group_leader: '组长',
  confirmer: '确认人',
  ancestor_owner: '上级工作项负责人',
};
function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object'
    ? (value as Record<string, unknown>)
    : {};
}

export function ScopeHistory({
  id,
  kind,
}: {
  id: string;
  kind: 'project' | 'release';
}) {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<string>();
  const query = useQuery(trpc.scope.history.queryOptions({ id, cursor }));
  const title = kind === 'project' ? '项目历史' : '版本历史';
  const items = query.data?.items ?? [];
  const names = useUserNames(
    items.flatMap((event) =>
      [
        fields(event.before).rootOwnerId,
        fields(event.after).rootOwnerId,
        fields(event.after).delegateId,
      ].filter((v): v is string => typeof v === 'string'),
    ),
  );
  return (
    <section className="card" aria-label={title}>
      <h2>{title}</h2>
      {query.error ? (
        <>
          <p role="alert">{commandMessage(query.error)}</p>
          <button
            type="button"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            重新读取历史
          </button>
        </>
      ) : query.isPending ? (
        <p role="status">正在读取历史</p>
      ) : (
        <>
          {!items.length && <p>暂无历史记录</p>}
          <ol>
            {items.map((event) => {
              const before = fields(event.before),
                after = fields(event.after);
              return (
                <li key={event.id}>
                  <strong>
                    {event.objectType === 'baseline_version' &&
                    after.kind === 'change'
                      ? baselineKinds.change
                      : (actions[event.action] ?? '更新范围记录')}
                  </strong>
                  {event.objectType === 'baseline_version' &&
                    typeof after.versionNo === 'number' &&
                    `（第 ${after.versionNo} 版）`}
                  {' · '}
                  {event.actorName ?? '系统'}
                  {event.actingAs &&
                    roles[event.actingAs] &&
                    `（${roles[event.actingAs]}）`}{' '}
                  · {effectiveDate(event.createdAt)}
                  {event.action === 'scope.changeRootOwner' &&
                    typeof before.rootOwnerId === 'string' &&
                    typeof after.rootOwnerId === 'string' && (
                      <div>
                        {names.name(before.rootOwnerId)} →{' '}
                        {names.name(after.rootOwnerId)}
                      </div>
                    )}
                  {event.objectType === 'delegation' &&
                    typeof after.delegateId === 'string' && (
                      <div>
                        代理人：{names.name(after.delegateId)}
                        {typeof after.validFrom === 'string' &&
                          typeof after.validTo === 'string' &&
                          `（${after.validFrom} 至 ${after.validTo}）`}
                      </div>
                    )}
                  {event.reason && <div>原因：{event.reason}</div>}
                </li>
              );
            })}
          </ol>
        </>
      )}
      {cursor && (
        <button
          type="button"
          disabled={query.isFetching}
          onClick={() => setCursor(undefined)}
        >
          回到最新记录
        </button>
      )}
      {!query.error && query.data?.nextCursor && (
        <button
          type="button"
          disabled={query.isFetching}
          onClick={() => setCursor(query.data?.nextCursor ?? undefined)}
        >
          查看更早记录
        </button>
      )}
    </section>
  );
}
