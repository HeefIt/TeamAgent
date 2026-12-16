import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { privacyLabel } from '../capabilities/CapabilityReview.js';
import { AssetStatusSelect, assetStatuses } from './shared.js';

type Asset = inferRouterOutputs<AppRouter>['asset']['get'];
function ReviewForms({ asset }: { asset: Asset }) {
  const trpc = useTRPC();
  const initial = () => ({
    expectedVersion: asset.version,
    toStatus: asset.status,
    restrictions: asset.restrictionsText ?? '',
    note: '',
    confidentialityChecked: false,
  });
  const [draft, setDraft] = useState(initial);
  const submitted = useRef(draft);
  const [search, setSearch] = useState('');
  const [byId, setById] = useState('');
  const [cursor, setCursor] = useState<string>();
  const candidates = useQuery(
    trpc.asset.list.queryOptions({ q: search, cursor, limit: 20 }),
  );
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: trpc.asset.pathKey() });
  const review = useCommand(
    trpc.asset.review.mutationOptions({
      onSuccess: async (result) => {
        const saved = submitted.current;
        // 仅清理已提交的草稿；响应期间的新输入保留，并衔接成功版本。
        setDraft((d) => ({
          ...d,
          expectedVersion: result.version,
          ...(d === saved ? { note: '', confidentialityChecked: false } : {}),
        }));
        await refresh();
      },
      onError: refresh,
    }),
  );
  const replace = useCommand(
    trpc.asset.replace.mutationOptions({
      onSuccess: async (result) => {
        setDraft((d) => ({ ...d, expectedVersion: result.version }));
        await refresh();
      },
      onError: refresh,
    }),
  );
  return (
    <>
      {!asset.replacedById && (
        <form
          className="card"
          onSubmit={(e) => {
            e.preventDefault();
            submitted.current = draft;
            void review.execute({ id: asset.id, ...draft });
          }}
        >
          <h2>审核资产</h2>
          <AssetStatusSelect
            value={draft.toStatus}
            onChange={(v) => {
              if (v) setDraft({ ...draft, toStatus: v });
            }}
          />
          <label>
            限制原因
            <textarea
              maxLength={20000}
              required={draft.toStatus === 'restricted'}
              value={draft.restrictions}
              onChange={(e) =>
                setDraft({ ...draft, restrictions: e.target.value })
              }
            />
          </label>
          <label>
            审核说明
            <textarea
              maxLength={20000}
              value={draft.note}
              onChange={(e) => setDraft({ ...draft, note: e.target.value })}
            />
          </label>
          <label className="inline">
            <input
              type="checkbox"
              required
              checked={draft.confidentialityChecked}
              onChange={(e) =>
                setDraft({ ...draft, confidentialityChecked: e.target.checked })
              }
            />
            {privacyLabel}
          </label>
          <button
            type="submit"
            disabled={
              review.isPending ||
              replace.isPending ||
              !draft.confidentialityChecked ||
              (draft.toStatus === 'restricted' && !draft.restrictions.trim())
            }
          >
            保存审核
          </button>
          <CommandError command={review} />
        </form>
      )}
      {!asset.replacedById && (
        <form
          className="card"
          onSubmit={(e) => {
            e.preventDefault();
            void replace.execute({
              id: asset.id,
              byId,
              expectedVersion: draft.expectedVersion,
            });
          }}
        >
          <h2>新资产替代</h2>
          <label>
            替代资产关键词
            <input
              type="search"
              maxLength={200}
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setById('');
                setCursor(undefined);
              }}
            />
          </label>
          <label>
            替代为
            <select
              required
              value={byId}
              onChange={(e) => setById(e.target.value)}
            >
              <option value="">请选择替代资产</option>
              {candidates.data?.items
                .filter(
                  (a) =>
                    a.id !== asset.id &&
                    a.status !== 'deprecated' &&
                    !a.replacedById,
                )
                .map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}（{assetStatuses[a.status]}）
                  </option>
                ))}
            </select>
          </label>
          {candidates.error && (
            <p role="alert">{commandMessage(candidates.error)}</p>
          )}
          {cursor && (
            <button type="button" onClick={() => setCursor(undefined)}>
              回到第一页
            </button>
          )}
          {candidates.data?.nextCursor && (
            <button
              type="button"
              onClick={() => {
                setCursor(candidates.data.nextCursor ?? undefined);
                setById('');
              }}
            >
              下一页
            </button>
          )}
          <p>建立后原资产标记为已弃用，并保留双向历史链接。</p>
          <button
            type="submit"
            disabled={replace.isPending || review.isPending || !byId}
          >
            建立替代关系
          </button>
          <CommandError command={replace} />
        </form>
      )}
      {draft.expectedVersion !== asset.version && (
        <button
          type="button"
          disabled={replace.isPending || review.isPending}
          onClick={() => {
            setDraft(initial());
            setById('');
          }}
        >
          重载当前内容（清除草稿）
        </button>
      )}
    </>
  );
}
export function AssetDetailPage({ id }: { id: string }) {
  const trpc = useTRPC();
  const query = useQuery(trpc.asset.get.queryOptions({ id }));
  const asset = query.data;
  return (
    <section>
      <a href="#/assets">返回产品与资产</a>
      <button
        type="button"
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        刷新资产
      </button>
      {query.isPending && <p role="status">正在读取资产</p>}
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {asset && !query.error && (
        <>
          <PageHeader title={asset.name} />
          <p>产品：{asset.productName}</p>
          <p>类别：{asset.category}</p>
          <p>状态：{assetStatuses[asset.status]}</p>
          <p>责任人：{asset.ownerName}</p>
          <dl>
            {[
              ['用途', asset.purpose],
              ['下一个项目拿它做什么', asset.scenarios],
              ['成果位置', asset.locationText],
              ['验证或测试情况', asset.verificationText],
              ['成熟度', asset.maturity],
              ['限制原因', asset.restrictionsText],
              ['使用和复用权限', asset.reuseText],
            ].map(([label, text]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd className="feedback-text">{text || '未填写'}</dd>
              </div>
            ))}
          </dl>
          <p>
            最近审核：
            {new Date(asset.lastReviewedAt).toLocaleString('zh-CN', {
              timeZone: 'Asia/Shanghai',
            })}
          </p>
          {asset.sourceScope && (
            <p>
              来源项目或版本：
              <a href={`#/scopes/${asset.sourceScope.id}`}>
                {asset.sourceScope.name}
              </a>
            </p>
          )}
          {asset.sourceWorkItem && (
            <p>
              来源工作项：
              <a href={`#/workitems/${asset.sourceWorkItem.id}`}>
                {asset.sourceWorkItem.title}
              </a>
            </p>
          )}
          <ul aria-label="资产依据">
            {asset.evidence.map((e, i) => (
              <li key={'id' in e ? e.id : `restricted-${i}`}>
                {'href' in e ? <a href={e.href}>依据 {i + 1}</a> : e.text}
              </li>
            ))}
          </ul>
          {asset.replacedBy && (
            <p>
              已被替代：
              <a href={`#/assets/${asset.replacedBy.id}`}>
                {asset.replacedBy.name}
              </a>
            </p>
          )}
          {asset.replaces.length > 0 && (
            <section>
              <h2>替代的历史资产</h2>
              <ul>
                {asset.replaces.map((a) => (
                  <li key={a.id}>
                    <a href={`#/assets/${a.id}`}>{a.name}</a>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <section>
            <h2>审核历史</h2>
            <ol>
              {asset.reviews.map((r) => (
                <li key={r.id}>
                  <p>
                    {r.fromStatus ? assetStatuses[r.fromStatus] : '候选'} →{' '}
                    {assetStatuses[r.toStatus]}
                  </p>
                  <p className="feedback-text">{r.note}</p>
                  <p>
                    {new Date(r.createdAt).toLocaleString('zh-CN', {
                      timeZone: 'Asia/Shanghai',
                    })}
                  </p>
                </li>
              ))}
            </ol>
          </section>
          {asset.canReview && <ReviewForms asset={asset} />}
        </>
      )}
    </section>
  );
}
