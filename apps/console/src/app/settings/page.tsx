import { REVIEW_LABELS } from '@agent-lcars/dispatch-contracts';
import { REVIEW_ROUNDS_PER_CLAIM } from '@agent-lcars/orchestrator';
import { Text } from '@mantine/core';
import { redirect } from 'next/navigation';

import { auth } from '@/auth';
import { getWatchedRepos } from '@/lib/github-client';
import { createOrchestratorRuntime } from '@/lib/orchestrator-runtime';
import { UNIFIED_REVIEW_LABEL } from '@/lib/pr-review-routing';
import {
  type EffectiveReviewPolicy,
  readEffectiveReviewPolicy,
} from '@/lib/review-policy';

import { ConsoleCommandUtilities } from '../console-command-utilities';
import { AccountIdentity } from '../console-frame-readouts';
import { DensityToggle } from '../density-toggle';
import { DetailWorkspace } from '../detail-workspace';
import { InboxNotificationsToggle } from '../inbox-notifications';
import { NavSuspense } from '../nav-suspense';
import { OpsPanel } from '../ops-primitives';
import { NavPageLoading } from '../page-loading';
import { ThemeToggle } from '../theme-toggle';
import { withConsolePageShell } from '../with-console-page-shell';
import { ReviewPolicyForm } from './review-policy-form';

interface SettingsViewProps {
  policy?: EffectiveReviewPolicy;
  budget?: { limit: number; remaining: number | null };
  isAdmin: boolean;
  watchedRepos: ReturnType<typeof getWatchedRepos>;
}

/** Browser and account preferences, moved off the console menu so the menu
 * stays a short list of places to go. Notifications exist only for the admin
 * session that owns the Inbox (layout.tsx mounts their provider). */
function SettingsContent({ isAdmin, policy, budget }: SettingsViewProps) {
  return (
    <DetailWorkspace ariaLabel="Settings">
      <OpsPanel title="Appearance" className="settings-panel">
        <div className="settings-controls">
          <ThemeToggle />
          <DensityToggle />
        </div>
      </OpsPanel>
      {isAdmin && (
        <OpsPanel title="Inbox notifications" className="settings-panel">
          <InboxNotificationsToggle />
        </OpsPanel>
      )}
      {isAdmin && policy && (
        <OpsPanel title="Review policy" className="settings-panel">
          {budget && (
            <Text size="sm">
              {budget.remaining === null
                ? 'Review execution budget unavailable.'
                : budget.limit < REVIEW_ROUNDS_PER_CLAIM
                  ? `Review budget cannot fund a claim with a limit of ${budget.limit} rounds.`
                  : budget.remaining < REVIEW_ROUNDS_PER_CLAIM
                    ? `Review budget exhausted until the next UTC hour. ${budget.remaining} of ${budget.limit} rounds remain.`
                    : `Review execution rounds available this UTC hour: ${budget.remaining} of ${budget.limit}.`}
            </Text>
          )}
          <ReviewPolicyForm
            initial={policy}
            labels={[UNIFIED_REVIEW_LABEL, ...REVIEW_LABELS.keys()]}
          />
        </OpsPanel>
      )}
      <OpsPanel title="Account" className="settings-panel">
        <AccountIdentity />
      </OpsPanel>
    </DetailWorkspace>
  );
}

const SettingsView = withConsolePageShell(
  SettingsContent,
  ({ isAdmin, watchedRepos }: SettingsViewProps) => ({
    current: 'settings',
    title: 'Settings',
    subtitle: 'This browser and account',
    utilities: (
      <>
        <div className="console-utilities--desktop">
          <ConsoleCommandUtilities
            watchedRepos={watchedRepos}
            includeQuickTask={isAdmin}
          />
        </div>
        <div className="console-utilities--mobile">
          <ConsoleCommandUtilities
            watchedRepos={watchedRepos}
            includeNavigation
            includeQuickTask={isAdmin}
          />
        </div>
      </>
    ),
  }),
);

async function AuthenticatedSettingsPage() {
  const session = await auth();
  if (!session?.user?.login) redirect('/');
  const isAdmin = session.user.isAdmin === true;
  const [policy, budget] = isAdmin
    ? await Promise.all([
        readEffectiveReviewPolicy(),
        createOrchestratorRuntime().store.readReviewBudget?.(
          new Date().toISOString(),
        ),
      ])
    : [];
  return (
    <SettingsView
      policy={policy}
      budget={budget}
      isAdmin={isAdmin}
      watchedRepos={getWatchedRepos()}
    />
  );
}

export default function SettingsPage() {
  return (
    <NavSuspense
      fallback={
        <NavPageLoading
          current="settings"
          title="Settings"
          className="settings-page-loading"
        />
      }
    >
      <AuthenticatedSettingsPage />
    </NavSuspense>
  );
}
