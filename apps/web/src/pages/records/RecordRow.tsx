import { useQuery } from '@tanstack/react-query';
import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import {
  type ComponentProps,
  type MouseEvent,
  type Ref,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { AssociationPicker } from '../../components/ui/AssociationPicker.js';
import { CommandError, Field } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { riskStatuses } from '../risks/RiskDialog.js';
import { type PrepareProblem, RecordAssist } from './RecordAssist.js';

type WorkRecord =
  inferRouterOutputs<AppRouter>['record']['list']['items'][number];
export type RecordFields = Pick<
  WorkRecord,
  | 'workDate'
  | 'workItemId'
  | 'scopeId'
  | 'doneText'
  | 'progressText'
  | 'outputText'
  | 'problemText'
  | 'helpText'
  | 'nextText'
  | 'hours'
  | 'unplanned'
>;
export type SavedRecord = RecordFields & Pick<WorkRecord, 'id' | 'version'>;

export function emptyRecord(workDate: string): RecordFields {
  return {
    workDate,
    workItemId: null,
    scopeId: null,
    doneText: '',
    progressText: '',
    outputText: '',
    problemText: '',
    helpText: '',
    nextText: '',
    hours: null,
    unplanned: true,
  };
}

export function RecordTarget({
  record,
}: {
  record: Pick<RecordFields, 'workItemId' | 'scopeId' | 'unplanned'>;
}) {
  const trpc = useTRPC();
  const item = useQuery(
    trpc.workItem.get.queryOptions(
      { id: record.workItemId ?? '' },
      { enabled: Boolean(record.workItemId) },
    ),
  );
  const scope = useQuery(
    trpc.scope.get.queryOptions(
      { id: record.scopeId ?? '' },
      { enabled: !record.workItemId && Boolean(record.scopeId) },
    ),
  );
  if (item.error || scope.error)
    return <p role="alert">{commandMessage(item.error ?? scope.error)}</p>;
  if (record.workItemId)
    return (
      <a href={`#/scopes/${item.data?.scopeId ?? record.scopeId ?? ''}`}>
        {item.data?.title ?? '正在读取任务'}
      </a>
    );
  if (record.scopeId)
    return (
      <a href={`#/scopes/${record.scopeId}`}>
        {scope.data?.name ?? '正在读取项目或版本'}
      </a>
    );
  return <span>{record.unplanned ? '计划外工作' : '未关联任务'}</span>;
}

function TextField({
  label,
  ...props
}: ComponentProps<'textarea'> & { label: string }) {
  const id = useId();
  return (
    <div>
      <label htmlFor={id}>{label}</label>
      <textarea id={id} rows={2} maxLength={20000} {...props} />
    </div>
  );
}

type CompletionInput = inferRouterInputs<AppRouter>['record']['completions'];

function CompletionField({
  label,
  field,
  workItemId,
  value,
  required,
  onChange,
}: Pick<CompletionInput, 'field' | 'workItemId'> & {
  label: string;
  value: string;
  required?: boolean;
  onChange: (value: string) => void;
}) {
  const trpc = useTRPC();
  const id = useId();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const [composing, setComposing] = useState(false);
  const [typed, setTyped] = useState<{ value: string; caret: number }>();
  const [debouncedPrefix, setDebouncedPrefix] = useState('');
  const caret = typed?.caret ?? 0;
  const beforeCaret = value.slice(0, caret);
  const prefix =
    !composing && typed?.value === value
      ? beforeCaret.slice(beforeCaret.lastIndexOf('\n') + 1).trimStart()
      : '';
  const trackInput = (input: HTMLTextAreaElement) => {
    setTyped(
      input.selectionStart === input.selectionEnd
        ? { value: input.value, caret: input.selectionStart }
        : undefined,
    );
  };
  useEffect(() => {
    if (!prefix) return;
    const timer = window.setTimeout(() => setDebouncedPrefix(prefix), 150);
    return () => window.clearTimeout(timer);
  }, [prefix]);
  const queryPrefix = prefix === debouncedPrefix ? prefix : '';
  const query = useQuery(
    trpc.record.completions.queryOptions(
      { workItemId, field, prefix: queryPrefix },
      {
        enabled: Boolean(queryPrefix),
        gcTime: 0,
        retry: false,
        trpc: { abortOnUnmount: true },
      },
    ),
  );
  const candidates =
    queryPrefix && query.isSuccess && !query.isFetching
      ? query.data.filter(
          (text) =>
            text !== prefix &&
            value.length - prefix.length + text.length <= 20000,
        )
      : undefined;

  return (
    // 候选按钮在编辑区内，键盘移入时保留候选，离开编辑区时收起。
    <fieldset
      aria-label={`${label}补全编辑`}
      onBlur={(event) => {
        if (event.currentTarget.contains(event.relatedTarget)) return;
        setTyped(undefined);
        setComposing(false);
      }}
    >
      <label htmlFor={id}>{label}</label>
      <textarea
        id={id}
        ref={textarea}
        rows={2}
        maxLength={20000}
        value={value}
        required={required}
        onChange={(event) => {
          trackInput(event.currentTarget);
          onChange(event.currentTarget.value);
        }}
        onSelect={(event) => {
          const { selectionStart, selectionEnd } = event.currentTarget;
          setTyped((current) =>
            selectionStart === selectionEnd && current?.caret === selectionStart
              ? current
              : undefined,
          );
        }}
        onCompositionStart={() => setComposing(true)}
        onCompositionEnd={(event) => {
          setComposing(false);
          trackInput(event.currentTarget);
        }}
      />
      {!!candidates?.length && (
        <div className="actions">
          {candidates.map((text) => (
            <button
              key={text}
              type="button"
              title={text}
              style={{
                maxWidth: '100%',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
              onPointerDown={(event) => event.preventDefault()}
              onClick={() => {
                const input = textarea.current;
                if (!input) return;
                input.focus();
                input.setSelectionRange(caret - prefix.length, caret);
                // 走浏览器的原生编辑和 input 事件，让一次撤销恢复补全前的正文。
                input.ownerDocument.execCommand('insertText', false, text);
                setTyped(undefined);
              }}
            >
              {text}
            </button>
          ))}
        </div>
      )}
    </fieldset>
  );
}

function RecordAssociation({
  value,
  onChange,
  rowLabel,
  taskPicker,
}: {
  value: Pick<RecordFields, 'workItemId' | 'scopeId'>;
  onChange: (target: Pick<RecordFields, 'workItemId' | 'scopeId'>) => void;
  rowLabel: string;
  taskPicker: Ref<HTMLSelectElement>;
}) {
  const trpc = useTRPC();
  const [taskCursor, setTaskCursor] = useState<string>();
  const [scopeCursor, setScopeCursor] = useState<string>();
  const [search, setSearch] = useState('');
  const mine = useQuery(
    trpc.workItem.mine.queryOptions({ cursor: taskCursor, limit: 20 }),
  );
  const scopes = useQuery(
    trpc.scope.list.queryOptions({ search, cursor: scopeCursor, limit: 20 }),
  );
  const selectedTask = useQuery(
    trpc.workItem.get.queryOptions(
      { id: value.workItemId ?? '' },
      { enabled: Boolean(value.workItemId) },
    ),
  );
  const scopeId = value.scopeId ?? selectedTask.data?.scopeId ?? '';
  const selectedScope = useQuery(
    trpc.scope.get.queryOptions({ id: scopeId }, { enabled: Boolean(scopeId) }),
  );
  const items = useQuery(
    trpc.scope.items.queryOptions(
      { id: scopeId },
      { enabled: Boolean(scopeId) },
    ),
  );
  const tasks = mine.data?.items.filter((item) => item.type === 'task') ?? [];
  const scopeTasks = items.data?.filter((item) => item.type === 'task') ?? [];
  const failed = [scopes, mine, items, selectedScope, selectedTask].filter(
    (q) => q.error,
  );
  const available = [
    ...new Map([...tasks, ...scopeTasks].map((t) => [t.id, t])).values(),
  ].filter((t) => t.title.toLowerCase().includes(search.trim().toLowerCase()));
  return (
    <div className="record-association">
      <AssociationPicker
        label="关联项目、版本或工作项"
        search={search}
        onSearch={(s) => {
          setSearch(s);
          setScopeCursor(undefined);
          setTaskCursor(undefined);
        }}
        value={
          value.workItemId
            ? {
                id: value.workItemId,
                label: selectedTask.error
                  ? '任务不可用'
                  : (selectedTask.data?.title ?? '关联任务'),
                group: '工作项',
              }
            : scopeId
              ? {
                  id: scopeId,
                  label: selectedScope.error
                    ? '项目不可用'
                    : (selectedScope.data?.name ?? '关联项目或版本'),
                  group: '项目',
                }
              : undefined
        }
        choices={[
          ...['project', 'release'].flatMap(
            (kind) =>
              scopes.data?.items
                .filter((s) => s.kind === kind)
                .map((s) => ({
                  id: s.id,
                  label: s.name,
                  group: kind === 'project' ? '项目' : '版本',
                  detail: s.plannedEnd
                    ? `计划结束 ${s.plannedEnd}`
                    : s.goal?.slice(0, 64),
                })) ?? [],
          ),
          ...available.map((t) => ({
            id: t.id,
            label: t.title,
            group: '工作项',
            detail:
              t.scopeId === scopeId ? selectedScope.data?.name : '我的任务',
          })),
        ]}
        onSelect={(option) => {
          const task = available.find(
            (t) => t.id === option?.id && option.group === '工作项',
          );
          onChange({
            scopeId: task?.scopeId ?? option?.id ?? null,
            workItemId: task?.id ?? null,
          });
        }}
        loading={mine.isPending || scopes.isPending || items.isLoading}
        error={!!(mine.error || scopes.error || items.error)}
        retry={() => {
          for (const q of failed) void q.refetch();
        }}
      >
        <div className="actions">
          {mine.data?.nextCursor && (
            <button
              type="button"
              onClick={() => setTaskCursor(mine.data?.nextCursor ?? undefined)}
            >
              更多任务
            </button>
          )}
          {scopes.data?.nextCursor && (
            <button
              type="button"
              onClick={() =>
                setScopeCursor(scopes.data?.nextCursor ?? undefined)
              }
            >
              更多项目与版本
            </button>
          )}
          {(scopeCursor || taskCursor) && (
            <button
              type="button"
              onClick={() => {
                setScopeCursor(undefined);
                setTaskCursor(undefined);
              }}
            >
              回到第一页
            </button>
          )}
        </div>
      </AssociationPicker>
      <details className="precise-link">
        <summary>按项目逐级选择</summary>
        <label>
          关联我的任务
          <select
            ref={taskPicker}
            aria-label="关联我的任务"
            value={value.workItemId ?? ''}
            onChange={(e) => {
              const task = tasks.find((item) => item.id === e.target.value);
              onChange({
                workItemId: task?.id ?? null,
                scopeId: task?.scopeId ?? null,
              });
            }}
          >
            <option value="">不关联我的任务</option>
            {value.workItemId &&
              !tasks.some((t) => t.id === value.workItemId) && (
                <option value={value.workItemId}>
                  {selectedTask.data?.title ?? '当前关联任务'}
                </option>
              )}
            {tasks.map((task) => (
              <option key={task.id} value={task.id}>
                {task.title}
              </option>
            ))}
          </select>
        </label>
        <div className="actions">
          {taskCursor && (
            <button
              aria-label={`${rowLabel}的关联任务候选：回到第一页`}
              type="button"
              onClick={() => setTaskCursor(undefined)}
            >
              回到第一页
            </button>
          )}
          {mine.data?.nextCursor && (
            <button
              aria-label={`${rowLabel}的关联任务候选：下一页`}
              type="button"
              disabled={mine.isFetching}
              onClick={() => setTaskCursor(mine.data?.nextCursor ?? undefined)}
            >
              下一页
            </button>
          )}
        </div>
        <Field
          label="搜索关联项目或版本"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setScopeCursor(undefined);
          }}
        />
        <label>
          关联项目或版本
          <select
            aria-label="关联项目或版本"
            value={scopeId}
            onChange={(e) =>
              onChange({ workItemId: null, scopeId: e.target.value || null })
            }
          >
            <option value="">不关联项目或版本</option>
            {scopeId &&
              !scopes.data?.items.some((scope) => scope.id === scopeId) && (
                <option value={scopeId}>
                  {selectedScope.data?.name ?? '当前关联项目或版本'}
                </option>
              )}
            {scopes.data?.items.map((scope) => (
              <option key={scope.id} value={scope.id}>
                {scope.name}
              </option>
            ))}
          </select>
        </label>
        <div className="actions">
          {scopeCursor && (
            <button
              aria-label={`${rowLabel}的关联项目或版本：回到第一页`}
              type="button"
              onClick={() => setScopeCursor(undefined)}
            >
              回到第一页
            </button>
          )}
          {scopes.data?.nextCursor && (
            <button
              aria-label={`${rowLabel}的关联项目或版本：下一页`}
              type="button"
              disabled={scopes.isFetching}
              onClick={() =>
                setScopeCursor(scopes.data?.nextCursor ?? undefined)
              }
            >
              下一页
            </button>
          )}
        </div>
        {scopeId && (
          <label>
            关联任务
            <select
              aria-label="关联任务"
              value={value.workItemId ?? ''}
              onChange={(e) => {
                const item = scopeTasks.find(
                  (task) => task.id === e.target.value,
                );
                onChange({
                  workItemId: item?.id ?? null,
                  scopeId: item?.scopeId ?? scopeId,
                });
              }}
            >
              <option value="">仅关联项目或版本</option>
              {value.workItemId &&
                !scopeTasks.some((task) => task.id === value.workItemId) && (
                  <option value={value.workItemId}>
                    {selectedTask.data?.title ?? '当前关联任务'}
                  </option>
                )}
              {scopeTasks.map((task) => (
                <option key={task.id} value={task.id}>
                  {task.title}
                </option>
              ))}
            </select>
          </label>
        )}
      </details>
      {(
        [
          ['我的任务', mine],
          ['项目候选', scopes],
          ['当前任务', selectedTask],
          ['当前项目', selectedScope],
          ['项目任务', items],
        ] as const
      ).map(
        ([label, query]) =>
          query.error && (
            <p key={label} role="alert">
              {commandMessage(query.error)}
            </p>
          ),
      )}
    </div>
  );
}

type Value = Omit<RecordFields, 'hours'> & { hours: string };
type Draft = {
  value: Value;
  version?: number;
  confirmProblem?: { text: string; prepare: PrepareProblem };
};
function formValue(record: RecordFields): Value {
  return {
    workDate: record.workDate,
    workItemId: record.workItemId,
    scopeId: record.scopeId,
    doneText: record.doneText,
    progressText: record.progressText,
    outputText: record.outputText,
    problemText: record.problemText,
    helpText: record.helpText,
    nextText: record.nextText,
    unplanned: record.unplanned,
    hours: record.hours === null ? '' : String(record.hours),
  };
}

type Hint = inferRouterOutputs<AppRouter>['record']['hints'][number];
const hintMessages: Record<Hint, string> = {
  register_problem: '如果工作遇到阻碍，可以登记问题。',
  update_status: '如果工作已经完成，可以更新关联工作项的状态。',
  hours_over_24: '这一天的工时合计超过 24 小时，请核对。',
};

export async function refreshRecordAssistance(
  trpc: ReturnType<typeof useTRPC>,
  id?: string,
) {
  await Promise.all(
    [
      id
        ? trpc.record.relatedIssues.queryFilter({ id })
        : trpc.record.relatedIssues.pathFilter(),
      id
        ? trpc.record.hints.queryFilter({ id })
        : trpc.record.hints.pathFilter(),
      id
        ? trpc.recordAssist.get.queryFilter({ recordId: id })
        : trpc.recordAssist.get.pathFilter(),
    ].map(async (filter) => {
      // 显式刷新以新请求校验权限，避免复用刷新前已发出的请求。
      await queryClient.cancelQueries(filter);
      await queryClient.invalidateQueries(filter);
    }),
  );
}

function RecordAssistance({
  id,
  onOpenIssue,
}: {
  id: string;
  onOpenIssue: (event: MouseEvent<HTMLAnchorElement>) => void;
}) {
  const trpc = useTRPC();
  const [dismissed, setDismissed] = useState<Hint[]>([]);
  const options = { gcTime: 0, trpc: { abortOnUnmount: true } };
  const issues = useQuery(
    trpc.record.relatedIssues.queryOptions({ id }, options),
  );
  const hints = useQuery(trpc.record.hints.queryOptions({ id }, options));
  // 离线暂停的刷新仍保留上次成功的数据，等重新查询成功后再显示。
  const visibleIssues =
    issues.isSuccess && issues.fetchStatus === 'idle' ? issues.data : [];
  const visibleHints =
    hints.isSuccess && hints.fetchStatus === 'idle'
      ? hints.data.filter((hint) => !dismissed.includes(hint))
      : [];

  return (
    <>
      {visibleIssues.length > 0 && (
        <>
          <p>相关问题</p>
          <ul aria-label="相关问题" style={{ overflowWrap: 'anywhere' }}>
            {visibleIssues.map((issue) => (
              <li key={issue.id}>
                <a href={`#/risks/${issue.id}`} onClick={onOpenIssue}>
                  {issue.title}
                </a>
                <div>
                  {riskStatuses[issue.status as keyof typeof riskStatuses] ??
                    '未知状态'}{' '}
                  · 处理负责人 {issue.handlerName}
                  {issue.source === 'oa' && ' · OA 导入'}
                </div>
                {issue.closeResult && <div>解决方案：{issue.closeResult}</div>}
              </li>
            ))}
          </ul>
        </>
      )}
      {visibleHints.map((hint) => (
        <div className="actions" key={hint}>
          <span>{hintMessages[hint]}</span>
          <button
            type="button"
            onClick={() => setDismissed((current) => [...current, hint])}
          >
            关闭提示
          </button>
        </div>
      ))}
    </>
  );
}

export function RecordRow({
  inline = false,
  initial,
  ownerId,
  record,
  rowLabel,
  refreshCount,
  onSaved,
  onReload,
}: {
  inline?: boolean;
  initial: RecordFields;
  ownerId: string;
  record?: SavedRecord;
  rowLabel: string;
  refreshCount: number;
  onSaved: (record: SavedRecord) => void;
  onReload: (id: string) => Promise<SavedRecord | undefined>;
}) {
  const trpc = useTRPC();
  const problemHint = useId();
  const moreId = useId();
  const [linking, setLinking] = useState(!inline);
  const [more, setMore] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const draftRef = useRef<Draft | null>(null);
  const submitted = useRef<Draft | null>(null);
  const saving = useRef<Promise<unknown> | null>(null);
  const taskPicker = useRef<HTMLSelectElement>(null);
  const problem = useRef<HTMLTextAreaElement>(null);
  const [assistBusy, setAssistBusy] = useState(false);
  const [checkingProblem, setCheckingProblem] = useState(false);
  const reloadingRef = useRef(false);
  const [validation, setValidation] = useState('');
  const [showError, setShowError] = useState(true);
  const [reloading, setReloading] = useState(false);
  const [reloadCount, setReloadCount] = useState(0);
  const [reloadError, setReloadError] = useState('');
  const value = draft?.value ?? formValue(record ?? initial);
  const confirmation = draft?.confirmProblem;
  useEffect(() => {
    if (confirmation && !assistBusy) problem.current?.focus();
  }, [confirmation, assistBusy]);
  function change(
    patch: Partial<Value>,
    confirmProblem = draftRef.current?.confirmProblem,
  ) {
    const next = {
      value: {
        ...(draftRef.current?.value ?? formValue(record ?? initial)),
        ...patch,
      },
      version: draftRef.current?.version ?? record?.version,
      confirmProblem,
    };
    draftRef.current = next;
    setDraft(next);
    setValidation('');
  }
  async function saved(after: SavedRecord) {
    onSaved(after);
    // 同一行在请求开始前收到的后续输入也不能被成功回调清掉。
    const current = draftRef.current;
    const next =
      current && current !== submitted.current
        ? { ...current, version: after.version }
        : null;
    draftRef.current = next;
    setDraft(next);
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: trpc.record.pathKey() }),
      queryClient.invalidateQueries(trpc.center.my.pathFilter()),
    ]);
  }
  const create = useCommand(
    trpc.record.create.mutationOptions({
      onSuccess: (result, input) =>
        saved({
          ...emptyRecord(input.workDate),
          ...input,
          id: result.id,
          version: 1,
        }),
    }),
  );
  const update = useCommand(
    trpc.record.update.mutationOptions({ onSuccess: saved }),
  );
  const pending =
    create.isPending || update.isPending || checkingProblem || reloading;
  async function reload() {
    if (!record || pending || saving.current || reloadingRef.current) return;
    reloadingRef.current = true;
    setReloadCount((count) => count + 1);
    setReloading(true);
    setReloadError('');
    try {
      const [latest] = await Promise.all([
        onReload(record.id),
        refreshRecordAssistance(trpc, record.id),
      ]);
      if (!latest) {
        setReloadError('无权访问或内容不存在');
        return;
      }
      onSaved(latest);
      draftRef.current = null;
      setDraft(null);
      setValidation('');
      setShowError(false);
    } catch (error) {
      setReloadError(commandMessage(error));
    } finally {
      reloadingRef.current = false;
      setReloading(false);
    }
  }
  async function save(explicit = false) {
    if (saving.current) {
      await saving.current;
      return;
    }
    if (
      reloadingRef.current ||
      assistBusy ||
      (!explicit && draftRef.current?.confirmProblem) ||
      (record && !draftRef.current)
    )
      return;
    const current = draftRef.current ?? { value, version: record?.version };
    if (!current.value.doneText.trim()) {
      if (explicit) setValidation('请填写做了什么');
      return;
    }
    const hours =
      current.value.hours === '' ? null : Number(current.value.hours);
    if (hours !== null && (!Number.isFinite(hours) || hours < 0)) {
      setValidation('工时必须为非负数');
      return;
    }
    submitted.current = current;
    setShowError(true);
    setValidation('');
    try {
      const fields = { ...current.value, hours };
      if (record) {
        const { workItemId, scopeId, ...patch } = fields;
        let acceptProblem: (() => Promise<void>) | null = null;
        if (current.confirmProblem && patch.problemText.trim()) {
          const preparing = current.confirmProblem
            .prepare()
            .catch((error: unknown) => {
              setValidation(commandMessage(error));
            });
          saving.current = preparing;
          setCheckingProblem(true);
          const prepared = await preparing;
          if (prepared === undefined) return;
          acceptProblem = prepared;
          if (!acceptProblem) {
            const savedValue = formValue(record);
            const manual = { ...current.value };
            if (manual.problemText === current.confirmProblem.text)
              manual.problemText = savedValue.problemText;
            const keep = (Object.keys(savedValue) as (keyof Value)[]).some(
              (key) => manual[key] !== savedValue[key],
            );
            const next = keep
              ? { value: manual, version: current.version }
              : null;
            draftRef.current = next;
            setDraft(next);
            return;
          }
        }
        const targetChanged =
          workItemId !== record.workItemId ||
          (!workItemId && scopeId !== record.scopeId);
        const operation = update.execute({
          ...patch,
          ...(targetChanged
            ? { workItemId, scopeId: workItemId ? null : scopeId }
            : {}),
          id: record.id,
          expectedVersion: current.version ?? record.version,
        });
        saving.current = operation;
        if (await operation) await acceptProblem?.();
      } else {
        saving.current = create.execute({
          ...fields,
          scopeId: fields.workItemId ? null : fields.scopeId,
        });
        await saving.current;
      }
    } finally {
      saving.current = null;
      setCheckingProblem(false);
    }
  }
  async function openIssue(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.button !== 0 ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    if (!draftRef.current && !saving.current && !reloadingRef.current) return;

    event.preventDefault();
    if (draftRef.current?.confirmProblem) {
      problem.current?.focus();
      return;
    }
    const form = event.currentTarget.closest('form');
    const target = event.currentTarget.hash;
    const from = window.location.hash;
    await save(true);
    if (
      form?.isConnected &&
      !draftRef.current &&
      !reloadingRef.current &&
      window.location.hash === from
    ) {
      window.location.hash = target;
    }
  }
  return (
    <form
      className="card record-row"
      onSubmit={(event) => {
        event.preventDefault();
        void save(true);
      }}
    >
      <fieldset
        className="row-grid"
        aria-label="工作记录行"
        disabled={pending || assistBusy}
        onBlur={(event) => {
          const target = event.relatedTarget;
          if (target instanceof Node && event.currentTarget.contains(target))
            return;
          if (
            target instanceof HTMLElement &&
            target.closest('[data-record-action="refresh"]')
          )
            return;
          if (!inline || draftRef.current) void save();
        }}
      >
        <legend>
          <RecordTarget record={inline ? value : (record ?? initial)} />
        </legend>
        {record && (
          <RecordAssist
            key={record.id}
            ownerId={ownerId}
            record={record}
            refreshCount={refreshCount + reloadCount}
            unlinked={
              !record.workItemId &&
              !record.scopeId &&
              !value.workItemId &&
              !value.scopeId
            }
            disabled={pending || assistBusy || !!draft}
            onBusy={setAssistBusy}
            onLinked={saved}
            onChooseTask={() => {
              if (!linking) setLinking(true);
              requestAnimationFrame(() => {
                const details = taskPicker.current?.closest('details');
                if (details) details.open = true;
                taskPicker.current?.focus();
              });
            }}
            onProposeProblem={(text, prepare) => {
              if (draftRef.current || saving.current || reloadingRef.current)
                return;
              change({ problemText: text }, { text, prepare });
            }}
          />
        )}
        {inline && (
          <button
            type="button"
            className="text-action"
            aria-expanded={linking}
            onClick={() => setLinking(!linking)}
          >
            {linking ? '收起关联' : '关联任务或项目'}
          </button>
        )}
        {linking && (
          <RecordAssociation
            value={value}
            onChange={change}
            rowLabel={rowLabel}
            taskPicker={taskPicker}
          />
        )}
        <CompletionField
          label="做了什么"
          field="doneText"
          workItemId={value.workItemId}
          required
          value={value.doneText}
          onChange={(doneText) => change({ doneText })}
        />
        <div className="record-fields">
          <Field
            label="工时"
            type="number"
            min={0}
            step="any"
            value={value.hours}
            onChange={(e) => change({ hours: e.target.value })}
          />
          <Field
            label="计划外工作"
            type="checkbox"
            checked={value.unplanned}
            onChange={(e) => change({ unplanned: e.target.checked })}
          />
        </div>
        <div className="record-notes">
          <div>
            <TextField
              label="问题"
              ref={problem}
              aria-describedby={problemHint}
              value={value.problemText}
              onChange={(e) => change({ problemText: e.target.value })}
            />
            <p id={problemHint} className="muted">
              {draft?.confirmProblem
                ? '请确认遇到的问题后保存本行。'
                : '填写的内容会登记为问题，项目成员可见'}
            </p>
          </div>
          <CompletionField
            label="下一步"
            field="nextText"
            workItemId={value.workItemId}
            value={value.nextText}
            onChange={(nextText) => change({ nextText })}
          />
        </div>
        <button
          className="text-action"
          type="button"
          aria-expanded={more}
          aria-controls={moreId}
          onClick={() => setMore(!more)}
        >
          {more ? '收起' : '更多'}
        </button>
        {more && (
          <div id={moreId}>
            <CompletionField
              label="进展"
              field="progressText"
              workItemId={value.workItemId}
              value={value.progressText}
              onChange={(progressText) => change({ progressText })}
            />
            <TextField
              label="成果"
              value={value.outputText}
              onChange={(e) => change({ outputText: e.target.value })}
            />
            <TextField
              label="所需协助"
              value={value.helpText}
              onChange={(e) => change({ helpText: e.target.value })}
            />
          </div>
        )}
        <div className="actions record-actions">
          <button type="submit">保存本行</button>
          {record && (
            <button type="button" onClick={() => void reload()}>
              重载本行
            </button>
          )}
          <p role="status">
            {reloading
              ? '正在重载'
              : pending
                ? '正在保存'
                : draft || !record
                  ? '尚未保存'
                  : '已保存'}
          </p>
        </div>
        {reloadError && <p role="alert">{reloadError}</p>}
        {validation && <p role="alert">{validation}</p>}
        {showError && <CommandError command={record ? update : create} />}
        {record && (
          <RecordAssistance
            key={`rules:${record.id}`}
            id={record.id}
            onOpenIssue={openIssue}
          />
        )}
      </fieldset>
    </form>
  );
}
