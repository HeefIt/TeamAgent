import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { CommandError, Field } from '../../components/ui/Form.js';
import {
  PageHeader,
  Status,
  TableFrame,
} from '../../components/ui/Workspace.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { type ScopeBasicText, ScopeBasicTextFields } from './ScopeBasicInfo.js';
import { ScopeLifecycleActions } from './ScopeLifecycleActions.js';
import {
  type Scope,
  scopeStatuses,
  scopeStatusText,
  UserSelect,
  useUserNames,
} from './shared.js';

function ProductSelect({
  value,
  onChange,
  disabled,
}: {
  value: string;
  onChange: (id: string) => void;
  disabled: boolean;
}) {
  const trpc = useTRPC();
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const [name, setName] = useState('');
  const [created, setCreated] = useState<{ id: string; name: string }>();
  const list = useQuery(
    trpc.product.list.queryOptions({ search, cursor, limit: 20 }),
  );
  const create = useCommand(
    trpc.product.create.mutationOptions({
      onSuccess: async (product) => {
        setCreated(product);
        onChange(product.id);
        setName('');
        await queryClient.invalidateQueries({
          queryKey: trpc.product.list.queryKey(),
        });
      },
    }),
  );
  return (
    <fieldset disabled={disabled || create.isPending}>
      <legend>产品</legend>
      <Field
        label="搜索产品"
        value={search}
        onChange={(event) => {
          setSearch(event.target.value);
          setCursor(undefined);
        }}
      />
      <label>
        产品
        <select
          aria-label="产品"
          required
          value={value}
          disabled={list.isPending || Boolean(list.error)}
          onChange={(event) => onChange(event.target.value)}
        >
          <option value="">请选择产品</option>
          {created &&
            !list.data?.items.some((product) => product.id === created.id) && (
              <option value={created.id}>{created.name}</option>
            )}
          {list.data?.items.map((product) => (
            <option key={product.id} value={product.id}>
              {product.name}
            </option>
          ))}
        </select>
      </label>
      {list.error && <p role="alert">{commandMessage(list.error)}</p>}
      <div className="actions">
        {cursor && (
          <button
            aria-label="产品：回到第一页"
            type="button"
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {list.data?.nextCursor && (
          <button
            type="button"
            aria-label="产品：下一页"
            onClick={() => setCursor(list.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
      <Field
        label="新产品名称"
        maxLength={200}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <button
        type="button"
        disabled={!name.trim() || create.isPending}
        onClick={() => void create.execute({ name })}
      >
        创建产品
      </button>
      <CommandError command={create} />
    </fieldset>
  );
}

function CreateScope({ onCancel }: { onCancel: () => void }) {
  const trpc = useTRPC();
  const [kind, setKind] = useState<'project' | 'release'>('project');
  const [name, setName] = useState('');
  const [rootOwnerId, setRootOwnerId] = useState('');
  const [productId, setProductId] = useState('');
  const [basicText, setBasicText] = useState<ScopeBasicText>({
    goal: '',
    scopeText: '',
    acceptanceRequirements: '',
  });
  const [plannedStart, setStart] = useState('');
  const [plannedEnd, setEnd] = useState('');
  const create = useCommand(
    trpc.scope.create.mutationOptions({
      onSuccess: async (scope) => {
        await queryClient.invalidateQueries({
          queryKey: trpc.scope.list.queryKey(),
        });
        window.location.hash = `/scopes/${scope.id}`;
      },
    }),
  );
  return (
    <form
      className="card"
      onSubmit={(event) => {
        event.preventDefault();
        void create.execute({
          kind,
          name,
          rootOwnerId,
          ...basicText,
          plannedStart: plannedStart || null,
          plannedEnd: plannedEnd || null,
          ...(kind === 'release' ? { productId } : {}),
        });
      }}
    >
      <h2>新建项目或版本</h2>
      <fieldset disabled={create.isPending}>
        <legend>基本信息</legend>
        <label>
          类型
          <select
            aria-label="类型"
            value={kind}
            onChange={(event) => setKind(event.target.value as typeof kind)}
          >
            <option value="project">项目</option>
            <option value="release">版本</option>
          </select>
        </label>
        <Field
          label="名称"
          required
          maxLength={200}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <UserSelect
          label="根负责人"
          value={rootOwnerId}
          onChange={setRootOwnerId}
        />
        {kind === 'release' && (
          <ProductSelect
            value={productId}
            onChange={setProductId}
            disabled={create.isPending}
          />
        )}
        <ScopeBasicTextFields
          values={basicText}
          onChange={(field, value) =>
            setBasicText((current) => ({ ...current, [field]: value }))
          }
        />
        <Field
          label="计划开始"
          type="date"
          value={plannedStart}
          onChange={(event) => setStart(event.target.value)}
        />
        <Field
          label="计划结束"
          type="date"
          min={plannedStart || undefined}
          value={plannedEnd}
          onChange={(event) => setEnd(event.target.value)}
        />
        <div className="actions">
          <button type="submit">创建</button>
          <button type="button" onClick={onCancel}>
            取消
          </button>
        </div>
      </fieldset>
      <CommandError command={create} />
    </form>
  );
}

export function ScopeListPage() {
  const trpc = useTRPC();
  const me = useQuery(trpc.auth.me.queryOptions());
  const [creating, setCreating] = useState(false);
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState<Scope['kind'] | ''>('');
  const [status, setStatus] = useState<Scope['status'] | ''>('');
  const [cursor, setCursor] = useState<string>();
  const list = useQuery(
    trpc.scope.list.queryOptions({
      search,
      kind: kind || undefined,
      status: status || undefined,
      cursor,
      limit: 20,
    }),
  );
  const names = useUserNames(
    list.isSuccess ? list.data.items.map((s) => s.rootOwnerId) : [],
  );
  return (
    <div className="scope-index">
      <PageHeader
        title="项目与版本"
        subtitle="跟踪项目负责人、计划周期与交付状态"
      >
        {(me.data?.roles.includes('team_manager') ||
          me.data?.roles.includes('admin')) && (
          <button type="button" onClick={() => setCreating(true)}>
            新建项目或版本
          </button>
        )}
      </PageHeader>
      {creating && <CreateScope onCancel={() => setCreating(false)} />}
      <div className="scope-filters filter-bar">
        <Field
          label="搜索项目或版本"
          placeholder="输入项目或版本名称"
          type="search"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setCursor(undefined);
          }}
        />
        <label>
          筛选类型
          <select
            aria-label="筛选类型"
            value={kind}
            onChange={(event) => {
              setKind(event.target.value as typeof kind);
              setCursor(undefined);
            }}
          >
            <option value="">全部类型</option>
            <option value="project">项目</option>
            <option value="release">版本</option>
          </select>
        </label>
        <label>
          筛选状态
          <select
            aria-label="筛选状态"
            value={status}
            onChange={(event) => {
              setStatus(event.target.value as typeof status);
              setCursor(undefined);
            }}
          >
            <option value="">全部状态</option>
            {Object.entries(scopeStatuses).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {list.isPending && <p role="status">正在读取项目与版本</p>}
      {list.error && <p role="alert">{commandMessage(list.error)}</p>}
      {names.error && <p role="alert">{commandMessage(names.error)}</p>}
      <TableFrame label="项目与版本">
        <thead>
          <tr>
            {[
              '名称',
              '类型',
              '状态',
              '根负责人',
              '计划开始',
              '计划结束',
              '操作',
            ].map((title) => (
              <th key={title}>{title}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {list.isSuccess &&
            list.data.items.map((scope) => (
              <tr key={scope.id}>
                <td>
                  <a href={`#/scopes/${scope.id}`}>{scope.name}</a>
                  {scope.goal && <small className="muted">{scope.goal}</small>}
                </td>
                <td>{scope.kind === 'project' ? '项目' : '版本'}</td>
                <td>
                  <Status
                    tone={
                      scope.status === 'published' ||
                      scope.status === 'delivered'
                        ? 'success'
                        : scope.status === 'cancelled'
                          ? 'danger'
                          : 'neutral'
                    }
                  >
                    {scopeStatusText(scope)}
                  </Status>
                </td>
                <td>{names.name(scope.rootOwnerId)}</td>
                <td>{scope.plannedStart ?? '—'}</td>
                <td>{scope.plannedEnd ?? '—'}</td>
                <td>
                  <div className="actions">
                    <a href={`#/scopes/${scope.id}`}>进入详情</a>
                    {(me.data?.roles.includes('admin') ||
                      me.data?.id === scope.rootOwnerId) && (
                      <ScopeLifecycleActions
                        key={`${scope.id}:${scope.version}`}
                        scope={scope}
                        refresh={async () => {
                          await Promise.all([
                            queryClient.invalidateQueries(
                              trpc.scope.pathFilter(),
                            ),
                            queryClient.invalidateQueries(
                              trpc.delivery.pathFilter(),
                            ),
                            queryClient.invalidateQueries(
                              trpc.center.pathFilter(),
                            ),
                          ]);
                        }}
                      />
                    )}
                  </div>
                </td>
              </tr>
            ))}
        </tbody>
      </TableFrame>
      {list.data?.items.length === 0 && <p>没有符合条件的项目或版本</p>}
      <div className="actions">
        {cursor && (
          <button
            type="button"
            aria-label="项目与版本：回到第一页"
            disabled={list.isFetching}
            onClick={() => setCursor(undefined)}
          >
            回到第一页
          </button>
        )}
        {list.data?.nextCursor && (
          <button
            type="button"
            aria-label="项目与版本：下一页"
            disabled={list.isFetching}
            onClick={() => setCursor(list.data?.nextCursor ?? undefined)}
          >
            下一页
          </button>
        )}
      </div>
    </div>
  );
}
