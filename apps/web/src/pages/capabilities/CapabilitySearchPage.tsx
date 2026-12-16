import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';

const kinds: Record<string, string> = {
  work_record: '工作记录',
  work_item: '工作项',
};
export function CapabilitySearchPage() {
  const trpc = useTRPC();
  const [text, setText] = useState('');
  const [q, setQ] = useState('');
  const [offset, setOffset] = useState(0);
  const query = useQuery(
    trpc.capability.search.queryOptions(
      { q, limit: 50, offset },
      { enabled: Boolean(q) },
    ),
  );
  return (
    <section>
      <PageHeader title="能力反查" />
      <p>按姓名展示审核后的能力描述及依据条数和类型。</p>
      <form
        className="filter-bar"
        onSubmit={(e) => {
          e.preventDefault();
          setOffset(0);
          setQ(text.trim());
        }}
      >
        <label>
          能力关键词
          <input
            required
            maxLength={200}
            value={text}
            onChange={(e) => setText(e.target.value)}
          />
        </label>
        <button type="submit" disabled={query.isFetching}>
          反查
        </button>
      </form>
      {q && query.isPending && <p role="status">正在反查能力</p>}
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {!query.error && query.data?.length === 0 && (
        <p>未找到匹配的已确认能力</p>
      )}
      {!query.error &&
        query.data?.map((hit, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 反查契约不提供正式记录 ID。
          <article className="card" key={`${hit.userId}:${index}`}>
            <h2>
              {hit.name}
              {hit.departed ? '（已离职）' : ''}：{hit.capability}
            </h2>
            <p className="feedback-text">{hit.description}</p>
            <p>
              依据：{hit.evidenceCount} 条；类型：
              {hit.evidenceKinds
                .map((kind) => kinds[kind] ?? '其他')
                .join('、')}
            </p>
          </article>
        ))}
      {offset > 0 && (
        <button
          type="button"
          onClick={() => setOffset(Math.max(0, offset - 50))}
        >
          上一页结果
        </button>
      )}
      {query.data?.length === 50 && (
        <button type="button" onClick={() => setOffset(offset + 50)}>
          下一页
        </button>
      )}
    </section>
  );
}
