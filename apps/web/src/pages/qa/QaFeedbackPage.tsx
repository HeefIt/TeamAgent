import {
  useInfiniteQuery,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { useTRPC, useTRPCClient } from '../../trpc.js';
import { QaAnswer } from './AskPage.js';

type Cursor = inferRouterOutputs<AppRouter>['qa']['sharedList']['nextCursor'];

function FeedbackDetail({ questionId }: { questionId: string }) {
  const trpc = useTRPC();
  const client = useQueryClient();
  const detail = useQuery(
    trpc.qa.shared.queryOptions({ questionId }, { gcTime: 0 }),
  );
  const mark = useCommand(
    trpc.qa.markReviewed.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          client.invalidateQueries(trpc.qa.sharedList.pathFilter()),
          client.invalidateQueries(trpc.qa.shared.queryFilter({ questionId })),
        ]);
      },
    }),
  );
  if (detail.error) return <p role="alert">{commandMessage(detail.error)}</p>;
  if (!detail.isFetchedAfterMount || !detail.data)
    return <p role="status">正在读取反馈</p>;

  const { text, answer, note, reviewed } = detail.data;
  return (
    <article className="card qa-turn">
      <h2>问题</h2>
      <p className="qa-text">{text}</p>
      <h2>回答</h2>
      <QaAnswer answer={answer} />
      <h2>说明</h2>
      {note ? (
        <p className="qa-text">{note}</p>
      ) : (
        <p className="muted">未附说明</p>
      )}
      {reviewed ? (
        <p role="status">已看过</p>
      ) : (
        <button
          type="button"
          disabled={mark.isPending}
          onClick={() => void mark.execute({ questionId })}
        >
          已看过
        </button>
      )}
      <CommandError command={mark} />
    </article>
  );
}

export function QaFeedbackPage() {
  const trpc = useTRPC();
  const api = useTRPCClient();
  const [selected, setSelected] = useState<string>();
  const list = useInfiniteQuery({
    queryKey: trpc.qa.sharedList.infiniteQueryKey({}),
    initialPageParam: null as Cursor,
    queryFn: ({ pageParam, signal }) =>
      api.qa.sharedList.query({ cursor: pageParam ?? undefined }, { signal }),
    getNextPageParam: (page) => page.nextCursor,
  });
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  return (
    <section>
      <PageHeader title="问答反馈" />
      {list.isPending && <p role="status">正在读取反馈列表</p>}
      {list.error && <p role="alert">{commandMessage(list.error)}</p>}
      {list.isSuccess && items.length === 0 && <p>暂无问答反馈</p>}
      {!list.error && items.length > 0 && (
        <div className="qa-layout">
          <section className="card qa-sidebar" aria-label="反馈列表">
            <ul className="qa-feedback-list">
              {items.map(({ questionId, askerName, askedAt, reviewed }) => (
                <li key={questionId}>
                  <button
                    type="button"
                    aria-pressed={selected === questionId}
                    onClick={() => setSelected(questionId)}
                  >
                    <strong>{askerName}</strong>
                    <time dateTime={askedAt}>
                      {new Date(askedAt).toLocaleString('zh-CN', {
                        timeZone: 'Asia/Shanghai',
                      })}
                    </time>
                    <span>{reviewed ? '已看过' : '未看过'}</span>
                  </button>
                </li>
              ))}
            </ul>
            {list.hasNextPage && (
              <button
                type="button"
                disabled={list.isFetching}
                onClick={() => void list.fetchNextPage()}
              >
                更多反馈
              </button>
            )}
          </section>
          {selected && <FeedbackDetail key={selected} questionId={selected} />}
        </div>
      )}
    </section>
  );
}
