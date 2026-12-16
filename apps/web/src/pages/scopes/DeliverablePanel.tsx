import { useQuery } from '@tanstack/react-query';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import { useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';

type Inputs = inferRouterInputs<AppRouter>['deliverable'];
type Recheck = NonNullable<
  inferRouterOutputs<AppRouter>['deliverable']['get']['recheck']
>;
export function useRecheckReason() {
  return useState({ recheckId: '', text: '' });
}
type Revision =
  inferRouterOutputs<AppRouter>['deliverable']['get']['revisions'][number];
type RecordInput = Inputs['recordAcceptance'];
type Criterion = {
  conditionVersionId: string;
  text: string;
  versionNo: number;
  result?: 'met' | 'unmet';
  note?: string;
};
export const deliverableStates = {
  not_submitted: '未提交',
  submitted: '已提交',
  in_review: '验收中',
  passed: '验收通过',
  failed: '验收未通过',
  need_more: '要求补充',
};
export const conclusions = {
  pass: '验收通过',
  fail: '验收未通过',
  need_more: '要求补充',
};
const kinds = {
  git: '代码仓库',
  nas: '网络存储',
  physical: '实物',
  other: '其他',
};
const verify = { fixed: '已固定', unverified: '未核验' };

function SubmitRevision({
  deliverableId,
  refresh,
}: {
  deliverableId: string;
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const [kind, setKind] = useState<Revision['kind']>('git');
  const form = useRef<HTMLFormElement>(null);
  const command = useCommand(
    trpc.deliverable.submitRevision.mutationOptions({
      onSuccess: async () => {
        form.current?.reset();
        setKind('git');
        await refresh();
      },
    }),
  );
  return (
    <form
      ref={form}
      onSubmit={(e) => {
        e.preventDefault();
        const fields = new FormData(e.currentTarget);
        const value = (name: string) =>
          String(fields.get(name) ?? '').trim() || undefined;
        void command.execute({
          deliverableId,
          kind,
          label: value('label') ?? '',
          location: value('location'),
          note: value('note'),
          gitCommit: value('commit'),
          gitTag: value('tag'),
        });
      }}
    >
      <fieldset disabled={command.isPending}>
        <legend>提交成果修订</legend>
        <Field label="修订名称" name="label" maxLength={200} required />
        <label>
          修订类型
          <select
            value={kind}
            onChange={(e) => setKind(e.target.value as Revision['kind'])}
          >
            {Object.entries(kinds).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <Field
          label="成果位置"
          name="location"
          required={kind === 'nas' || kind === 'other'}
        />
        {kind === 'git' && (
          <>
            <Field
              label="提交编号"
              name="commit"
              required
              pattern="[0-9a-fA-F]{7,40}"
              title="请输入 7 至 40 位十六进制字符"
            />
            <Field label="代码标签" name="tag" />
          </>
        )}
        <Field label="修订说明" name="note" />
        <button type="submit">提交修订</button>
      </fieldset>
      <CommandError command={command} />
    </form>
  );
}

type Draft = {
  criteria: Criterion[];
  correction?: Revision['records'][number];
};

function ReferenceRevision({
  deliverableId,
  currentSourceId,
  refresh,
}: {
  deliverableId: string;
  currentSourceId?: string;
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const [open, setOpen] = useState(false);
  const [itemId, setItemId] = useState('');
  const [revisionId, setRevisionId] = useState('');
  const options = useQuery(
    trpc.deliverable.referenceOptions.queryOptions(
      { deliverableId },
      { enabled: open || !!currentSourceId },
    ),
  );
  const origin = currentSourceId
    ? options.data?.find((item) =>
        item.revisions.some((r) => r.id === currentSourceId),
      )
    : undefined;
  const selected = currentSourceId
    ? origin
    : options.data?.find((item) => item.id === itemId);
  // 候选按提交时间、修订 ID 降序排列；当前引用之前的同一来源修订才可用于切换。
  const choices = origin
    ? origin.revisions.slice(
        0,
        origin.revisions.findIndex((r) => r.id === currentSourceId),
      )
    : (selected?.revisions ?? []);
  const canSave = !options.error && choices.some((r) => r.id === revisionId);
  const command = useCommand(
    trpc.deliverable.referenceRevision.mutationOptions({
      onSuccess: async () => {
        setOpen(false);
        await refresh();
      },
    }),
  );
  if (!open) {
    if (currentSourceId && !origin)
      return options.error ? (
        <p role="alert">{commandMessage(options.error)}</p>
      ) : null;
    return (
      <button
        type="button"
        disabled={!!currentSourceId && (!choices.length || !!options.error)}
        onClick={() => {
          setItemId('');
          setRevisionId(currentSourceId ? (choices[0]?.id ?? '') : '');
          setOpen(true);
        }}
      >
        {currentSourceId ? '改为引用新修订' : '引用版本修订'}
      </button>
    );
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!canSave) return;
        const fields = new FormData(e.currentTarget);
        void command.execute({
          deliverableId,
          sourceRevisionId: revisionId,
          label: String(fields.get('label') ?? '').trim(),
          note: String(fields.get('note') ?? '').trim() || undefined,
        });
      }}
    >
      <fieldset disabled={command.isPending}>
        <legend>{currentSourceId ? '改为引用新修订' : '引用版本修订'}</legend>
        {options.isPending && <p role="status">正在读取版本交付物</p>}
        {options.error && <p role="alert">{commandMessage(options.error)}</p>}
        {options.data?.length === 0 && <p>已关联版本中没有可引用的修订</p>}
        {currentSourceId ? (
          <p>版本交付物：{origin?.title}</p>
        ) : (
          <label>
            版本交付物
            <select
              required
              value={itemId}
              onChange={(e) => {
                setItemId(e.target.value);
                setRevisionId('');
              }}
            >
              <option value="">请选择交付物</option>
              {options.data?.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.title}
                </option>
              ))}
            </select>
          </label>
        )}
        <label>
          来源修订
          <select
            required
            disabled={!selected}
            value={revisionId}
            onChange={(e) => setRevisionId(e.target.value)}
          >
            <option value="">请选择修订</option>
            {choices.map((r) => (
              <option key={r.id} value={r.id}>
                {r.label}
              </option>
            ))}
          </select>
        </label>
        <Field label="项目修订名称" name="label" maxLength={200} required />
        <Field label="引用说明" name="note" />
        <button type="submit" disabled={!canSave}>
          保存引用
        </button>
        <button type="button" onClick={() => setOpen(false)}>
          取消
        </button>
      </fieldset>
      <CommandError command={command} />
    </form>
  );
}

function AcceptanceForm({
  revisionId,
  draft,
  close,
  refresh,
}: {
  revisionId: string;
  draft: Draft;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const [rows, setRows] = useState(draft.criteria);
  const [conclusion, setConclusion] = useState<RecordInput['conclusion'] | ''>(
    draft.correction?.conclusion ?? '',
  );
  const [findings, setFindings] = useState(draft.correction?.findings ?? '');
  const command = useCommand(
    trpc.deliverable.recordAcceptance.mutationOptions({
      onSuccess: async () => {
        close();
        await refresh();
      },
    }),
  );
  function change(index: number, patch: Partial<Criterion>) {
    setRows((prev) =>
      prev.map((row, i) => (i === index ? { ...row, ...patch } : row)),
    );
  }
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (!conclusion) return;
        const conditionResults: RecordInput['conditionResults'] = [];
        for (const { conditionVersionId, result, note } of rows) {
          if (!result) return;
          conditionResults.push({
            conditionVersionId,
            result,
            note: note?.trim() || undefined,
          });
        }
        void command.execute({
          revisionId,
          conclusion,
          conditionResults,
          findings: findings.trim() || undefined,
          correctsRecordId: draft.correction?.id,
        });
      }}
    >
      <fieldset disabled={command.isPending}>
        <legend>{draft.correction ? '更正验收结论' : '记录验收结论'}</legend>
        {rows.map((row, i) => (
          <div key={row.conditionVersionId}>
            <label>
              {row.text}（第 {row.versionNo} 版）
              <select
                required
                value={row.result ?? ''}
                onChange={(e) =>
                  change(i, { result: e.target.value as Criterion['result'] })
                }
              >
                <option value="">请选择判定</option>
                <option value="met">满足</option>
                <option value="unmet">不满足</option>
              </select>
            </label>
            <Field
              label="判定说明"
              value={row.note ?? ''}
              onChange={(e) => change(i, { note: e.target.value })}
            />
          </div>
        ))}
        <label>
          验收结论
          <select
            required
            value={conclusion}
            onChange={(e) => setConclusion(e.target.value as typeof conclusion)}
          >
            <option value="">请选择结论</option>
            {Object.entries(conclusions).map(([k, label]) => (
              <option key={k} value={k}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <Field
          label="发现的问题"
          value={findings}
          onChange={(e) => setFindings(e.target.value)}
          required={conclusion === 'fail' || conclusion === 'need_more'}
        />
        <button
          type="submit"
          disabled={
            conclusion === 'pass' && rows.some((r) => r.result !== 'met')
          }
        >
          保存验收结论
        </button>
        <button type="button" onClick={close}>
          取消
        </button>
      </fieldset>
      <CommandError command={command} />
    </form>
  );
}

function RevisionHistory({
  revision,
  latest,
  canAccept,
  canReference,
  inReview,
  active,
  recheck,
  reasonState,
  refresh,
}: {
  revision: Revision;
  latest: boolean;
  canAccept: boolean;
  canReference: boolean;
  inReview: boolean;
  active?: Criterion[];
  recheck: Recheck | null;
  reasonState: ReturnType<typeof useRecheckReason>;
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const start = useCommand(
    trpc.deliverable.startReview.mutationOptions({ onSuccess: refresh }),
  );
  const [draft, setDraft] = useState<Draft | null>(null);
  const [reason, setReason] = reasonState;
  const reasonText = reason.recheckId === recheck?.id ? reason.text : '';
  const keep = useCommand(
    trpc.deliverable.keepConclusion.mutationOptions({ onSuccess: refresh }),
  );
  return (
    <article className="card" aria-label={revision.label}>
      <h3>{revision.label}</h3>
      {revision.source && (
        <p>
          来源：{revision.source.deliverableTitle} · {revision.source.label}
        </p>
      )}
      {revision.source?.newerRevisionExists && (
        <>
          <p>版本侧有更新的修订</p>
          {latest && canReference && revision.source.revisionId && (
            <ReferenceRevision
              deliverableId={revision.deliverableId}
              currentSourceId={revision.source.revisionId}
              refresh={refresh}
            />
          )}
        </>
      )}
      <p>
        {kinds[revision.kind]} · {verify[revision.verifyState]} ·{' '}
        {new Date(revision.submittedAt).toLocaleString('zh-CN', {
          timeZone: 'Asia/Shanghai',
        })}
      </p>
      {revision.location && <p>成果位置：{revision.location}</p>}
      {revision.gitCommit && (
        <p>
          提交编号：<code>{revision.gitCommit}</code>
        </p>
      )}
      {revision.gitTag && <p>代码标签：{revision.gitTag}</p>}
      {revision.note && <p className="pre-wrap">{revision.note}</p>}
      {recheck && (
        <p>
          验收条件已变更，待验收负责人决定是否重验{' '}
          <a href={`#/change-requests/${recheck.changeRequestId}`}>
            查看变更申请
          </a>
        </p>
      )}
      {canAccept && latest && (
        <>
          {recheck && (
            <fieldset disabled={keep.isPending}>
              <legend>维持原结论</legend>
              <Field
                label="维持原结论的原因"
                required
                maxLength={20000}
                value={reasonText}
                onChange={(e) =>
                  setReason({ recheckId: recheck.id, text: e.target.value })
                }
              />
              <button
                type="button"
                disabled={!reasonText.trim()}
                onClick={() =>
                  void keep.execute({
                    recheckId: recheck.id,
                    expectedVersion: recheck.version,
                    reason: reasonText.trim(),
                  })
                }
              >
                维持原结论
              </button>
              <CommandError command={keep} />
            </fieldset>
          )}
          {!revision.records.length && !inReview && (
            <button
              type="button"
              disabled={start.isPending}
              onClick={() => void start.execute({ revisionId: revision.id })}
            >
              开始验收
            </button>
          )}
          {!draft && (
            <button
              type="button"
              disabled={!active}
              onClick={() => active && setDraft({ criteria: active })}
            >
              {recheck ? '按新条件重验' : '记录验收结论'}
            </button>
          )}
          <CommandError command={start} />
        </>
      )}
      <ul>
        {revision.rechecks.map((decision) => (
          <li key={decision.id}>
            {decision.state === 'kept'
              ? `维持原结论 · ${decision.reason}`
              : '按新条件重验'}{' '}
            · {decision.actorName}
            {decision.actingAs === 'admin' && '（管理员）'} ·{' '}
            {decision.decidedAt &&
              new Date(decision.decidedAt).toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
              })}{' '}
            <a href={`#/change-requests/${decision.changeRequestId}`}>
              查看变更申请
            </a>
          </li>
        ))}
        {revision.records.map((record, i) => (
          <li key={record.id}>
            <p>
              {record.isCorrection && '更正 · '}
              {conclusions[record.conclusion]} · {verify[record.verifyState]}
            </p>
            <p>
              {record.actorName} ·{' '}
              {new Date(record.createdAt).toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
              })}
            </p>
            {record.findings && (
              <p className="pre-wrap">发现的问题：{record.findings}</p>
            )}
            <ul>
              {record.conditionResults.map((r) => (
                <li key={r.conditionVersionId}>
                  {r.text}（第 {r.versionNo} 版） ·{' '}
                  {r.result === 'met' ? '满足' : '不满足'}
                  {r.note && ` · ${r.note}`}
                </li>
              ))}
            </ul>
            {canAccept && i === 0 && !draft && (
              <button
                type="button"
                onClick={() =>
                  setDraft({
                    criteria: record.conditionResults,
                    correction: record,
                  })
                }
              >
                更正
              </button>
            )}
          </li>
        ))}
      </ul>
      {draft && canAccept && (latest || draft.correction) && (
        <AcceptanceForm
          revisionId={revision.id}
          draft={draft}
          close={() => setDraft(null)}
          refresh={refresh}
        />
      )}
    </article>
  );
}

export function DeliverablePanel({
  deliverableId,
  reasonState,
}: {
  deliverableId: string;
  reasonState: ReturnType<typeof useRecheckReason>;
}) {
  const trpc = useTRPC();
  const options = trpc.deliverable.get.queryOptions({ deliverableId });
  const detail = useQuery(options);
  // 与详情页的条件列表共用查询，使本页新建或修改的条件立即可用于验收。
  const conditions = useQuery(
    trpc.condition.list.queryOptions(
      { workItemId: deliverableId },
      { enabled: detail.data?.canAccept === true },
    ),
  );
  const refresh = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: options.queryKey }),
      queryClient.invalidateQueries(
        trpc.condition.list.queryFilter({ workItemId: deliverableId }),
      ),
      queryClient.invalidateQueries(
        trpc.workItem.get.queryFilter({ id: deliverableId }),
      ),
      queryClient.invalidateQueries(trpc.center.pathFilter()),
      queryClient.invalidateQueries(trpc.notification.pathFilter()),
      queryClient.invalidateQueries({
        queryKey: trpc.dependency.listFor.pathKey(),
      }),
    ]);
  };
  const data = detail.data;
  const active = conditions.error
    ? undefined
    : conditions.data?.items
        .filter((r) => r.active)
        .map((r) => ({
          conditionVersionId: r.versionId,
          versionNo: r.versionNo,
          text: r.text,
        }));
  return (
    <section aria-label="交付物验收">
      <h2>交付物验收</h2>
      <button
        type="button"
        disabled={detail.isFetching}
        onClick={() => void refresh()}
      >
        刷新验收记录
      </button>
      {detail.isPending && <p role="status">正在读取交付物验收记录</p>}
      {detail.error && <p role="alert">{commandMessage(detail.error)}</p>}
      {data && !detail.error && (
        <>
          <p>
            验收状态：
            <output aria-label="当前验收状态">
              {deliverableStates[data.state]}
            </output>
          </p>
          <p>验收负责人：{data.acceptanceOwner.name}</p>
          {data.canSubmit && (
            <SubmitRevision deliverableId={deliverableId} refresh={refresh} />
          )}
          {data.canReference && (
            <ReferenceRevision
              deliverableId={deliverableId}
              refresh={refresh}
            />
          )}
          {data.canAccept && conditions.error && (
            <p role="alert">{commandMessage(conditions.error)}</p>
          )}
          {data.revisions.map((r) => (
            <RevisionHistory
              key={`${r.id}:${r.records[0]?.id ?? ''}:${r.id === data.latestRevisionId ? (data.recheck?.id ?? 'latest') : ''}`}
              revision={r}
              latest={r.id === data.latestRevisionId}
              inReview={data.state === 'in_review'}
              canAccept={data.canAccept}
              canReference={data.canReference}
              active={active}
              recheck={r.id === data.latestRevisionId ? data.recheck : null}
              reasonState={reasonState}
              refresh={refresh}
            />
          ))}
        </>
      )}
    </section>
  );
}
