import { type ReactNode, useEffect, useState } from 'react';
import { useCommand } from '../lib/useCommand.js';
import { CenterNavigation, ManagementHeading } from '../pages/center/shared.js';
import { queryClient, useTRPC } from '../trpc.js';
import { Appearance } from './Appearance.js';
import { IcpFooter } from './IcpFooter.js';
import { NotificationBell } from './NotificationBell.js';
import {
  type Management,
  primary,
  routeTitles,
  sectionOf,
} from './navigation.js';
import { Popup } from './Popup.js';
import { CommandError } from './ui/Form.js';
import { Sheet } from './ui/Workspace.js';

function SectionLinks({ path, links }: { path: string; links: string[] }) {
  return links.map((href) => (
    <a
      key={href}
      href={`#${href}`}
      aria-current={
        path === href || path.startsWith(`${href}/`) ? 'page' : undefined
      }
    >
      {routeTitles[href]}
    </a>
  ));
}

export function AppLayout({
  admin,
  management,
  intake,
  name,
  path,
  children,
}: {
  admin: boolean;
  management: Management;
  intake: boolean;
  name: string;
  path: string;
  children: ReactNode;
}) {
  const trpc = useTRPC();
  const logout = useCommand(
    trpc.auth.logout.mutationOptions({
      onSuccess: () => {
        queryClient.clear();
        window.location.assign('/');
      },
    }),
  );
  const current = path.split('?')[0] || '/';
  const section = sectionOf(current);
  const workMore = [
    '/risks',
    '/summaries',
    '/assets',
    '/capabilities/search',
    '/ai/suggestions',
    ...(intake ? ['/intake'] : []),
  ];
  const activeMore = workMore.find(
    (href) => current === href || current.startsWith(`${href}/`),
  );
  const [drawer, setDrawer] = useState(false);
  useEffect(() => {
    function close() {
      setDrawer(false);
    }
    window.addEventListener('hashchange', close);
    return () => window.removeEventListener('hashchange', close);
  }, []);
  const primaryNav = (
    <nav aria-label="主导航">
      {Object.entries(primary).map(([href, label]) =>
        href === '/manage' && !management.entry ? null : (
          <a
            key={href}
            href={href === '/work' ? '#/scopes' : `#${href}`}
            aria-current={section === href ? 'page' : undefined}
            onClick={() => setDrawer(false)}
          >
            {label}
          </a>
        ),
      )}
    </nav>
  );
  return (
    <div className="app" data-section={section}>
      <header className="topbar">
        <div className="topbar-inner">
          <button
            type="button"
            className="quiet mobile-only menu-toggle"
            aria-label="打开主导航"
            onClick={() => setDrawer(true)}
          >
            <svg
              width="20"
              height="20"
              viewBox="0 0 20 20"
              stroke="currentColor"
              strokeWidth="1.6"
              aria-hidden="true"
            >
              <path d="M2 4h16M2 10h16M2 16h16" />
            </svg>
          </button>
          <strong>
            TeamHub
            <span className="mobile-only">
              {section && ` · ${primary[section]}`}
            </span>
          </strong>
          {primaryNav}
          {drawer && (
            <Sheet title="TeamHub" side="left" onClose={() => setDrawer(false)}>
              {primaryNav}
              <a href="#/about-data">AI 与数据说明</a>
            </Sheet>
          )}
          <div id="mobile-tools" />
          <NotificationBell path={current} />
          <Popup
            label={`个人菜单，${name}`}
            trigger={
              <>
                <span className="avatar">{name.slice(0, 1)}</span>
                <span className="user-name">{name}</span>
              </>
            }
          >
            <Appearance />
            <SectionLinks
              path={current}
              links={['/capabilities', '/departures']}
            />
            {management.failed && (
              <button type="button" onClick={management.retry}>
                重试读取管理范围
              </button>
            )}
            <button
              type="button"
              disabled={logout.isPending}
              onClick={() => void logout.execute(undefined)}
            >
              退出登录
            </button>
          </Popup>
        </div>
      </header>
      <div className="subbar">
        {section === '/' && (
          <nav aria-label="今天分区" className="section-nav">
            <SectionLinks
              path={current}
              links={['/', '/records', '/memos', '/calendar']}
            />
          </nav>
        )}
        {section === '/work' && (
          <nav aria-label="工作分区" className="section-nav">
            <SectionLinks
              path={
                /^\/(workitems|change-requests)\//.test(current)
                  ? '/scopes'
                  : current
              }
              links={['/scopes', '/work', '/weekly']}
            />
            <Popup
              label="更多工作"
              trigger={activeMore ? routeTitles[activeMore] : '更多'}
            >
              <SectionLinks path={current} links={workMore} />
            </Popup>
          </nav>
        )}
        {section === '/manage' && (
          <CenterNavigation
            management={management}
            path={current === '/manage' ? management.entry : current}
            admin={admin}
          />
        )}
      </div>
      <main data-route={current.split('/')[1]}>
        <CommandError command={logout} />
        {(current === '/manage' || current.startsWith('/center/')) &&
          management.entry && (
            <ManagementHeading
              management={management}
              path={current === '/manage' ? management.entry : current}
            />
          )}
        {children}
      </main>
      {section !== '/ask' && (
        <p className="about-data-link">
          <a href="#/about-data">AI 与数据说明</a>
        </p>
      )}
      <IcpFooter />
    </div>
  );
}
