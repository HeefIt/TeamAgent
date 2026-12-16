import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { itemStatuses, itemTypes, useUserNames } from './shared.js';

const actions: Record<string, string> = {
  'workItem.create': '创建工作项',
  'workItem.update': '修改工作项',
  'workItem.setStatus': '修改状态',
  'workItem.cancel': '取消工作项',
  'workItem.confirmRecheck': '完成复核',
  'workItem.move': '移动工作项',
};
const fields: Record<string, string> = {
  title: '标题',
  description: '说明',
  type: '类型',
  ownerId: '负责人',
  acceptanceOwnerId: '验收负责人',
  parentId: '父工作项',
  scopeId: '所属项目或版本',
  plannedStart: '计划开始',
  plannedDue: '计划到期',
  status: '状态',
  priority: '优先级',
  estimateHours: '预估工时',
  domainId: '领域',
  isExternalCommitment: '对外承诺',
  needsRecheck: '需复核',
  cancelReason: '取消原因',
  replacedById: '替代工作项',
  collaborators: '协作者',
  resourceNeeds: '资源需求',
  doneAt: '完成时间',
};
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function WorkItemHistory({
  id,
  onClose,
}: {
  id: string;
  onClose: () => void;
}) {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<string>();
  const history = useQuery(
    trpc.workItem.history.queryOptions({ id, cursor, limit: 20 }),
  );
  const ids =
    history.data?.items.flatMap((event) => [
      event.actorId,
      ...[event.before, event.after].flatMap((value) => {
        const row = record(value);
        const collaboratorIds = Array.isArray(row.collaborators)
          ? row.collaborators.map((value) => record(value).userId)
          : [];
        return [row.ownerId, row.acceptanceOwnerId, ...collaboratorIds].filter(
          (value): value is string => typeof value === 'string',
        );
      }),
    ]) ?? [];
  const names = useUserNames(ids);
  function format(key: string, value: unknown): string {
    if (value == null || value === '') return '无';
    if (Array.isArray(value)) {
      if (value.length === 0) return '无';
      if (key === 'collaborators')
        return value
          .map((item) => names.name(String(record(item).userId)))
          .join('、');
      if (key === 'resourceNeeds')
        return value
          .map((item) => {
            const need = record(item);
            return `${String(need.kind)}${need.description ? `（${String(need.description)}）` : ''}`;
          })
          .join('、');
    }
    if (key === 'ownerId' || key === 'acceptanceOwnerId')
      return names.name(String(value));
    if (key === 'status' && typeof value === 'string')
      return itemStatuses[value as keyof typeof itemStatuses] ?? '未知状态';
    if (key === 'type' && typeof value === 'string')
      return itemTypes[value as keyof typeof itemTypes] ?? '未知类型';
    if (typeof value === 'boolean') return value ? '是' : '否';
    if (key === 'doneAt')
      return new Date(String(value)).toLocaleString('zh-CN', {
        timeZone: 'Asia/Shanghai',
        hour12: false,
      });
    return typeof value === 'object' ? '资料不可用' : String(value);
  }
  return (
    <section className="card" aria-label="工作项历史">
      <h2>工作项历史</h2>
      <button type="button" onClick={onClose}>
        关闭历史
      </button>
      {history.isPending && <p role="status">正在读取历史</p>}
      {history.error && <p role="alert">{commandMessage(history.error)}</p>}
      {names.error && <p role="alert">{commandMessage(names.error)}</p>}
      <ol>
        {history.data?.items.map((event) => {
          const before = record(event.before);
          const after = record(event.after);
          return (
            <li key={event.id}>
              <p>
                {names.name(event.actorId)} ·{' '}
                {actions[event.action] ?? '调整工作项'} ·{' '}
                {new Date(event.createdAt).toLocaleString('zh-CN', {
                  timeZone: 'Asia/Shanghai',
                  hour12: false,
                })}
              </p>
              <ul>
                {Object.entries(fields)
                  .filter(
                    ([key]) =>
                      JSON.stringify(before[key]) !==
                        JSON.stringify(after[key]) &&
                      !(
                        format(key, before[key]) === '无' &&
                        format(key, after[key]) === '无'
                      ),
                  )
                  .map(([key, label]) => (
                    <li key={key}>
                      {label}：{format(key, before[key])} →{' '}
                      {format(key, after[key])}
                    </li>
                  ))}
              </ul>
              {event.reason && <p>原因：{event.reason}</p>}
            </li>
          );
        })}
      </ol>
      {history.data?.items.length === 0 && <p>暂无历史记录</p>}
      <div className="actions">
        {cursor && (
          <button
            aria-label="工作项历史：回到第一页"
            type="button"
            disabled={history.isFetching}
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {history.data?.nextCursor && (
          <button
            aria-label="工作项历史：下一页"
            type="button"
            disabled={history.isFetching}
            onClick={() => setCursor(history.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </section>
  );
}
