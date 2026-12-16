import { QueryClientProvider, useQuery } from '@tanstack/react-query';
import { TRPCClientError } from '@trpc/client';
import { type ReactNode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { AboutDataIntro } from './components/AboutDataIntro.js';
import { AppLayout } from './components/AppLayout.js';
import { IcpFooter } from './components/IcpFooter.js';
import { routeTitles, useManagement } from './components/navigation.js';
import { commandMessage } from './lib/useCommand.js';
import { AboutDataPage } from './pages/about/AboutDataPage.js';
import { AccountsPage } from './pages/admin/AccountsPage.js';
import { AiSettingsPage } from './pages/admin/AiSettingsPage.js';
import { CalendarPage } from './pages/admin/CalendarPage.js';
import { DeparturePage } from './pages/admin/DeparturePage.js';
import { GroupsPage } from './pages/admin/GroupsPage.js';
import { ImportBatchesPage } from './pages/admin/ImportBatchesPage.js';
import { JobRunsPage } from './pages/admin/JobRunsPage.js';
import { SuggestionsPage } from './pages/ai/SuggestionsPage.js';
import { AlertDetailPage, AlertsPage } from './pages/alerts/AlertsPage.js';
import { AssetDetailPage } from './pages/assets/AssetDetailPage.js';
import { ProductsAssetsPage } from './pages/assets/ProductsAssetsPage.js';
import { ChangePasswordPage } from './pages/ChangePasswordPage.js';
import { CalendarPage as EventCalendarPage } from './pages/calendar/CalendarPage.js';
import { CapabilitySearchPage } from './pages/capabilities/CapabilitySearchPage.js';
import { GroupExperiencePage } from './pages/capabilities/GroupExperiencePage.js';
import { MyExperiencePage } from './pages/capabilities/MyExperiencePage.js';
import { GroupLeadView } from './pages/center/GroupLeadView.js';
import { MemberProfilePage } from './pages/center/MemberProfilePage.js';
import { MyCenterPage } from './pages/center/MyCenterPage.js';
import { ScopeOwnerView } from './pages/center/ScopeOwnerView.js';
import { TeamManagerView } from './pages/center/TeamManagerView.js';
import { ChangeRequestForm } from './pages/changes/ChangeRequestForm.js';
import { ChangeRequestPage } from './pages/changes/ChangeRequestPage.js';
import { IntakeDetailPage } from './pages/intake/IntakeDetailPage.js';
import { IntakeListPage } from './pages/intake/IntakeListPage.js';
import { InventoryPage } from './pages/inventory/InventoryPage.js';
import { LoginPage } from './pages/LoginPage.js';
import { MemoPage } from './pages/memos/MemoPage.js';
import { NotificationsPage } from './pages/NotificationsPage.js';
import { WeeklyPlanPage } from './pages/plans/WeeklyPlanPage.js';
import { AskPage } from './pages/qa/AskPage.js';
import { QaFeedbackPage } from './pages/qa/QaFeedbackPage.js';
import { FeedbackPage } from './pages/records/DayFeedback.js';
import { RecordListPage } from './pages/records/RecordListPage.js';
import { TodayPage } from './pages/records/TodayPage.js';
import { RiskDetailPage } from './pages/risks/RiskDetailPage.js';
import { RiskListPage } from './pages/risks/RiskListPage.js';
import { MyTasksPage } from './pages/scopes/MyTasksPage.js';
import { ScopeDetailPage } from './pages/scopes/ScopeDetailPage.js';
import { ScopeListPage } from './pages/scopes/ScopeListPage.js';
import { WorkItemDetailPage } from './pages/scopes/WorkItemDetailPage.js';
import { SummaryPage } from './pages/summary/SummaryPage.js';
import { TotpPage } from './pages/TotpPage.js';
import { queryClient, TRPCProvider, trpcClient, useTRPC } from './trpc.js';

const adminSections = {
  '/admin': '账号',
  '/admin/groups': '小组',
  '/admin/calendar': '工作日历',
  '/admin/jobs': '定时任务',
  '/admin/ai': 'AI 设置',
  '/admin/qa-feedback': '问答反馈',
  '/admin/imports': '导入批次',
};

function AuthLayout({ children }: { children: ReactNode }) {
  return (
    <div className="auth-layout">
      <header className="auth-brand">
        <strong>TeamHub</strong>
        <span>研发交付系统</span>
      </header>
      {children}
      <IcpFooter />
    </div>
  );
}

function App() {
  const trpc = useTRPC();
  const me = useQuery(trpc.auth.me.queryOptions());
  const [path, setPath] = useState(window.location.hash.slice(1) || '/');
  useEffect(() => {
    const change = () => setPath(window.location.hash.slice(1) || '/');
    window.addEventListener('hashchange', change);
    return () => window.removeEventListener('hashchange', change);
  }, []);
  const admin = !!me.data?.roles.includes('admin');
  const team = admin || !!me.data?.roles.includes('team_manager');
  const intake = team || !!me.data?.roles.includes('business');
  const management = useManagement(!!me.data && !me.error, team);
  if (me.isPending) return <p role="status">正在读取会话</p>;
  if (me.error) {
    const code =
      me.error instanceof TRPCClientError ? me.error.data?.appCode : undefined;
    if (code === 'UNAUTHENTICATED' || me.error.data?.code === 'UNAUTHORIZED') {
      return (
        <AuthLayout>
          <LoginPage />
        </AuthLayout>
      );
    }
    if (code === 'MUST_CHANGE_PASSWORD') {
      return (
        <AuthLayout>
          <ChangePasswordPage />
        </AuthLayout>
      );
    }
    if (code === 'TOTP_REQUIRED') {
      return (
        <AuthLayout>
          <TotpPage />
        </AuthLayout>
      );
    }
    return (
      <section className="auth-card">
        <p role="alert">{commandMessage(me.error)}</p>
        <button type="button" onClick={() => void me.refetch()}>
          刷新
        </button>
      </section>
    );
  }
  if (!me.data) return null;
  const centerPath = path === '/manage' ? management.entry : path;
  const adminPath = path === '/admin' || path.startsWith('/admin/');
  const askRoute = /^\/ask(?:\/([^/?]+))?(?:\?(.*))?$/.exec(path);
  const suggestionsRoute = /^\/ai\/suggestions(?:\/([^/?]+))?(?:\?(.*))?$/.exec(
    path,
  );
  return (
    <AppLayout
      admin={admin}
      management={management}
      intake={intake}
      name={me.data.displayName}
      path={path}
    >
      <AboutDataIntro path={path} />
      {adminPath ? (
        admin ? (
          <>
            <nav aria-label="系统设置" className="settings-nav">
              {Object.entries(adminSections).map(([href, title]) => (
                <a
                  key={href}
                  href={`#${href}`}
                  aria-current={path === href ? 'page' : undefined}
                >
                  {title}
                </a>
              ))}
            </nav>
            {path === '/admin' ? (
              <AccountsPage />
            ) : path === '/admin/groups' ? (
              <GroupsPage />
            ) : path === '/admin/calendar' ? (
              <CalendarPage />
            ) : path === '/admin/jobs' ? (
              <JobRunsPage />
            ) : path === '/admin/ai' ? (
              <AiSettingsPage />
            ) : path === '/admin/qa-feedback' ? (
              <QaFeedbackPage />
            ) : path === '/admin/imports' ? (
              <ImportBatchesPage />
            ) : (
              <p role="alert">无权访问或内容不存在</p>
            )}
          </>
        ) : (
          <p role="alert">无权访问或内容不存在</p>
        )
      ) : askRoute ? (
        <AskPage
          admin={admin}
          conversationId={askRoute[1]?.toLowerCase()}
          hintScopeId={new URLSearchParams(askRoute[2])
            .get('scope')
            ?.toLowerCase()}
          path={path}
        />
      ) : path === '/intake' || /^\/intake\/[^/]+$/.test(path) ? (
        intake ? (
          path === '/intake' ? (
            <IntakeListPage />
          ) : (
            <IntakeDetailPage key={path} id={path.slice('/intake/'.length)} />
          )
        ) : (
          <p role="alert">无权访问或内容不存在</p>
        )
      ) : path === '/inventory' ? (
        team ? (
          <InventoryPage admin={admin} />
        ) : (
          <p role="alert">无权访问或内容不存在</p>
        )
      ) : path === '/departures' ? (
        <DeparturePage />
      ) : path === '/notifications' ? (
        <NotificationsPage />
      ) : path === '/about-data' ? (
        <AboutDataPage />
      ) : path === '/assets' ? (
        <ProductsAssetsPage />
      ) : /^\/assets\/[^/]+$/.test(path) ? (
        <AssetDetailPage key={path} id={path.split('/')[2] ?? ''} />
      ) : path === '/capabilities/search' ? (
        <CapabilitySearchPage />
      ) : path === '/capabilities/groups' ? (
        <GroupExperiencePage />
      ) : path === '/capabilities' ||
        /^\/capabilities\/users\/[^/]+$/.test(path) ? (
        <MyExperiencePage key={path} userId={path.split('/')[3]} />
      ) : suggestionsRoute ? (
        <SuggestionsPage
          key={path}
          id={suggestionsRoute[1]}
          scopeId={new URLSearchParams(suggestionsRoute[2])
            .get('scopeId')
            ?.toLowerCase()}
          viewerId={me.data.id}
        />
      ) : path === '/summaries' ||
        /^\/summaries\/\d{4}-\d{2}-\d{2}(\?.*)?$/.test(path) ? (
        <SummaryPage key={path} path={path} teamManager={team} />
      ) : path === '/records' ||
        path === '/records?from=plan' ||
        /^\/records\?task=[a-f0-9-]{36}$/i.test(path) ? (
        <TodayPage key={path} ownerId={me.data.id} />
      ) : path === '/weekly' ||
        /^\/weekly\?date=\d{4}-\d{2}-\d{2}$/.test(path) ? (
        <WeeklyPlanPage
          key={path}
          initialDate={
            new URLSearchParams(path.split('?')[1]).get('date') ?? undefined
          }
        />
      ) : path === '/records/list' ? (
        <RecordListPage ownerId={me.data.id} />
      ) : path === '/records/feedback' ||
        /^\/records\/feedback\/[^/]+\/\d{4}-\d{2}-\d{2}(\/[^/]+)?$/.test(
          path,
        ) ? (
        <FeedbackPage
          key={path}
          viewerId={me.data.id}
          admin={admin}
          initialOwnerId={path.split('/')[3]}
          initialDate={path.split('/')[4]}
          initialRecordId={path.split('/')[5]}
        />
      ) : path === '/' ? (
        <MyCenterPage viewerId={me.data.id} />
      ) : path === '/manage' && !centerPath ? (
        management.pending ? (
          <p role="status">正在读取管理范围</p>
        ) : management.failed ? (
          <button type="button" onClick={management.retry}>
            重试读取管理范围
          </button>
        ) : (
          <p role="alert">无权访问或内容不存在</p>
        )
      ) : centerPath === '/center/groups' ||
        /^\/center\/group\/[^/]+$/.test(path) ? (
        <GroupLeadView groupId={path.split('/')[3]} />
      ) : centerPath === '/center/scopes' ? (
        <ScopeOwnerView />
      ) : centerPath === '/center/team' ? (
        team ? (
          <TeamManagerView />
        ) : (
          <p role="alert">无权访问或内容不存在</p>
        )
      ) : /^\/members\/[^/]+$/.test(path) ? (
        <MemberProfilePage key={path} userId={path.split('/')[2] ?? ''} />
      ) : path === '/calendar' ? (
        <EventCalendarPage viewerId={me.data.id} admin={admin} />
      ) : path === '/memos' ? (
        <MemoPage viewerId={me.data.id} admin={admin} />
      ) : path === '/risks' ? (
        <RiskListPage />
      ) : /^\/risks\/[^/]+$/.test(path) ? (
        <RiskDetailPage key={path} id={path.slice('/risks/'.length)} />
      ) : /^\/alerts(?:\?.*)?$/.test(path) ? (
        <AlertsPage
          key={path}
          search={path.slice('/alerts'.length)}
          userId={me.data.id}
          admin={admin}
        />
      ) : /^\/alerts\/[^/?]+$/.test(path) ? (
        <AlertDetailPage key={path} id={path.slice('/alerts/'.length)} />
      ) : /^\/scopes\/[^/]+\/change-requests\/new$/.test(path) ? (
        <ChangeRequestForm
          key={path}
          scopeId={path.split('/')[2]?.toLowerCase()}
        />
      ) : /^\/change-requests\/[^/]+\/revise$/.test(path) ? (
        <ChangeRequestForm
          key={path}
          requestId={path.split('/')[2]?.toLowerCase()}
        />
      ) : /^\/change-requests\/[^/]+$/.test(path) ? (
        <ChangeRequestPage
          key={path}
          id={(path.split('/')[2] ?? '').toLowerCase()}
        />
      ) : path === '/work' ? (
        <MyTasksPage />
      ) : path === '/scopes' ? (
        <ScopeListPage />
      ) : /^\/workitems\/[^/]+$/.test(path) ? (
        <WorkItemDetailPage
          key={path}
          id={path
            .slice('/workitems/'.length)
            .replace(/\?.*$/, '')
            .toLowerCase()}
        />
      ) : /^\/scopes\/[^/]+$/.test(path) ? (
        <ScopeDetailPage
          key={path}
          id={path.slice('/scopes/'.length).replace(/\?.*$/, '')}
        />
      ) : (
        <h1>{routeTitles[path] ?? '无权访问或内容不存在'}</h1>
      )}
    </AppLayout>
  );
}

const root = document.getElementById('root');
if (!root) throw new Error('缺少页面根节点');
createRoot(root).render(
  <QueryClientProvider client={queryClient}>
    <TRPCProvider queryClient={queryClient} trpcClient={trpcClient}>
      <App />
    </TRPCProvider>
  </QueryClientProvider>,
);
