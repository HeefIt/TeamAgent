import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { CommandError, Field } from '../../components/ui/Form.js';
import { commandMessage, useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import { RecordIssues } from '../risks/RecordIssues.js';
import { ConditionList } from './ConditionList.js';
import type { Scope } from './shared.js';

function PublishForm({
  releaseId,
  expectedVersion,
  conditions,
}: {
  releaseId: string;
  expectedVersion: number;
  conditions: { versionId: string; text: string }[];
}) {
  const trpc = useTRPC();
  const [judgments, setJudgments] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const publish = useCommand(
    trpc.delivery.publishRelease.mutationOptions({
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries(
            trpc.scope.get.queryFilter({ id: releaseId }),
          ),
          queryClient.invalidateQueries(trpc.scope.list.queryFilter()),
          queryClient.invalidateQueries(
            trpc.condition.list.queryFilter({ releaseId }),
          ),
          queryClient.invalidateQueries(
            trpc.delivery.publications.queryFilter({ releaseId }),
          ),
          queryClient.invalidateQueries(trpc.center.pathFilter()),
        ]);
      },
    }),
  );
  const allMet = conditions.every(
    ({ versionId }) => judgments[versionId] === 'met',
  );
  return (
    <form
      aria-label="确认版本发布"
      onSubmit={(event) => {
        event.preventDefault();
        if (allMet)
          void publish.execute({
            releaseId,
            expectedVersion,
            note: note.trim() || undefined,
            conditionResults: conditions.map(({ versionId }) => ({
              conditionVersionId: versionId,
              result: 'met',
            })),
          });
      }}
    >
      <fieldset disabled={publish.isPending}>
        <legend>确认版本发布</legend>
        {conditions.length === 0 && (
          <p>当前没有有效发布条件，可直接确认发布。</p>
        )}
        {conditions.map(({ versionId, text }) => (
          <label key={versionId}>
            {text}
            <select
              value={judgments[versionId] ?? ''}
              onChange={(event) => {
                publish.discardAttempt();
                setJudgments({ ...judgments, [versionId]: event.target.value });
              }}
            >
              <option value="">请选择判定结果</option>
              <option value="met">已满足</option>
              <option value="unmet">未满足</option>
            </select>
          </label>
        ))}
        <Field
          label="发布备注"
          value={note}
          maxLength={20000}
          onChange={(event) => {
            publish.discardAttempt();
            setNote(event.target.value);
          }}
        />
        <button type="submit" disabled={!allMet}>
          确认发布
        </button>
      </fieldset>
      <CommandError command={publish} />
    </form>
  );
}

export function ReleasePublishPanel({
  scope,
  canPublish,
}: {
  scope: Scope;
  canPublish: boolean;
}) {
  const trpc = useTRPC();
  const target = { releaseId: scope.id };
  const conditions = useQuery(trpc.condition.list.queryOptions(target));
  const history = useQuery(trpc.delivery.publications.queryOptions(target));
  const active = conditions.data?.items.filter((row) => row.active);
  return (
    <section className="card" aria-label="版本发布">
      <ConditionList scopeId={scope.id} workItemId={null} kind="release" />
      {scope.status === 'active' &&
        canPublish &&
        !conditions.error &&
        active && (
          <PublishForm
            key={`${scope.id}:${scope.version}:${active.map((row) => row.versionId).join(',')}`}
            releaseId={scope.id}
            expectedVersion={scope.version}
            conditions={active}
          />
        )}
      <section aria-label="发布记录">
        <h2>发布记录</h2>
        {history.isPending && <p role="status">正在读取发布记录</p>}
        {history.error && <p role="alert">{commandMessage(history.error)}</p>}
        {history.data?.length === 0 && <p>暂无发布记录</p>}
        {history.data?.map((record) => (
          <article key={record.id}>
            <p>
              {record.actorName}（
              {record.actingAs === 'admin' ? '管理员' : '根负责人'}） ·{' '}
              {new Date(record.createdAt).toLocaleString('zh-CN', {
                timeZone: 'Asia/Shanghai',
              })}
            </p>
            {record.conditionResults.length === 0 ? (
              <p>发布时没有有效发布条件</p>
            ) : (
              <ul>
                {record.conditionResults.map((result) => (
                  <li key={result.conditionVersionId}>
                    {result.text}（第 {result.versionNo} 版） ·{' '}
                    {result.result === 'met' ? '已满足' : '未满足'}
                    {result.note && <p>判定备注：{result.note}</p>}
                  </li>
                ))}
              </ul>
            )}
            {record.note && <p>发布备注：{record.note}</p>}
            <RecordIssues
              origin={{ releasePublicationId: record.id }}
              label={`版本${scope.name}的发布记录`}
              risks={record.linkedRisks}
            />
          </article>
        ))}
      </section>
    </section>
  );
}
