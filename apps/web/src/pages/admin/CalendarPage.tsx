import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';

const weekdays = [
  '星期日',
  '星期一',
  '星期二',
  '星期三',
  '星期四',
  '星期五',
  '星期六',
];
const shanghaiToday = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

type Exception = {
  id: string;
  version: number;
  isWorkday: boolean;
  reason: string | null;
};

function ExceptionEditor({
  date,
  exception,
  isFetching,
}: {
  date: string;
  exception: Exception | undefined;
  isFetching: boolean;
}) {
  const trpc = useTRPC();
  const [draft, setDraft] = useState<{
    kind: string;
    reason: string;
    id?: string;
    version: number | null;
  } | null>(null);
  const edit = draft ?? {
    kind: exception?.isWorkday ? 'work' : 'rest',
    reason: exception?.reason ?? '',
    id: exception?.id,
    version: exception?.version ?? null,
  };
  const [notice, setNotice] = useState('');
  const command = useCommand(
    trpc.org.setCalendar.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({
          queryKey: trpc.org.getCalendar.queryKey(),
        });
        setDraft(null);
        setNotice('日历已保存');
      },
    }),
  );
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        setNotice('');
        void command.execute({
          date,
          isWorkday: edit.kind === 'default' ? null : edit.kind === 'work',
          reason: edit.reason,
          id: edit.id,
          version: edit.version,
        });
      }}
    >
      <fieldset disabled={command.isPending || isFetching}>
        <legend>日期例外</legend>
        <label>
          日期类型
          <select
            value={edit.kind}
            onChange={(event) =>
              setDraft({ ...edit, kind: event.target.value })
            }
          >
            <option value="rest">休息日</option>
            <option value="work">工作日</option>
            {edit.id && <option value="default">恢复每周规则</option>}
          </select>
        </label>
        <Field
          label="原因"
          maxLength={2000}
          value={edit.reason}
          onChange={(event) =>
            setDraft({ ...edit, reason: event.target.value })
          }
        />
        <button type="submit">保存日期规则</button>
      </fieldset>
      {notice && <p role="status">{notice}</p>}
      <CommandError command={command} />
    </form>
  );
}

export function CalendarPage() {
  const trpc = useTRPC();
  const [date, setDate] = useState(shanghaiToday);
  const [notice, setNotice] = useState('');
  const [pendingWeekday, setPendingWeekday] = useState<{
    weekday: number;
    isWorkday: boolean;
  } | null>(null);
  const startDate = `${date.slice(0, 7)}-01`;
  const [year, month] = date.split('-').map(Number);
  const endDate = `${date.slice(0, 7)}-${new Date(Date.UTC(year ?? 2026, month ?? 1, 0)).getUTCDate()}`;
  const calendar = useQuery(
    trpc.org.getCalendar.queryOptions({ startDate, endDate }),
  );
  const command = useCommand(
    trpc.org.setCalendar.mutationOptions({
      onSuccess: async () => {
        setNotice('日历已保存');
        await queryClient.invalidateQueries({
          queryKey: trpc.org.getCalendar.queryKey(),
        });
      },
    }),
  );
  const exception = calendar.data?.exceptions.find(
    (item) => item.date === date,
  );
  return (
    <>
      <PageHeader title="工作日历" />
      {calendar.error && <p role="alert">{commandMessage(calendar.error)}</p>}
      <div className="compose-grid">
        {calendar.data && (
          <fieldset
            className="card"
            disabled={command.isPending || calendar.isFetching}
          >
            <legend>每周工作日</legend>
            {weekdays.map((label, weekday) => {
              const rule = calendar.data.weekdays.find(
                (item) => item.weekday === weekday,
              );
              return (
                <label className="inline" key={label}>
                  <input
                    type="checkbox"
                    aria-label={`${label}为工作日`}
                    checked={
                      pendingWeekday?.weekday === weekday
                        ? pendingWeekday.isWorkday
                        : Boolean(rule)
                    }
                    onChange={(event) => {
                      setNotice('');
                      const isWorkday = event.target.checked;
                      setPendingWeekday({ weekday, isWorkday });
                      void command
                        .execute({
                          weekday,
                          isWorkday,
                          id: rule?.id,
                          version: rule?.version ?? null,
                        })
                        .finally(() => setPendingWeekday(null));
                    }}
                  />
                  {label}
                </label>
              );
            })}
          </fieldset>
        )}
        <section className="card">
          <Field
            label="例外日期"
            type="date"
            required
            value={date}
            onChange={(event) => {
              setDate(event.target.value || shanghaiToday());
              setNotice('');
            }}
          />
          {calendar.data && (
            <ExceptionEditor
              key={date}
              date={date}
              exception={exception}
              isFetching={calendar.isFetching}
            />
          )}
        </section>
        {notice && <p role="status">{notice}</p>}
        <CommandError command={command} />
      </div>
      <h2>当月日期规则</h2>
      <ul className="cards">
        {calendar.data?.exceptions.map((item) => (
          <li className="card" key={item.id}>
            {item.date} · {item.isWorkday ? '工作日' : '休息日'}
            {item.reason && ` · ${item.reason}`}
          </li>
        ))}
      </ul>
    </>
  );
}
