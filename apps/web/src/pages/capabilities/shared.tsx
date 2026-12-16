import type { inferRouterOutputs } from '@trpc/server';
import { useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import { CommandError } from '../../components/ui/Form.js';
import { useCommand } from '../../lib/useCommand.js';
import { queryClient, useTRPC } from '../../trpc.js';
import {
  capabilityStatuses,
  privacyLabel,
  type ReviewerStatus,
  StatusSelect,
} from './CapabilityReview.js';

type Capability =
  inferRouterOutputs<AppRouter>['capability']['mine']['items'][number];
type Correction = Capability['corrections'][number];
function date(value: string) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(new Date(value));
}

function CorrectionHistory({
  correction: row,
  canEdit,
  refresh,
}: {
  correction: Correction;
  canEdit: boolean;
  refresh(): Promise<void>;
}) {
  const trpc = useTRPC();
  const [result, setResult] = useState('');
  const command = useCommand(
    trpc.capability.handleCorrection.mutationOptions({ onSuccess: refresh }),
  );
  return (
    <li>
      <p className="feedback-text">{row.text}</p>
      <p>{row.status === 'pending' ? '待处理' : '已处理'}</p>
      {row.result && <p className="feedback-text">{row.result}</p>}
      {canEdit && row.status === 'pending' && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void command.execute({ id: row.id, result });
          }}
        >
          <label>
            更正处理结果
            <textarea
              required
              maxLength={20000}
              value={result}
              onChange={(e) => setResult(e.target.value)}
            />
          </label>
          <button type="submit" disabled={command.isPending}>
            处理更正
          </button>
          <CommandError command={command} />
        </form>
      )}
    </li>
  );
}

export function CapabilityCard({ row }: { row: Capability }) {
  const trpc = useTRPC();
  const [text, setText] = useState('');
  const [editing, setEditing] = useState(false);
  const initial = () => ({
    name: row.name,
    scopeText: row.scopeText,
    experienceText: row.experienceText,
    independentScope: row.independentScope,
    limitsText: row.limitsText,
    lastEvidenceDate: date(row.lastVerifiedAt),
    expectedVersion: row.version,
  });
  const [draft, setDraft] = useState(initial);
  const [status, setStatus] = useState<ReviewerStatus | ''>('');
  const [checked, setChecked] = useState(false);
  const refresh = () =>
    queryClient.invalidateQueries({ queryKey: trpc.capability.pathKey() });
  const request = useCommand(
    trpc.capability.requestCorrection.mutationOptions({
      onSuccess: async () => {
        setText('');
        await refresh();
      },
    }),
  );
  const update = useCommand(
    trpc.capability.update.mutationOptions({
      onSuccess: async () => {
        setEditing(false);
        await refresh();
      },
      onError: refresh,
    }),
  );
  const loadDraft = () => {
    setDraft(initial());
    setStatus('');
    setChecked(false);
  };
  return (
    <article className="card">
      <h2>{row.name}</h2>
      <p>
        {row.userName}
        {row.departed ? '（已离职）' : ''}
      </p>
      <p>状态：{capabilityStatuses[row.status]}</p>
      {row.domain && <p>专业领域：{row.domain}</p>}
      <dl>
        {[
          ['适用范围', row.scopeText],
          ['已有经验', row.experienceText],
          ['独立承担范围', row.independentScope],
          ['限制与未验证事项', row.limitsText],
        ].map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd className="feedback-text">{value}</dd>
          </div>
        ))}
      </dl>
      <p>最近验证日期：{date(row.lastVerifiedAt)}</p>
      <p>
        确认人：{row.confirmedByName}，确认日期：{date(row.confirmedAt)}
      </p>
      <ul aria-label="能力依据">
        {row.evidence.map((e, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 隐去的依据不提供来源标识。
          <li key={index}>
            {'restricted' in e ? (
              e.text
            ) : (
              <a href={row.evidenceLinks[e.id]}>{e.title}</a>
            )}
          </li>
        ))}
      </ul>
      {row.canEdit && !editing && (
        <button
          type="button"
          onClick={() => {
            loadDraft();
            setEditing(true);
          }}
        >
          更新能力
        </button>
      )}
      {row.canEdit && editing && (
        <form
          aria-label="更新能力"
          onSubmit={(e) => {
            e.preventDefault();
            void update.execute({
              id: row.id,
              ...draft,
              ...(status ? { status } : {}),
              confidentialityChecked: checked,
            });
          }}
        >
          {(
            [
              'name',
              'scopeText',
              'experienceText',
              'independentScope',
              'limitsText',
            ] as const
          ).map((key) => (
            <label key={key}>
              {
                {
                  name: '能力名称',
                  scopeText: '适用范围',
                  experienceText: '经验描述',
                  independentScope: '独立承担范围',
                  limitsText: '限制与未验证事项',
                }[key]
              }
              <textarea
                required={key === 'name'}
                maxLength={key === 'name' ? 200 : 20000}
                value={draft[key]}
                onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
              />
            </label>
          ))}
          <StatusSelect
            value={status}
            onChange={setStatus}
            required={false}
            current={row.status}
          />
          <label>
            最近依据日期
            <input
              type="date"
              required
              value={draft.lastEvidenceDate}
              onChange={(e) =>
                setDraft({ ...draft, lastEvidenceDate: e.target.value })
              }
            />
          </label>
          <label className="inline">
            <input
              type="checkbox"
              required
              checked={checked}
              onChange={(e) => setChecked(e.target.checked)}
            />
            {privacyLabel}
          </label>
          <button type="submit" disabled={update.isPending || !checked}>
            保存能力
          </button>
          <button
            type="button"
            disabled={update.isPending}
            onClick={() => setEditing(false)}
          >
            取消
          </button>
          {draft.expectedVersion !== row.version && (
            <button type="button" onClick={loadDraft}>
              重载当前能力（清除草稿）
            </button>
          )}
          <CommandError command={update} />
        </form>
      )}
      {row.canRequestCorrection && (
        <form
          aria-label="申请更正"
          onSubmit={(e) => {
            e.preventDefault();
            void request.execute({ capabilityId: row.id, text });
          }}
        >
          <label>
            更正说明
            <textarea
              required
              maxLength={20000}
              value={text}
              onChange={(e) => setText(e.target.value)}
            />
          </label>
          <button type="submit" disabled={request.isPending}>
            申请更正
          </button>
          <CommandError command={request} />
        </form>
      )}
      {row.corrections.length > 0 && (
        <section aria-label="更正历史">
          <h3>更正历史</h3>
          <ul>
            {row.corrections.map((correction) => (
              <CorrectionHistory
                key={correction.id}
                correction={correction}
                canEdit={row.canEdit}
                refresh={refresh}
              />
            ))}
          </ul>
        </section>
      )}
    </article>
  );
}

export function CapabilityCards({
  items,
  nextCursor,
  cursor,
  onPage,
  paginationLabel,
}: {
  items: Capability[];
  nextCursor: string | null;
  cursor?: string;
  onPage(cursor?: string): void;
  paginationLabel?: string;
}) {
  return (
    <>
      {items.length === 0 && <p>暂无已确认的能力记录</p>}
      {items.map((row) => (
        <CapabilityCard key={row.id} row={row} />
      ))}
      {cursor && (
        <button
          aria-label={
            paginationLabel ? `${paginationLabel}：回到第一页` : undefined
          }
          type="button"
          onClick={() => onPage(undefined)}
        >
          回到第一页
        </button>
      )}
      {nextCursor && (
        <button
          aria-label={
            paginationLabel ? `${paginationLabel}：下一页` : undefined
          }
          type="button"
          onClick={() => onPage(nextCursor)}
        >
          下一页
        </button>
      )}
    </>
  );
}
