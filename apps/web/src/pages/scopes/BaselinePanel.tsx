import { type UseQueryResult, useQuery } from '@tanstack/react-query';
import type { TRPCClientErrorLike } from '@trpc/client';
import type { inferRouterOutputs } from '@trpc/server';
import { useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { type Item, itemTypes, type Scope } from './shared.js';

type Version = inferRouterOutputs<AppRouter>['baseline']['version'];
type Content = Version['content'];
export const baselineKinds = {
  initial: '初始基线',
  change: '正式变更',
  text_correction: '文字修正',
};
export function effectiveDate(value: string) {
  return new Date(value).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' });
}

function Conditions({ rows }: { rows: Content['releaseConditions'] }) {
  return (
    <ul>
      {rows.map((c) => (
        <li key={c.versionId}>
          {c.text}（第 {c.versionNo} 版）
        </li>
      ))}
    </ul>
  );
}
function Deliverables({ rows }: { rows: Content['deliverables'] }) {
  return (
    <ul>
      {rows.map((d) => (
        <li key={d.workItemId}>
          交付物：{d.title}
          {d.isExternalCommitment && '（对外承诺）'}
          <Conditions rows={d.conditions} />
        </li>
      ))}
    </ul>
  );
}

function VersionDetails({
  row,
  items,
  release,
}: {
  row: Version;
  items: Item[];
  release: boolean;
}) {
  const c = row.content;
  const titles = new Map(items.map((i) => [i.id, i.title]));
  return (
    <article>
      <h3>第 {row.versionNo} 版</h3>
      <p>
        {baselineKinds[row.kind]} · 生效时间：{effectiveDate(row.effectiveAt)}
      </p>
      {row.kind === 'text_correction' && <p>修正原因：{row.reason}</p>}
      <p>目标：{c.goal || '未填写'}</p>
      <p>范围：{c.scopeText || '未填写'}</p>
      <p>主要验收要求：{c.acceptanceRequirements || '未填写'}</p>
      <h4>里程碑</h4>
      {c.milestones.length === 0 && <p>无</p>}
      <ul>
        {c.milestones.map((m) => (
          <li key={m.workItemId}>
            {m.title} · {m.targetDate}
            {m.isExternalCommitment && '（对外承诺）'}
            <Conditions rows={m.requiredConditions} />
            <Deliverables rows={m.deliverables} />
          </li>
        ))}
      </ul>
      <h4>根级交付物</h4>
      {c.deliverables.length ? (
        <Deliverables rows={c.deliverables} />
      ) : (
        <p>无</p>
      )}
      <h4>资源承诺</h4>
      {c.resources.length ? (
        <ul>
          {c.resources.map((r, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: 只读版本中的资源行没有独立 ID，顺序固定。
            <li key={index}>
              {r.text}
              {r.workItemId &&
                `（${titles.get(r.workItemId) ?? r.workItemId}）`}
            </li>
          ))}
        </ul>
      ) : (
        <p>无</p>
      )}
      {release && (
        <>
          <h4>发布条件</h4>
          {c.releaseConditions.length ? (
            <Conditions rows={c.releaseConditions} />
          ) : (
            <p>无</p>
          )}
        </>
      )}
      {c.externalCommitments && (
        <>
          <h4>对外承诺</h4>
          {c.externalCommitments.length ? (
            <ul>
              {c.externalCommitments.map((r) => (
                <li key={r.id}>
                  {r.text}
                  {r.dueDate && ` · ${r.dueDate}`}
                  {r.customer && ` · ${r.customer}`}
                </li>
              ))}
            </ul>
          ) : (
            <p>无</p>
          )}
        </>
      )}
    </article>
  );
}

type ConfirmDraft = {
  version: number | null;
  stale: boolean;
  flags: Record<string, boolean>;
  commitments: {
    key: string;
    text: string;
    dueDate: string;
    customer: string;
  }[];
  resources: { key: string; text: string; workItemId: string | null }[];
};
function emptyDraft(): ConfirmDraft {
  return {
    version: null,
    stale: false,
    flags: {},
    commitments: [],
    resources: [],
  };
}
export function useBaselineDraft() {
  return useState(emptyDraft);
}
type DraftState = ReturnType<typeof useBaselineDraft>;

function ConfirmForm({
  scope,
  items,
  refresh,
  draftState: [draft, setDraft],
  readBlocked,
}: {
  scope: Scope;
  items: Item[];
  refresh: () => Promise<void>;
  draftState: DraftState;
  readBlocked: boolean;
}) {
  const trpc = useTRPC();
  const { version, stale, flags, commitments, resources } = draft;
  const [reloading, setReloading] = useState(false);
  const needsReview = stale || (version !== null && version !== scope.version);
  const confirm = useCommand(
    trpc.baseline.confirm.mutationOptions({
      onSuccess: refresh,
      onError: (error) => {
        if (error.data?.appCode === 'STALE_VERSION')
          setDraft((d) => ({ ...d, stale: true }));
      },
    }),
  );
  const own = items.filter((i) => !i.referenced && i.status !== 'cancelled');
  const availableIds = new Set(own.map((i) => i.id));
  const missingTarget = (id: string | null) =>
    id !== null && !availableIds.has(id);
  const blocked =
    readBlocked ||
    reloading ||
    needsReview ||
    resources.some((r) => missingTarget(r.workItemId));
  const included = own.filter(
    (i) => i.type === 'milestone' || i.type === 'deliverable',
  );
  function edit(patch: Partial<ConfirmDraft>) {
    setDraft((d) => ({ ...d, version: d.version ?? scope.version, ...patch }));
    confirm.discardAttempt();
  }
  function editCommitment(
    key: string,
    patch: Partial<Omit<ConfirmDraft['commitments'][number], 'key'>>,
  ) {
    edit({
      commitments: commitments.map((r) =>
        r.key === key ? { ...r, ...patch } : r,
      ),
    });
  }
  function editResource(
    key: string,
    patch: Partial<Omit<ConfirmDraft['resources'][number], 'key'>>,
  ) {
    edit({
      resources: resources.map((r) => (r.key === key ? { ...r, ...patch } : r)),
    });
  }
  async function restart() {
    setReloading(true);
    try {
      await refresh();
      const keys = [
        trpc.scope.get.queryKey({ id: scope.id }),
        trpc.scope.items.queryKey({ id: scope.id }),
        trpc.baseline.current.queryKey({ scopeId: scope.id }),
      ];
      if (
        keys.every(
          (key) => queryClient.getQueryState(key)?.status === 'success',
        )
      ) {
        setDraft(emptyDraft());
        confirm.discardAttempt();
      }
    } finally {
      setReloading(false);
    }
  }
  return (
    <form
      aria-label="确认初始基线"
      onSubmit={(e) => {
        e.preventDefault();
        if (blocked) return;
        const expectedVersion = version ?? scope.version;
        setDraft((d) => ({ ...d, version: expectedVersion }));
        void confirm.execute({
          scopeId: scope.id,
          expectedVersion,
          externalItemIds: included
            .filter((i) => flags[i.id] ?? i.isExternalCommitment)
            .map((i) => i.id),
          externalCommitments: commitments.map((r) => ({
            text: r.text.trim(),
            dueDate: r.dueDate || null,
            customer: r.customer.trim(),
          })),
          resources: resources.map((r) => ({
            text: r.text.trim(),
            workItemId: r.workItemId,
          })),
        });
      }}
    >
      {needsReview && (
        <div role="alert">
          <p>项目或版本已被修改，请核对后再确认</p>
          <button
            type="button"
            disabled={readBlocked || confirm.isPending || reloading}
            onClick={() => void restart()}
          >
            按最新内容重新填写
          </button>
        </div>
      )}
      <fieldset disabled={readBlocked || confirm.isPending || reloading}>
        <legend>确认初始基线</legend>
        <h3>纳入基线的工作项</h3>
        {included.length === 0 && <p>暂无里程碑或交付物</p>}
        {included.map((i) => (
          <label className="setting-toggle" key={i.id}>
            <input
              type="checkbox"
              checked={flags[i.id] ?? i.isExternalCommitment}
              onChange={(e) =>
                edit({ flags: { ...flags, [i.id]: e.target.checked } })
              }
            />
            {itemTypes[i.type]} · {i.title}
            {i.type === 'milestone' &&
              ` · ${i.plannedDue ?? '缺少计划截止日期'}`}{' '}
            · 对外承诺
          </label>
        ))}
        <h3>对外承诺</h3>
        {commitments.map((row) => (
          <fieldset key={row.key}>
            <Field
              label="承诺内容"
              value={row.text}
              onChange={(e) =>
                editCommitment(row.key, { text: e.target.value })
              }
              required
              maxLength={20000}
            />
            <Field
              label="承诺日期"
              value={row.dueDate}
              onChange={(e) =>
                editCommitment(row.key, { dueDate: e.target.value })
              }
              type="date"
            />
            <Field
              label="客户"
              value={row.customer}
              onChange={(e) =>
                editCommitment(row.key, { customer: e.target.value })
              }
              maxLength={20000}
            />
            <button
              type="button"
              onClick={() => {
                edit({
                  commitments: commitments.filter((r) => r.key !== row.key),
                });
              }}
            >
              移除对外承诺
            </button>
          </fieldset>
        ))}
        <button
          type="button"
          onClick={() => {
            edit({
              commitments: [
                ...commitments,
                {
                  key: crypto.randomUUID(),
                  text: '',
                  dueDate: '',
                  customer: '',
                },
              ],
            });
          }}
        >
          添加对外承诺
        </button>
        <h3>资源承诺</h3>
        {resources.map((row) => (
          <fieldset key={row.key}>
            <Field
              label="资源内容"
              value={row.text}
              onChange={(e) => editResource(row.key, { text: e.target.value })}
              required
              maxLength={20000}
            />
            <label>
              关联工作项
              <select
                value={row.workItemId ?? ''}
                onChange={(e) =>
                  editResource(row.key, { workItemId: e.target.value || null })
                }
              >
                {row.workItemId && missingTarget(row.workItemId) && (
                  <option value={row.workItemId} disabled>
                    原关联工作项不可用
                  </option>
                )}
                <option value="">
                  整个{scope.kind === 'project' ? '项目' : '版本'}
                </option>
                {own.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.title}
                  </option>
                ))}
              </select>
            </label>
            {missingTarget(row.workItemId) && (
              <p role="alert">关联的工作项已不在本项目或版本中，请重新选择</p>
            )}
            <button
              type="button"
              onClick={() => {
                edit({ resources: resources.filter((r) => r.key !== row.key) });
              }}
            >
              移除资源承诺
            </button>
          </fieldset>
        ))}
        <button
          type="button"
          onClick={() => {
            edit({
              resources: [
                ...resources,
                { key: crypto.randomUUID(), text: '', workItemId: null },
              ],
            });
          }}
        >
          添加资源承诺
        </button>
        <button type="submit" disabled={blocked}>
          确认基线
        </button>
      </fieldset>
      {!blocked && <CommandError command={confirm} />}
    </form>
  );
}

type CorrectionDraft = {
  row: Version;
  edits: Record<string, string>;
  reason: string;
  stale: boolean;
};
export function useCorrectionDraft() {
  return useState<CorrectionDraft | null>(null);
}
type CorrectionState = ReturnType<typeof useCorrectionDraft>;

function CorrectionForm({
  draft,
  currentId,
  readBlocked,
  update,
  refresh,
  close,
}: {
  draft: CorrectionDraft;
  currentId: string | null;
  readBlocked: boolean;
  update: (draft: CorrectionDraft) => void;
  refresh: () => Promise<void>;
  close: () => void;
}) {
  const trpc = useTRPC();
  const { row, edits, reason } = draft;
  const stale = draft.stale || (currentId !== null && currentId !== row.id);
  const blocked = readBlocked || stale;
  const command = useCommand(
    trpc.baseline.correctText.mutationOptions({
      onSuccess: async () => {
        close();
        await refresh();
      },
      onError: (error) => {
        if (error.data?.appCode === 'STALE_VERSION') {
          update({ ...draft, stale: true });
          void refresh();
        }
      },
    }),
  );
  const content = row.content;
  const field = (
    name: string,
    label: string,
    value: string,
    required = false,
    maxLength = 20000,
  ) => (
    <label key={name}>
      {label}
      <textarea
        name={name}
        value={edits[name] ?? value}
        onChange={(event) =>
          update({ ...draft, edits: { ...edits, [name]: event.target.value } })
        }
        required={required}
        maxLength={maxLength}
      />
    </label>
  );
  function conditions(rows: Content['releaseConditions'], label: string) {
    return rows.map((c) => field(c.conditionId, label, c.text, true));
  }
  function deliverable(d: Content['deliverables'][number]) {
    return (
      <fieldset key={d.workItemId}>
        <legend>{d.title}</legend>
        {field(d.workItemId, '交付物标题', d.title, true, 200)}
        {conditions(d.conditions, '验收条件')}
      </fieldset>
    );
  }
  return (
    <form
      aria-label="文字修正"
      onSubmit={(event) => {
        event.preventDefault();
        if (blocked) return;
        const values = new FormData(event.currentTarget);
        const text = (name: string) => String(values.get(name));
        const condition = (c: Content['releaseConditions'][number]) => ({
          conditionId: c.conditionId,
          text: text(c.conditionId),
        });
        const corrected = (d: Content['deliverables'][number]) => ({
          ...d,
          title: text(d.workItemId),
          conditions: d.conditions.map(condition),
        });
        const draft = {
          goal: text('goal'),
          scopeText: text('scopeText'),
          acceptanceRequirements: text('acceptanceRequirements'),
          milestones: content.milestones.map((m) => ({
            ...m,
            title: text(m.workItemId),
            requiredConditions: m.requiredConditions.map(condition),
            deliverables: m.deliverables.map(corrected),
          })),
          deliverables: content.deliverables.map(corrected),
          releaseConditions: content.releaseConditions.map(condition),
          resources: content.resources.map((r, i) => ({
            ...r,
            text: text(`resource-${i}`),
          })),
          externalCommitments: content.externalCommitments?.map((r) => ({
            ...r,
            text: text(`external-${r.id}`),
            customer: text(`customer-${r.id}`),
          })),
        };
        void command.execute({
          scopeId: row.scopeId,
          expectedBaselineVersionId: row.id,
          draft,
          reason,
        });
      }}
    >
      <fieldset disabled={command.isPending || blocked}>
        <legend>文字修正（第 {row.versionNo} 版）</legend>
        {field('goal', '目标', content.goal)}
        {field('scopeText', '范围', content.scopeText)}
        {field(
          'acceptanceRequirements',
          '主要验收要求',
          content.acceptanceRequirements,
        )}
        {content.milestones.map((m) => (
          <fieldset key={m.workItemId}>
            <legend>{m.title}</legend>
            {field(m.workItemId, '里程碑标题', m.title, true, 200)}
            {conditions(m.requiredConditions, '必要验收条件')}
            {m.deliverables.map(deliverable)}
          </fieldset>
        ))}
        {content.deliverables.map(deliverable)}
        {conditions(content.releaseConditions, '发布条件')}
        {content.resources.map((r, i) =>
          field(`resource-${i}`, '资源内容', r.text, true),
        )}
        {content.externalCommitments?.map((r) => (
          <fieldset key={r.id}>
            <legend>对外承诺</legend>
            {field(`external-${r.id}`, '承诺内容', r.text, true)}
            {field(`customer-${r.id}`, '客户', r.customer)}
          </fieldset>
        ))}
        <Field
          label="修正原因"
          value={reason}
          onChange={(e) => update({ ...draft, reason: e.target.value })}
          maxLength={20000}
          required
        />
        <button type="submit" disabled={!reason.trim()}>
          保存文字修正
        </button>
      </fieldset>
      {stale && <p role="alert">基线已被修改，请核对后再提交</p>}
      <button type="button" disabled={command.isPending} onClick={close}>
        关闭文字修正
      </button>
      {!blocked && <CommandError command={command} />}
    </form>
  );
}

function BaselineReadError({
  label,
  query,
}: {
  label: string;
  query: {
    error: unknown;
    isFetching: boolean;
    refetch: () => Promise<unknown>;
  };
}) {
  return (
    <>
      <p role="alert">
        {label}读取失败，{commandMessage(query.error)}
      </p>
      <button
        type="button"
        disabled={query.isFetching}
        onClick={() => void query.refetch()}
      >
        重新读取{label}
      </button>
    </>
  );
}

export function BaselinePanel({
  scope,
  current,
  items,
  canConfirm,
  draftState,
  correctionState: [correction, setCorrection],
  openCorrection,
  scopeReady,
  itemsReady,
  refresh,
}: {
  scope: Scope;
  current: UseQueryResult<Version | null, TRPCClientErrorLike<AppRouter>>;
  items: Item[];
  canConfirm: boolean;
  draftState: DraftState;
  correctionState: CorrectionState;
  openCorrection: (() => void) | undefined;
  scopeReady: boolean;
  itemsReady: boolean;
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const target = { scopeId: scope.id };
  const [selected, setSelected] = useState<string | null>(null);
  const canShowBaseline =
    !current.error || (current.error.data?.httpStatus ?? 503) >= 500;
  const showHistory =
    scopeReady &&
    canShowBaseline &&
    Boolean(scope.currentBaselineVersionId || current.data);
  const history = useQuery(
    trpc.baseline.versions.queryOptions(target, {
      enabled: showHistory,
    }),
  );
  const historical = useQuery(
    trpc.baseline.version.queryOptions(
      { versionId: selected ?? '' },
      { enabled: showHistory && !!selected },
    ),
  );
  return (
    <section className="card" aria-label="基线">
      <h2>基线</h2>
      {current.data &&
        scope.status !== 'closed' &&
        scope.status !== 'cancelled' && (
          <a href={`#/scopes/${scope.id}/change-requests/new`}>申请变更基线</a>
        )}
      {current.isPending && <p role="status">正在读取基线</p>}
      {current.error && <BaselineReadError label="当前基线" query={current} />}
      {scopeReady && !current.error && current.data && (
        <VersionDetails
          row={current.data}
          items={items}
          release={scope.kind === 'release'}
        />
      )}
      {canConfirm &&
        canShowBaseline &&
        scope.status !== 'closed' &&
        scope.status !== 'cancelled' &&
        (correction ? (
          <CorrectionForm
            draft={correction}
            currentId={current.data?.id ?? null}
            readBlocked={
              !scopeReady ||
              !itemsReady ||
              !current.data ||
              Boolean(current.error) ||
              current.isFetching
            }
            update={setCorrection}
            refresh={refresh}
            close={() => setCorrection(null)}
          />
        ) : (
          openCorrection && (
            <button type="button" onClick={openCorrection}>
              文字修正
            </button>
          )
        ))}
      {showHistory && (
        <>
          <h3>历次版本</h3>
          {history.error ? (
            <BaselineReadError label="历次版本" query={history} />
          ) : (
            <ul>
              {history.data?.map((v) => (
                <li key={v.id}>
                  <button type="button" onClick={() => setSelected(v.id)}>
                    查看第 {v.versionNo} 版
                  </button>{' '}
                  · {baselineKinds[v.kind]} · {effectiveDate(v.effectiveAt)}
                </li>
              ))}
            </ul>
          )}
          {selected && (
            <section aria-label="历史版本详情">
              {historical.error ? (
                <BaselineReadError label="历史版本详情" query={historical} />
              ) : historical.data ? (
                <VersionDetails
                  row={historical.data}
                  items={items}
                  release={scope.kind === 'release'}
                />
              ) : (
                <p role="status">正在读取历史版本</p>
              )}
              <button type="button" onClick={() => setSelected(null)}>
                收起历史版本
              </button>
            </section>
          )}
        </>
      )}
      {current.data === null && canShowBaseline && (
        <>
          <p>尚未确认基线</p>
          {canConfirm &&
            !scope.currentBaselineVersionId &&
            (scope.status === 'draft' || scope.status === 'active') && (
              <ConfirmForm
                key={scope.id}
                scope={scope}
                items={items}
                refresh={refresh}
                draftState={draftState}
                readBlocked={
                  !scopeReady ||
                  !itemsReady ||
                  Boolean(current.error) ||
                  current.isFetching
                }
              />
            )}
        </>
      )}
    </section>
  );
}
