import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';

export const decisionLabels = {
  accept: '建议承接',
  conditional: '有条件承接',
  decline: '暂不建议承接',
  insufficient: '信息不足',
};

export function IntakeListPage() {
  const trpc = useTRPC();
  const [pages, setPages] = useState<(string | undefined)[]>([undefined]);
  const list = useQuery(
    trpc.intake.list.queryOptions({ cursor: pages.at(-1) }),
  );
  const create = useCommand(
    trpc.intake.create.mutationOptions({
      onSuccess: async ({ id }) => {
        await queryClient.invalidateQueries({
          queryKey: trpc.intake.list.pathKey(),
        });
        window.location.hash = `/intake/${id}`;
      },
    }),
  );
  const nextCursor = list.data?.nextCursor;
  return (
    <>
      <PageHeader title="承接评估" />
      <div className="compose-grid">
        <form
          className="card"
          onSubmit={(e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            const value = (key: string) => String(data.get(key) ?? '');
            void create.execute({
              title: value('title'),
              requirementsText: value('requirements'),
              deadline: value('deadline') || null,
              customerText: value('customer'),
            });
          }}
        >
          <h2>新建评估</h2>
          <Field label="评估名称" name="title" required maxLength={200} />
          <label>
            需求与验收要求
            <textarea name="requirements" maxLength={20000} />
          </label>
          <Field label="交付截止日期" type="date" name="deadline" />
          <label>
            客户特殊要求
            <textarea name="customer" maxLength={20000} />
          </label>
          <button type="submit" disabled={create.isPending}>
            创建评估
          </button>
          <CommandError command={create} />
        </form>
        <section className="card">
          <h2>已有评估</h2>
          {list.error ? (
            <p role="alert">{commandMessage(list.error)}</p>
          ) : list.isPending ? (
            <p role="status">正在读取评估</p>
          ) : (
            <>
              {!list.data.items.length && <p>暂无评估</p>}
              <ul>
                {list.data.items.map((a) => (
                  <li key={a.id}>
                    <a href={`#/intake/${a.id}`}>{a.title}</a> ·{' '}
                    {a.deadline ?? '截止日期待定'} ·{' '}
                    {a.decision
                      ? {
                          accept: '承接',
                          conditional: '有条件承接',
                          decline: '不承接',
                        }[a.decision]
                      : '待决定'}
                  </li>
                ))}
              </ul>
            </>
          )}
          {pages.length > 1 && (
            <button type="button" onClick={() => setPages(pages.slice(0, -1))}>
              上一页
            </button>
          )}
          {nextCursor && (
            <button
              type="button"
              onClick={() => setPages([...pages, nextCursor])}
            >
              下一页
            </button>
          )}
        </section>
      </div>
    </>
  );
}
