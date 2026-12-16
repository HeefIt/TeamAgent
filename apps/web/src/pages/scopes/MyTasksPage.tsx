import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { itemStatuses, itemTypes } from './shared.js';

type Status = keyof typeof itemStatuses;

export function MyTasksPage() {
  const trpc = useTRPC();
  const [status, setStatus] = useState<Status | ''>('');
  const [recheck, setRecheck] = useState(false);
  const [pages, setPages] = useState<string[]>([]);
  const tasks = useQuery(
    trpc.workItem.mine.queryOptions({
      limit: 20,
      cursor: pages.at(-1),
      status: status || undefined,
      needsRecheck: recheck || undefined,
    }),
  );
  const data = tasks.error ? undefined : tasks.data;
  const next = data?.nextCursor;
  return (
    <section aria-label="我的任务">
      <div className="page-heading">
        <h1>我的任务</h1>
        <button
          type="button"
          className="text-action"
          disabled={tasks.isFetching}
          onClick={() => void tasks.refetch()}
        >
          刷新任务
        </button>
      </div>
      <div className="task-sheet">
        <div className="task-filters">
          <select
            aria-label="任务状态"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as Status | '');
              setPages([]);
            }}
          >
            <option value="">全部状态</option>
            {Object.entries(itemStatuses).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          <label className="inline">
            <input
              type="checkbox"
              checked={recheck}
              onChange={(e) => {
                setRecheck(e.target.checked);
                setPages([]);
              }}
            />
            仅待重新确认
          </label>
        </div>
        {tasks.isPending && <p role="status">正在读取任务</p>}
        {tasks.error && <p role="alert">{commandMessage(tasks.error)}</p>}
        {data && !data.items.length && (
          <p className="muted">
            {status || recheck || pages.length
              ? '没有符合条件的任务'
              : '暂无参与的任务'}
          </p>
        )}
        <div className="task-columns" aria-hidden="true">
          <span>工作项</span>
          <span>类型</span>
          <span>状态</span>
          <span>计划到期</span>
          <span>关联</span>
        </div>
        <ul className="task-list">
          {data?.items.map((item) => (
            <li key={item.id}>
              <div>
                <a href={`#/workitems/${item.id}`}>{item.title}</a>
                {item.needsRecheck && (
                  <span className="recheck">待重新确认</span>
                )}
              </div>
              <span>{itemTypes[item.type]}</span>
              <span>{itemStatuses[item.status]}</span>
              <span>
                {item.plannedDue && (
                  <time dateTime={item.plannedDue}>截止 {item.plannedDue}</time>
                )}
              </span>
              <a
                href={`#/scopes/${item.scopeId}`}
                aria-label={`${item.title}：查看所属项目或版本`}
              >
                所属项目或版本
              </a>
            </li>
          ))}
        </ul>
        {(pages.length > 0 || next) && (
          <div className="task-paging">
            {pages.length > 0 && (
              <button
                type="button"
                disabled={tasks.isFetching}
                onClick={() => setPages(pages.slice(0, -1))}
              >
                上一页
              </button>
            )}
            <span>第 {pages.length + 1} 页</span>
            {next && (
              <button
                type="button"
                disabled={tasks.isFetching}
                onClick={() => setPages([...pages, next])}
              >
                下一页
              </button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
