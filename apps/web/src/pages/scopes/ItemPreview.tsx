import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Status } from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { itemStatuses, itemTypes, progressText } from './shared.js';
export function ItemPreview({ id, owner }: { id: string; owner: string }) {
  const trpc = useTRPC();
  const item = useQuery(
    trpc.workItem.get.queryOptions(
      { id },
      { gcTime: 0, trpc: { abortOnUnmount: true } },
    ),
  );
  const dependencies = useQuery(
    trpc.dependency.listFor.queryOptions(
      { workItemId: id },
      { enabled: item.isSuccess, gcTime: 0, trpc: { abortOnUnmount: true } },
    ),
  );
  const [cursor, setCursor] = useState<string>();
  const related = useQuery(
    trpc.record.list.queryOptions(
      { workItemId: id, limit: 5, cursor },
      { enabled: item.isSuccess, gcTime: 0, trpc: { abortOnUnmount: true } },
    ),
  );
  if (item.error)
    return (
      <p role="alert">
        {commandMessage(item.error)}{' '}
        <button type="button" onClick={() => void item.refetch()}>
          重试
        </button>
      </p>
    );
  if (item.isPending || item.data.id !== id)
    return <p role="status">正在读取工作项</p>;
  const data = item.data;
  return (
    <>
      <h3>
        {data.title} <Status>{itemStatuses[data.status]}</Status>
      </h3>
      <dl>
        <dt>类型</dt>
        <dd>{itemTypes[data.type]}</dd>
        <dt>负责人</dt>
        <dd>{owner}</dd>
        <dt>计划到期</dt>
        <dd>{data.plannedDue ?? '未设置'}</dd>
        <dt>进度</dt>
        <dd>{progressText(data.progress)}</dd>
      </dl>
      {data.description && <p className="feedback-text">{data.description}</p>}
      <h3>前置依赖</h3>
      {dependencies.error ? (
        <p role="alert">
          {commandMessage(dependencies.error)}{' '}
          <button type="button" onClick={() => void dependencies.refetch()}>
            重新读取
          </button>
        </p>
      ) : dependencies.isPending ? (
        <p role="status">正在读取依赖</p>
      ) : dependencies.data.upstreams.length ? (
        dependencies.data.upstreams.map((d) => (
          <p key={d.id}>
            {d.item.canOpen ? (
              <a href={`#/workitems/${d.item.id}`}>{d.item.title}</a>
            ) : (
              d.item.title
            )}{' '}
            {d.blocked && <Status tone="danger">阻塞</Status>}{' '}
            {d.reviewPending && '待复核'}
          </p>
        ))
      ) : (
        <p className="muted">暂无前置依赖</p>
      )}
      <h3>关联工作记录</h3>
      {related.isPending ? (
        <p role="status">正在读取工作记录</p>
      ) : related.error ? (
        <p role="alert">
          {commandMessage(related.error)}{' '}
          <button type="button" onClick={() => void related.refetch()}>
            重试
          </button>
        </p>
      ) : related.data.items.length ? (
        related.data.items.map((row) => (
          <p key={row.id}>
            <a
              href={`#/records/feedback/${row.ownerId}/${row.workDate}/${row.id}`}
            >
              {row.workDate}
            </a>{' '}
            {row.hours !== null && `${row.hours} h`}{' '}
            {row.doneText.slice(0, 180)}
          </p>
        ))
      ) : (
        <p className="muted">暂无可见记录</p>
      )}
      <div className="actions">
        {cursor && (
          <button type="button" onClick={() => setCursor(undefined)}>
            回到首批记录
          </button>
        )}
        {related.isSuccess && related.data.nextCursor && (
          <button
            type="button"
            onClick={() => setCursor(related.data.nextCursor ?? undefined)}
          >
            下一批记录
          </button>
        )}
      </div>
      <div className="actions">
        <a className="primary-link" href={`#/workitems/${id}`}>
          打开独立详情
        </a>
        {data.type === 'task' && (
          <a href={`#/records?task=${id}`}>去填该项工作记录</a>
        )}
      </div>
    </>
  );
}
