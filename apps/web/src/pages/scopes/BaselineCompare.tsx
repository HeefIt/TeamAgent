import { useQuery } from '@tanstack/react-query';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { baselineKinds, effectiveDate } from './BaselinePanel.js';
import { deliverableStates } from './DeliverablePanel.js';
import { closureStates } from './MilestoneLine.js';
import { itemStatuses } from './shared.js';

const textFields = {
  goal: '目标',
  scopeText: '范围',
  acceptanceRequirements: '主要验收要求',
} as const;

function ActualItem({
  item,
}: {
  item: {
    id: string;
    title: string;
    ownerName: string;
    status: keyof typeof itemStatuses;
    canOpen: boolean;
  };
}) {
  return (
    <>
      {item.canOpen ? (
        <a href={`#/workitems/${item.id}`}>{item.title}</a>
      ) : (
        item.title
      )}
      <div>
        {item.ownerName} · {itemStatuses[item.status]}
      </div>
    </>
  );
}

export function BaselineCompare({ scopeId }: { scopeId: string }) {
  const trpc = useTRPC();
  const query = useQuery(trpc.baseline.compare.queryOptions({ scopeId }));
  const data = query.data;
  return (
    <section className="card" aria-label="原计划与实际对比">
      <h2>原计划与实际对比</h2>
      {query.error ? (
        <>
          <p role="alert">{commandMessage(query.error)}</p>
          <button
            type="button"
            disabled={query.isFetching}
            onClick={() => void query.refetch()}
          >
            重新读取对比
          </button>
        </>
      ) : query.isPending ? (
        <p role="status">正在读取基线对比</p>
      ) : !data ? (
        <p>尚未建立基线</p>
      ) : (
        <>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  {['比较内容', '原定（第 1 版）', '当前批准', '实际'].map(
                    (label) => (
                      <th key={label} scope="col">
                        {label}
                      </th>
                    ),
                  )}
                </tr>
              </thead>
              <tbody>
                {Object.entries(data.scopeText).map(([key, text]) => (
                  <tr key={key}>
                    <th scope="row">
                      {textFields[key as keyof typeof textFields]}
                    </th>
                    <td>{text.first || '—'}</td>
                    <td>{text.current || '—'}</td>
                    <td>—</td>
                  </tr>
                ))}
                {data.milestones.map((m) => (
                  <tr key={m.workItemId}>
                    <th scope="row">
                      里程碑
                      <details>
                        <summary>历版计划日期</summary>
                        <ul>
                          {m.dates.map((d) => (
                            <li key={d.versionNo}>
                              第 {d.versionNo} 版 · {d.targetDate ?? '未纳入'}
                            </li>
                          ))}
                        </ul>
                      </details>
                    </th>
                    <td>
                      {m.first ? (
                        <>
                          {m.first.title}
                          <div>{m.first.targetDate}</div>
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>
                      {m.current ? (
                        <>
                          {m.current.title}
                          <div>{m.current.targetDate}</div>
                        </>
                      ) : (
                        '—'
                      )}
                    </td>
                    <td>
                      <ActualItem item={m.actual} />
                      {m.actual.closureState && (
                        <div>{closureStates[m.actual.closureState]}</div>
                      )}
                      {m.actual.closedAt && (
                        <div>关闭时间：{effectiveDate(m.actual.closedAt)}</div>
                      )}
                    </td>
                  </tr>
                ))}
                {data.deliverables.map((d) => (
                  <tr key={d.workItemId}>
                    <th scope="row">交付物</th>
                    <td>{d.first?.title ?? '—'}</td>
                    <td>{d.current?.title ?? '—'}</td>
                    <td>
                      <ActualItem item={d.actual} />
                      {d.actual.deliveryState && (
                        <div>{deliverableStates[d.actual.deliveryState]}</div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <h3>版本时间线</h3>
          <ol>
            {data.versions.map((v) => (
              <li key={v.id}>
                <strong>
                  第 {v.versionNo} 版 · {baselineKinds[v.kind]}
                </strong>{' '}
                · 生效时间：{effectiveDate(v.effectiveAt)}
                {v.reason && <div>原因：{v.reason}</div>}
                {v.changeRequest && (
                  <div>
                    申请：
                    {v.changeRequest.canOpen ? (
                      <a href={`#/change-requests/${v.changeRequest.id}`}>
                        {v.changeRequest.title}
                      </a>
                    ) : (
                      v.changeRequest.title
                    )}
                  </div>
                )}
                {v.approvals.map((a) => (
                  <div key={a.decidedAt}>
                    批准人：{a.actorName}（
                    {a.actingAs === 'delegate'
                      ? '代理人'
                      : a.actingAs === 'admin'
                        ? '管理员'
                        : '根负责人'}
                    ） · {effectiveDate(a.decidedAt)}
                    {a.isSelfApproval && ' · 申请人自批'}
                  </div>
                ))}
              </li>
            ))}
          </ol>
        </>
      )}
    </section>
  );
}
