import { useQuery } from '@tanstack/react-query';
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { QuadrantBoard } from '../../components/QuadrantBoard.js';
import { PageHeader, Sheet } from '../../components/ui/Workspace.js';
import { commandMessage } from '../../lib/useCommand.js';
import { useTRPC } from '../../trpc.js';
import { TodayEvents } from '../calendar/CalendarPage.js';
import { RecordEditor, workToday } from '../records/TodayPage.js';
import { itemStatuses, itemTypes } from '../scopes/shared.js';
import { Plans, Risks, Section, useCenterPages } from './shared.js';

const todoLabels = {
  acceptance: '待验收',
  blocking_judgement: '待判定',
  close_confirmation: '待确认关闭',
  dependency_review: '待复核依赖',
  condition_confirmation: '待确认条件',
  change_approval: '待批准变更',
  downstream_confirmation: '待确认下游影响',
  external_confirmation: '待登记对外确认',
  recheck_decision: '待决定是否重验',
} as const;

export function MyCenterPage({ viewerId }: { viewerId: string }) {
  const trpc = useTRPC();
  const { cursors, pager } = useCenterPages();
  const query = useQuery(
    trpc.center.my.queryOptions({ cursors }, { refetchInterval: 60_000 }),
  );
  const data = query.error ? undefined : query.data;
  // 轮询或切换分页只更新待办。跨午夜保留原日期与草稿，不把昨日输入写到今天。
  const [date] = useState(workToday);
  const editor = useRef<HTMLElement>(null);
  const todos = [...(data?.todos ?? [])].sort((a, b) =>
    (a.dueDate ?? '9999').localeCompare(b.dueDate ?? '9999'),
  );
  const [plansOpen, setPlansOpen] = useState(false);
  const toolbar = document.getElementById('mobile-tools');
  const day = new Date(`${date}T00:00:00Z`);
  const start = Date.UTC(day.getUTCFullYear(), 0, 1);
  const week =
    1 +
    Math.floor(
      ((day.getTime() - start) / 86400000 + new Date(start).getUTCDay()) / 7,
    );
  const taskList = data && (data.tasks.items.length > 0 || !!cursors.tasks) && (
    <Section title="我的任务">
      <ul>
        {data.tasks.items.map((w) => (
          <li key={w.id}>
            <a href={`#/workitems/${w.id}`}>{w.title}</a>
            <p>
              {itemTypes[w.type]} · {itemStatuses[w.status]}
              {w.hasOpenBlocker && ' · 有未关闭阻塞'}
            </p>
          </li>
        ))}
      </ul>
      {pager('tasks', data.tasks.nextCursor, '我的任务')}
    </Section>
  );

  const plans = data && (
    <section className="plan-box" aria-label="今日计划">
      <h2>来自前一工作日的今日计划</h2>
      {!data.todayPlan.length && (
        <p className="muted">前一工作日没有留下计划</p>
      )}
      {data.todayPlan.length > 0 && (
        <p className="muted">来自 {data.previousWorkDate}</p>
      )}

      {data.todayPlan.map((plan) => (
        <article key={plan.id} className="plan-entry" data-record-id={plan.id}>
          <p className="feedback-text">{plan.text}</p>
        </article>
      ))}
      {pager('records', data.todayPlanNextCursor, '今日计划')}
      <div className="plan-actions">
        <a href="#/records">去写今天的记录</a>
        {data.todayPlan.length > 0 && (
          <a className="primary-link" href="#/records?from=plan">
            带入填写
          </a>
        )}
      </div>
    </section>
  );
  const events = <TodayEvents viewerId={viewerId} />;
  const messages = data && (
    <section className="day-inbox">
      <h2>提及与新反馈</h2>
      {!data.mentions.items.length &&
        !data.feedback.items.length &&
        !cursors.mentions &&
        !cursors.feedback && <p className="muted">暂无提及或新反馈</p>}
      {(data.feedback.items.length > 0 || !!cursors.feedback) && (
        <Section title="新反馈">
          <ul>
            {data.feedback.items.map((f) => (
              <li key={f.id}>
                <a
                  href={`#/records/feedback/${f.ownerId}/${f.date}${f.recordId ? `/${f.recordId}` : ''}`}
                >
                  {f.date} 的新反馈
                </a>
              </li>
            ))}
          </ul>
          {pager('feedback', data.feedback.nextCursor, '新反馈')}
        </Section>
      )}
      {(data.mentions.items.length > 0 || !!cursors.mentions) && (
        <Section title="提及我的备忘">
          <ul>
            {data.mentions.items.map((m) => (
              <li key={m.id}>
                <a href="#/memos" className="feedback-text">
                  {m.text}
                </a>
              </li>
            ))}
          </ul>
          {pager('mentions', data.mentions.nextCursor, '提及我的备忘')}
        </Section>
      )}
    </section>
  );
  return (
    <div className="work-center">
      <PageHeader
        title="工作中心"
        subtitle={
          <time dateTime={date}>
            {date} 星期{'日一二三四五六'[day.getUTCDay()]} · 第{week}周
          </time>
        }
      >
        <button
          type="button"
          className="text-action"
          aria-label="刷新工作中心"
          disabled={query.isFetching}
          onClick={() => void query.refetch()}
        >
          ↻
        </button>
        <button
          type="button"
          className="quiet jump-record"
          onClick={() => {
            const target = editor.current;
            if (!target) return;
            target.scrollIntoView({ block: 'start' });
            (
              target.querySelector<HTMLTextAreaElement>(
                'textarea[required]:enabled',
              ) ?? target
            ).focus({ preventScroll: true });
          }}
        >
          写日报
        </button>
        <a className="primary-link" href="#/records">
          去填工作记录
        </a>
      </PageHeader>
      {toolbar &&
        createPortal(
          <button
            className="mobile-only quiet"
            type="button"
            onClick={() => setPlansOpen(true)}
          >
            昨日计划/日程
          </button>,
          toolbar,
        )}
      {plansOpen && (
        <Sheet title="昨日计划与日程" onClose={() => setPlansOpen(false)}>
          {plans}
          {events}
          {messages}
        </Sheet>
      )}
      {query.error && <p role="alert">{commandMessage(query.error)}</p>}
      {query.isPending && <p role="status">正在读取工作中心</p>}
      {data && data.date !== date && (
        <p role="alert">
          当前编辑的是 {date} 的日报，保存后请刷新页面切换日期。
        </p>
      )}

      <div className="day-grid">
        <div className="panel day-main">
          <div className="day-todos">
            {data && (
              <Section title="我的待办">
                {data.todos.length === 0 && <p>暂无待办</p>}
                <ul>
                  {todos.map((t) => (
                    <li key={`${t.kind}:${t.id ?? t.objectId}`}>
                      {t.kind === 'risk' ? (
                        <a href={`#/risks/${t.objectId}`}>{t.title}</a>
                      ) : t.kind === 'needs_recheck' ? (
                        <>
                          <span>待重新确认</span> ·{' '}
                          <a href={`#/workitems/${t.objectId}`}>{t.title}</a>
                        </>
                      ) : (
                        <>
                          <span>{todoLabels[t.kind]}</span> ·{' '}
                          <a
                            href={`#/${t.objectType === 'change_request' ? 'change-requests' : t.objectType === 'risk_item' ? 'risks' : 'workitems'}/${t.objectId}`}
                          >
                            {t.title}
                          </a>
                        </>
                      )}
                      {t.dueDate && (
                        <time dateTime={t.dueDate}>截止：{t.dueDate}</time>
                      )}
                    </li>
                  ))}
                </ul>
                {pager('risks', data.todoCursors.risks, '待处理风险')}
                {pager('rechecks', data.todoCursors.rechecks, '到期待复查')}
                {(Object.keys(todoLabels) as (keyof typeof todoLabels)[]).map(
                  (kind) => (
                    <div key={kind}>
                      {pager(kind, data.todoCursors[kind], todoLabels[kind])}
                    </div>
                  ),
                )}
              </Section>
            )}
          </div>

          {data && <QuadrantBoard date={data.date} />}
        </div>
        <aside className="panel day-side">{plans}</aside>
      </div>
      {data && (
        <div className="day-context">
          <section aria-label="本周计划">
            <div className="editor-heading">
              <h2>本周计划</h2>
              <a href="#/weekly">管理周计划</a>
            </div>
            {!data.weekPlan.items.length && (
              <p className="muted">暂无本周计划</p>
            )}
            <Plans items={data.weekPlan.items} />
            {pager('weekPlan', data.weekPlan.nextCursor, '本周计划')}
          </section>
          {events}
          {messages}
        </div>
      )}
      <div className="split-detail">
        <section
          ref={editor}
          tabIndex={-1}
          className="daily-editor"
          aria-label="当日日报"
        >
          <div className="editor-heading">
            <h2>日报</h2>
            {data?.recordReminder && <span className="muted">今日未填</span>}
            <a href="#/records/list">记录列表</a>
            <a href="#/records/feedback">工作反馈</a>
          </div>
          <RecordEditor ownerId={viewerId} workDate={date} inline />
        </section>
        <div>
          {data && (
            <>
              {' '}
              {(data.blockers.items.length > 0 || !!cursors.blockers) && (
                <Section title="当前阻塞">
                  <Risks items={data.blockers.items} />
                  {pager('blockers', data.blockers.nextCursor, '当前阻塞')}
                </Section>
              )}
              {taskList}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
