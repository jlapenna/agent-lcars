import { Group, Stack, Text, Title } from '@mantine/core';
import type { ReactNode } from 'react';

import type { SessionArchiveQuery } from '@/lib/session-archive';

import { ConsoleIdentity, ConsoleLiveStatus } from './console-frame-readouts';
import { ConsoleNavRail } from './console-nav-rail';
import type { NavKey } from './console-navigation';

export { ConsoleNavRail } from './console-nav-rail';
export type { NavKey } from './console-navigation';

/** Longer than any destination name, shorter than a typical issue title. */
const LONG_TITLE_LENGTH = 32;

export interface ConsoleHeaderProps {
  current: NavKey;
  title: string;
  subtitle: ReactNode;
  /** Marks the outer Suspense placeholder so CSS can suppress only that
   * copy during React's brief streamed handoff to the resolved header. */
  streamingFallback?: boolean;
  archiveQuery?: SessionArchiveQuery;
  /** Active repository scope; the rail keeps it on Bridge, Inbox, Work and
   * Sessions. */
  repoFilter?: string;
  /** Optional route-level global actions. Keeping this a slot lets each route
   * move its reachable utilities into the command rail without forcing the
   * other routes into the first responsive-workspace slice. */
  utilities?: ReactNode;
  /** When a snapshot route's data was read, if it came from a cache: the
   * sync block then shows the data's age instead of the page's load time. */
  dataAt?: string;
  /** Suppresses the shared title/nav chrome entirely. The only user is the
   * unauthenticated login route (#1809): its nav rail links to destinations
   * the visitor can't reach yet, so the destination list itself is
   * misleading rather than useful there. */
  hideHeader?: boolean;
}

/**
 * Shared top-of-page chrome for the console destinations (Bridge, Inbox,
 * Shuttlebay, Work, Sessions, Costs): title/subtitle row and the LCARS destination rail
 * (the one page every page can jump from/to). Drill-down pages use the same
 * header with their logical parent marked active, so they retain both a
 * visible title and a route back to every console destination.
 *
 * The title/subtitle row itself carries a full-size LCARS elbow
 * (`.lcars-header`; see global.css), whose broad vertical rail curves into a
 * thinner arm spanning the controls. The marquee title and navigation or
 * mobile utilities therefore read as one piece of LCARS chrome rather than a
 * heading beside a row of generic controls (#204, #1004).
 *
 * Title/subtitle never depend on the slow GitHub/Firestore reads
 * `cacheComponents` requires a Suspense boundary for, so every page renders
 * this outside that boundary and renders `DataWarnings` itself once its data
 * resolves (see those pages' `*PageShell`/body components) - the header
 * then never sits behind the streamed content's placeholder. `sessions`'
 * subtitle needs one fetched value (the row count) that the Bridge
 * doesn't; it wraps just that value in its own inline Suspense rather than
 * passing anything data-dependent through here (see its `SessionCount`).
 *
 * The subtitle is forced to a single truncated line (#243): every page
 * builds its own subtitle text, and a subtitle that's free to wrap adds a
 * second line on whichever page's content happens to be longest that day,
 * making the header a different height depending which tab you're on. Keep
 * subtitle copy short - truncation hides the tail if a caller doesn't.
 */
export function ConsoleHeader({
  current,
  title,
  subtitle,
  streamingFallback = false,
  archiveQuery,
  repoFilter,
  utilities,
  dataAt,
  hideHeader = false,
}: ConsoleHeaderProps) {
  if (hideHeader) return null;

  return (
    <Stack
      gap="md"
      mb="xl"
      className="console-header"
      data-current={current}
      data-has-utilities={utilities ? '' : undefined}
      // Destination names take the full marquee size; a drill-down's content
      // title (a session or issue title) steps down so it can fit.
      data-long-title={title.length > LONG_TITLE_LENGTH ? '' : undefined}
      data-streaming-fallback={streamingFallback ? '' : undefined}
    >
      <div className="lcars-header-arm" aria-hidden="true">
        <span />
        <span />
        <span />
      </div>
      <div className="lcars-header">
        <Group justify="space-between" align="flex-start" gap="sm">
          <div className="lcars-header-copy">
            <Title order={1} className="lcars-header-title">
              {title}
            </Title>
            <Text c="dimmed" mt={4} truncate="end">
              {subtitle}
            </Text>
            <ConsoleLiveStatus dataAt={dataAt} compact />
          </div>
        </Group>

        <div className="lcars-header-bar" aria-hidden="true">
          <span className="lcars-header-bar-segment" data-accent="blue" />
          <span className="lcars-header-bar-segment" data-accent="violet" />
          <span className="lcars-header-bar-segment" data-accent="gold" />
          <span className="lcars-header-bar-segment" data-accent="amber" />
          <span className="lcars-header-bar-segment" data-accent="teal" />
        </div>
      </div>

      <div className="lcars-command-row">
        <ConsoleNavRail
          current={current}
          archiveQuery={archiveQuery}
          repoFilter={repoFilter}
        />
        <div className="lcars-command-utilities">
          <ConsoleLiveStatus dataAt={dataAt} />
          {utilities}
          <ConsoleIdentity />
        </div>
      </div>
    </Stack>
  );
}

/** The data-warnings disclosure, factored out of `ConsoleHeader` so every
 * page (which all now split their header from their data-dependent body -
 * see `ConsoleHeader`'s doc comment) can render it once its data resolves,
 * directly below the nav rail. */
export function DataWarnings({
  warnings,
  sourcesChecked = true,
}: {
  warnings: string[];
  /** The route read its sources and this list is their complete verdict. A
   * frame given no list says only that nothing was reported. */
  sourcesChecked?: boolean;
}) {
  if (warnings.length === 0) {
    return (
      <div
        className="lcars-data-warnings-none"
        data-testid="data-warnings-none"
      >
        <span className="lcars-eyebrow">No data warnings</span>
        {sourcesChecked ? <span>All sources reporting</span> : null}
      </div>
    );
  }

  return (
    <details
      className="lcars-disclosure lcars-data-warnings"
      data-testid="data-warnings"
    >
      <summary className="lcars-disclosure__summary">
        <span className="lcars-eyebrow lcars-data-warnings__count">
          {warnings.length} data warning{warnings.length === 1 ? '' : 's'}
        </span>
        {/* A visual preview; the expanded list is what assistive technology
            reads, so the summary's name stays the count. */}
        <span className="lcars-data-warnings__inline" aria-hidden="true">
          {warnings.join(' | ')}
        </span>
        <span className="lcars-data-warnings__details">Details</span>
      </summary>
      <Stack gap={4} mt="xs" className="lcars-disclosure__content">
        {warnings.map((warning) => (
          <Text key={warning} size="xs">
            {warning}
          </Text>
        ))}
      </Stack>
    </details>
  );
}
