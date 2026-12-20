import type { ReactNode } from 'react';

import { ConsoleWorkspace } from '../console-workspace';

/**
 * Responsive composition for the agent-focused route: the fleet snapshot,
 * then the mockup's stacked panels - active dispatches, recent completions,
 * and claimed-but-idle work (design/fleet-console.html #agents). Data fetching and
 * classification stay in page.tsx; this component only establishes the
 * operational hierarchy shared by every data state.
 */
export function AgentsWorkspace({
  warnings,
  toolbar,
  fleet,
  active,
  claimedIdle,
  recentOutcomes,
  hasSecondary = true,
}: {
  warnings?: ReactNode;
  /** The toolbar band: repository, agent, window and find. */
  toolbar?: ReactNode;
  fleet: ReactNode;
  active: ReactNode;
  claimedIdle: ReactNode;
  recentOutcomes: ReactNode;
  /** Empty secondary panels are omitted on the source page; do not reserve a
   * desktop column or a mobile viewport slice for them. */
  hasSecondary?: boolean;
}) {
  return (
    <ConsoleWorkspace
      ariaLabel="Agent operations"
      warnings={warnings}
      toolbar={toolbar}
    >
      <div className="agents-workspace">
        {fleet}
        <div className="agents-workspace__operations">
          <div className="agents-workspace__primary">{active}</div>
          {hasSecondary && (
            <div className="agents-workspace__secondary">
              {recentOutcomes}
              {claimedIdle}
            </div>
          )}
        </div>
      </div>
    </ConsoleWorkspace>
  );
}
