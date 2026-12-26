import { REVIEW_LABELS } from '@agent-lcars/dispatch-contracts';
import { REVIEW_ROUNDS_PER_CLAIM } from '@agent-lcars/orchestrator';
import { Text } from '@mantine/core';

import {
  type MergeVerificationSetting,
  readMergeVerificationSetting,
} from '@/lib/merge-verification';
import { createOrchestratorRuntime } from '@/lib/orchestrator-runtime';
import { UNIFIED_REVIEW_LABEL } from '@/lib/pr-review-routing';
import {
  type EffectiveReviewPolicy,
  readEffectiveReviewPolicy,
} from '@/lib/review-policy';
import {
  readRunnerDriveSetting,
  type RunnerDriveSetting,
} from '@/lib/runner-drive';

import { AccountIdentity } from '../console-frame-readouts';
import { consolePage } from '../console-page';
import { ConsoleWorkspace } from '../console-workspace';
import { DensityToggle } from '../density-toggle';
import { InboxNotificationsToggle } from '../inbox-notifications';
import { OpsPanel } from '../ops-primitives';
import { ThemeToggle } from '../theme-toggle';
import { MergeVerificationForm } from './merge-verification-form';
import { ReviewPolicyForm } from './review-policy-form';
import { RunnerDriveForm } from './runner-drive-form';

interface SettingsViewProps {
  policy?: EffectiveReviewPolicy;
  budget?: { limit: number; remaining: number | null };
  drive?: RunnerDriveSetting;
  verification?: MergeVerificationSetting;
  isAdmin: boolean;
}

/** Browser and account preferences, moved off the console menu so the menu
 * stays a short list of places to go. Notifications exist only for the admin
 * session that owns the Inbox (layout.tsx mounts their provider). */
function SettingsContent({
  isAdmin,
  policy,
  budget,
  drive,
  verification,
}: SettingsViewProps) {
  return (
    <ConsoleWorkspace variant="detail" ariaLabel="Settings">
      <OpsPanel title="Appearance" className="ops-panel--stacked">
        <div className="lcars-control-row">
          <ThemeToggle />
          <DensityToggle />
        </div>
      </OpsPanel>
      {isAdmin && (
        <OpsPanel title="Inbox notifications" className="ops-panel--stacked">
          <InboxNotificationsToggle />
        </OpsPanel>
      )}
      {isAdmin && policy && (
        <OpsPanel title="Review policy" className="ops-panel--stacked">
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
      {isAdmin && (
        <OpsPanel title="Runner drivers" className="ops-panel--stacked">
          <RunnerDriveForm initial={drive} />
        </OpsPanel>
      )}
      {isAdmin && (
        <OpsPanel title="Merge verification" className="ops-panel--stacked">
          <MergeVerificationForm initial={verification} />
        </OpsPanel>
      )}
      <OpsPanel title="Account" className="ops-panel--stacked">
        <AccountIdentity />
      </OpsPanel>
    </ConsoleWorkspace>
  );
}

export default consolePage({
  current: 'settings',
  title: 'Settings',
  access: 'login',
  async render({ session }) {
    const isAdmin = session.user?.isAdmin === true;
    const [policy, budget, drive, verification] = isAdmin
      ? await Promise.all([
          readEffectiveReviewPolicy(),
          createOrchestratorRuntime().store.readReviewBudget?.(
            new Date().toISOString(),
          ),
          readRunnerDriveSetting(),
          readMergeVerificationSetting().catch(() => undefined),
        ])
      : [];
    return {
      subtitle: 'This browser and account',
      utilities: { includeQuickTask: isAdmin },
      body: (
        <SettingsContent
          isAdmin={isAdmin}
          policy={policy}
          budget={budget}
          drive={drive}
          verification={verification}
        />
      ),
    };
  },
});
