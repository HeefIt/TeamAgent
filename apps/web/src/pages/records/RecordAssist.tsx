import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { TRPCClientErrorLike } from '@trpc/client';
import type { inferRouterInputs } from '@trpc/server';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { useTRPC, useTRPCClient } from '../../trpc.js';
import type { SavedRecord } from './RecordRow.js';

type Reply = inferRouterInputs<AppRouter>['recordAssist']['respond'];
type Kind = Reply['kind'];
export type PrepareProblem = () => Promise<(() => Promise<void>) | null>;
const pollInterval = 3_000;
const pollLimit = 60_000;

export function RecordAssist({
  ownerId,
  record,
  refreshCount,
  unlinked,
  disabled,
  onBusy,
  onLinked,
  onChooseTask,
  onProposeProblem,
}: {
  ownerId: string;
  record: SavedRecord;
  refreshCount: number;
  unlinked: boolean;
  disabled: boolean;
  onBusy: (busy: boolean) => void;
  onLinked: (record: SavedRecord) => Promise<void>;
  onChooseTask: () => void;
  onProposeProblem: (text: string, prepare: PrepareProblem) => void;
}) {
  const trpc = useTRPC();
  const client = useTRPCClient();
  const cache = useQueryClient();
  const { id, version, workItemId } = record;
  const [expiredPoll, setExpiredPoll] = useState<{
    version: number;
    refreshCount: number;
  }>();
  const expired =
    expiredPoll?.version === version &&
    expiredPoll.refreshCount === refreshCount;
  // 保存后用新版本发起读取，不复用前一版本进行中的查询。
  const queryKey = [
    ...trpc.recordAssist.get.queryKey({ recordId: id }),
    version,
  ];
  const query = useQuery({
    queryKey,
    queryFn: ({ signal }) =>
      client.recordAssist.get.query({ recordId: id }, { signal }),
    gcTime: 0,
    retry: false,
    networkMode: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    refetchIntervalInBackground: true,
    refetchInterval: (query) =>
      !expired &&
      query.state.status === 'success' &&
      query.state.data?.recordVersion === version &&
      query.state.data.checking
        ? pollInterval
        : false,
  });
  const snapshot =
    !expired && query.isSuccess && query.data.recordVersion === version
      ? query.data
      : null;
  const checking = snapshot?.checking === true;
  useEffect(() => {
    if (!checking) return;
    const timer = window.setTimeout(
      () => setExpiredPoll({ version, refreshCount }),
      pollLimit,
    );
    return () => window.clearTimeout(timer);
  }, [checking, version, refreshCount]);

  const [error, setError] = useState('');
  const active = useRef(false);
  const [applied, setApplied] = useState<Partial<Record<Kind, string>>>({});
  const onError = (failure: unknown) => setError(commandMessage(failure));
  const update = useCommand(trpc.record.update.mutationOptions({ onError }));
  const createTask = useCommand(
    trpc.workItem.create.mutationOptions({ onError }),
  );
  const createDependency = useCommand(
    trpc.dependency.create.mutationOptions({ onError }),
  );
  const replyFailure = useRef<TRPCClientErrorLike<AppRouter> | undefined>(
    undefined,
  );
  const respond = useCommand(
    trpc.recordAssist.respond.mutationOptions({
      onError: (failure, input) => {
        replyFailure.current = failure;
        if (input.response === 'dismissed') onError(failure);
      },
    }),
  );
  async function sendReply(
    input: Reply,
  ): Promise<TRPCClientErrorLike<AppRouter> | undefined> {
    replyFailure.current = undefined;
    await respond.execute(input);
    return replyFailure.current;
  }
  const assist = checking || query.isFetching ? null : snapshot?.assist;
  const autoLink = snapshot?.autoLink === true && unlinked;

  async function run(action: () => Promise<void>) {
    if (active.current || disabled) return;
    active.current = true;
    onBusy(true);
    setError('');
    try {
      await action();
    } catch (failure) {
      onError(failure);
    } finally {
      active.current = false;
      onBusy(false);
    }
  }

  async function checkItem(itemId: string) {
    const item = await client.workItem.get.query({ id: itemId });
    if (item.status === 'cancelled') {
      setError('工作项已取消，请刷新后重试');
      return;
    }
    return item;
  }

  async function link(itemId: string) {
    const after = await update.execute({
      id,
      expectedVersion: version,
      workItemId: itemId,
      scopeId: null,
    });
    if (!after) return false;
    await onLinked(after);
    return true;
  }

  const rows: ReactNode[] = [];
  if (assist) {
    const { suggestions, id: assistId, version: assistVersion } = assist;
    const item = (itemId: string) =>
      assist.items.find((entry) => entry.id === itemId);
    async function reply(
      kind: Kind,
      response: Reply['response'],
      expectedVersion: number,
    ) {
      if (response === 'accepted')
        setApplied((current) => ({ ...current, [kind]: assistId }));
      const input = {
        id: assistId,
        expectedVersion,
        kind,
        response,
      };
      const failure = await sendReply(input);
      if (
        kind === 'newTask' &&
        response === 'accepted' &&
        failure?.data?.appCode === 'STALE_VERSION'
      ) {
        // 子任务已创建，只用该条建议的最新版本补记一次回应。
        const pending = await pendingSuggestion(kind).catch(() => null);
        if (
          !pending ||
          pending.version === expectedVersion ||
          (await sendReply({ ...input, expectedVersion: pending.version }))
        )
          setError('子任务已建好');
      }
      const filter = trpc.recordAssist.get.queryFilter({ recordId: id });
      await cache.cancelQueries(filter);
      await cache.invalidateQueries(filter);
    }
    async function pendingSuggestion(kind: Kind) {
      const latest = await client.recordAssist.get.query({ recordId: id });
      if (
        latest.assist?.id !== assistId ||
        latest.assist[`${kind}Status`] !== 'pending'
      ) {
        cache.setQueryData(queryKey, latest);
        return null;
      }
      return {
        recordVersion: latest.recordVersion,
        version: latest.assist.version,
      };
    }
    function row(
      kind: Kind,
      description: ReactNode,
      accept: () => void,
      label = '采纳',
    ) {
      if (applied[kind] === assistId) return;
      const auto = kind === 'link' && autoLink;
      rows.push(
        <li key={kind} className="actions">
          <span>
            <span className="status">AI 建议</span> {description}
          </span>
          <button type="button" disabled={disabled} onClick={accept}>
            {auto ? '现在关联' : label}
          </button>
          {auto && (
            <button type="button" disabled={disabled} onClick={onChooseTask}>
              改选
            </button>
          )}
          <button
            type="button"
            disabled={disabled}
            onClick={() =>
              void run(() => reply(kind, 'dismissed', assistVersion))
            }
          >
            {auto ? '不关联' : '关闭'}
          </button>
        </li>,
      );
    }
    async function accept(
      kind: 'link' | 'newTask' | 'dependency',
      command: (replyVersion: number) => Promise<void>,
    ) {
      await run(async () => {
        const pending = await pendingSuggestion(kind);
        if (!pending) return;
        if (kind !== 'link' && pending.recordVersion !== version) {
          setError('内容已被其他人修改，请刷新后重试');
          return;
        }
        await command(pending.version);
      });
    }

    const target = suggestions.link && item(suggestions.link.workItem);
    if (assist.linkStatus === 'pending' && target) {
      const path = autoLink
        ? [target.scopeName, ...assist.linkPath].filter(Boolean).join(' / ')
        : target.scopeName;
      row(
        'link',
        <>
          {autoLink ? '将关联到' : '关联到'}「{target.title}」
          {path && `（${path}）`}
          {autoLink && '· 下个工作日早上自动关联'}
        </>,
        () =>
          void accept('link', async (replyVersion) => {
            if ((await checkItem(target.id)) && (await link(target.id)))
              await reply('link', 'accepted', replyVersion);
          }),
      );
    }
    const task = suggestions.newTask;
    const parent = task && item(task.parent);
    if (assist.newTaskStatus === 'pending' && task && parent) {
      row(
        'newTask',
        <>
          在「{parent.title}」下新建子任务「{task.title}
          」并关联本行（负责人：你）
        </>,
        () =>
          void accept('newTask', async (replyVersion) => {
            const current = await checkItem(parent.id);
            if (!current) return;
            const created = await createTask.execute({
              type: 'task',
              title: task.title,
              parentId: current.id,
              scopeId: current.scopeId,
              ownerId,
            });
            if (!created) return;
            await reply('newTask', 'accepted', replyVersion);
            if (!(await link(created.id))) {
              setError((current) =>
                [current, '子任务已建好，可手动关联']
                  .filter(Boolean)
                  .join('。'),
              );
              await Promise.all([
                cache.invalidateQueries(trpc.workItem.mine.pathFilter()),
                cache.invalidateQueries(
                  trpc.scope.items.queryFilter({ id: created.scopeId }),
                ),
              ]);
            }
          }),
      );
    }
    const blocker = suggestions.blocker;
    if (
      assist.blockerStatus === 'pending' &&
      blocker &&
      !record.problemText.trim()
    ) {
      row(
        'blocker',
        <>卡点：{blocker.problemText} → 登记为问题（处理人：你）</>,
        () =>
          void run(async () => {
            if (!(await pendingSuggestion('blocker'))) return;
            onProposeProblem(blocker.problemText, async () => {
              const pending = await pendingSuggestion('blocker');
              return pending
                ? () => reply('blocker', 'accepted', pending.version)
                : null;
            });
          }),
      );
    }
    const upstream =
      blocker?.blockingWorkItem && item(blocker.blockingWorkItem);
    if (
      assist.dependencyStatus === 'pending' &&
      upstream &&
      workItemId &&
      (assist.linkStatus !== 'dismissed' || target?.id === workItemId) &&
      (assist.linkStatus !== 'pending' || applied.link === assistId)
    ) {
      row(
        'dependency',
        <>建立依赖：「{upstream.title}」完成后才能继续当前关联的工作项</>,
        () =>
          void accept('dependency', async (replyVersion) => {
            if (!(await checkItem(upstream.id))) return;
            const downstream = await checkItem(workItemId);
            if (!downstream) return;
            const dependency = await createDependency.execute({
              upstreamId: upstream.id,
              downstreamId: workItemId,
              expectedVersion: downstream.version,
            });
            if (dependency) await reply('dependency', 'accepted', replyVersion);
          }),
        '建立依赖',
      );
    }
  }

  return (
    <>
      {checking && <p aria-live="polite">正在检查…</p>}
      {rows.length > 0 && (
        <ul aria-label="AI 提醒员建议" className="record-proposals">
          {rows}
        </ul>
      )}
      {error && <p role="alert">{error}</p>}
    </>
  );
}
