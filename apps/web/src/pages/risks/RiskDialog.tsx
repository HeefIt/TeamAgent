import { useQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { CommandError, Field } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { UserSelect } from '../scopes/shared.js';

export const riskKinds = { risk: '风险', issue: '问题', blocker: '阻塞' };
export const riskLevels = { L1: '一般提醒', L2: '重要风险', L3: '严重风险' };
export const riskStatuses = {
  open: '待处理',
  in_progress: '处理中',
  deferred: '已暂缓',
  closed: '已关闭',
};
export type LinkChoice = {
  scopeId: string;
  workItemId: string | null;
  label: string;
};

export function RiskLinkPicker({
  onAdd,
  onEdit,
  disabled = false,
  requireWorkItem = false,
}: {
  onAdd: (link: LinkChoice) => void;
  onEdit?: () => void;
  disabled?: boolean;
  requireWorkItem?: boolean;
}) {
  const trpc = useTRPC();
  const [search, setSearch] = useState('');
  const [cursor, setCursor] = useState<string>();
  const [scopeId, setScopeId] = useState('');
  const [workItemId, setWorkItemId] = useState('');
  const list = useQuery(
    trpc.scope.list.queryOptions({ search, cursor, limit: 20 }),
  );
  const items = useQuery(
    trpc.scope.items.queryOptions(
      { id: scopeId },
      { enabled: Boolean(scopeId) },
    ),
  );
  return (
    <fieldset disabled={disabled}>
      <legend>关联对象</legend>
      <Field
        label="搜索关联项目或版本"
        value={search}
        onChange={(e) => {
          onEdit?.();
          setSearch(e.target.value);
          setCursor(undefined);
          setScopeId('');
          setWorkItemId('');
        }}
      />
      <label>
        关联项目或版本
        <select
          aria-label="关联项目或版本"
          value={scopeId}
          onChange={(e) => {
            onEdit?.();
            setScopeId(e.target.value);
            setWorkItemId('');
          }}
        >
          <option value="">不关联</option>
          {list.data?.items.map((s) => (
            <option key={s.id} value={s.id}>
              {s.name}
            </option>
          ))}
        </select>
      </label>
      {list.error && <p role="alert">{commandMessage(list.error)}</p>}
      {cursor && (
        <button
          aria-label="关联项目或版本：回到第一页"
          type="button"
          onClick={() => {
            onEdit?.();
            setCursor(undefined);
            setScopeId('');
            setWorkItemId('');
          }}
        >
          回到第一页
        </button>
      )}
      {list.data?.nextCursor && (
        <button
          aria-label="关联项目或版本：下一页"
          type="button"
          onClick={() => {
            onEdit?.();
            setCursor(list.data?.nextCursor ?? undefined);
            setScopeId('');
            setWorkItemId('');
          }}
        >
          下一页
        </button>
      )}
      {scopeId && (
        <label>
          关联工作项或里程碑
          <select
            aria-label="关联工作项或里程碑"
            value={workItemId}
            onChange={(e) => {
              onEdit?.();
              setWorkItemId(e.target.value);
            }}
          >
            <option value="">
              {requireWorkItem ? '请选择工作项或里程碑' : '仅关联项目或版本'}
            </option>
            {items.data?.map((i) => (
              <option key={i.id} value={i.id}>
                {i.title}
              </option>
            ))}
          </select>
        </label>
      )}
      {items.error && <p role="alert">{commandMessage(items.error)}</p>}
      <button
        type="button"
        disabled={
          !scopeId ||
          (requireWorkItem && !workItemId) ||
          list.isFetching ||
          Boolean(list.error) ||
          items.isFetching ||
          Boolean(items.error)
        }
        onClick={() => {
          const scope = list.data?.items.find((s) => s.id === scopeId);
          const item = items.data?.find((i) => i.id === workItemId);
          if (scope && (!requireWorkItem || item))
            onAdd({
              scopeId: item?.scopeId ?? scope.id,
              workItemId: item?.id ?? null,
              label: item ? `${scope.name} / ${item.title}` : scope.name,
            });
        }}
      >
        添加关联
      </button>
    </fieldset>
  );
}

export type RecordOrigin =
  | { milestoneClosureId: string }
  | { releasePublicationId: string }
  | { projectDeliveryId: string };

export function RiskDialog({
  onClose,
  origin,
}: {
  onClose: () => void;
  origin?: { link: RecordOrigin; label: string };
}) {
  const trpc = useTRPC();
  const dialog = useRef<HTMLDialogElement>(null);
  const [kind, setKind] = useState<keyof typeof riskKinds>(
    origin ? 'issue' : 'risk',
  );
  const [level, setLevel] = useState<keyof typeof riskLevels>('L1');
  const [title, setTitle] = useState('');
  const [impact, setImpact] = useState('');
  const [handlerId, setHandler] = useState('');
  const [response, setResponse] = useState('');
  const [dueDate, setDue] = useState('');
  const [dueReason, setDueReason] = useState('');
  const [links, setLinks] = useState<LinkChoice[]>([]);
  const input = {
    kind,
    level,
    title,
    impact,
    handlerId,
    response,
    dueDate: dueDate || null,
    dueReason: dueReason || null,
    links: [
      ...(origin ? [origin.link] : []),
      ...links.map(({ scopeId, workItemId }) => ({ scopeId, workItemId })),
    ],
  };
  const create = useCommand(
    trpc.risk.create.mutationOptions({
      onSuccess: async (r) => {
        await Promise.all([
          queryClient.invalidateQueries(trpc.risk.list.queryFilter()),
          ...(origin
            ? [
                queryClient.invalidateQueries(
                  trpc.milestone.closeStatus.queryFilter(),
                ),
                queryClient.invalidateQueries(
                  trpc.delivery.publications.queryFilter(),
                ),
                queryClient.invalidateQueries(
                  trpc.delivery.listForProject.queryFilter(),
                ),
              ]
            : []),
        ]);
        onClose();
        window.location.hash = `/risks/${r.id}`;
      },
    }),
  );
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  return (
    <dialog
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        if (!create.isPending) onClose();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void create.execute(input);
        }}
      >
        <h2>登记风险、问题或阻塞</h2>
        {origin && <p>关联记录：{origin.label}</p>}
        <p>
          关联事项对有权查看所属项目或版本的人员及处理负责人可见；不关联时仅向登记人、直属负责人、管理者和处理负责人开放。
        </p>
        <fieldset disabled={create.isPending}>
          <legend>事项内容</legend>
          <label>
            类型
            <select
              aria-label="类型"
              value={kind}
              onChange={(e) => setKind(e.target.value as typeof kind)}
            >
              {Object.entries(riskKinds).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <Field
            label="标题"
            required
            maxLength={200}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
          />
          <Field
            label="影响"
            maxLength={20000}
            value={impact}
            onChange={(e) => setImpact(e.target.value)}
          />
          <label>
            风险等级
            <select
              aria-label="风险等级"
              value={level}
              onChange={(e) => setLevel(e.target.value as typeof level)}
            >
              {Object.entries(riskLevels).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <UserSelect
            label="处理负责人"
            value={handlerId}
            onChange={setHandler}
          />
          <Field
            label="应对措施"
            maxLength={20000}
            value={response}
            onChange={(e) => setResponse(e.target.value)}
          />
          <Field
            label="期望处理日期"
            type="date"
            value={dueDate}
            onChange={(e) => setDue(e.target.value)}
          />
          <Field
            label="日期依据"
            maxLength={20000}
            value={dueReason}
            onChange={(e) => setDueReason(e.target.value)}
          />
          <RiskLinkPicker
            onAdd={(link) => {
              setLinks((current) =>
                current.some(
                  (l) =>
                    l.scopeId === link.scopeId &&
                    l.workItemId === link.workItemId,
                )
                  ? current
                  : [...current, link],
              );
            }}
          />
          <ul>
            {links.map((l, i) => (
              <li key={`${l.scopeId}:${l.workItemId}`}>
                {l.label}{' '}
                <button
                  type="button"
                  onClick={() => {
                    setLinks((current) => current.filter((_, n) => n !== i));
                  }}
                >
                  移除待登记关联
                </button>
              </li>
            ))}
          </ul>
          <button type="submit">登记</button>
          <button type="button" onClick={onClose}>
            取消
          </button>
        </fieldset>
        <CommandError
          command={{
            ...create,
            canRetry: create.canRetry && create.isAttemptFor(input),
          }}
        />
      </form>
    </dialog>
  );
}
