import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { ProposeAssetDialog } from './ProposeAssetDialog.js';
import { type AssetStatus, assetStatuses, ProductSelect } from './shared.js';

export function ProductsAssetsPage() {
  const trpc = useTRPC();
  const [search, setSearch] = useState('');
  const [q, setQ] = useState('');
  const [productId, setProductId] = useState('');
  const [status, setStatus] = useState<AssetStatus | ''>('');
  const [cursor, setCursor] = useState<string>();
  const [proposing, setProposing] = useState(false);
  const list = useQuery(
    trpc.asset.list.queryOptions({
      q,
      productId: productId || undefined,
      status: status || undefined,
      cursor,
      limit: 20,
    }),
  );
  return (
    <section>
      <PageHeader title="产品与资产" />
      <button type="button" onClick={() => setProposing(true)}>
        提议资产
      </button>
      <form
        className="asset-filters"
        onSubmit={(e) => {
          e.preventDefault();
          setQ(search);
          setCursor(undefined);
        }}
      >
        <label>
          资产关键词
          <input
            type="search"
            maxLength={200}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </label>
        <ProductSelect
          label="筛选产品"
          paginationLabel="筛选产品"
          empty="全部产品"
          value={productId}
          onChange={(v) => {
            setProductId(v);
            setCursor(undefined);
          }}
        />
        <label>
          筛选状态
          <select
            value={status}
            onChange={(e) => {
              setStatus(e.target.value as AssetStatus | '');
              setCursor(undefined);
            }}
          >
            <option value="">全部状态</option>
            {Object.entries(assetStatuses).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <button type="submit">查找资产</button>
      </form>
      {list.isPending && <p role="status">正在读取资产</p>}
      {list.error && <p role="alert">{commandMessage(list.error)}</p>}
      {!list.error &&
        list.data?.groups.map((group) => (
          <section key={group.productId ?? 'unclassified'}>
            <h2>{group.productName}</h2>
            <div className="stack-list">
              {group.assets.map((asset) => (
                <article className="card" key={asset.id}>
                  <h3>
                    <a href={`#/assets/${asset.id}`}>{asset.name}</a>
                  </h3>
                  <p>类别：{asset.category}</p>
                  <p>状态：{assetStatuses[asset.status]}</p>
                  <p className="feedback-text">{asset.purpose}</p>
                  <p className="feedback-text">
                    下一个项目拿它做什么：{asset.scenarios}
                  </p>
                  {asset.restrictionsText && (
                    <p className="feedback-text">
                      限制原因：{asset.restrictionsText}
                    </p>
                  )}
                  {asset.sourceScope && (
                    <a href={`#/scopes/${asset.sourceScope.id}`}>
                      {asset.sourceScope.name}
                    </a>
                  )}
                </article>
              ))}
            </div>
          </section>
        ))}
      {list.data?.items.length === 0 && <p>暂无符合条件的资产</p>}
      {cursor && (
        <button
          aria-label="资产列表：回到第一页"
          type="button"
          onClick={() => setCursor(undefined)}
        >
          回到第一页
        </button>
      )}
      {list.data?.nextCursor && (
        <button
          aria-label="资产列表：下一页"
          type="button"
          disabled={list.isFetching}
          onClick={() => setCursor(list.data.nextCursor ?? undefined)}
        >
          下一页
        </button>
      )}
      {proposing && <ProposeAssetDialog onClose={() => setProposing(false)} />}
    </section>
  );
}
