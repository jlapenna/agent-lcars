import { redirect } from 'next/navigation';

import { auth } from '@/auth';
import { getWatchedRepos } from '@/lib/github-client';
import { resolvePrincipal } from '@/lib/work-grants';

import { ConsoleCommandUtilities } from '../../../console-command-utilities';
import { ConsoleMessage } from '../../../console-message';
import { NavSuspense } from '../../../nav-suspense';
import { NavPageLoading } from '../../../page-loading';
import { withConsolePageShell } from '../../../with-console-page-shell';
import { WorkSubnav } from '../../work-subnav';
import { JobCredentialsPanel } from './credentials-panel';

interface ViewProps {
  allowed: boolean;
  watchedRepos: ReturnType<typeof getWatchedRepos>;
}
const View = withConsolePageShell(
  ({ allowed }: ViewProps) => (
    <>
      <WorkSubnav current="jobs" />
      {allowed ? (
        <JobCredentialsPanel />
      ) : (
        <ConsoleMessage ariaLabel="Credential access">
          <p>A secret administration grant is required.</p>
        </ConsoleMessage>
      )}
    </>
  ),
  ({ watchedRepos }: ViewProps) => ({
    current: 'work',
    title: 'Job credentials',
    subtitle: 'Secrets, credential sets and job access',
    utilities: (
      <>
        <div className="console-utilities--desktop">
          <ConsoleCommandUtilities
            watchedRepos={watchedRepos}
            includeQuickTask={false}
          />
        </div>
        <div className="console-utilities--mobile">
          <ConsoleCommandUtilities
            watchedRepos={watchedRepos}
            includeNavigation
            includeQuickTask={false}
          />
        </div>
      </>
    ),
  }),
);
async function AuthenticatedPage() {
  const session = await auth();
  if (!session?.user?.login) redirect('/');
  return (
    <View
      watchedRepos={getWatchedRepos()}
      allowed={
        resolvePrincipal(`github:${session.user.login}`)?.scopes.includes(
          'secrets.admin',
        ) === true
      }
    />
  );
}
export default function JobCredentialsPage() {
  return (
    <NavSuspense
      fallback={
        <NavPageLoading
          current="work"
          title="Job credentials"
          className="jobs-page-loading"
        />
      }
    >
      <AuthenticatedPage />
    </NavSuspense>
  );
}
