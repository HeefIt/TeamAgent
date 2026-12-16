import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import {
  PageHeader,
  Status,
  TableFrame,
} from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { useUserNames } from '../scopes/shared.js';
import {
  RiskDialog,
  riskKinds,
  riskLevels,
  riskStatuses,
} from './RiskDialog.js';

export function RiskListPage() {
  const trpc = useTRPC();
  const [status, setStatus] = useState<keyof typeof riskStatuses | ''>('');
  const [cursor, setCursor] = useState<string>();
  const [creating, setCreating] = useState(false);
  const list = useQuery(
    trpc.risk.list.queryOptions({
      status: status || undefined,
      cursor,
      limit: 20,
    }),
  );
  const names = useUserNames(list.data?.items.map((r) => r.handlerId) ?? []);
  return (
    <>
      <PageHeader title="风险与问题" />
      <div className="filter-bar">
        <button type="button" onClick={() => setCreating(true)}>
          登记事项
        </button>
        <label>
          状态筛选
          <select
            aria-label="状态筛选"
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as typeof status);
              setCursor(undefined);
            }}
          >
            <option value="">全部状态</option>
            {Object.entries(riskStatuses).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {list.isPending && <p role="status">正在读取事项</p>}
      {list.error && <p role="alert">{commandMessage(list.error)}</p>}
      {names.error && <p role="alert">{commandMessage(names.error)}</p>}
      <TableFrame label="风险与问题">
        <thead>
          <tr>
            {[
              '事项',
              '类型',
              '等级',
              '状态',
              '处理负责人',
              '影响',
              '复查日期',
            ].map((h) => (
              <th key={h}>{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {list.isSuccess &&
            list.data.items.map((r) => (
              <tr key={r.id}>
                <td>
                  <a href={`#/risks/${r.id}`}>{r.title}</a>
                </td>
                <td>{riskKinds[r.kind]}</td>
                <td>{riskLevels[r.level]}</td>
                <td>
                  <Status>{riskStatuses[r.status]}</Status>
                </td>
                <td>{names.name(r.handlerId)}</td>
                <td>{r.impact}</td>
                <td>{r.deferredUntil ?? '—'}</td>
              </tr>
            ))}
        </tbody>
      </TableFrame>
      {list.data?.items.length === 0 && <p>暂无符合条件的事项</p>}
      {cursor && (
        <button
          type="button"
          disabled={list.isFetching}
          onClick={() => setCursor(undefined)}
        >
          回到第一页
        </button>
      )}
      {list.data?.nextCursor && (
        <button
          type="button"
          disabled={list.isFetching}
          onClick={() => setCursor(list.data?.nextCursor ?? undefined)}
        >
          下一页
        </button>
      )}
      {creating && <RiskDialog onClose={() => setCreating(false)} />}
    </>
  );
}
