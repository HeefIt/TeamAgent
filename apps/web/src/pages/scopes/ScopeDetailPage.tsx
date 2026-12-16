import { useQuery } from '@tanstack/react-query';
import {
  createExpandedRowModel,
  rowExpandingFeature,
  tableFeatures,
  useTable,
} from '@tanstack/react-table';
import { useMemo, useRef, useState } from 'react';
import { CommandError, Field } from '../../components/ui/Form.js';
import { Status } from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC, useTRPCClient } from '../../trpc.js';
import { ScopeChanges } from '../changes/ChangeRequestPage.js';
import { BaselineCompare } from './BaselineCompare.js';
import {
  BaselinePanel,
  useBaselineDraft,
  useCorrectionDraft,
} from './BaselinePanel.js';
import { DelegationPanel } from './DelegationPanel.js';
import { ItemPreview } from './ItemPreview.js';
import { MilestoneLine } from './MilestoneLine.js';
import {
  ProjectDeliveryPanel,
  useProjectDeliveryDraft,
} from './ProjectDeliveryPanel.js';
import { ReleasePublishPanel } from './ReleasePublishPanel.js';
import { ScopeBasicInfoEditor } from './ScopeBasicInfo.js';
import { ScopeHistory } from './ScopeHistory.js';
import { ScopeLifecycleActions } from './ScopeLifecycleActions.js';
import { ScopeMembersPanel } from './ScopeMembersPanel.js';
import {
  type Item,
  itemStatuses,
  itemTypes,
  progressText,
  type Scope,
  scopeStatusText,
  type User,
  UserSelect,
  useUserNames,
} from './shared.js';
import { WorkItemDialog } from './WorkItemDialog.js';
import { WorkItemHistory } from './WorkItemHistory.js';

const features = tableFeatures({
  rowExpandingFeature,
  expandedRowModel: createExpandedRowModel(),
});
const columns = [
  { accessorKey: 'title', header: '工作项' },
  { accessorKey: 'type', header: '类型' },
  { accessorKey: 'ownerId', header: '负责人' },
  { accessorKey: 'status', header: '状态' },
  { accessorKey: 'progress', header: '进度' },
  { id: 'actions', header: '操作' },
];
type Node = Item & { children: Node[] };
const emptyItems: Item[] = [];

type OwnerDraft = { version: number; newOwnerId: string; reason: string };
function OwnerChangeForm({
  id,
  kind,
  version,
  draft,
  change,
  onSaved,
}: {
  id: string;
  kind: 'root' | 'acceptance';
  version: number;
  draft: OwnerDraft;
  change: (fn: (current: OwnerDraft) => OwnerDraft) => void;
  onSaved: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const submitted = useRef(draft);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState('');
  const names = useUserNames([draft.newOwnerId]);
  const title = kind === 'root' ? '更换根负责人' : '更换验收负责人';
  async function success(after: { version: number }) {
    change((current) =>
      current === submitted.current
        ? { version: after.version, newOwnerId: '', reason: '' }
        : { ...current, version: after.version },
    );
    await onSaved();
  }
  const root = useCommand(
    trpc.scope.changeRootOwner.mutationOptions({ onSuccess: success }),
  );
  const acceptance = useCommand(
    trpc.workItem.changeAcceptanceOwner.mutationOptions({ onSuccess: success }),
  );
  const command = kind === 'root' ? root : acceptance;
  const pending = checking || command.isPending;
  const read = () =>
    kind === 'root'
      ? client.scope.get.query({ id })
      : client.workItem.get.query({ id });
  function submit() {
    setError('');
    submitted.current = draft;
    return command.execute({
      id,
      expectedVersion: draft.version,
      newOwnerId: draft.newOwnerId,
      reason: draft.reason,
    });
  }
  return (
    <form
      className="card"
      aria-label={title}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <h2>{title}</h2>
      <fieldset disabled={pending}>
        <legend>新负责人及原因</legend>
        <UserSelect
          label="新负责人"
          value={draft.newOwnerId}
          selected={names.byId.get(draft.newOwnerId)}
          onChange={(newOwnerId) =>
            change((current) => ({ ...current, newOwnerId }))
          }
        />
        <Field
          label="更换原因"
          required
          maxLength={20000}
          value={draft.reason}
          onChange={(event) =>
            change((current) => ({ ...current, reason: event.target.value }))
          }
        />
        {version !== draft.version && (
          <p role="status">内容已更新，草稿保留；请重新读取后再提交。</p>
        )}
        <button
          type="submit"
          disabled={
            version !== draft.version ||
            !draft.newOwnerId ||
            !draft.reason.trim()
          }
        >
          保存更换
        </button>
        <button
          type="button"
          onClick={async () => {
            setChecking(true);
            setError('');
            try {
              const latest = await read();
              change(() => ({
                version: latest.version,
                newOwnerId: '',
                reason: '',
              }));
              await queryClient.invalidateQueries({
                queryKey: trpc.scope.pathKey(),
              });
            } catch (failure) {
              setError(commandMessage(failure));
            } finally {
              setChecking(false);
            }
          }}
        >
          重新读取负责人并重填
        </button>
      </fieldset>
      {error && <p role="alert">{error}</p>}
      {names.error && <p role="alert">{commandMessage(names.error)}</p>}
      <CommandError command={command} />
    </form>
  );
}

function ItemActions({
  item,
  projectId,
  onEdit,
  onHistory,
  refresh,
  onAcceptance,
}: {
  item: Item;
  projectId: string;
  onEdit: () => void;
  onHistory: () => void;
  refresh: () => Promise<void>;
  onAcceptance?: () => void;
}) {
  const trpc = useTRPC();
  const status = useCommand(
    trpc.workItem.setStatus.mutationOptions({ onSuccess: refresh }),
  );
  const recheck = useCommand(
    trpc.workItem.confirmRecheck.mutationOptions({ onSuccess: refresh }),
  );
  const remove = useCommand(
    trpc.scope.removeItemRef.mutationOptions({ onSuccess: refresh }),
  );
  const pending = status.isPending || recheck.isPending || remove.isPending;
  return (
    <>
      <div className="actions">
        <a href={`#/workitems/${item.id}`}>详情</a>
        {!item.referenced && (
          <>
            <button type="button" disabled={pending} onClick={onEdit}>
              编辑
            </button>
            {onAcceptance && (
              <button type="button" disabled={pending} onClick={onAcceptance}>
                更换验收负责人
              </button>
            )}
            {item.status !== 'cancelled' && (
              <label className="status-control">
                调整状态
                <select
                  aria-label={`调整${item.title}状态`}
                  value={item.status}
                  disabled={pending}
                  onChange={(event) =>
                    void status.execute({
                      id: item.id,
                      expectedVersion: item.version,
                      status: event.target.value as
                        | 'todo'
                        | 'in_progress'
                        | 'done',
                    })
                  }
                >
                  {(['todo', 'in_progress', 'done'] as const).map((value) => (
                    <option key={value} value={value}>
                      {itemStatuses[value]}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {item.needsRecheck && (
              <>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() =>
                    void recheck.execute({
                      id: item.id,
                      expectedVersion: item.version,
                      stillDone: true,
                    })
                  }
                >
                  确认仍已完成
                </button>
                <button
                  type="button"
                  disabled={pending}
                  onClick={() =>
                    void recheck.execute({
                      id: item.id,
                      expectedVersion: item.version,
                      stillDone: false,
                    })
                  }
                >
                  恢复进行中
                </button>
              </>
            )}
          </>
        )}
        <button type="button" onClick={onHistory}>
          历史
        </button>
        {item.referenced && item.referenceId && item.referenceVersion && (
          <button
            type="button"
            disabled={pending}
            onClick={() => {
              if (item.referenceId && item.referenceVersion)
                void remove.execute({
                  projectId,
                  workItemId: item.id,
                  id: item.referenceId,
                  expectedVersion: item.referenceVersion,
                });
            }}
          >
            移除引用
          </button>
        )}
      </div>
      <CommandError command={status} />
      <CommandError command={recheck} />
      <CommandError command={remove} />
    </>
  );
}

function ReleaseReferences({
  projectId,
  items,
  refresh,
}: {
  projectId: string;
  items: Item[];
  refresh: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const [release, setRelease] = useState<Scope | null>(null);
  const [workItemId, setWorkItemId] = useState('');
  const [notice, setNotice] = useState('');
  const releases = useQuery(
    trpc.scope.list.queryOptions({
      kind: 'release',
      search,
      cursor,
      limit: 20,
    }),
  );
  const tree = useQuery(
    trpc.workItem.tree.queryOptions(
      { scopeId: release?.id ?? '' },
      { enabled: Boolean(release) },
    ),
  );
  const link = useCommand(
    trpc.scope.linkRelease.mutationOptions({
      onSuccess: () => {
        setNotice('版本已关联');
        return refresh();
      },
    }),
  );
  const add = useCommand(
    trpc.scope.addItemRef.mutationOptions({
      onSuccess: async () => {
        setNotice('引用已添加');
        setWorkItemId('');
        await refresh();
      },
    }),
  );
  const pending = link.isPending || add.isPending;
  return (
    <section className="card" aria-label="版本关联与引用">
      <h2>版本关联与引用</h2>
      <p>选择版本并关联后，可引用其中的工作项。引用只展示所选节点。</p>
      <Field
        label="搜索版本"
        type="search"
        disabled={pending}
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setCursor(undefined);
        }}
      />
      <label>
        关联版本
        <select
          aria-label="关联版本"
          value={release?.id ?? ''}
          disabled={pending || releases.isPending || Boolean(releases.error)}
          onChange={(event) => {
            setRelease(
              releases.data?.items.find(
                (item) => item.id === event.target.value,
              ) ?? null,
            );
            setWorkItemId('');
            setNotice('');
          }}
        >
          <option value="">请选择版本</option>
          {release &&
            !releases.data?.items.some((item) => item.id === release.id) && (
              <option value={release.id}>{release.name}</option>
            )}
          {releases.data?.items.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      {releases.error && <p role="alert">{commandMessage(releases.error)}</p>}
      <div className="actions">
        {cursor && (
          <button
            aria-label="关联版本：回到第一页"
            type="button"
            disabled={pending || releases.isFetching}
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {releases.data?.nextCursor && (
          <button
            aria-label="关联版本：下一页"
            type="button"
            disabled={pending || releases.isFetching}
            onClick={() => setCursor(releases.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
        <button
          type="button"
          disabled={!release || pending}
          onClick={() => {
            if (release)
              void link.execute({ projectId, releaseId: release.id });
          }}
        >
          关联版本
        </button>
      </div>
      {release && (
        <>
          <a href={`#/scopes/${release.id}`}>打开所选版本</a>
          <label>
            引用工作项
            <select
              aria-label="引用工作项"
              value={workItemId}
              disabled={pending || tree.isPending || Boolean(tree.error)}
              onChange={(event) => setWorkItemId(event.target.value)}
            >
              <option value="">请选择工作项</option>
              {tree.data
                ?.filter((node) => !items.some((item) => item.id === node.id))
                .map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.title}
                  </option>
                ))}
            </select>
          </label>
          <button
            type="button"
            disabled={!workItemId || pending}
            onClick={() => void add.execute({ projectId, workItemId })}
          >
            添加引用
          </button>
          {tree.error && <p role="alert">{commandMessage(tree.error)}</p>}
        </>
      )}
      <CommandError command={link} />
      <CommandError command={add} />
      {notice && <p role="status">{notice}</p>}
    </section>
  );
}

export function ScopeDetailPage({ id: routeId }: { id: string }) {
  const id = routeId.toLowerCase();
  const [refreshCount, setRefreshCount] = useState(0);
  const deliveryDraft = useProjectDeliveryDraft();
  const baselineDraft = useBaselineDraft();
  const correctionDraft = useCorrectionDraft();
  const trpc = useTRPC();
  const me = useQuery(trpc.auth.me.queryOptions());
  const scope = useQuery(trpc.scope.get.queryOptions({ id }));
  const alertCount = useQuery(
    trpc.alert.scopeAlertCount.queryOptions(
      { scopeId: id },
      { enabled: scope.isSuccess },
    ),
  );
  const candidateCount = useQuery(
    trpc.riskAssist.candidateCount.queryOptions(
      { scopeId: id },
      { enabled: scope.isSuccess },
    ),
  );
  const baseline = useQuery(
    trpc.baseline.current.queryOptions(
      { scopeId: id },
      { enabled: Boolean(scope.data) },
    ),
  );
  const list = useQuery(trpc.scope.items.queryOptions({ id }));
  const items = list.error ? emptyItems : (list.data ?? emptyItems);
  const [selected, setSelected] = useState<string>();
  const focused = items.find((item) => item.id === selected) ?? items[0];
  const preview = useRef<HTMLElement>(null);
  function select(id: string) {
    setSelected(id);
    if (matchMedia('(max-width:960px)').matches)
      requestAnimationFrame(() =>
        preview.current?.scrollIntoView({ block: 'start' }),
      );
  }
  const names = useUserNames([
    scope.data?.rootOwnerId ?? null,
    ...items.map((item) => item.ownerId),
    ...items.map((item) => item.acceptanceOwnerId),
  ]);
  const [editing, setEditing] = useState<{ item: Item | null } | null>(null);
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [ownerTarget, setOwnerTarget] = useState<{
    id: string;
    kind: 'root' | 'acceptance';
  } | null>(null);
  const [ownerDrafts, setOwnerDrafts] = useState(
    () => new Map<string, OwnerDraft>(),
  );
  const [memberDraft, setMemberDraft] = useState<User>();
  const [notice, setNotice] = useState('');
  function editOwner(
    targetId: string,
    kind: 'root' | 'acceptance',
    version: number,
  ) {
    setOwnerTarget({ id: targetId, kind });
    setOwnerDrafts((current) => {
      if (current.has(targetId)) return current;
      return new Map(current).set(targetId, {
        version,
        newOwnerId: '',
        reason: '',
      });
    });
    setNotice('');
  }
  async function refresh() {
    setRefreshCount((n) => n + 1);
    const release =
      scope.data?.kind === 'release' ? { releaseId: scope.data.id } : null;
    await Promise.all([
      queryClient.invalidateQueries(trpc.baseline.pathFilter()),
      queryClient.invalidateQueries(
        trpc.riskAssist.candidateCount.queryFilter({ scopeId: id }),
      ),
      queryClient.invalidateQueries(trpc.scope.history.queryFilter({ id })),
      queryClient.invalidateQueries(trpc.changeRequest.pathFilter()),
      queryClient.invalidateQueries(
        trpc.delegation.list.queryFilter({ scopeId: id }),
      ),
      queryClient.invalidateQueries({
        queryKey: trpc.scope.get.queryKey({ id }),
      }),
      queryClient.invalidateQueries(
        trpc.delivery.listForProject.queryFilter({ projectId: id }),
      ),
      queryClient.invalidateQueries(trpc.deliverable.get.queryFilter()),
      release &&
        queryClient.invalidateQueries(trpc.condition.list.queryFilter(release)),
      release &&
        queryClient.invalidateQueries(
          trpc.delivery.publications.queryFilter(release),
        ),
      queryClient.invalidateQueries({ queryKey: trpc.scope.list.queryKey() }),
      queryClient.invalidateQueries(
        trpc.scope.members.queryFilter({ scopeId: id }),
      ),
      queryClient.invalidateQueries({ queryKey: trpc.center.pathKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.notification.pathKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.scope.items.queryKey() }),
      queryClient.invalidateQueries({
        queryKey: trpc.workItem.tree.queryKey(),
      }),
      queryClient.invalidateQueries({ queryKey: trpc.workItem.get.queryKey() }),
      queryClient.invalidateQueries({ queryKey: trpc.dependency.pathKey() }),
      queryClient.invalidateQueries({
        queryKey: trpc.workItem.history.queryKey(),
      }),
    ]);
  }
  const activate = useCommand(
    trpc.scope.activate.mutationOptions({
      onSuccess: refresh,
    }),
  );
  const externalAi = useCommand(
    trpc.scope.setExternalAi.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          refresh(),
          queryClient.invalidateQueries(trpc.aiSummary.pathFilter()),
          queryClient.invalidateQueries(trpc.intake.pathFilter()),
          queryClient.invalidateQueries(trpc.quadrant.pathFilter()),
        ]);
      },
    }),
  );
  const data = useMemo(() => {
    const nodes = new Map(
      items.map((item) => [item.id, { ...item, children: [] } as Node]),
    );
    const roots: Node[] = [];
    for (const node of nodes.values()) {
      const parent = node.parentId ? nodes.get(node.parentId) : undefined;
      if (
        parent &&
        parent.scopeId === node.scopeId &&
        parent.referenced === node.referenced
      )
        parent.children.push(node);
      else roots.push(node);
    }
    return roots;
  }, [items]);
  const table = useTable({
    features,
    columns,
    data,
    getRowId: (node) => node.id,
    getSubRows: (node) => node.children,
    initialState: { expanded: true },
    autoResetExpanded: false,
  });
  if (scope.isPending) return <p role="status">正在读取项目或版本</p>;
  const current = scope.data;
  const canAppointAcceptance =
    !!current &&
    (me.data?.roles.includes('admin') || me.data?.id === current.rootOwnerId);
  const canEditBasicInfo =
    canAppointAcceptance &&
    !me.error &&
    current?.status !== 'closed' &&
    current?.status !== 'cancelled';
  const currentBaseline = baseline.data;
  const openCorrection =
    canEditBasicInfo &&
    !scope.error &&
    !baseline.error &&
    currentBaseline &&
    currentBaseline.id === current?.currentBaselineVersionId
      ? () =>
          correctionDraft[1](
            (draft) =>
              draft ?? {
                row: currentBaseline,
                edits: {},
                reason: '',
                stale: false,
              },
          )
      : undefined;
  const basicInfoEditor = current &&
    canEditBasicInfo &&
    (!scope.error || (scope.error.data?.httpStatus ?? 503) >= 500) && (
      <ScopeBasicInfoEditor
        key={`basic-info:${id}`}
        scope={current}
        ready={!scope.error && !scope.isFetching}
        refresh={refresh}
        openCorrection={openCorrection}
      />
    );
  const baselinePanel = current && (
    <BaselinePanel
      key={`baseline:${id}`}
      scope={current}
      current={baseline}
      items={items}
      canConfirm={Boolean(
        canAppointAcceptance &&
          !me.error &&
          (!list.error || (list.error.data?.httpStatus ?? 503) >= 500),
      )}
      draftState={baselineDraft}
      correctionState={correctionDraft}
      openCorrection={openCorrection}
      scopeReady={!scope.error}
      itemsReady={Boolean(list.data && !list.error)}
      refresh={refresh}
    />
  );
  if (scope.error)
    return (
      <div className="scope-detail">
        {notice && <p role="status">{notice}</p>}
        <p role="alert">项目或版本读取失败，{commandMessage(scope.error)}</p>
        <div key="settings">{basicInfoEditor}</div>
        <div key="baseline">
          {(baselineDraft[0].version !== null || correctionDraft[0] !== null) &&
            canAppointAcceptance &&
            (scope.error.data?.httpStatus ?? 503) >= 500 &&
            baselinePanel}
        </div>
        <button
          type="button"
          disabled={scope.isFetching}
          onClick={() => void refresh()}
        >
          重新读取
          {current
            ? current.kind === 'project'
              ? '项目'
              : '版本'
            : '项目或版本'}
        </button>
        <a href="#/scopes">返回项目与版本</a>
      </div>
    );
  if (!current) return null;
  const canAppointRoot =
    canAppointAcceptance || me.data?.roles.includes('team_manager');
  const ownerDraft = ownerTarget ? ownerDrafts.get(ownerTarget.id) : undefined;
  const targetVersion =
    ownerTarget?.kind === 'root'
      ? current.version
      : items.find((item) => item.id === ownerTarget?.id)?.version;
  return (
    <div className="scope-detail">
      <a href="#/scopes">返回项目与版本</a>
      <div className="scope-intro">
        {' '}
        <h1>{current.name}</h1>
        <p>
          {current.kind === 'project' ? '项目' : '版本'} ·{' '}
          <Status>{scopeStatusText(current)}</Status> · 根负责人：
          {names.name(current.rootOwnerId)}
        </p>
        <p>
          <a href={`#/ask?scope=${current.id}`}>
            {current.kind === 'project' ? '就这个项目提问' : '就这个版本提问'}
          </a>
        </p>
        {candidateCount.isSuccess && candidateCount.data.count > 0 && (
          <p>
            <a href={`#/ai/suggestions?scopeId=${current.id}`}>
              AI 风险候选（{candidateCount.data.count}）
            </a>
          </p>
        )}
        {(alertCount.data ?? 0) > 0 && (
          <p>
            <a href={`#/alerts?tab=scopes&scopeId=${current.id}`}>
              进行中的告警（{alertCount.data}）
            </a>
          </p>
        )}
        {current.goal && <p>目标：{current.goal}</p>}
        {current.scopeText && <p>范围：{current.scopeText}</p>}
        {current.acceptanceRequirements && (
          <p>主要验收要求：{current.acceptanceRequirements}</p>
        )}
        {canAppointRoot && (
          <button
            type="button"
            onClick={() => editOwner(id, 'root', current.version)}
          >
            更换根负责人
          </button>
        )}
        {ownerTarget && ownerDraft && targetVersion !== undefined && (
          <OwnerChangeForm
            key={ownerTarget.id}
            id={ownerTarget.id}
            kind={ownerTarget.kind}
            version={targetVersion}
            draft={ownerDraft}
            change={(fn) =>
              setOwnerDrafts((current) => {
                const draft = current.get(ownerTarget.id);
                return draft
                  ? new Map(current).set(ownerTarget.id, fn(draft))
                  : current;
              })
            }
            onSaved={async () => {
              setNotice('负责人已更换');
              await refresh();
            }}
          />
        )}
        {notice && <p role="status">{notice}</p>}
        {(current.plannedStart || current.plannedEnd) && (
          <p>
            计划：{current.plannedStart ?? '未设置'} 至{' '}
            {current.plannedEnd ?? '未设置'}
          </p>
        )}
        {canAppointAcceptance && current.status === 'draft' && (
          <button
            type="button"
            disabled={activate.isPending}
            onClick={() =>
              void activate.execute({ id, expectedVersion: current.version })
            }
          >
            启动{current.kind === 'project' ? '项目' : '版本'}
          </button>
        )}
        <CommandError command={activate} />
        {current.cancelReason && <p>取消原因：{current.cancelReason}</p>}
        {canAppointAcceptance && (
          <ScopeLifecycleActions
            key={`${id}:${current.version}`}
            scope={current}
            refresh={refresh}
          />
        )}
      </div>
      {names.error && <p role="alert">{commandMessage(names.error)}</p>}
      {list.error && (
        <p role="alert">工作项读取失败，{commandMessage(list.error)}</p>
      )}
      {list.isPending && <p role="status">正在读取工作项</p>}
      {list.data && <MilestoneLine items={items} />}
      <div className="split-detail scope-work">
        <section className="panel">
          {(list.data || list.error) && (
            <div className="actions">
              <h2>工作项树</h2>
              {list.data && !list.error && (
                <button
                  type="button"
                  onClick={() => setEditing({ item: null })}
                >
                  新建工作项
                </button>
              )}
              <button
                type="button"
                disabled={list.isFetching}
                onClick={() => void refresh()}
              >
                刷新工作项
              </button>
            </div>
          )}
          {list.isSuccess && (
            <>
              <div className="tree-scroll">
                <table
                  // biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: 工作项树使用原生表格承载 treegrid，行内按钮和选择框支持键盘操作。
                  role="treegrid"
                  aria-label="工作项树"
                  className="work-item-tree"
                >
                  <thead>
                    <tr>
                      {columns.map((column) => (
                        <th key={column.header} scope="col">
                          {column.header}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {table.getRowModel().rows.map((row) => {
                      const item = row.original;
                      return (
                        <tr
                          key={row.id}
                          aria-selected={focused?.id === item.id}
                          onClick={(e) => {
                            if (
                              e.target instanceof Element &&
                              !e.target.closest('button,a,select,label,input')
                            )
                              select(item.id);
                          }}
                          aria-level={row.depth + 1}
                          aria-expanded={
                            row.getCanExpand() ? row.getIsExpanded() : undefined
                          }
                        >
                          <td
                            style={{
                              paddingLeft: `${row.depth * 1.5 + 0.5}rem`,
                            }}
                          >
                            {row.getCanExpand() && (
                              <button
                                type="button"
                                className="tree-toggle"
                                aria-label={`${row.getIsExpanded() ? '折叠' : '展开'}${item.title}`}
                                onClick={row.getToggleExpandedHandler()}
                              >
                                {row.getIsExpanded() ? '−' : '+'}
                              </button>
                            )}
                            <button
                              type="button"
                              className="quiet preview-trigger"
                              onClick={() => select(item.id)}
                            >
                              {item.title}
                            </button>
                            {item.referenced && (
                              <span className="reference-badge">引用</span>
                            )}
                          </td>
                          <td>{itemTypes[item.type]}</td>
                          <td>
                            {names.name(item.ownerId)}
                            {item.acceptanceOwnerId && (
                              <p>
                                验收负责人：
                                {names.name(item.acceptanceOwnerId)}
                              </p>
                            )}
                          </td>
                          <td>
                            <Status
                              tone={
                                item.status === 'done' ? 'success' : 'neutral'
                              }
                            >
                              {itemStatuses[item.status]}
                            </Status>
                            {item.needsRecheck && <span> · 需复核</span>}
                          </td>
                          <td>{progressText(item.progress)}</td>
                          <td>
                            <ItemActions
                              item={item}
                              projectId={id}
                              refresh={refresh}
                              onEdit={() => setEditing({ item })}
                              onHistory={() => setHistoryId(item.id)}
                              onAcceptance={
                                canAppointAcceptance &&
                                item.type === 'milestone'
                                  ? () =>
                                      editOwner(
                                        item.id,
                                        'acceptance',
                                        item.version,
                                      )
                                  : undefined
                              }
                            />
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              {items.length === 0 && <p>暂无工作项</p>}
            </>
          )}
        </section>
        <aside className="panel item-preview" ref={preview}>
          <h2>工作项详情</h2>
          {focused ? (
            <ItemPreview
              key={focused.id}
              id={focused.id}
              owner={names.name(focused.ownerId)}
            />
          ) : (
            <p className="muted">暂无可查看的工作项</p>
          )}
        </aside>
      </div>
      <nav className="detail-jumps" aria-label="项目详情分区">
        {[
          ['delivery', '交付与成果'],
          ['baseline', '基线与变更'],
          ['members', '成员与代理'],
          ['history', '历史'],
          ['settings', '基本信息'],
        ].map(([key, title]) => (
          <button
            type="button"
            key={key}
            className="quiet"
            onClick={() =>
              document.getElementById(`scope-${key}`)?.scrollIntoView()
            }
          >
            {title}
          </button>
        ))}
      </nav>
      <div id="scope-delivery">
        {' '}
        {current.kind === 'project' && (
          <ProjectDeliveryPanel
            key={`delivery:${id}`}
            draftState={deliveryDraft}
            refreshCount={refreshCount}
            scope={current}
            items={items}
            canManage={Boolean(
              canAppointAcceptance && list.data && !list.error,
            )}
            refresh={refresh}
          />
        )}
        {current.kind === 'release' && (
          <ReleasePublishPanel
            key={current.id}
            scope={current}
            canPublish={canAppointAcceptance}
          />
        )}
        {list.isSuccess && (
          <>
            {' '}
            {current.kind === 'project' && (
              <ReleaseReferences
                projectId={id}
                items={items}
                refresh={refresh}
              />
            )}
          </>
        )}
      </div>
      <div id="scope-baseline" key="baseline">
        {' '}
        {baselinePanel}
        <BaselineCompare scopeId={id} />
        <ScopeChanges
          scopeId={id}
          finished={
            current.status === 'closed' || current.status === 'cancelled'
          }
        />
      </div>
      <div id="scope-members">
        {' '}
        <ScopeMembersPanel
          scopeId={id}
          kind={current.kind}
          draft={memberDraft}
          onDraftChange={setMemberDraft}
        />
        <DelegationPanel
          key={`delegation:${id}`}
          scope={current}
          canManage={Boolean(canAppointAcceptance && !me.error)}
          refresh={refresh}
        />
      </div>
      <div id="scope-history">
        {' '}
        <ScopeHistory key={`history:${id}`} id={id} kind={current.kind} />
      </div>
      <div id="scope-settings" key="settings">
        {' '}
        {basicInfoEditor}
        <section className="card" aria-label="资料外发">
          {canAppointAcceptance && (
            <label className="setting-toggle">
              <input
                type="checkbox"
                checked={current.externalAiAllowed}
                disabled={externalAi.isPending || scope.isFetching}
                onChange={(event) =>
                  void externalAi.execute({
                    scopeId: id,
                    allowed: event.currentTarget.checked,
                  })
                }
              />
              允许 AI 外部调用
            </label>
          )}
          <p aria-live="polite">
            {`当前${current.kind === 'project' ? '项目' : '版本'}资料${current.externalAiAllowed ? '允许外发' : '禁止外发'}`}
          </p>
          <CommandError command={externalAi} />
        </section>
      </div>
      {list.isSuccess && (
        <>
          {' '}
          {editing && (
            <WorkItemDialog
              scopeId={id}
              item={editing.item}
              items={items}
              onClose={() => setEditing(null)}
              onSaved={refresh}
            />
          )}
          {historyId && (
            <WorkItemHistory
              key={historyId}
              id={historyId}
              onClose={() => setHistoryId(null)}
            />
          )}
        </>
      )}
    </div>
  );
}
