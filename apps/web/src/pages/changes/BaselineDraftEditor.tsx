import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import { useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { Field } from '../../components/ui/Form.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPCClient } from '../../trpc.js';
import { type Item, itemTypes } from '../scopes/shared.js';
export type ChangeInput =
  inferRouterInputs<AppRouter>['changeRequest']['submit'];
export type Draft = NonNullable<
  ChangeInput['payload']['targets'][number]['draft']
>;
type View = inferRouterOutputs<AppRouter>['baseline']['version']['content'];
type Condition = Draft['releaseConditions'][number];
type Deliverable = Draft['deliverables'][number];
export function fromView(view: View): Draft {
  const conditions = (rows: View['releaseConditions']) =>
    rows.map(({ conditionId, text }) => ({ conditionId, text }));
  const deliverable = (d: View['deliverables'][number]) => ({
    ...d,
    conditions: conditions(d.conditions),
  });
  return {
    ...view,
    releaseConditions: conditions(view.releaseConditions),
    deliverables: view.deliverables.map(deliverable),
    milestones: view.milestones.map((m) => ({
      ...m,
      requiredConditions: conditions(m.requiredConditions),
      deliverables: m.deliverables.map(deliverable),
    })),
  };
}
function Conditions({
  label,
  rows,
  onChange,
}: {
  label: string;
  rows: Condition[];
  onChange: (rows: Condition[]) => void;
}) {
  return (
    <fieldset>
      <legend>{label}</legend>
      {rows.map((row, i) => (
        <div key={row.conditionId ?? i}>
          <Field
            label={label}
            value={row.text}
            onChange={(e) =>
              onChange(
                rows.map((r, n) =>
                  n === i ? { ...r, text: e.target.value } : r,
                ),
              )
            }
          />
          <button
            type="button"
            onClick={() => onChange(rows.filter((_, n) => n !== i))}
          >
            移除条件
          </button>
        </div>
      ))}
      <button type="button" onClick={() => onChange([...rows, { text: '' }])}>
        添加{label}
      </button>
    </fieldset>
  );
}
function Flag({
  checked,
  onChange,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label>
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
      />
      对外承诺标记
    </label>
  );
}
export function BaselineDraftEditor({
  draft,
  change,
  items,
  release,
  business,
  setIncluding,
}: {
  draft: Draft;
  change: (draft: Draft) => void;
  items: Item[];
  release: boolean;
  business: boolean;
  setIncluding: (pending: boolean) => void;
}) {
  const client = useTRPCClient();
  const [candidate, setCandidate] = useState(''),
    [error, setError] = useState('');
  const included = new Set(
    [
      ...draft.deliverables,
      ...draft.milestones,
      ...draft.milestones.flatMap((m) => m.deliverables),
    ].map((i) => i.workItemId),
  );
  const choices = items.filter(
    (i) =>
      !included.has(i.id) &&
      i.status !== 'cancelled' &&
      (i.type === 'milestone' || i.type === 'deliverable'),
  );
  function putDeliverables(parent: string | null, rows: Deliverable[]) {
    if (parent)
      change({
        ...draft,
        milestones: draft.milestones.map((m) =>
          m.workItemId === parent ? { ...m, deliverables: rows } : m,
        ),
      });
    else change({ ...draft, deliverables: rows });
  }
  function deliverables(parent: string | null, rows: Deliverable[]) {
    return rows.map((row) => {
      function patch(fields: Partial<Deliverable>) {
        putDeliverables(
          parent,
          rows.map((d) => (d === row ? { ...d, ...fields } : d)),
        );
      }
      return (
        <fieldset key={row.workItemId}>
          <legend>交付物 · {row.title}</legend>
          <Field
            label="交付物标题"
            value={row.title}
            onChange={(e) => patch({ title: e.target.value })}
          />
          <Flag
            checked={row.isExternalCommitment}
            onChange={(v) => patch({ isExternalCommitment: v })}
          />
          <Conditions
            label="验收条件"
            rows={row.conditions}
            onChange={(conditions) => patch({ conditions })}
          />
          <button
            type="button"
            onClick={() =>
              putDeliverables(
                parent,
                rows.filter((d) => d !== row),
              )
            }
          >
            移出交付物
          </button>
        </fieldset>
      );
    });
  }
  async function add() {
    const row = choices.find((i) => i.id === candidate);
    if (!row) return;
    setError('');
    setIncluding(true);
    try {
      let parent = items.find((i) => i.id === row.parentId);
      while (parent && parent.type !== 'milestone')
        parent = items.find((i) => i.id === parent?.parentId);
      if (
        row.type === 'deliverable' &&
        parent &&
        !draft.milestones.some((m) => m.workItemId === parent?.id)
      ) {
        setError('请先纳入所属里程碑');
        return;
      }
      const conditions = (
        await client.condition.list.query({ workItemId: row.id })
      ).items
        .filter((c) => c.active)
        .map((c) => ({ conditionId: c.id, text: c.text }));
      const item = {
        workItemId: row.id,
        title: row.title,
        isExternalCommitment: row.isExternalCommitment,
      };
      if (row.type === 'milestone')
        change({
          ...draft,
          milestones: [
            ...draft.milestones,
            {
              ...item,
              targetDate: row.plannedDue ?? '',
              requiredConditions: conditions,
              deliverables: [],
            },
          ],
        });
      else {
        const group = draft.milestones.find((m) => m.workItemId === parent?.id);
        putDeliverables(group?.workItemId ?? null, [
          ...(group?.deliverables ?? draft.deliverables),
          { ...item, conditions },
        ]);
      }
      setCandidate('');
    } catch (e) {
      setError(commandMessage(e));
    } finally {
      setIncluding(false);
    }
  }
  return (
    <fieldset>
      <legend>基线草稿</legend>
      {(
        [
          ['goal', '目标'],
          ['scopeText', '范围文字'],
          ['acceptanceRequirements', '主要验收要求'],
        ] as const
      ).map(([key, label]) => (
        <label key={key}>
          {label}
          <textarea
            value={draft[key]}
            onChange={(e) => change({ ...draft, [key]: e.target.value })}
          />
        </label>
      ))}
      {draft.milestones.map((m) => {
        const patch = (fields: Partial<typeof m>) =>
          change({
            ...draft,
            milestones: draft.milestones.map((row) =>
              row === m ? { ...m, ...fields } : row,
            ),
          });
        return (
          <fieldset key={m.workItemId}>
            <legend>里程碑 · {m.title}</legend>
            <Field
              label="里程碑标题"
              value={m.title}
              onChange={(e) => patch({ title: e.target.value })}
            />
            <Field
              label="计划日期"
              type="date"
              value={m.targetDate}
              onChange={(e) => patch({ targetDate: e.target.value })}
            />
            <Flag
              checked={m.isExternalCommitment}
              onChange={(v) => patch({ isExternalCommitment: v })}
            />
            <Conditions
              label="必要条件"
              rows={m.requiredConditions}
              onChange={(requiredConditions) => patch({ requiredConditions })}
            />
            {deliverables(m.workItemId, m.deliverables)}
            <button
              type="button"
              onClick={() =>
                change({
                  ...draft,
                  milestones: draft.milestones.filter((row) => row !== m),
                })
              }
            >
              移出里程碑及其交付物
            </button>
          </fieldset>
        );
      })}
      {deliverables(null, draft.deliverables)}
      <label>
        基线外工作项
        <select
          value={candidate}
          onChange={(e) => setCandidate(e.target.value)}
        >
          <option value="">请选择工作项</option>
          {choices.map((i) => (
            <option key={i.id} value={i.id}>
              {itemTypes[i.type]} · {i.title}
            </option>
          ))}
        </select>
      </label>
      <button type="button" disabled={!candidate} onClick={() => void add()}>
        纳入工作项
      </button>
      {error && <p role="alert">{error}</p>}
      {release && (
        <Conditions
          label="发布条件"
          rows={draft.releaseConditions}
          onChange={(releaseConditions) =>
            change({ ...draft, releaseConditions })
          }
        />
      )}
      <fieldset>
        <legend>关键资源承诺</legend>
        {draft.resources.map((row, i) => {
          const patch = (fields: Partial<typeof row>) =>
            change({
              ...draft,
              resources: draft.resources.map((r, n) =>
                n === i ? { ...r, ...fields } : r,
              ),
            });
          return (
            // biome-ignore lint/suspicious/noArrayIndexKey: 资源没有行 ID，字段均由父草稿控制。
            <div key={i}>
              <Field
                label="资源内容"
                value={row.text}
                onChange={(e) => patch({ text: e.target.value })}
              />
              <label>
                关联工作项
                <select
                  value={row.workItemId ?? ''}
                  onChange={(e) =>
                    patch({ workItemId: e.target.value || null })
                  }
                >
                  <option value="">整个范围</option>
                  {row.workItemId &&
                    !items.some((r) => r.id === row.workItemId) && (
                      <option value={row.workItemId}>原关联工作项已移出</option>
                    )}
                  {items.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.title}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                onClick={() =>
                  change({
                    ...draft,
                    resources: draft.resources.filter((_, n) => n !== i),
                  })
                }
              >
                移除资源
              </button>
            </div>
          );
        })}
        <button
          type="button"
          onClick={() =>
            change({
              ...draft,
              resources: [...draft.resources, { workItemId: null, text: '' }],
            })
          }
        >
          添加资源
        </button>
      </fieldset>
      {business && (
        <fieldset>
          <legend>对外承诺</legend>
          {draft.externalCommitments?.map((row, i) => {
            const list = draft.externalCommitments ?? [];
            const patch = (fields: Partial<typeof row>) =>
              change({
                ...draft,
                externalCommitments: list.map((r, n) =>
                  i === n ? { ...r, ...fields } : r,
                ),
              });
            return (
              <div key={row.id ?? i}>
                <Field
                  label="承诺内容"
                  value={row.text}
                  onChange={(e) => patch({ text: e.target.value })}
                />
                <Field
                  label="客户"
                  value={row.customer}
                  onChange={(e) => patch({ customer: e.target.value })}
                />
                <Field
                  label="承诺日期"
                  type="date"
                  value={row.dueDate ?? ''}
                  onChange={(e) => patch({ dueDate: e.target.value || null })}
                />
                <button
                  type="button"
                  onClick={() =>
                    change({
                      ...draft,
                      externalCommitments: list.filter((_, n) => n !== i),
                    })
                  }
                >
                  移除承诺
                </button>
              </div>
            );
          })}
          <button
            type="button"
            onClick={() =>
              change({
                ...draft,
                externalCommitments: [
                  ...(draft.externalCommitments ?? []),
                  { text: '', customer: '', dueDate: null },
                ],
              })
            }
          >
            添加对外承诺
          </button>
        </fieldset>
      )}
    </fieldset>
  );
}
