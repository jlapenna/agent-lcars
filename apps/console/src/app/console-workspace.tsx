import type { ReactNode } from 'react';

import { DataWarnings } from './console-header';

/**
 * How a page arranges its content inside the frame
 * (docs/console-information-architecture.md, "One scaffold"):
 *
 * - `list`: a destination's lists and panels (Sessions, Costs, Shuttlebay,
 *   Work and its sub-pages). The body sits in `__content`; on a phone the
 *   frame meets the screen's edges and its controls are 44px targets.
 * - `detail`: a drill-down page (a work item, a session, Settings, job
 *   credentials); the body sits in `__content` with the panel inset.
 * - `split`: a list beside the preview of its selection (Bridge).
 * - `fixed`: a viewport-high list and preview that each scroll (Inbox).
 * - `message`: a message state (loading, not found, an error).
 */
export type ConsoleWorkspaceVariant =
  'list' | 'detail' | 'split' | 'fixed' | 'message';

/**
 * The one LCARS frame for every routed page's content.
 *
 * Every page puts its content in this, so the ground, edge, warning band and
 * toolbar band are identical everywhere and a page only decides how
 * information is arranged inside, by naming a variant. Before #1828 three
 * routes each restated the warning-band and toolbar rules, which is how they
 * drifted apart; until the one-scaffold change four routes still wrapped
 * this frame in a route-named copy.
 */
export function ConsoleWorkspace({
  ariaLabel,
  variant = 'list',
  warnings,
  toolbar,
  children,
}: {
  ariaLabel: string;
  variant?: ConsoleWorkspaceVariant;
  /** The page's `DataWarnings`. Omitted, the band still shows that nothing
   * was reported; `false` drops the band (message states). */
  warnings?: ReactNode | false;
  toolbar?: ReactNode;
  children: ReactNode;
}) {
  const wrapped = variant === 'list' || variant === 'detail';
  return (
    <section
      className={`console-workspace console-workspace--${variant}`}
      aria-label={ariaLabel}
    >
      {warnings === false ? null : (
        <div className="console-workspace__warnings">
          {warnings ?? <DataWarnings warnings={[]} sourcesChecked={false} />}
        </div>
      )}
      {toolbar ? (
        <div className="console-workspace__toolbar">{toolbar}</div>
      ) : null}
      {wrapped ? (
        <div className="console-workspace__content">{children}</div>
      ) : (
        children
      )}
    </section>
  );
}
