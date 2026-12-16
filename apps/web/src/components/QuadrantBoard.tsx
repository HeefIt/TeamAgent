import { useQuery, useQueryClient } from '@tanstack/react-query';
import type {
  Quadrant,
  QuadrantCell,
} from '../../../api/src/modules/quadrant/schema.js';
import { commandMessage, useCommand } from '../lib/useCommand.js';
import { useTRPC } from '../trpc.js';
import { AiPanel } from './AiPanel.js';

const quadrants = [
  { value: 'important_urgent', label: '重要且紧急' },
  { value: 'important', label: '重要不紧急' },
  { value: 'urgent', label: '紧急不重要' },
  { value: 'neither', label: '不重要不紧急' },
] as const;
const taskDragType = 'application/x-teamhub-quadrant-task';

export function QuadrantBoard({ date }: { date: string }) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const queryKey = trpc.quadrant.my.queryKey({ date });
  const refresh = () => client.invalidateQueries({ queryKey });
  const query = useQuery(
    trpc.quadrant.my.queryOptions(
      { date },
      {
        refetchInterval: (query) =>
          query.state.data?.state === 'pending' ? 5_000 : 60_000,
      },
    ),
  );
  const place = useCommand(
    trpc.quadrant.place.mutationOptions({ onSuccess: refresh }),
  );
  const respond = useCommand(
    trpc.quadrant.respond.mutationOptions({ onSuccess: refresh }),
  );
  const regenerate = useCommand(
    trpc.quadrant.regenerate.mutationOptions({ onSuccess: refresh }),
  );
  const data = query.data;
  const busy = place.isPending || respond.isPending || regenerate.isPending;
  const errors = [
    ...new Set(
      [
        query.error ? commandMessage(query.error) : null,
        place.error,
        respond.error,
        regenerate.error,
      ].filter((error) => error !== null),
    ),
  ];

  function move(item: QuadrantCell, quadrant: Quadrant) {
    if (
      !data ||
      busy ||
      (item.quadrant === quadrant && item.source === 'member' && !item.hint)
    )
      return;
    void place.execute({
      workItemId: item.workItemId,
      quadrant,
      expectedVersion: data.placementVersions[item.workItemId] ?? 0,
    });
  }

  function taskCard(item: QuadrantCell) {
    return (
      <li key={item.workItemId} className="quadrant-task">
        {/* biome-ignore lint/a11y/noStaticElementInteractions: 菜单为键盘和触屏提供相同的放置操作。 */}
        <div
          draggable={!busy}
          onDragStart={(event) => {
            event.dataTransfer.setData(taskDragType, item.workItemId);
            event.dataTransfer.effectAllowed = 'move';
          }}
        >
          <a href={`#/workitems/${item.workItemId}`}>
            <strong>{item.title}</strong>
          </a>
          {item.due && <p>截止日期 {item.due}</p>}
          {item.source === 'member' && <p>本人安排</p>}
          {item.reason && <p>AI 建议理由：{item.reason}</p>}
          {item.waitingOn.length > 0 && (
            <p>
              等待前置任务：
              {item.waitingOn
                .map((ref) => `${ref.title}（${ref.ownerName}）`)
                .join('、')}
            </p>
          )}
          {item.hint && <p>{item.hint}</p>}
        </div>
        <select
          aria-label={`${item.title}的位置`}
          value={item.quadrant ?? ''}
          disabled={busy}
          onChange={(event) => {
            const target = quadrants.find(
              ({ value }) => value === event.currentTarget.value,
            );
            if (target) move(item, target.value);
          }}
        >
          <option value="" disabled>
            选择象限
          </option>
          {quadrants.map(({ value, label }) => (
            <option key={value} value={value}>
              {label}
            </option>
          ))}
        </select>
        {item.quadrant && (item.source === 'ai' || item.hint) && (
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              if (item.quadrant) move(item, item.quadrant);
            }}
          >
            确认当前位置
          </button>
        )}
      </li>
    );
  }

  const ordered = (data?.cells ?? [])
    .flatMap((item) =>
      item.order === null ? [] : [{ ...item, order: item.order }],
    )
    .sort((a, b) => a.order - b.order);
  const unplaced = data?.cells.filter((item) => item.quadrant === null) ?? [];
  return (
    <section className="quadrant-board" aria-label="四象限">
      <h2>四象限</h2>
      {errors.length > 0 && (
        <div role="alert">
          {errors.map((error) => (
            <p key={error}>{error}</p>
          ))}
          <button
            type="button"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            刷新四象限
          </button>
        </div>
      )}
      {!data && !query.error && <p role="status">正在读取四象限</p>}
      {data && (
        <>
          <div className="quadrant-grid">
            {quadrants.map(({ value, label }) => (
              <section
                className="card quadrant-cell"
                aria-label={label}
                key={value}
                onDragOver={(event) => {
                  if (busy || !event.dataTransfer.types.includes(taskDragType))
                    return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                }}
                onDrop={(event) => {
                  if (!event.dataTransfer.types.includes(taskDragType)) return;
                  event.preventDefault();
                  const id = event.dataTransfer.getData(taskDragType);
                  const item = data.cells.find(
                    (cell) => cell.workItemId === id,
                  );
                  if (item) move(item, value);
                }}
              >
                <h3>
                  {label}{' '}
                  <span className="muted">
                    {data.cells.filter((c) => c.quadrant === value).length}
                  </span>
                </h3>
                <ul>
                  {data.cells
                    .filter((item) => item.quadrant === value)
                    .map(taskCard)}
                </ul>
              </section>
            ))}
          </div>
          {unplaced.length > 0 && (
            <section aria-label="待安排任务">
              <h3>待安排任务</h3>
              <ul>{unplaced.map(taskCard)}</ul>
            </section>
          )}
          <AiPanel state={data.state} subject="工作顺序建议">
            {data.excludedScopeCount > 0 && (
              <p>有 {data.excludedScopeCount} 个项目未纳入</p>
            )}
            {data.nextWorkDate && data.state !== 'paused' && (
              <p>下一个工作日 {data.nextWorkDate}</p>
            )}
            {ordered.length > 0 && (
              <ol aria-label="推荐顺序">
                {ordered.map((item) => (
                  <li key={item.workItemId}>
                    {item.title}
                    {item.prep && '（准备工作）'}
                  </li>
                ))}
              </ol>
            )}
            {data.response && (
              <p>
                {
                  {
                    accepted: '已接受建议',
                    adjusted: '已记录调整',
                    rejected: '已记录反馈',
                  }[data.response]
                }
              </p>
            )}
            {data.runId &&
              !data.response &&
              (['accepted', 'adjusted', 'rejected'] as const).map(
                (response) => (
                  <button
                    key={response}
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (data.runId)
                        void respond.execute({
                          forDate: date,
                          response,
                          expectedRunId: data.runId,
                        });
                    }}
                  >
                    {
                      {
                        accepted: '接受建议',
                        adjusted: '确认调整',
                        rejected: '拒绝建议',
                      }[response]
                    }
                  </button>
                ),
              )}
            {data.canRegenerate && (
              <button
                type="button"
                disabled={busy || data.state === 'pending'}
                onClick={() => void regenerate.execute({ forDate: date })}
              >
                {data.runId || data.state === 'failed'
                  ? '重新生成建议'
                  : '生成建议'}
              </button>
            )}
          </AiPanel>
        </>
      )}
    </section>
  );
}
