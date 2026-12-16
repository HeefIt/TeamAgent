import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { useTRPC, useTRPCClient } from '../../trpc.js';
import { RecordIssues } from '../risks/RecordIssues.js';
import { type Item, type Scope, UserSelect, useUserNames } from './shared.js';

type Outputs = inferRouterOutputs<AppRouter>['delivery'];
type Kind = 'partial' | 'complete';
type DeliveryDraft = {
  kind: Kind;
  selected: Record<string, string>;
  customerConclusion: string;
  outstanding: { key: string; text: string; ownerId: string; plan: string }[];
  fulfilled: string[];
};
function emptyDraft(kind: Kind): DeliveryDraft {
  return {
    kind,
    selected: {},
    customerConclusion: '',
    outstanding: [],
    fulfilled: [],
  };
}
export function useProjectDeliveryDraft() {
  return useState(() => emptyDraft('partial'));
}
type DraftState = ReturnType<typeof useProjectDeliveryDraft>;
function RevisionSelect({
  item,
  value,
  change,
}: {
  item: Item;
  value: string;
  change: (id: string) => void;
}) {
  const trpc = useTRPC();
  const query = useQuery(
    trpc.deliverable.get.queryOptions({ deliverableId: item.id }),
  );
  return (
    <div>
      <label>
        {item.title}的交付修订
        <select
          value={value}
          onChange={(e) => change(e.target.value)}
          disabled={!query.data || Boolean(query.error)}
        >
          <option value="">本次不交付</option>
          {query.data?.revisions.map((r) => (
            <option value={r.id} key={r.id}>
              {r.label}
            </option>
          ))}
        </select>
      </label>
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
    </div>
  );
}

type FormProps = {
  draftState: DraftState;
  scope: Scope;
  refreshCount: number;
  items: Item[];
  open: Outputs['listForProject']['outstanding'];
  onRecorded: () => Promise<void>;
};
function DeliveryForm({
  scope,
  refreshCount,
  items,
  open,
  draftState: [draft, setDraft],
  onRecorded,
}: FormProps) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const { kind, selected, customerConclusion, outstanding, fulfilled } = draft;
  const owners = useUserNames(outstanding.map((row) => row.ownerId));
  const previewKey = JSON.stringify([
    refreshCount,
    scope.version,
    items.map((item) => item.id),
    open.map((row) => row.id),
  ]);
  const [reviewed, setReviewed] = useState<{
    key: string;
    result: Outputs['previewDelivery'];
  }>();
  const preview = reviewed?.key === previewKey ? reviewed.result : undefined;
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const command = useCommand(
    trpc.delivery.recordDelivery.mutationOptions({
      onSuccess: onRecorded,
      onError: (error) => {
        const code = error.data?.appCode;
        if (
          code === 'VALIDATION' ||
          code === 'INVALID_STATE' ||
          code === 'STALE_VERSION'
        ) {
          setReviewed(undefined);
          setConfirmed(false);
        }
      },
    }),
  );
  function resetPreview() {
    setReviewed(undefined);
    setError('');
    setConfirmed(false);
    command.discardAttempt();
  }
  function changeDraft(patch: Partial<DeliveryDraft>) {
    resetPreview();
    setDraft((current) => ({ ...current, ...patch }));
  }
  const input = {
    projectId: scope.id,
    kind,
    items: items
      .filter((i) => selected[i.id])
      .map((i) => ({
        deliverableId: i.id,
        revisionId: selected[i.id] as string,
      })),
    fulfilledOutstandingIds: open
      .filter((i) => fulfilled.includes(i.id))
      .map((i) => i.id),
  };
  async function inspect() {
    resetPreview();
    setChecking(true);
    try {
      setReviewed({
        key: previewKey,
        result: await client.delivery.previewDelivery.query(input),
      });
    } catch (e) {
      setError(commandMessage(e));
    } finally {
      setChecking(false);
    }
  }
  const blocked =
    kind === 'complete' &&
    Boolean(preview?.uncovered.length || preview?.openOutstanding.length);
  const incomplete =
    !customerConclusion.trim() ||
    outstanding.some((i) => !i.text.trim() || !i.ownerId || !i.plan.trim());
  function editOutstanding(
    key: string,
    patch: { text?: string; ownerId?: string; plan?: string },
  ) {
    changeDraft({
      outstanding: outstanding.map((row) =>
        row.key === key ? { ...row, ...patch } : row,
      ),
    });
  }
  return (
    <form
      aria-label="登记项目交付"
      onSubmit={(e) => {
        e.preventDefault();
        if (
          !preview ||
          blocked ||
          incomplete ||
          (preview.warnings.length && !confirmed)
        )
          return;
        void command.execute({
          ...input,
          expectedVersion: scope.version,
          customerConclusion,
          outstanding: outstanding.map(({ text, ownerId, plan }) => ({
            text,
            ownerId,
            plan,
          })),
          acknowledgedWarnings: preview.warnings,
        });
      }}
    >
      <fieldset disabled={checking || command.isPending}>
        <legend>{kind === 'partial' ? '登记部分交付' : '登记交付完成'}</legend>
        <label>
          交付类型
          <select
            value={kind}
            onChange={(e) => setDraft(emptyDraft(e.target.value as Kind))}
          >
            <option value="partial">部分交付</option>
            <option value="complete">交付完成</option>
          </select>
        </label>
        {items.map((item) => (
          <RevisionSelect
            key={item.id}
            item={item}
            value={selected[item.id] ?? ''}
            change={(value) =>
              changeDraft({ selected: { ...selected, [item.id]: value } })
            }
          />
        ))}
        <Field
          label="客户结论"
          required
          maxLength={20000}
          value={customerConclusion}
          onChange={(e) => changeDraft({ customerConclusion: e.target.value })}
        />
        {open.map((i) => (
          <label key={i.id}>
            <input
              type="checkbox"
              checked={fulfilled.includes(i.id)}
              onChange={(e) =>
                changeDraft({
                  fulfilled: e.target.checked
                    ? [...fulfilled, i.id]
                    : fulfilled.filter((id) => id !== i.id),
                })
              }
            />
            已履行：{i.text}
          </label>
        ))}
        {kind === 'partial' && (
          <>
            {outstanding.map((row, n) => (
              <fieldset key={row.key}>
                <legend>新增未完成内容 {n + 1}</legend>
                <Field
                  label="未完成内容"
                  required
                  maxLength={20000}
                  value={row.text}
                  onChange={(e) =>
                    editOutstanding(row.key, { text: e.target.value })
                  }
                />
                <UserSelect
                  label="责任人"
                  value={row.ownerId}
                  selected={owners.byId.get(row.ownerId)}
                  onChange={(ownerId) => editOutstanding(row.key, { ownerId })}
                />
                <Field
                  label="履行计划"
                  required
                  maxLength={20000}
                  value={row.plan}
                  onChange={(e) =>
                    editOutstanding(row.key, { plan: e.target.value })
                  }
                />
                <button
                  type="button"
                  onClick={() =>
                    changeDraft({
                      outstanding: outstanding.filter((i) => i.key !== row.key),
                    })
                  }
                >
                  移除此项
                </button>
              </fieldset>
            ))}
            <button
              type="button"
              onClick={() =>
                changeDraft({
                  outstanding: [
                    ...outstanding,
                    {
                      key: crypto.randomUUID(),
                      text: '',
                      ownerId: '',
                      plan: '',
                    },
                  ],
                })
              }
            >
              添加未完成内容
            </button>
          </>
        )}
        <button
          type="button"
          disabled={kind === 'partial' && !input.items.length}
          onClick={() => void inspect()}
        >
          预览交付
        </button>
        {preview && (
          <section aria-label="交付预览">
            <h3>交付预览</h3>
            <h4>
              未覆盖的交付物{scope.currentBaselineVersionId && '（按当前基线）'}
            </h4>
            {preview.uncovered.length ? (
              <ul>
                {preview.uncovered.map((i) => (
                  <li key={i.id}>{i.title}</li>
                ))}
              </ul>
            ) : (
              <p>全部交付物已覆盖</p>
            )}
            <h4>仍未履行的内容</h4>
            {preview.openOutstanding.length || outstanding.length ? (
              <ul>
                {preview.openOutstanding.map((i) => (
                  <li key={i.id}>{i.text}</li>
                ))}
                {outstanding.map((i) => (
                  <li key={i.key}>{i.text}（本次登记）</li>
                ))}
              </ul>
            ) : (
              <p>没有未履行的内容</p>
            )}
            <h4>交付提示</h4>
            {preview.warnings.length ? (
              <>
                <p style={{ whiteSpace: 'pre-line' }}>
                  {preview.warnings.join('\n')}
                </p>
                <label>
                  <input
                    type="checkbox"
                    checked={confirmed}
                    onChange={(e) => {
                      command.discardAttempt();
                      setConfirmed(e.target.checked);
                    }}
                  />
                  已确认上述提示
                </label>
              </>
            ) : (
              <p>没有交付提示</p>
            )}
            <button
              type="submit"
              disabled={
                incomplete ||
                blocked ||
                Boolean(preview.warnings.length && !confirmed)
              }
            >
              确认登记交付
            </button>
          </section>
        )}
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <CommandError
        command={{ ...command, canRetry: Boolean(preview) && command.canRetry }}
      />
    </form>
  );
}
export function ProjectDeliveryPanel({
  draftState,
  scope,
  refreshCount,
  items,
  canManage,
  refresh,
}: {
  draftState: DraftState;
  scope: Scope;
  refreshCount: number;
  items: Item[];
  canManage: boolean;
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const history = useQuery(
    trpc.delivery.listForProject.queryOptions({ projectId: scope.id }),
  );
  const [draft, setDraft] = draftState;
  const [recordedCount, setRecordedCount] = useState(0);
  const data = history.data;
  const labels = new Map(
    data?.deliveries.map((r, n) => [
      r.id,
      `第 ${data.deliveries.length - n} 次交付`,
    ]),
  );
  return (
    <section className="card" aria-label="项目交付">
      <h2>项目交付</h2>
      {history.isPending && <p role="status">正在读取交付记录</p>}
      {history.error && <p role="alert">{commandMessage(history.error)}</p>}
      {data && (
        <>
          <h3>交付记录</h3>
          {!data.deliveries.length && <p>暂无交付记录</p>}
          {data.deliveries.map((r) => (
            <article key={r.id}>
              <h4>
                {labels.get(r.id)} ·{' '}
                {r.kind === 'partial' ? '部分交付' : '交付完成'}
              </h4>
              <p>
                {r.actorName}（{r.actingAs === 'admin' ? '管理员' : '根负责人'}
                ） ·{' '}
                {new Date(r.createdAt).toLocaleString('zh-CN', {
                  timeZone: 'Asia/Shanghai',
                })}
              </p>
              <ul>
                {r.deliveredItems.map((i) => (
                  <li key={i.deliverableId}>
                    {i.deliverableTitle} · {i.revisionLabel}
                  </li>
                ))}
              </ul>
              <p>客户结论：{r.customerConclusion}</p>
              {r.warnings.length > 0 && (
                <p style={{ whiteSpace: 'pre-line' }}>
                  {r.warnings.join('\n')}
                </p>
              )}
              <RecordIssues
                origin={{ projectDeliveryId: r.id }}
                label={`${scope.name}的${labels.get(r.id)}`}
                risks={r.linkedRisks}
              />
            </article>
          ))}
          <h3>未完成内容</h3>
          {!data.outstanding.length && <p>暂无未完成内容</p>}
          <ul>
            {data.outstanding.map((i) => (
              <li key={i.id}>
                {i.text} · {i.ownerName} · {i.plan} ·{' '}
                {i.state === 'removed' ? (
                  <a href={`#/change-requests/${i.removedChangeRequestId}`}>
                    已调出基线
                  </a>
                ) : i.state === 'open' ? (
                  '未履行'
                ) : (
                  '已履行'
                )}
                <p>
                  {labels.get(i.createdByDeliveryId)}登记
                  {i.fulfilledByDeliveryId &&
                    `，${labels.get(i.fulfilledByDeliveryId)}履行`}
                </p>
              </li>
            ))}
          </ul>
          {scope.status === 'active' && canManage && !history.error && (
            <DeliveryForm
              key={`${recordedCount}:${draft.kind}`}
              draftState={draftState}
              scope={scope}
              refreshCount={refreshCount}
              items={items.filter(
                (i) =>
                  !i.referenced &&
                  i.type === 'deliverable' &&
                  i.status !== 'cancelled',
              )}
              open={data.outstanding.filter((i) => i.state === 'open')}
              onRecorded={async () => {
                setDraft((current) =>
                  current === draft ? emptyDraft(draft.kind) : current,
                );
                await refresh();
                setRecordedCount((count) => count + 1);
              }}
            />
          )}
        </>
      )}
    </section>
  );
}
