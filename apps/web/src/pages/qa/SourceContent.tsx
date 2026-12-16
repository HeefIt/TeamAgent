import { useQuery } from '@tanstack/react-query';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPCClient } from '../../trpc.js';

// 引用标题的日期只作检索条件。只有当前权限返回的同一 ID 才能作为依据。
export function SourceContent({
  source,
}: {
  source: { id: string; type: string; title: string };
}) {
  const client = useTRPCClient();
  const { id, type, title } = source;
  const date = title.match(/^(\d{4}-\d{2}-\d{2}) (?:日报|周计划)$/)?.[1];
  const supported = !!date && (type === 'record' || type === 'weekly_plan');
  const result = useQuery({
    queryKey: ['citation', type, id, date],
    enabled: supported,
    gcTime: 0,
    retry: false,
    refetchInterval: 30000,
    queryFn: async ({ signal }) => {
      if (!date) return null;
      let cursor: string | undefined;
      do {
        if (type === 'record') {
          const page = await client.record.list.query(
            { dateFrom: date, dateTo: date, cursor, limit: 50 },
            { signal },
          );
          const row = page.items.find((r) => r.id === id);
          if (row) return { kind: 'record' as const, row };
          cursor = page.nextCursor ?? undefined;
        } else {
          const page = await client.plan.listWeek.query(
            { weekStart: date, cursor, limit: 50 },
            { signal },
          );
          const plan = page.items.find((p) => p.id === id);
          if (plan) return { kind: 'plan' as const, plan };
          cursor = page.nextCursor ?? undefined;
        }
      } while (cursor);
      return null;
    },
  });
  if (!supported)
    return <p className="muted">该引用没有可直接打开的详情链接。</p>;
  if (result.error)
    return (
      <p role="alert">
        {commandMessage(result.error)}{' '}
        <button type="button" onClick={() => void result.refetch()}>
          重试
        </button>
      </p>
    );
  if (result.isPending || result.isFetching)
    return <p role="status">正在核对原始资料</p>;
  if (result.data?.kind === 'record') {
    const { row } = result.data;
    return (
      <>
        <p className="muted">
          {row.workDate}
          {row.hours !== null && ` · ${row.hours} h`}
        </p>
        <p className="feedback-text">{row.doneText}</p>
        {row.problemText && <p>问题　{row.problemText}</p>}
        {row.nextText && <p>下一步　{row.nextText}</p>}
        <a href={`#/records/feedback/${row.ownerId}/${row.workDate}/${row.id}`}>
          查看记录反馈
        </a>
      </>
    );
  }
  if (result.data?.kind === 'plan')
    return (
      <>
        <p className="feedback-text">{result.data.plan.detail}</p>
        <a href={`#/weekly?date=${date}`}>查看周计划</a>
      </>
    );
  return <p className="muted">当前无权查看或原始资料已不可用。</p>;
}
