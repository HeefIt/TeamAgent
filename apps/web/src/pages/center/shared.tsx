import type { inferRouterInputs, inferRouterOutputs } from '@trpc/server';
import { type ReactNode, useState } from 'react';
import type { AppRouter } from '../../../../api/src/router.js';
import type { Management } from '../../components/navigation.js';
import { Status, TableFrame } from '../../components/ui/Workspace.js';
import { riskKinds, riskLevels, riskStatuses } from '../risks/RiskDialog.js';
import { effectiveDate } from '../scopes/BaselinePanel.js';
import { deliverableStates } from '../scopes/DeliverablePanel.js';
import { itemStatuses, progressText, scopeStatuses } from '../scopes/shared.js';

export type Outputs = inferRouterOutputs<AppRouter>;
type Cursors = NonNullable<
  inferRouterInputs<AppRouter>['center']['groupLead']['cursors']
>;
export function Section({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="card">
      <h2>{title}</h2>
      {children}
    </section>
  );
}
export function useCenterPages() {
  const [cursors, setCursors] = useState<Cursors>({});
  function pager(
    key: keyof Cursors,
    nextCursor: string | null | undefined,
    label: string,
  ) {
    if (!cursors[key] && !nextCursor) return null;
    return (
      <div className="actions">
        {cursors[key] && (
          <button
            aria-label={`${label}：回到第一页`}
            type="button"
            onClick={() => setCursors((old) => ({ ...old, [key]: undefined }))}
          >
            回到第一页
          </button>
        )}
        {nextCursor && (
          <button
            aria-label={`${label}：下一页`}
            type="button"
            onClick={() => setCursors((old) => ({ ...old, [key]: nextCursor }))}
          >
            下一页
          </button>
        )}
      </div>
    );
  }
  return { cursors, pager };
}
export function CenterNavigation({
  management,
  admin,
  path,
}: {
  management: Management;
  admin: boolean;
  path?: string;
}) {
  const { group, scope, team } = management;
  if (!group && !scope && !team) return null;
  const current = path?.startsWith('/center/group/')
    ? '/center/groups'
    : path?.startsWith('/admin/')
      ? '/admin'
      : path;
  return (
    <nav aria-label="管理分区" className="section-nav">
      <a
        href="#/manage"
        aria-current={current?.startsWith('/center/') ? 'page' : undefined}
      >
        管理总览
      </a>
      {group && (
        <a
          href="#/capabilities/groups"
          aria-current={current === '/capabilities/groups' ? 'page' : undefined}
        >
          组员经验
        </a>
      )}
      {team && (
        <a
          href="#/inventory"
          aria-current={current === '/inventory' ? 'page' : undefined}
        >
          首次盘点
        </a>
      )}
      {admin && (
        <a
          href="#/admin"
          aria-current={current === '/admin' ? 'page' : undefined}
        >
          系统设置
        </a>
      )}
    </nav>
  );
}
export function ManagementHeading({
  management,
  path,
}: {
  management: Management;
  path: string;
}) {
  const current = path.startsWith('/center/group/') ? '/center/groups' : path;
  const links = [
    [management.group, '/center/groups', '我的组'],
    [management.scope, '/center/scopes', '我的项目'],
    [management.team, '/center/team', '全公司'],
  ] as const;
  return (
    <div className="page-heading manage-heading">
      <div>
        <h1>管理总览</h1>
        <span className="muted">
          按管理范围查看成员任务、项目进展和待决事项
        </span>
      </div>
      <nav aria-label="管理范围" className="range-tabs">
        {links.map(
          ([show, href, title]) =>
            show && (
              <a
                key={href}
                href={`#${href}`}
                aria-current={href === current ? 'page' : undefined}
              >
                {title}
              </a>
            ),
        )}
      </nav>
    </div>
  );
}
export function Members({
  items,
}: {
  items: { id: string; name: string; status: string }[];
}) {
  return (
    <ul className="member-links">
      {items.map((m) => (
        <li key={m.id}>
          <a href={`#/members/${m.id}`}>{m.name}</a>
          {m.status === 'departed' && '（已离职）'}
        </li>
      ))}
    </ul>
  );
}
export function TaskCards({
  items,
}: {
  items: Outputs['center']['groupLead']['tasks']['items'];
}) {
  if (!items.length) return <p className="muted">暂无任务</p>;
  return (
    <TableFrame label="成员任务明细">
      <thead>
        <tr>
          <th>负责人</th>
          <th>当前任务</th>
          <th>状态</th>
        </tr>
      </thead>
      <tbody>
        {items.map((w, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: 授权投影不包含任务 ID，行只读。
          <tr key={index}>
            <td>{w.owner.name}</td>
            <td>{w.title}</td>
            <td>
              <Status>{itemStatuses[w.status]}</Status>
            </td>
          </tr>
        ))}
      </tbody>
    </TableFrame>
  );
}
export function Availability({
  items,
}: {
  items: Outputs['center']['groupLead']['availability']['items'];
}) {
  return (
    <ul>
      {items.map((a) => (
        <li key={a.id}>
          <span>{a.userName}：</span>
          {a.startDate} 至 {a.endDate}，{a.kind === 'leave' ? '请假' : '不可用'}
          {a.note && `，${a.note}`}
        </li>
      ))}
    </ul>
  );
}
export function Risks({
  items,
}: {
  items: Outputs['center']['my']['blockers']['items'];
}) {
  return (
    <ul>
      {items.map((r) => (
        <li key={r.id}>
          <a href={`#/risks/${r.id}`}>{r.title}</a>
          <p>
            {riskKinds[r.kind]} · {riskLevels[r.level]} ·{' '}
            {riskStatuses[r.status]}
            {r.deferredUntil && `，复查：${r.deferredUntil}`}
            {r.dueDate && `，截止：${r.dueDate}`}
          </p>
        </li>
      ))}
    </ul>
  );
}
export function Records({
  items,
}: {
  items: Outputs['org']['memberProfile']['records']['items'];
}) {
  return (
    <ul>
      {items.map((r) => (
        <li key={r.id}>
          <a href={`#/records/feedback/${r.ownerId}/${r.workDate}/${r.id}`}>
            {r.workDate} 的工作记录
          </a>
          <p className="feedback-text">{r.doneText}</p>
        </li>
      ))}
    </ul>
  );
}
export function Plans({
  items,
}: {
  items: {
    id: string;
    detail: string;
    completed: boolean;
    cancelledAt: unknown;
    ownerName?: string;
  }[];
}) {
  return (
    <ul>
      {items.map((p) => (
        <li key={p.id}>
          {p.ownerName && <p>成员：{p.ownerName}</p>}
          <p className="feedback-text">{p.detail}</p>
          {p.cancelledAt ? '已取消' : p.completed ? '已完成' : '未完成'}
        </li>
      ))}
    </ul>
  );
}
export function Portfolio({
  data,
  pager,
  children,
}: {
  children?: ReactNode;
  data: Outputs['center']['scopeOwner'];
  pager: ReturnType<typeof useCenterPages>['pager'];
}) {
  return (
    <>
      {children && <div className="manage-team">{children}</div>}
      <div className="manage-spread">
        <div>
          <Section title="项目和版本组合">
            {data.scopes.items.length > 0 && (
              <TableFrame label="项目和版本组合">
                <thead>
                  <tr>
                    <th>项目 / 版本</th>
                    <th>状态</th>
                    <th>主要交期</th>
                    <th>操作</th>
                  </tr>
                </thead>
                <tbody>
                  {data.scopes.items.map((s) => (
                    <tr key={s.id}>
                      <td>
                        <a href={`#/scopes/${s.id}`}>{s.name}</a>
                        <div className="muted">
                          {s.kind === 'project' ? '项目' : '版本'}
                        </div>
                      </td>
                      <td>
                        <Status>{scopeStatuses[s.status]}</Status>
                      </td>
                      <td>{s.plannedEnd ?? '未设置'}</td>
                      <td>
                        <a
                          href={`#/summaries/${data.date}?view=scope&id=${s.id}`}
                        >
                          日汇总
                        </a>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </TableFrame>
            )}
            {data.scopes.items.length === 0 && <p>暂无负责的项目或版本</p>}
            {pager('scopes', data.scopes.nextCursor, '项目和版本组合')}
          </Section>
          <Section title="里程碑主线">
            <ul>
              {data.milestones.items.map((w) => (
                <li key={w.id}>
                  <a href={`#/scopes/${w.viewScopeId}`}>{w.title}</a>
                  <p>
                    {itemStatuses[w.status]} · {progressText(w.progress)}
                    {w.plannedDue && `，截止：${w.plannedDue}`}
                  </p>
                  {w.deliverables.length > 0 && (
                    <ul aria-label="交付物验收状态">
                      {w.deliverables.map((d) => (
                        <li key={d.id}>
                          <a href={`#/workitems/${d.id}`}>{d.title}</a> ·{' '}
                          {deliverableStates[d.state]}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
            {pager('milestones', data.milestones.nextCursor, '里程碑主线')}
          </Section>
          <Section title="跨领域工作进展">
            <ul>
              {data.domainProgress.items.map((d) => (
                <li key={d.id}>
                  {d.name}：已完成 {d.done} / {d.total}
                </li>
              ))}
            </ul>
            {pager('domains', data.domainProgress.nextCursor, '跨领域工作进展')}
          </Section>
        </div>
        <div>
          <Section title="风险、问题与阻塞">
            <Risks items={data.risks.items} />
            {pager('risks', data.risks.nextCursor, '风险、问题与阻塞')}
          </Section>
          <Section title="待决事项">
            <Risks items={data.pending.items} />
            {pager('pending', data.pending.nextCursor, '待决事项')}
          </Section>
          <Section title="延期及变更">
            <ul>
              {data.changes.items.map((r) => (
                <li key={r.id}>
                  <a href={`#/change-requests/${r.id}`}>{r.title}</a> ·{' '}
                  {r.state === 'pending' ? '待决' : '已生效'}
                  {r.effectiveAt && (
                    <p>生效时间：{effectiveDate(r.effectiveAt)}</p>
                  )}
                </li>
              ))}
            </ul>
            {pager('changes', data.changes.nextCursor, '延期及变更')}
          </Section>
        </div>
      </div>
    </>
  );
}
