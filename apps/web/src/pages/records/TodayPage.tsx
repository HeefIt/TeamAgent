import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { Activity, type ReactNode, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { Field } from '../../components/ui/Form.js';
import { PageHeader, TableFrame } from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC, useTRPCClient } from '../../trpc.js';
import { NewFeedback } from './DayFeedback.js';
import {
  emptyRecord,
  type RecordFields,
  RecordRow,
  refreshRecordAssistance,
  type SavedRecord,
} from './RecordRow.js';

type Outputs = inferRouterOutputs<AppRouter>['record'];
type Entry = {
  key: string;
  added?: boolean;
  initial: RecordFields;
  record?: SavedRecord;
};

// 其余建议只在第一次展开时挂载；再次收起保留本地未提交内容和版本。
function ExtraRow({ title, children }: { title: string; children: ReactNode }) {
  const [visited, setVisited] = useState(false);
  return (
    <details
      className="extra-row"
      onToggle={(e) => {
        if (e.currentTarget.open) setVisited(true);
      }}
    >
      <summary>{title}</summary>
      {visited && children}
    </details>
  );
}

function DayEditor({
  inline,
  workDate,
  ownerId,
  records,
  suggestions,
  refreshCount,
  onReload,
}: {
  workDate: string;
  ownerId: string;
  inline: boolean;
  records: SavedRecord[];
  suggestions?: Outputs['todaySuggestions'];
  refreshCount: number;
  onReload: (id: string) => Promise<SavedRecord | undefined>;
}) {
  const [adopted, setAdopted] = useState(
    !inline && window.location.hash === '#/records?from=plan',
  );
  const plans =
    suggestions?.previousRecords.items.filter((r) => r.nextText.trim()) ?? [];
  function suggestedRows(): Entry[] {
    return plans
      .filter(
        (p) =>
          !records.some(
            (r) =>
              r.doneText === p.nextText &&
              r.workItemId === p.workItemId &&
              r.scopeId === p.scopeId,
          ),
      )
      .map((p) => ({
        key: `plan:${p.id}`,
        initial: {
          ...emptyRecord(workDate),
          workItemId: p.workItemId,
          scopeId: p.workItemId ? null : p.scopeId,
          unplanned: p.unplanned,
          doneText: p.nextText,
        },
      }));
  }
  const [entries, setEntries] = useState<Entry[]>(() => {
    const rows: Entry[] = records.map((record) => ({
      key: record.id,
      initial: record,
      record,
    }));
    for (const task of suggestions?.tasks.items ?? []) {
      if (
        records.some((r) => r.workItemId === task.id) ||
        (!inline && plans.some((p) => p.workItemId === task.id))
      )
        continue;
      rows.push({
        key: `task:${task.id}`,
        initial: {
          ...emptyRecord(workDate),
          workItemId: task.id,
          unplanned: false,
        },
      });
    }
    if (adopted) rows.push(...suggestedRows());
    if (inline && !rows.length)
      rows.push({ key: crypto.randomUUID(), initial: emptyRecord(workDate) });
    const taskId = window.location.hash.match(
      /^[#]\/records\?task=([a-f0-9-]{36})$/i,
    )?.[1];
    if (!inline && taskId && suggestions) {
      const idx = rows.findIndex(
        (r) => r.initial.workItemId === taskId && !r.record,
      );
      if (idx >= 0) rows.splice(idx, 1);
      rows.unshift({
        key: `linked:${taskId}`,
        initial: {
          ...emptyRecord(workDate),
          workItemId: taskId,
          unplanned: false,
        },
      });
    }
    return rows;
  });
  // 保持本地行的 key；创建成功后的服务器刷新不会卸载本行或其他草稿。
  const rows: Entry[] = [
    ...entries,
    ...records
      .filter((record) => !entries.some((e) => e.record?.id === record.id))
      .map((record) => ({ key: record.id, initial: record, record })),
  ];
  const add = (
    <button
      className="add-record"
      type="button"
      onClick={(event) => {
        if (event.detail > 1) return;
        setEntries((current) => [
          ...current,
          {
            key: crypto.randomUUID(),
            added: true,
            initial: emptyRecord(workDate),
          },
        ]);
      }}
    >
      新增
    </button>
  );
  return (
    <>
      {!inline && (
        <div className="editor-heading">
          <h2>当日工作记录</h2>
          <span className="muted">离开本行或点击保存后同步</span>
          <strong>
            已保存工时{' '}
            {Number(
              records
                .reduce((total, r) => total + Number(r.hours ?? 0), 0)
                .toFixed(4),
            )}{' '}
            h
          </strong>
          {add}
        </div>
      )}
      {!inline && plans.length > 0 && !adopted && (
        <div className="plan-draft">
          <div>
            <strong>前一工作日计划</strong>
            {plans.map((p) => (
              <p key={p.id}>{p.nextText}</p>
            ))}
          </div>
          <button
            type="button"
            onClick={() => {
              setEntries((existing) => [...existing, ...suggestedRows()]);
              setAdopted(true);
            }}
          >
            带入前一工作日计划
          </button>
        </div>
      )}
      {!inline && !rows.length && (
        <p className="muted">当天还没有记录，点击「新增」开始填写。</p>
      )}
      {rows.map((entry, index) => {
        const fresh = records.find((r) => r.id === entry.record?.id);
        const record =
          fresh && fresh.version >= (entry.record?.version ?? 0)
            ? fresh
            : entry.record;
        const row = (
          <RecordRow
            inline={inline}
            key={entry.key}
            initial={entry.initial}
            ownerId={ownerId}
            record={record}
            rowLabel={`第 ${index + 1} 条工作记录`}
            refreshCount={refreshCount}
            onReload={onReload}
            onSaved={(saved) =>
              setEntries((current) => {
                const existing = current.some((e) => e.key === entry.key);
                return existing
                  ? current.map((e) =>
                      e.key === entry.key ? { ...e, record: saved } : e,
                    )
                  : [...current, { ...entry, record: saved }];
              })
            }
          />
        );
        if (!inline || index === 0 || entry.added) return row;
        const title =
          record?.doneText ||
          suggestions?.tasks.items.find(
            (t) => t.id === entry.initial.workItemId,
          )?.title ||
          entry.initial.doneText;
        return (
          <ExtraRow
            key={entry.key}
            title={title || `第 ${index + 1} 条工作记录`}
          >
            {row}
          </ExtraRow>
        );
      })}
      {inline && add}
    </>
  );
}

export function workToday() {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());
}
export function TodayPage({ ownerId }: { ownerId: string }) {
  const [workDate, setWorkDate] = useState(workToday);
  const [visited, setVisited] = useState([workDate]);
  function switchDay(date: string) {
    if (!date) return;
    setVisited((old) => (old.includes(date) ? old : [...old, date]));
    setWorkDate(date);
  }
  function step(days: number) {
    const d = new Date(`${workDate}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    switchDay(d.toISOString().slice(0, 10));
  }
  const trpc = useTRPC();
  const client = useTRPCClient();
  const end = workToday();
  const from = new Date(`${end}T00:00:00Z`);
  from.setUTCDate(from.getUTCDate() - 6);
  const range = {
    ownerId,
    dateFrom: from.toISOString().slice(0, 10),
    dateTo: end,
    limit: 100,
  };
  const config = trpc.record.list.queryOptions(range);
  // list 按 ID 翻页，先取完七天内的授权记录，再按业务日期与提交时间排序。
  const recent = useQuery({
    queryKey: [...config.queryKey, 'recent'],
    gcTime: 0,
    queryFn: async ({ signal }) => {
      const result = await client.record.list.query(range, { signal });
      const rows = [...result.items];
      let cursor = result.nextCursor;
      while (cursor) {
        const next = await client.record.list.query(
          { ...range, cursor },
          { signal },
        );
        rows.push(...next.items);
        cursor = next.nextCursor;
      }
      return {
        items: rows
          .sort(
            (a, b) =>
              b.workDate.localeCompare(a.workDate) ||
              String(b.submittedAt).localeCompare(String(a.submittedAt)),
          )
          .slice(0, 5),
      };
    },
  });
  return (
    <div className="record-page">
      <PageHeader
        title="工作记录"
        subtitle={workDate === workToday() ? '今天' : '补填工作记录'}
      >
        <button
          type="button"
          className="quiet"
          aria-label="前一天"
          onClick={() => step(-1)}
        >
          ‹
        </button>
        <Field
          label="工作日期"
          type="date"
          required
          value={workDate}
          onChange={(e) => switchDay(e.target.value)}
        />
        <button
          type="button"
          className="quiet"
          aria-label="后一天"
          onClick={() => step(1)}
        >
          ›
        </button>
        {workDate !== workToday() && (
          <button type="button" onClick={() => switchDay(workToday())}>
            回到今天
          </button>
        )}
      </PageHeader>
      {visited.map((date) => (
        <Activity key={date} mode={date === workDate ? 'visible' : 'hidden'}>
          <section className="panel day-log">
            <RecordEditor ownerId={ownerId} workDate={date} />
          </section>
        </Activity>
      ))}
      <div className="split-detail">
        <section className="panel">
          <div className="editor-heading">
            <h2>近期工作记录</h2>
            <a href="#/records/list">记录列表</a>
          </div>
          {recent.error ? (
            <p role="alert">{commandMessage(recent.error)}</p>
          ) : recent.isPending ? (
            <p role="status">正在读取记录</p>
          ) : recent.data.items.length ? (
            <TableFrame label="近期工作记录">
              <thead>
                <tr>
                  <th>日期</th>
                  <th>内容摘要</th>
                  <th>工时</th>
                </tr>
              </thead>
              <tbody>
                {recent.data.items.map((r) => (
                  <tr key={r.id}>
                    <td>
                      <a
                        href={`#/records/feedback/${ownerId}/${r.workDate}/${r.id}`}
                      >
                        {r.workDate}
                      </a>
                    </td>
                    <td>{r.doneText.slice(0, 96)}</td>
                    <td>{r.hours ?? '—'}</td>
                  </tr>
                ))}
              </tbody>
            </TableFrame>
          ) : (
            <p className="muted">近七天没有已保存的记录</p>
          )}
        </section>
        <div className="panel">
          <a className="all-feedback" href="#/records/feedback">
            工作反馈
          </a>
          <NewFeedback />
        </div>
      </div>
    </div>
  );
}
export function RecordEditor({
  ownerId,
  workDate,
  inline = false,
}: {
  ownerId: string;
  workDate: string;
  inline?: boolean;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const today = inline ? workDate : workToday();
  const [refreshCount, setRefreshCount] = useState(0);
  const input = { ownerId, workDate, limit: 100 };
  const day = useQuery({
    ...trpc.record.listDay.queryOptions(input),
    queryFn: async () => {
      const first = await client.record.listDay.query(input);
      const items = [...first.items];
      let cursor = first.nextCursor;
      while (cursor) {
        const next = await client.record.listDay.query({ ...input, cursor });
        items.push(...next.items);
        cursor = next.nextCursor;
      }
      return { items, nextCursor: null };
    },
  });
  const suggestions = useQuery({
    ...trpc.record.todaySuggestions.queryOptions(
      { limit: 100 },
      { enabled: workDate === today },
    ),
    queryFn: async () => {
      const first = await client.record.todaySuggestions.query({ limit: 100 });
      const tasks = [...first.tasks.items];
      const previousRecords = [...first.previousRecords.items];
      let taskCursor = first.tasks.nextCursor;
      let recordCursor = first.previousRecords.nextCursor;
      while (taskCursor || recordCursor) {
        const next = await client.record.todaySuggestions.query({
          limit: 100,
          taskCursor: taskCursor ?? undefined,
          recordCursor: recordCursor ?? undefined,
        });
        if (taskCursor) {
          tasks.push(...next.tasks.items);
          taskCursor = next.tasks.nextCursor;
        }
        if (recordCursor) {
          previousRecords.push(...next.previousRecords.items);
          recordCursor = next.previousRecords.nextCursor;
        }
      }
      return {
        previousWorkDate: first.previousWorkDate,
        tasks: { items: tasks, nextCursor: null },
        previousRecords: { items: previousRecords, nextCursor: null },
      };
    },
  });
  const needsSuggestions = workDate === today;
  return (
    <>
      <div className="record-meta">
        {!inline && needsSuggestions && suggestions.data && (
          <p>前一工作日：{suggestions.data.previousWorkDate}</p>
        )}
        {(!inline || day.error || suggestions.error) && (
          <button
            type="button"
            data-record-action="refresh"
            disabled={
              day.isFetching || (needsSuggestions && suggestions.isFetching)
            }
            onClick={() => {
              setRefreshCount((count) => count + 1);
              void day.refetch();
              void refreshRecordAssistance(trpc);
              if (needsSuggestions) void suggestions.refetch();
            }}
          >
            刷新记录
          </button>
        )}
      </div>{' '}
      {day.isPending || (needsSuggestions && suggestions.isPending) ? (
        <p role="status">正在读取工作记录</p>
      ) : null}
      {day.error && <p role="alert">{commandMessage(day.error)}</p>}
      {needsSuggestions && suggestions.error && (
        <p role="alert">{commandMessage(suggestions.error)}</p>
      )}
      {day.data && (!needsSuggestions || suggestions.data) && (
        <DayEditor
          inline={inline}
          key={workDate}
          workDate={workDate}
          ownerId={ownerId}
          records={day.data.items}
          refreshCount={refreshCount}
          suggestions={needsSuggestions ? suggestions.data : undefined}
          onReload={async (id) => {
            const latest = await day.refetch({ throwOnError: true });
            return latest.data?.items.find((record) => record.id === id);
          }}
        />
      )}
    </>
  );
}
