'use client';

import Link from 'next/link';
import { type ReactNode, useState } from 'react';

import type { SessionArchiveQuery } from '@/lib/session-archive';

import { consoleNavigationHrefs } from './console-hrefs';
import { consoleAreas, type NavKey } from './console-navigation';
import { useConsoleNavigationKeys } from './console-navigation-context';
import {
  useShellFiguresStale,
  useShellIdentity,
  useShellReadouts,
} from './console-shell-state';
import { LinkPendingSignal } from './link-pending-signal';

/**
 * A rail pill that prefetches on intent, not on sight. Every page shows its
 * destination pill, and each section's App Shell is rendered per session on the
 * server, so viewport prefetching rendered every section on the instance
 * serving the page in view, for sections the user mostly never opened.
 * Hover, keyboard focus or touch switches the pill to the default
 * (App Shell) prefetch a moment before the click: the hover pattern in
 * Next's Prefetching guide, with `false` before intent because "Using
 * `false` before intent disables the App Shell prefetch".
 */
function IntentPrefetchLink({
  href,
  children,
  ...props
}: Omit<React.ComponentProps<typeof Link>, 'prefetch' | 'href'> & {
  href: string;
  children: ReactNode;
}) {
  const [intent, setIntent] = useState(false);
  const showIntent = () => setIntent(true);
  return (
    <Link
      href={href}
      prefetch={intent ? 'auto' : false}
      onMouseEnter={showIntent}
      onFocus={showIntent}
      onTouchStart={showIntent}
      {...props}
    >
      {children}
    </Link>
  );
}

/** Per-destination counts beside the rail position: live runs on Bridge and
 * decisions waiting on Inbox (docs/console-information-architecture.md,
 * "Figures"). Only these destinations can ever carry one, so only they
 * reserve a slot for it. */
const NAV_COUNT_KEYS: readonly NavKey[] = ['deck', 'inbox'];

function navCounts(
  state: ReturnType<typeof useShellReadouts>,
  stale: boolean,
): Partial<Record<NavKey, number | '—'>> {
  if (state.status !== 'ready') return {};
  const { user, decisions, liveRuns } = state.readouts;
  // Maintainers see an explicit unavailable mark for a count that could not
  // be read; other sessions see no counts at all.
  if (!user.grants.includes('admin')) return {};
  // Counts no refresh has vouched for lately are unavailable, not frozen.
  if (stale) return { deck: '—', inbox: '—' };
  return {
    deck: liveRuns ?? '—',
    inbox: decisions ?? '—',
  };
}

/**
 * The destination rail on its own - ConsoleHeader composes it
 * under the title block. It is exported for the rare embedded navigation
 * use case, while all routed pages use the complete `ConsoleHeader` through
 * `ConsoleAppShell`.
 */
/** Navigation inherits the root layout's authenticated destination set. */
export function ConsoleNavRail({
  current,
  archiveQuery,
  repoFilter,
}: {
  /** Highlighted destination; drill-downs pass their logical parent. */
  current: NavKey;
  archiveQuery?: SessionArchiveQuery;
  repoFilter?: string;
}) {
  const allowedKeys = useConsoleNavigationKeys();
  // The phone menu reads the same links (console-page.tsx).
  const hrefs = consoleNavigationHrefs({ archiveQuery, repoFilter });
  const counts = navCounts(useShellReadouts(), useShellFiguresStale());
  // The counts arrive from the readouts fetch after the server render, so a
  // count appended to the index line widens its pill and slides every sibling
  // along the nav row. Measured on the production bundle: 0.107 CLS on
  // Shuttlebay, 0.044 on Bridge, with the nav pills in most shift records.
  // The identity is known at server render, so an admin always gets the slot
  // and a non-admin (who never sees counts) never does — the row's width
  // never depends on a value that can still change.
  const showCountSlot =
    useShellIdentity()?.user.grants.includes('admin') ?? false;
  const [area, other] = consoleAreas(current, allowedKeys);
  const target = other?.pages[0];
  const active =
    allowedKeys && !allowedKeys.includes(current) && current !== 'settings'
      ? area?.pages[0]?.key
      : current;
  return (
    <nav className="lcars-nav" aria-label="Console sections">
      {area && <span className="lcars-area-label">{area.name}</span>}
      {area?.pages.map((item, index) => (
        <IntentPrefetchLink
          key={item.key}
          href={hrefs[item.key] ?? item.href}
          className="lcars-nav-pill"
          data-destination={item.key}
          data-accent={item.accent}
          data-active={item.key === active ? '' : undefined}
          aria-current={item.key === active ? 'page' : undefined}
        >
          <small className="lcars-nav-index" aria-hidden="true">
            {String(index + 1).padStart(2, '0')}
            {showCountSlot && NAV_COUNT_KEYS.includes(item.key) ? (
              <span className="lcars-nav-count">
                {counts[item.key] === undefined ? '' : ` · ${counts[item.key]}`}
              </span>
            ) : null}
          </small>
          <span className="lcars-nav-label">{item.label}</span>
          <LinkPendingSignal />
        </IntentPrefetchLink>
      ))}
      {target && (
        <IntentPrefetchLink
          className="lcars-area-switch"
          href={hrefs[target.key] ?? target.href}
        >
          {other.name} <span aria-hidden="true">→</span>
          <LinkPendingSignal />
        </IntentPrefetchLink>
      )}
    </nav>
  );
}
