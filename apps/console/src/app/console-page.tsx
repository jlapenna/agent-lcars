import 'server-only';

import { redirect } from 'next/navigation';
import type { Session } from 'next-auth';
import type { ReactNode } from 'react';

import { auth } from '@/auth';
import { getWatchedRepos } from '@/lib/github-client';
import type { QuickTaskSourceIdentity } from '@/lib/quick-task-evidence';
import { loginCanCreateWork } from '@/lib/work-grants';

import { ConsoleAppShell } from './console-app-shell';
import { ConsoleCommandUtilities } from './console-command-utilities';
import {
  consoleNavigationHrefs,
  type ConsoleNavigationScope,
} from './console-hrefs';
import { consoleArea, type NavKey } from './console-navigation';
import { NavSuspense } from './nav-suspense';
import { NavPageLoading } from './page-loading';

/**
 * Who may open a page. `admin` sends a login without the admin grant to
 * `/login`; `signed-in` sends a visitor without a session to `/login`;
 * `login` sends a session without a GitHub login to `/`.
 */
export type ConsoleAccess = 'admin' | 'signed-in' | 'login';

/** The header's utility cluster, as the page configures it. */
export interface ConsolePageUtilities {
  /** An admitted quick task opens in Work Home rather than its own page. */
  quickTaskOpensInWorkspace?: boolean;
  initialRepoKey?: string;
  sourceIdentities?: QuickTaskSourceIdentity[];
  refreshesAuthoritativeQueue?: boolean;
}

/** What a page renders once its gate passed. */
export interface ConsolePageView {
  /** Replaces the declared title once data names the page (a session or
   * an issue). */
  title?: string;
  subtitle: ReactNode;
  /** When the page shows cached data: its age, in place of the load time. */
  dataAt?: string;
  /** The repository (and archive query) the rail and phone menu keep. */
  scope?: ConsoleNavigationScope;
  utilities?: ConsolePageUtilities;
  body: ReactNode;
}

export interface ConsolePageSpec<RouteProps> {
  /** The rail position the page highlights; a drill-down names its parent. */
  current: NavKey;
  /** The header title, shown from the first streamed byte. */
  title: string;
  /** Skeleton rows under the header while the page's gate resolves. */
  loadingRows?: number;
  access: ConsoleAccess;
  /** A saved link that now belongs elsewhere, sent there before the gate:
   * whoever follows it, as the destination checks its own access. */
  redirect?: (input: {
    route: RouteProps;
    session: Session | null;
  }) => Promise<string | undefined> | string | undefined;
  render: (input: {
    route: RouteProps;
    session: Session;
  }) => Promise<ConsolePageView> | ConsolePageView;
}

/** Applies a page's access rule. */
export function gateConsolePage(
  session: Session | null,
  access: ConsoleAccess,
): asserts session is Session {
  switch (access) {
    case 'admin':
      if (!session?.user?.isAdmin) redirect('/login');
      return;
    case 'signed-in':
      if (!session) redirect('/login');
      return;
    case 'login':
      if (!session?.user?.login) redirect('/');
      return;
  }
}

/** The header's utility cluster at both breakpoints. The phone's copy adds
 * the destination menu, whose links are the rail's. */
function PageUtilities({
  current,
  login,
  utilities = {},
  scope = {},
}: Pick<ConsolePageView, 'utilities' | 'scope'> &
  Pick<ConsolePageSpec<unknown>, 'current'> & { login: string | undefined }) {
  const shared = {
    current,
    navigationHrefs: consoleNavigationHrefs(scope),
    watchedRepos: getWatchedRepos(),
    // One rule for every page: Developer pages offer creation to a login
    // that holds the grant, so the header does not differ between them.
    includeQuickTask:
      consoleArea(current) === 'Developer' && loginCanCreateWork(login),
    quickTaskOpensInWorkspace: utilities.quickTaskOpensInWorkspace,
    initialRepoKey: utilities.initialRepoKey,
    sourceIdentities: utilities.sourceIdentities,
    refreshesAuthoritativeQueue: utilities.refreshesAuthoritativeQueue,
  };
  return (
    <>
      <div className="console-utilities--desktop">
        <ConsoleCommandUtilities {...shared} />
      </div>
      <div className="console-utilities--mobile">
        <ConsoleCommandUtilities {...shared} includeNavigation />
      </div>
    </>
  );
}

/** A page's frame and body, after its redirects and gate. */
export async function resolveConsolePage<RouteProps>(
  spec: ConsolePageSpec<RouteProps>,
  route: RouteProps,
): Promise<ReactNode> {
  const session = await auth();
  const moved = await spec.redirect?.({ route, session });
  if (moved) redirect(moved);
  gateConsolePage(session, spec.access);
  const view = await spec.render({ route, session });
  return (
    <ConsoleAppShell
      current={spec.current}
      title={view.title ?? spec.title}
      subtitle={view.subtitle}
      dataAt={view.dataAt}
      repoFilter={view.scope?.repoFilter}
      archiveQuery={view.scope?.archiveQuery}
      utilities={
        <PageUtilities
          current={spec.current}
          login={session.user?.login}
          utilities={view.utilities}
          scope={view.scope}
        />
      }
    >
      {view.body}
    </ConsoleAppShell>
  );
}

/**
 * Declares a routed console page (docs/console-information-architecture.md,
 * "The page helper"). The page names its destination, title, access rule
 * and render step; this owns the rest.
 *
 * `cacheComponents` requires the session and search-parameter reads to sit
 * inside a Suspense boundary. The boundary's fallback is the real header
 * with the declared title and destination over a skeleton, so the swap to
 * the resolved page changes only the subtitle and utilities (#585). A page
 * streams its slow reads inside its body behind boundaries of its own, so
 * the header never waits on them (#160).
 */
export function consolePage<RouteProps extends object>(
  spec: ConsolePageSpec<RouteProps>,
) {
  async function ResolvedConsolePage(route: RouteProps) {
    return resolveConsolePage(spec, route);
  }
  function ConsolePage(route: RouteProps) {
    return (
      <NavSuspense
        fallback={
          <NavPageLoading
            current={spec.current}
            title={spec.title}
            rows={spec.loadingRows}
          />
        }
      >
        <ResolvedConsolePage {...route} />
      </NavSuspense>
    );
  }
  return ConsolePage;
}
