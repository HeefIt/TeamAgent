import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import {
  AssetDescription,
  AssetReview,
  assetDraft,
  emptyApproval,
} from '../assets/shared.js';
import {
  CapabilityDescription,
  CapabilityReview,
  capabilityDraft,
  type ReviewerStatus,
} from '../capabilities/CapabilityReview.js';
import { RiskCandidateCard } from './RiskCandidateCard.js';

type Suggestion = inferRouterOutputs<AppRouter>['suggestion']['get'];
const kinds = {
  capability_candidate: '能力候选',
  asset_candidate: '资产候选',
  intake_adjustment: '承接调整建议',
  risk_candidate: '风险候选',
};
const statuses = {
  pending: '待处理',
  accepted: '已采纳',
  accepted_adjusted: '调整后采纳',
  rejected: '已拒绝',
  deferred: '暂缓',
  stale: '已失效',
};
const actions = { accept: '采纳', reject: '拒绝', defer: '暂缓' } as const;

function SuggestionCard({
  suggestion: s,
  productPaginationLabel,
}: {
  suggestion: Suggestion;
  productPaginationLabel?: string;
}) {
  const trpc = useTRPC();
  const [action, setAction] = useState<keyof typeof actions>('accept');
  const [reason, setReason] = useState('');
  const [deferUntil, setDeferUntil] = useState('');
  const [capability, setCapability] = useState(() =>
    capabilityDraft(s.content),
  );
  const [capabilityStatus, setCapabilityStatus] = useState<ReviewerStatus | ''>(
    '',
  );
  const [privacyChecked, setPrivacyChecked] = useState(false);
  const [asset, setAsset] = useState(() => assetDraft(s.content));
  const [assetApproval, setAssetApproval] = useState(emptyApproval);
  const [noteKind, setNoteKind] = useState<'confirm' | 'correct'>(
    s.memberNoteKind ?? 'confirm',
  );
  const [note, setNote] = useState(s.memberNote ?? '');
  // 草稿保留开始编辑时的版本，后台刷新不能悄悄替换乐观锁。
  const [version, setVersion] = useState(s.version);
  const [capabilityVersion, setCapabilityVersion] = useState(
    s.capabilityVersion,
  );
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: trpc.suggestion.pathKey() });
  const decision = useCommand(
    trpc.suggestion.decide.mutationOptions({
      onSuccess: refresh,
      onError: refresh,
    }),
  );
  const memberNote = useCommand(
    trpc.suggestion.memberNote.mutationOptions({
      onSuccess: async (result) => {
        setVersion(result.version);
        await refresh();
      },
      onError: refresh,
    }),
  );
  return (
    <article className="card">
      <h2>
        <a href={`#/ai/suggestions/${s.id}`}>{kinds[s.kind]}</a>
      </h2>
      <p>
        {statuses[s.status]}
        {s.deferUntil ? `，复查日期：${s.deferUntil}` : ''}
      </p>
      {s.aiPaused && (
        <p className="ai-panel-state" data-state="paused">
          AI 已暂停
        </p>
      )}
      {s.kind === 'capability_candidate' ? (
        <CapabilityDescription content={s.content} />
      ) : s.kind === 'asset_candidate' ? (
        <AssetDescription content={s.content} />
      ) : (
        <pre className="feedback-text">
          {typeof s.content === 'string'
            ? s.content
            : JSON.stringify(s.content, null, 2)}
        </pre>
      )}
      {s.adjustedContent != null && (
        <section aria-label="调整后内容">
          <h3>调整后内容</h3>
          {s.kind === 'capability_candidate' ? (
            <CapabilityDescription
              content={{
                ...capabilityDraft(s.content),
                ...(s.adjustedContent as object),
              }}
            />
          ) : s.kind === 'asset_candidate' ? (
            <AssetDescription
              content={{
                ...assetDraft(s.content),
                ...(s.adjustedContent as object),
              }}
            />
          ) : (
            <pre className="feedback-text">
              {JSON.stringify(s.adjustedContent, null, 2)}
            </pre>
          )}
        </section>
      )}
      {s.reason && <p>决定原因：{s.reason}</p>}
      <ul aria-label="建议依据">
        {s.evidence.map((e, index) => (
          <li key={e.id}>
            {e.href ? (
              <a href={e.href}>依据 {index + 1}</a>
            ) : (
              '依据来自一条你无权查看的记录'
            )}
          </li>
        ))}
      </ul>
      {s.memberNote && (
        <p>
          {s.memberNoteKind === 'correct' ? '需更正' : '确认'}：{s.memberNote}
        </p>
      )}
      {s.canDecide && (s.status === 'pending' || s.status === 'deferred') && (
        <form
          aria-label="处理建议"
          onSubmit={(event) => {
            event.preventDefault();
            void decision.execute({
              id: s.id,
              expectedVersion: version,
              action:
                (s.kind === 'capability_candidate' ||
                  s.kind === 'asset_candidate') &&
                action === 'accept'
                  ? 'accept_adjusted'
                  : action,
              reason,
              ...(s.kind === 'capability_candidate' && action === 'accept'
                ? {
                    adjusted: {
                      ...capability,
                      ...(capabilityVersion != null
                        ? { capabilityVersion }
                        : {}),
                      ...(capabilityStatus ? { status: capabilityStatus } : {}),
                      confidentialityChecked: privacyChecked,
                    },
                  }
                : {}),
              ...(s.kind === 'asset_candidate' && action === 'accept'
                ? {
                    adjusted: {
                      ...asset,
                      ...assetApproval,
                      productId: assetApproval.productId || null,
                    },
                  }
                : {}),
              ...(action === 'defer' ? { deferUntil } : {}),
            });
          }}
        >
          <label>
            处理方式
            <select
              value={action}
              onChange={(e) =>
                setAction(e.target.value as keyof typeof actions)
              }
            >
              {Object.entries(actions).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          {s.kind === 'capability_candidate' && action === 'accept' && (
            <CapabilityReview
              draft={capability}
              onChange={setCapability}
              status={capabilityStatus}
              onStatusChange={setCapabilityStatus}
              checked={privacyChecked}
              onCheck={setPrivacyChecked}
              current={s.capabilityStatus}
            />
          )}
          {s.kind === 'asset_candidate' && action === 'accept' && (
            <AssetReview
              draft={asset}
              onChange={setAsset}
              approval={assetApproval}
              onApproval={setAssetApproval}
              productPaginationLabel={productPaginationLabel}
            />
          )}
          <label>
            决定原因
            <textarea
              value={reason}
              required={action === 'reject'}
              maxLength={20000}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
          {action === 'defer' && (
            <Field
              label="复查日期"
              type="date"
              value={deferUntil}
              required
              onChange={(e) => setDeferUntil(e.target.value)}
            />
          )}
          <button
            type="submit"
            disabled={
              decision.isPending ||
              (s.kind === 'capability_candidate' &&
                action === 'accept' &&
                (!privacyChecked ||
                  (!s.capabilityStatus && !capabilityStatus))) ||
              (s.kind === 'asset_candidate' &&
                action === 'accept' &&
                (!assetApproval.status ||
                  !assetApproval.confidentialityChecked ||
                  (assetApproval.status === 'restricted' &&
                    !assetApproval.restrictionsText.trim())))
            }
          >
            {actions[action]}
          </button>
          <CommandError command={decision} />
        </form>
      )}
      {s.canMemberNote && (
        <form
          aria-label="本人意见"
          onSubmit={(event) => {
            event.preventDefault();
            void memberNote.execute({
              id: s.id,
              kind: noteKind,
              text: note,
              expectedVersion: version,
            });
          }}
        >
          <label>
            意见类型
            <select
              value={noteKind}
              onChange={(e) =>
                setNoteKind(e.target.value as 'confirm' | 'correct')
              }
            >
              <option value="confirm">确认</option>
              <option value="correct">需更正</option>
            </select>
          </label>
          <label>
            本人留言
            <textarea
              required
              maxLength={20000}
              value={note}
              onChange={(e) => setNote(e.target.value)}
            />
          </label>
          <button type="submit" disabled={memberNote.isPending}>
            保存留言
          </button>
          <CommandError command={memberNote} />
        </form>
      )}
      {(version !== s.version || capabilityVersion !== s.capabilityVersion) && (
        <button
          type="button"
          disabled={decision.isPending || memberNote.isPending}
          onClick={() => {
            setVersion(s.version);
            setCapabilityVersion(s.capabilityVersion);
            setReason('');
            setDeferUntil('');
            setNote(s.memberNote ?? '');
            setNoteKind(s.memberNoteKind ?? 'confirm');
            setCapability(capabilityDraft(s.content));
            setCapabilityStatus('');
            setPrivacyChecked(false);
            setAsset(assetDraft(s.content));
            setAssetApproval(emptyApproval);
          }}
        >
          重载当前内容（清除草稿）
        </button>
      )}
    </article>
  );
}

export function SuggestionsPage({
  id,
  scopeId,
  viewerId,
}: {
  id?: string;
  scopeId?: string;
  viewerId: string;
}) {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<string>();
  const list = useQuery(
    trpc.suggestion.listForMe.queryOptions(
      { limit: 20, cursor, scopeId },
      { enabled: !id },
    ),
  );
  const detail = useQuery(
    trpc.suggestion.get.queryOptions(
      { id: id ?? '' },
      { enabled: Boolean(id) },
    ),
  );
  const query = id ? detail : list;
  const items = id
    ? detail.data
      ? [detail.data]
      : []
    : (list.data?.items ?? []);
  return (
    <section>
      <PageHeader title={id ? '建议详情' : '待我处理'} />
      <p>建议经人工采纳后才会形成正式记录；本人留言不等于采纳。</p>
      {id && <a href="#/ai/suggestions">返回待我处理</a>}
      <button
        type="button"
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        刷新建议
      </button>
      {query.isPending && <p role="status">正在读取建议</p>}
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {!query.isPending && !query.error && items.length === 0 && (
        <p>暂无待处理建议</p>
      )}
      {!query.error &&
        items.map((s, index) =>
          s.kind === 'risk_candidate' ? (
            <RiskCandidateCard key={s.id} suggestion={s} viewerId={viewerId} />
          ) : (
            <SuggestionCard
              key={s.id}
              suggestion={s}
              productPaginationLabel={
                id ? undefined : `第 ${index + 1} 条建议的所属产品`
              }
            />
          ),
        )}
      {!id && cursor && (
        <button
          type="button"
          aria-label="待我处理：回到第一页"
          onClick={() => setCursor(undefined)}
        >
          回到第一页
        </button>
      )}
      {!id && list.data?.nextCursor && (
        <button
          type="button"
          aria-label="待我处理：下一页"
          disabled={list.isFetching}
          onClick={() => setCursor(list.data.nextCursor ?? undefined)}
        >
          下一页
        </button>
      )}
    </section>
  );
}
