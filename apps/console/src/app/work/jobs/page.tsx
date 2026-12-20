import { controlPlaneRepositories } from '@/lib/deployment';
import { resolvePrincipal } from '@/lib/work-grants';

import { ConsoleMessage } from '../../console-message';
import { consolePage } from '../../console-page';
import { WorkSubnav } from '../work-subnav';
import { JobsPanel } from './jobs-panel';

export default consolePage({
  current: 'jobs',
  title: 'Repository jobs',
  access: 'login',
  render({ session }) {
    const grant = resolvePrincipal(`github:${session.user?.login}`);
    const canManageJobs =
      grant?.scopes.includes('work.operator') === true &&
      grant.pipelines.includes('goose');
    return {
      subtitle: 'Recipes, schedules and results',
      utilities: { includeQuickTask: false },
      body: (
        <>
          <WorkSubnav current="jobs" />
          {canManageJobs ? (
            <JobsPanel repositories={controlPlaneRepositories()} />
          ) : (
            <ConsoleMessage ariaLabel="Jobs access">
              <p>A Goose operator grant is required.</p>
            </ConsoleMessage>
          )}
        </>
      ),
    };
  },
});
