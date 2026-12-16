import { useQuery } from '@tanstack/react-query';
import type { inferRouterOutputs } from '@trpc/server';
import { useId, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import {
  AssociationPicker,
  type Choice,
} from '../../components/ui/AssociationPicker.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { PageHeader } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC, useTRPCClient } from '../../trpc.js';
import { useUserNames } from '../scopes/shared.js';

type Plan = inferRouterOutputs<AppRouter>['plan']['listWeek']['items'][number];
type Draft = {
  detail: string;
  workItemId: string | null;
  version: number;
  baseDetail: string;
};
const today = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date());

function PlanTarget({
  value,
  onChange,
  paginationLabel,
  disabled = false,
}: {
  value: string | null;
  onChange: (id: string | null) => void;
  paginationLabel: string;
  disabled?: boolean;
}) {
  const trpc = useTRPC();
  const [search, setSearch] = useState('');
  const [scopeId, setScopeId] = useState('');
  const [scope, setScope] = useState<Choice>();
  const [keyword, setKeyword] = useState('');
  const [cursor, setCursor] = useState<string>();
  const scopes = useQuery(
    trpc.scope.list.queryOptions({ search, cursor, limit: 20 }),
  );
  const items = useQuery(
    trpc.scope.items.queryOptions({ id: scopeId }, { enabled: !!scopeId }),
  );
  const selected = useQuery(
    trpc.workItem.get.queryOptions({ id: value ?? '' }, { enabled: !!value }),
  );
  return (
    <fieldset disabled={disabled}>
      <AssociationPicker
        label="关联项目或版本"
        search={search}
        onSearch={(v) => {
          setSearch(v);
          setCursor(undefined);
        }}
        value={scope}
        onSelect={(option) => {
          setScope(option);
          setScopeId(option?.id ?? '');
          onChange(null);
          setKeyword('');
        }}
        choices={['project', 'release'].flatMap(
          (kind) =>
            scopes.data?.items
              .filter((s) => s.kind === kind)
              .map((s) => ({
                id: s.id,
                label: s.name,
                group: kind === 'project' ? '项目' : '版本',
                detail: s.plannedEnd ?? undefined,
              })) ?? [],
        )}
        loading={scopes.isPending}
        error={scopes.isError}
        retry={() => void scopes.refetch()}
      >
        {cursor && (
          <button
            aria-label={`${paginationLabel}：回到第一页`}
            type="button"
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {scopes.data?.nextCursor && (
          <button
            aria-label={`${paginationLabel}：下一页`}
            type="button"
            onClick={() => setCursor(scopes.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </AssociationPicker>
      <AssociationPicker
        label="关联工作项"
        value={
          value
            ? {
                id: value,
                label: selected.isSuccess
                  ? selected.data.title
                  : '当前关联工作项',
                group: '工作项',
              }
            : undefined
        }
        search={keyword}
        onSearch={setKeyword}
        onSelect={(c) => onChange(c?.id ?? null)}
        choices={
          items.data
            ?.filter((i) =>
              i.title.toLowerCase().includes(keyword.toLowerCase()),
            )
            .map((i) => ({
              id: i.id,
              label: i.title,
              group: '工作项',
              detail: scope?.label,
            })) ?? []
        }
        loading={items.isLoading}
        error={items.isError}
        retry={() => void items.refetch()}
      />
      {(scopes.error || items.error || selected.error) && (
        <p role="alert">
          {commandMessage(scopes.error ?? items.error ?? selected.error)}
        </p>
      )}
    </fieldset>
  );
}

function PlanRow({
  row,
  weekStart,
  refresh,
  targetListLabel,
}: {
  row: Plan;
  weekStart: string;
  refresh: () => Promise<unknown>;
  targetListLabel: string;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const detailId = useId();
  const commentId = useId();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [review, setReview] = useState<{
    reviewComment: string;
    confirmed: boolean;
    version: number;
  } | null>(null);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const names = useUserNames([row.ownerId, row.reviewedBy]);
  const target = useQuery(
    trpc.workItem.get.queryOptions(
      { id: row.workItemId ?? '' },
      { enabled: !!row.workItemId },
    ),
  );
  const update = useCommand(
    trpc.plan.update.mutationOptions({
      onSuccess: async () => {
        await refresh();
        setDraft(null);
      },
    }),
  );
  const complete = useCommand(
    trpc.plan.complete.mutationOptions({ onSuccess: refresh }),
  );
  const cancel = useCommand(
    trpc.plan.cancel.mutationOptions({ onSuccess: refresh }),
  );
  const reviewCommand = useCommand(
    trpc.plan.review.mutationOptions({
      onSuccess: async () => {
        await refresh();
        setReview(null);
      },
    }),
  );
  const busy =
    update.isPending ||
    complete.isPending ||
    cancel.isPending ||
    reviewCommand.isPending ||
    reloading;
  const reviewValue = review ?? row;
  const versioned = { id: row.id, expectedVersion: row.version };
  const open = !row.completed && !row.cancelledAt;
  async function reload() {
    setReloadError(null);
    setReloading(true);
    try {
      let cursor: string | undefined;
      let fresh: Plan | undefined;
      do {
        const result = await client.plan.listWeek.query({
          weekStart,
          ownerId: row.ownerId,
          limit: 100,
          cursor,
        });
        fresh = result.items.find((item) => item.id === row.id);
        cursor = result.nextCursor ?? undefined;
      } while (!fresh && cursor);
      if (!fresh) throw new Error('无法读取计划');
      if (draft)
        setDraft({
          detail: fresh.detail,
          workItemId: fresh.workItemId,
          version: fresh.version,
          baseDetail: fresh.detail,
        });
      if (review)
        setReview({
          reviewComment: fresh.reviewComment,
          confirmed: fresh.confirmed,
          version: fresh.version,
        });
      await refresh();
    } catch (error) {
      setReloadError(commandMessage(error));
    } finally {
      setReloading(false);
    }
  }
  return (
    <article className="card">
      <h2>{draft?.baseDetail ?? row.detail}</h2>
      <p>
        {names.name(row.ownerId)} · 原计划周：{row.weekStart}
      </p>
      <p>{row.completed ? '已完成' : row.cancelledAt ? '已取消' : '未完成'}</p>
      <p>{row.confirmed ? '已确认' : '未确认'}</p>
      {row.workItemId && target.data && (
        <p>
          <a href={`#/scopes/${target.data.scopeId}`}>{target.data.title}</a>
        </p>
      )}
      {target.error && <p role="alert">{commandMessage(target.error)}</p>}
      {names.error && <p role="alert">{commandMessage(names.error)}</p>}
      {row.reviewComment && <p>{row.reviewComment}</p>}
      {row.reviewedBy && <p>批注人：{names.name(row.reviewedBy)}</p>}
      {row.canEdit && (
        <div>
          {draft ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void update.execute({
                  id: row.id,
                  expectedVersion: draft.version,
                  detail: draft.detail,
                  workItemId: draft.workItemId,
                });
              }}
            >
              <label htmlFor={detailId}>修改计划内容</label>
              <textarea
                id={detailId}
                disabled={busy}
                value={draft.detail}
                required
                maxLength={20000}
                onChange={(e) => setDraft({ ...draft, detail: e.target.value })}
              />
              <PlanTarget
                value={draft.workItemId}
                paginationLabel={targetListLabel}
                disabled={busy}
                onChange={(workItemId) => setDraft({ ...draft, workItemId })}
              />
              <button type="submit" disabled={busy || !draft.detail.trim()}>
                保存修改
              </button>
            </form>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() =>
                setDraft({
                  detail: row.detail,
                  workItemId: row.workItemId,
                  version: row.version,
                  baseDetail: row.detail,
                })
              }
            >
              编辑计划
            </button>
          )}
          {open && (
            <div className="actions">
              <button
                type="button"
                disabled={busy || !!draft}
                onClick={() => void complete.execute(versioned)}
              >
                标记完成
              </button>
              <button
                type="button"
                disabled={busy || !!draft}
                onClick={() => void cancel.execute(versioned)}
              >
                取消计划
              </button>
            </div>
          )}
        </div>
      )}
      {row.canReview && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void reviewCommand.execute({
              id: row.id,
              expectedVersion: review?.version ?? row.version,
              reviewComment: reviewValue.reviewComment,
              confirmed: reviewValue.confirmed,
            });
          }}
        >
          <label htmlFor={commentId}>批注</label>
          <textarea
            id={commentId}
            disabled={busy}
            value={reviewValue.reviewComment}
            maxLength={20000}
            onChange={(e) =>
              setReview({
                reviewComment: e.target.value,
                confirmed: reviewValue.confirmed,
                version: review?.version ?? row.version,
              })
            }
          />
          <label className="inline">
            <input
              type="checkbox"
              disabled={busy}
              checked={reviewValue.confirmed}
              onChange={(e) =>
                setReview({
                  reviewComment: reviewValue.reviewComment,
                  confirmed: e.target.checked,
                  version: review?.version ?? row.version,
                })
              }
            />
            已看过并确认
          </label>
          <button type="submit" disabled={busy}>
            保存批注与确认
          </button>
        </form>
      )}
      {(draft || review) && (
        <button type="button" disabled={busy} onClick={() => void reload()}>
          重载本条
        </button>
      )}
      {reloadError && <p role="alert">{reloadError}</p>}
      <CommandError command={update} />
      <CommandError command={complete} />
      <CommandError command={cancel} />
      <CommandError command={reviewCommand} />
    </article>
  );
}

function PlanList({ date, mine }: { date: string; mine: boolean }) {
  const trpc = useTRPC();
  const [cursor, setCursor] = useState<string>();
  const input = { weekStart: date, cursor, limit: 20 };
  const list = useQuery(
    mine
      ? trpc.plan.listMine.queryOptions(input)
      : trpc.plan.listWeek.queryOptions(input),
  );
  async function refresh() {
    await queryClient.invalidateQueries({ queryKey: trpc.plan.pathKey() });
  }
  return (
    <section>
      <button
        type="button"
        disabled={list.isFetching}
        onClick={() => void list.refetch()}
      >
        刷新计划
      </button>
      {list.isPending && <p role="status">正在读取计划</p>}
      {list.error && <p role="alert">{commandMessage(list.error)}</p>}
      {list.data?.items.map((row, index) => (
        <PlanRow
          key={row.id}
          row={row}
          weekStart={date}
          refresh={refresh}
          targetListLabel={`第 ${index + 1} 条周计划的关联项目或版本`}
        />
      ))}
      {list.data?.items.length === 0 && <p>本周暂无计划</p>}
      <div className="actions">
        {cursor && (
          <button
            aria-label="周计划：回到第一页"
            type="button"
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {list.data?.nextCursor && (
          <button
            aria-label="周计划：下一页"
            type="button"
            onClick={() => setCursor(list.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </section>
  );
}

function NewPlan({ date }: { date: string }) {
  const trpc = useTRPC();
  const id = useId();
  const [detail, setDetail] = useState('');
  const [workItemId, setWorkItemId] = useState<string | null>(null);
  const create = useCommand(
    trpc.plan.create.mutationOptions({
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: trpc.plan.pathKey() });
        setDetail('');
        setWorkItemId(null);
      },
    }),
  );
  return (
    <form
      className="card"
      onSubmit={(e) => {
        e.preventDefault();
        void create.execute({ weekStart: date, detail, workItemId });
      }}
    >
      <label htmlFor={id}>计划内容</label>
      <textarea
        id={id}
        disabled={create.isPending}
        required
        value={detail}
        maxLength={20000}
        onChange={(e) => setDetail(e.target.value)}
      />
      <PlanTarget
        value={workItemId}
        paginationLabel="新建周计划的关联项目或版本"
        onChange={setWorkItemId}
        disabled={create.isPending}
      />
      <button type="submit" disabled={create.isPending || !detail.trim()}>
        添加计划
      </button>
      <CommandError command={create} />
    </form>
  );
}

export function WeeklyPlanPage({ initialDate }: { initialDate?: string }) {
  const [date, setDate] = useState(initialDate ?? today);
  const [range, setRange] = useState(initialDate ? 'visible' : 'mine');
  return (
    <section className="weekly-plans">
      <PageHeader title="周计划" />
      <p>
        每周从周日开始；以前各周未完成的计划继续显示。确认表示负责人已看过，未确认也可以执行和完成。
      </p>
      <div className="filter-bar">
        <Field
          label="所在周日期"
          type="date"
          value={date}
          onChange={(e) => {
            if (e.target.value) setDate(e.target.value);
          }}
        />
        <label>
          查看范围
          <select
            aria-label="查看范围"
            value={range}
            onChange={(e) => setRange(e.target.value)}
          >
            <option value="mine">我的计划</option>
            <option value="visible">我能查看的计划</option>
          </select>
        </label>
      </div>
      <div className="compose-grid">
        <NewPlan date={date} />
        <PlanList
          key={`${date}:${range}`}
          date={date}
          mine={range === 'mine'}
        />
      </div>
    </section>
  );
}
