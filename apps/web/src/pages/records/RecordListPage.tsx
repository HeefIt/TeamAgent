import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { RecordTarget } from './RecordRow.js';

export function RecordListPage({ ownerId }: { ownerId: string }) {
  const trpc = useTRPC();
  const [dateFrom, setDateFrom] = useState('');
  const [dateTo, setDateTo] = useState('');
  const [cursor, setCursor] = useState<string>();
  const valid = !dateFrom || !dateTo || dateFrom <= dateTo;
  const list = useQuery(
    trpc.record.list.queryOptions(
      {
        ownerId,
        dateFrom: dateFrom || undefined,
        dateTo: dateTo || undefined,
        cursor,
        limit: 20,
      },
      { enabled: valid },
    ),
  );
  return (
    <>
      <PageHeader title="记录列表" />
      <div className="filter-bar">
        <Field
          label="开始日期"
          type="date"
          value={dateFrom}
          onChange={(e) => {
            setDateFrom(e.target.value);
            setCursor(undefined);
          }}
        />
        <Field
          label="结束日期"
          type="date"
          value={dateTo}
          onChange={(e) => {
            setDateTo(e.target.value);
            setCursor(undefined);
          }}
        />
        <button
          type="button"
          disabled={!valid || list.isFetching}
          onClick={() => void list.refetch()}
        >
          刷新列表
        </button>
      </div>{' '}
      {!valid && <p role="alert">开始日期不能晚于结束日期</p>}
      {valid && list.isPending && <p role="status">正在读取记录列表</p>}
      {valid && list.error && <p role="alert">{commandMessage(list.error)}</p>}
      {valid &&
        list.data?.items.map((record) => (
          <article className="card record-row" key={record.id}>
            <h2>
              {record.workDate} · <RecordTarget record={record} />
            </h2>
            <a href={`#/records/feedback/${ownerId}/${record.workDate}`}>
              查看工作反馈
            </a>
            {record.late && <p>补交</p>}
            <dl>
              {(
                [
                  ['做了什么', record.doneText],
                  ['进展', record.progressText],
                  ['成果', record.outputText],
                  ['问题', record.problemText],
                  ['所需协助', record.helpText],
                  ['下一步', record.nextText],
                  ['工时', record.hours === null ? '' : String(record.hours)],
                ] as const
              )
                .filter(([, value]) => value !== '')
                .map(([label, value]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value}</dd>
                  </div>
                ))}
            </dl>
          </article>
        ))}
      {valid && list.data?.items.length === 0 && <p>暂无符合条件的记录</p>}
      <div className="actions">
        {cursor && (
          <button
            type="button"
            disabled={list.isFetching}
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {valid && list.data?.nextCursor && (
          <button
            type="button"
            disabled={list.isFetching}
            onClick={() => setCursor(list.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </>
  );
}
