import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';

const names: Record<string, string> = {
  users: '账号',
  tasks: '工作项',
  dailyReports: '日报',
  weeklyPlans: '周计划',
  memos: '备忘',
  events: '日程',
  dayThreads: '每日讨论',
};
const kinds: Record<string, string> = {
  unknown_field: '未知字段',
  local_modified: '已在本系统修改',
  oa_not_newer: '旧系统数据未更新',
  plan_task_missing: '计划缺少工作项',
  record_task_missing: '日报缺少工作项',
  hours_over_24: '工时超过二十四小时',
  plan_created_on_sunday: '周日创建的计划',
  event_dismissed_ignored: '未导入的日程忽略状态',
};
function Anomalies({ id }: { id: string }) {
  const trpc = useTRPC();
  const [offset, setOffset] = useState(0);
  const query = useQuery(
    trpc.importer.anomalies.queryOptions({ id, offset, limit: 20 }),
  );
  return (
    <section aria-label="批次异常">
      <h3>核对异常</h3>
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.data?.items.length === 0 && <p>无异常</p>}
      <ul>
        {query.data?.items.map((item) => (
          <li key={JSON.stringify(item)}>
            {kinds[item.kind] ?? '导入异常'} · 来源标识：{item.ref} ·{' '}
            {item.note}
          </li>
        ))}
      </ul>
      {offset > 0 && (
        <button
          aria-label="批次异常：回到第一页"
          type="button"
          onClick={() => setOffset(0)}
        >
          回到第一页
        </button>
      )}
      {query.data?.nextOffset != null && (
        <button
          aria-label="批次异常：下一页"
          type="button"
          onClick={() => setOffset(query.data?.nextOffset ?? 0)}
        >
          下一页
        </button>
      )}
    </section>
  );
}
export function ImportBatchesPage() {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<{ createdAt: string; id: string }>();
  const [selected, setSelected] = useState<string>();
  const query = useQuery(
    trpc.importer.list.queryOptions({ limit: 20, cursor }),
  );
  // 批次是不可编辑的导入历史；此页仅查询/下载，不提供整体覆盖或在线重导命令。
  return (
    <section>
      <PageHeader title="导入批次" />
      <p>
        使用命令行执行导入。这里只核对批次并下载原始归档，归档仅管理员可访问。
      </p>
      <button
        type="button"
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        刷新批次
      </button>
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.isPending && <p role="status">正在读取导入批次</p>}
      {query.data?.items.length === 0 && <p>暂无导入批次</p>}
      {query.data?.items.map((batch) => (
        <article className="card" key={batch.id}>
          <h2>
            {new Date(batch.createdAt).toLocaleString('zh-CN', {
              timeZone: 'Asia/Shanghai',
            })}
          </h2>
          <p>{batch.isSynthetic ? '合成样本' : '未标记为合成样本'}</p>
          <ul>
            {Object.entries(batch.counts).map(([name, count]) => (
              <li key={name}>
                {names[name] ?? '其他类别'}：{count}
              </li>
            ))}
          </ul>
          <div className="actions">
            <a href={`/api/attachments/${batch.attachmentId}`} download>
              下载原始归档
            </a>
            <button
              type="button"
              onClick={() =>
                setSelected(selected === batch.id ? undefined : batch.id)
              }
            >
              核对异常
            </button>
          </div>
          {selected === batch.id && <Anomalies key={batch.id} id={batch.id} />}
        </article>
      ))}
      {cursor && (
        <button
          aria-label="导入批次：回到第一页"
          type="button"
          onClick={() => setCursor(undefined)}
        >
          回到第一页
        </button>
      )}
      {query.data?.nextCursor && (
        <button
          aria-label="导入批次：下一页"
          type="button"
          disabled={query.isFetching}
          onClick={() => setCursor(query.data?.nextCursor ?? undefined)}
        >
          下一页
        </button>
      )}
    </section>
  );
}
