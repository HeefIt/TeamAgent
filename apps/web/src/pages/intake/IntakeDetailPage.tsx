// biome-ignore-all lint/suspicious/noArrayIndexKey: 每版草稿是不可编辑的快照，拆分下标也是候选与任务之间的关联键。
import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { AiPanel } from '../../components/AiPanel.js';
import { CommandError } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { assetStatuses } from '../assets/shared.js';
import { capabilityStatuses } from '../capabilities/CapabilityReview.js';
import { decisionLabels } from './IntakeListPage.js';

type Detail = inferRouterOutputs<AppRouter>['intake']['get'];
const howLabels = {
  direct: '可直接复用',
  modify: '修改后复用',
  pending: '待验证',
  cannot: '不能使用',
};

function DecisionForm({ assessment: a }: { assessment: Detail['assessment'] }) {
  const trpc = useTRPC();
  // 记录开始编辑时的版本，轮询草稿不会把尚未提交的决定升级到新版本。
  const [version, setVersion] = useState(a.version);
  const [decision, setDecision] = useState<NonNullable<typeof a.decision> | ''>(
    a.decision ?? '',
  );
  const [note, setNote] = useState(a.decisionNote ?? '');
  const save = useCommand(
    trpc.intake.recordDecision.mutationOptions({
      onSuccess: async (result) => {
        setVersion(result.version);
        await queryClient.invalidateQueries({
          queryKey: trpc.intake.pathKey(),
        });
      },
    }),
  );
  return (
    <form
      className="card"
      onSubmit={(e) => {
        e.preventDefault();
        if (decision)
          void save.execute({
            id: a.id,
            expectedVersion: version,
            decision,
            note,
          });
      }}
    >
      <label>
        承接决定
        <select
          required
          value={decision}
          onChange={(e) => setDecision(e.target.value as typeof decision)}
        >
          <option value="">请选择</option>
          <option value="accept">承接</option>
          <option value="conditional">有条件承接</option>
          <option value="decline">不承接</option>
        </select>
      </label>
      <label>
        决定说明
        <textarea
          value={note}
          maxLength={20000}
          onChange={(e) => setNote(e.target.value)}
        />
      </label>
      <button type="submit" disabled={save.isPending}>
        记录决定
      </button>
      <CommandError command={save} />
      {save.error && (
        <button type="button" onClick={() => window.location.reload()}>
          重新读取决定
        </button>
      )}
    </form>
  );
}

function Draft({ draft: d }: { draft: NonNullable<Detail['draft']> }) {
  if (d.restricted) return <p role="status">{d.message}</p>;
  const c = d.content;
  const hiddenCapabilities = d.excludedCapabilities.filter(
    (name) => name === null,
  ).length;
  return (
    <>
      <h3>
        第 {d.version} 版 · {decisionLabels[c.conclusion]}
      </h3>
      {d.excludedScopeCount > 0 && (
        <p>有 {d.excludedScopeCount} 个项目未纳入</p>
      )}
      <h3>任务拆分与候选人</h3>
      <ol>
        {c.breakdown.map((b, i) => (
          <li key={`${i}-${b.title}`}>
            <strong>{b.title}</strong>
            <p>{b.notes}</p>
            {b.referenceIds.map((id, n) => (
              <a key={id} href={`#/workitems/${id}`}>
                参考工作项 {n + 1}{' '}
              </a>
            ))}
            <ul>
              {c.candidates
                .filter((p) => p.breakdownIndex === i)
                .map((p, n) => (
                  <li key={`${p.userId}-${n}`}>
                    <strong>{p.name}</strong>
                    <p>AI 推断：{p.reason}</p>
                    {p.confirmedEvidence.length ? (
                      <p>
                        库中已确认的相关能力：
                        {p.confirmedEvidence
                          .map(
                            (e) =>
                              `${e.name}（${capabilityStatuses[e.status]}）`,
                          )
                          .join('、')}
                      </p>
                    ) : (
                      <p>库中无已确认的相关能力</p>
                    )}
                    {p.evidenceIds.length > 0 && (
                      <a href={`#/capabilities/users/${p.userId}`}>
                        {' '}
                        查看已确认能力（{p.evidenceIds.length}）
                      </a>
                    )}
                  </li>
                ))}
            </ul>
          </li>
        ))}
      </ol>
      <h3>承诺与时间冲突</h3>
      {!c.conflicts.length && <p>草稿未列出冲突</p>}
      <ul>
        {c.conflicts.map((p, i) => (
          <li key={`${p.userId}-${i}`}>
            {p.name} · {p.text}
          </li>
        ))}
      </ul>
      <h3>可复用资产</h3>
      {!c.reusableAssets.length && <p>草稿未列出可复用资产</p>}
      <ul>
        {c.reusableAssets.map((a) => (
          <li key={a.assetId}>
            <AssetFacts asset={a} id={a.assetId} />
            <p>草稿复用方式：{howLabels[a.how]}</p>
            <p>AI 说明（生成时，仅供参考）：{a.note}</p>
          </li>
        ))}
      </ul>
      {(d.excludedAssets.length > 0 || d.excludedCapabilities.length > 0) && (
        <section>
          <h3>未纳入 AI 分析</h3>
          <ul>
            {d.excludedAssets.map((a) => (
              <li key={a.id}>
                <AssetFacts asset={a} id={a.id} />
              </li>
            ))}
            {d.excludedCapabilities.map(
              (name, i) =>
                name !== null && <li key={`cap-${i}-${name}`}>{name}</li>,
            )}
          </ul>
          {hiddenCapabilities > 0 && (
            <p>另有 {hiddenCapabilities} 项能力的依据不可见</p>
          )}
        </section>
      )}
      <h3>交付风险</h3>
      <ul>
        {c.risks.map((r, i) => (
          <li key={`${i}-${r.text}`}>{r.text}</li>
        ))}
      </ul>
      <h3>待补信息</h3>
      <ul>
        {c.gaps.map((r, i) => (
          <li key={`${i}-${r.text}`}>{r.text}</li>
        ))}
      </ul>
      {c.adjustments.length > 0 && (
        <>
          <h3>建议调整</h3>
          <ul>
            {c.adjustments.map((a, i) => (
              <li key={`${i}-${a.text}`}>{a.text}</li>
            ))}
          </ul>
        </>
      )}
      {!!d.corrections.length && (
        <>
          <h3>核对记录</h3>
          <ul>
            {d.corrections.map((text) => (
              <li key={text}>{text}</li>
            ))}
          </ul>
        </>
      )}
    </>
  );
}
function AssetFacts({
  asset,
  id,
}: {
  asset: {
    name: string;
    status: keyof typeof assetStatuses;
    restrictions: string | null;
    sourceScope: { id: string; name: string } | null;
  };
  id: string;
}) {
  return (
    <>
      <a href={`#/assets/${id}`}>{asset.name}</a> · 库中状态：
      {assetStatuses[asset.status]}
      <p>
        使用限制（以资产库当前记录为准）：{asset.restrictions || '库中未填写'}
      </p>
      {asset.sourceScope && (
        <a href={`#/scopes/${asset.sourceScope.id}`}>
          来源：{asset.sourceScope.name}
        </a>
      )}
    </>
  );
}
export function IntakeDetailPage({ id }: { id: string }) {
  const trpc = useTRPC();
  const [version, setVersion] = useState<number>();
  const detail = useQuery({
    ...trpc.intake.get.queryOptions({ id, version }),
    refetchInterval: (q) => (q.state.data?.state === 'pending' ? 2000 : false),
  });
  const request = useCommand(
    trpc.intake.requestDraft.mutationOptions({
      onSuccess: async () => {
        setVersion(undefined);
        await queryClient.invalidateQueries({
          queryKey: trpc.intake.get.pathKey(),
        });
      },
    }),
  );
  if (detail.error) return <p role="alert">{commandMessage(detail.error)}</p>;
  if (!detail.data) return <p role="status">正在读取评估</p>;
  const { assessment: a, draft, state, canDecide } = detail.data;
  return (
    <>
      <a href="#/intake">返回承接评估</a>
      <PageHeader title={a.title} />
      <section className="card">
        <h2>项目要求</h2>
        <p>{a.requirementsText || '待补充需求与验收要求'}</p>
        <p>截止日期 · {a.deadline ?? '待定'}</p>
        {a.customerText && <p>客户特殊要求 · {a.customerText}</p>}
      </section>
      <AiPanel state={state} subject="承接草稿">
        <button
          type="button"
          disabled={
            request.isPending || state === 'paused' || state === 'pending'
          }
          onClick={() => void request.execute({ id })}
        >
          生成草稿
        </button>
        <CommandError command={request} />
        {draft && (
          <>
            <Draft key={draft.version} draft={draft} />
            {draft.version > 1 && (
              <button
                type="button"
                onClick={() => setVersion(draft.version - 1)}
              >
                上一版
              </button>
            )}
            {version !== undefined && (
              <button type="button" onClick={() => setVersion(undefined)}>
                查看最新版
              </button>
            )}
            {canDecide &&
              !draft.restricted &&
              draft.content.adjustments.length > 0 && (
                <p>
                  <a href="#/ai/suggestions">处理调整建议</a>
                </p>
              )}
          </>
        )}
      </AiPanel>
      <h2>人工决定</h2>
      <p>
        {a.decision
          ? { accept: '承接', conditional: '有条件承接', decline: '不承接' }[
              a.decision
            ]
          : '待决定'}
      </p>
      {a.decisionNote && <p>{a.decisionNote}</p>}
      {canDecide && <DecisionForm assessment={a} />}
    </>
  );
}
