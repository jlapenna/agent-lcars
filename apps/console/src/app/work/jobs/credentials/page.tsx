import { resolvePrincipal } from '@/lib/work-grants';

import { ConsoleMessage } from '../../../console-message';
import { consolePage } from '../../../console-page';
import { WorkSubnav } from '../../work-subnav';
import { JobCredentialsPanel } from './credentials-panel';

export default consolePage({
  current: 'work',
  title: 'Job credentials',
  access: 'login',
  render({ session }) {
    const allowed =
      resolvePrincipal(`github:${session.user?.login}`)?.scopes.includes(
        'secrets.admin',
      ) === true;
    return {
      subtitle: 'Secrets, credential sets and job access',
      utilities: { includeQuickTask: false },
      body: (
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
    };
  },
});
