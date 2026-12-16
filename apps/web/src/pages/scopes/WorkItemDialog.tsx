import { useEffect, useRef, useState } from 'react';
import { CommandError, Field } from '../../components/ui/Form.js';
import { useCommand } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { DependencyPanel } from './DependencyPanel.js';
import { type Item, itemTypes, UserSelect, useUserNames } from './shared.js';

export function WorkItemDialog({
  scopeId,
  item,
  items,
  onClose,
  onSaved,
}: {
  scopeId: string;
  item: Item | null;
  items: Item[];
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const trpc = useTRPC();
  const dialog = useRef<HTMLDialogElement>(null);
  const [type, setType] = useState<Item['type']>(item?.type ?? 'task');
  const [title, setTitle] = useState(item?.title ?? '');
  const [external, setExternal] = useState(item?.isExternalCommitment ?? false);
  const [description, setDescription] = useState(item?.description ?? '');
  const [ownerId, setOwnerId] = useState(item?.ownerId ?? '');
  const [acceptanceOwnerId, setAcceptanceOwnerId] = useState(
    item?.acceptanceOwnerId ?? '',
  );
  const [parentId, setParentId] = useState(item?.parentId ?? '');
  const [plannedStart, setStart] = useState(item?.plannedStart ?? '');
  const [plannedDue, setDue] = useState(item?.plannedDue ?? '');
  const [estimateHours, setEstimateHours] = useState(
    item?.estimateHours?.toString() ?? '',
  );
  const [reason, setReason] = useState('');
  const names = useUserNames([ownerId, acceptanceOwnerId]);
  const create = useCommand(
    trpc.workItem.create.mutationOptions({
      onSuccess: async () => {
        await onSaved();
        onClose();
      },
    }),
  );
  const update = useCommand(
    trpc.workItem.update.mutationOptions({
      onSuccess: async () => {
        await onSaved();
        onClose();
      },
    }),
  );
  const command = item ? update : create;
  useEffect(() => {
    dialog.current?.showModal();
  }, []);
  const descendants = new Set(item ? [item.id] : []);
  // 排除自身及子孙，剩余结构规则由服务端校验。
  for (let size = -1; size !== descendants.size; ) {
    size = descendants.size;
    for (const node of items)
      if (node.parentId && descendants.has(node.parentId))
        descendants.add(node.id);
  }
  const inactive = [
    ownerId,
    ...(type === 'milestone' ? [acceptanceOwnerId] : []),
  ].some((id) => names.byId.get(id)?.status === 'departed');
  return (
    <dialog
      ref={dialog}
      aria-label={item ? '编辑工作项' : '新建工作项'}
      onCancel={(event) => {
        event.preventDefault();
        if (!command.isPending) onClose();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const chosenParentId = parentId || null;
          const fields = {
            type,
            title,
            description,
            isExternalCommitment:
              (type === 'milestone' || type === 'deliverable') && external,
            ownerId,
            acceptanceOwnerId: type === 'milestone' ? acceptanceOwnerId : null,
            plannedStart: plannedStart || null,
            plannedDue: plannedDue || null,
            estimateHours: estimateHours === '' ? null : Number(estimateHours),
          };
          if (item)
            void update.execute({
              ...fields,
              ...(chosenParentId !== item.parentId
                ? { parentId: chosenParentId }
                : {}),
              id: item.id,
              expectedVersion: item.version,
              reason: reason.trim() || undefined,
            });
          else
            void create.execute({
              ...fields,
              parentId: chosenParentId,
              scopeId,
            });
        }}
      >
        <h2>{item ? '编辑工作项' : '新建工作项'}</h2>
        <fieldset disabled={command.isPending}>
          <legend>工作项内容</legend>
          {item?.inBaseline && (
            <p>
              基线内容，请通过
              <a href={`#/scopes/${scopeId}/change-requests/new`}>变更申请</a>
              修改
            </p>
          )}
          <label>
            工作项类型
            <select
              disabled={item?.inBaseline}
              aria-label="工作项类型"
              value={type}
              onChange={(event) => setType(event.target.value as Item['type'])}
            >
              {Object.entries(itemTypes).map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </select>
          </label>
          <Field
            label="标题"
            readOnly={item?.inBaseline}
            required
            maxLength={200}
            value={title}
            onChange={(event) => setTitle(event.target.value)}
          />
          {(type === 'milestone' || type === 'deliverable') && (
            <label>
              <input
                type="checkbox"
                checked={external}
                disabled={item?.inBaseline}
                onChange={(e) => setExternal(e.target.checked)}
              />
              对外承诺
            </label>
          )}
          <Field
            label="说明"
            maxLength={20000}
            value={description}
            onChange={(event) => setDescription(event.target.value)}
          />
          <UserSelect
            label="负责人"
            value={ownerId}
            onChange={setOwnerId}
            selected={names.byId.get(ownerId)}
          />
          {type === 'milestone' && (
            <UserSelect
              label="验收负责人"
              value={acceptanceOwnerId}
              onChange={setAcceptanceOwnerId}
              selected={names.byId.get(acceptanceOwnerId)}
            />
          )}
          <label>
            父工作项
            <select
              aria-label="父工作项"
              value={parentId}
              onChange={(event) => setParentId(event.target.value)}
            >
              <option value="">无父工作项</option>
              {items
                .filter((node) => !node.referenced && !descendants.has(node.id))
                .map((node) => (
                  <option key={node.id} value={node.id}>
                    {node.title}
                  </option>
                ))}
            </select>
          </label>
          <Field
            label="计划开始"
            type="date"
            value={plannedStart}
            onChange={(event) => setStart(event.target.value)}
          />
          <Field
            label="计划到期"
            readOnly={item?.inBaseline && item.type === 'milestone'}
            type="date"
            min={plannedStart || undefined}
            value={plannedDue}
            onChange={(event) => setDue(event.target.value)}
          />
          <Field
            label="预计投入（小时，选填）"
            type="number"
            min={0}
            step="any"
            value={estimateHours}
            onChange={(event) => setEstimateHours(event.target.value)}
          />
          {item && (
            <Field
              label="修改原因"
              required={
                item.acceptanceOwnerId !==
                (type === 'milestone' ? acceptanceOwnerId : null)
              }
              maxLength={20000}
              value={reason}
              onChange={(event) => setReason(event.target.value)}
            />
          )}
          <div className="actions">
            <button type="submit" disabled={inactive}>
              保存工作项
            </button>
            <button type="button" onClick={onClose}>
              取消
            </button>
          </div>
        </fieldset>
        <CommandError command={command} />
      </form>
      {item && (
        <DependencyPanel
          workItemId={item.id}
          scopeId={item.scopeId}
          version={item.version}
          paginationLabel="前置工作项的项目与版本"
        />
      )}
    </dialog>
  );
}
