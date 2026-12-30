'use client';

import { useEffect, useState } from 'react';

import type { ConsoleArea } from './console-navigation';
import { useConsoleNavigationKeys } from './console-navigation-context';
import {
  compactNumber,
  stardate,
  useDeadlinePassed,
  useLiveState,
  useMinuteClock,
  useShellFiguresStale,
  useShellIdentity,
  useShellReadouts,
} from './console-shell-state';
import { formatCompactRelativeTime } from './format';
import { useNavigationPending } from './navigation-progress';

const UNAVAILABLE = '—';

/**
 * The rail's readout blocks (design/fleet-console.html): fleet online, queue
 * depth, tokens and merges over the last day, and the date. Runner and token figures
 * belong to Diagnostics. Only maintainers see figures.
 */
/** The rail's figures, shared by the rail and its narrow-screen strip. */
function useRailFigures(area: ConsoleArea) {
  const state = useShellReadouts();
  const now = useMinuteClock();
  const readouts = state.status === 'ready' ? state.readouts : undefined;
  // Only maintainers get figures. The root layout gives them, and only them,
  // the full navigation, so that is known from the first render, before the
  // readouts arrive or when their read fails.
  const maintainer = useConsoleNavigationKeys() === undefined;
  // Loading, or a session without maintainer data: frame only. A failed
  // read, or a missing figure for a maintainer: an explicit unavailable mark.
  const shown =
    maintainer &&
    (state.status === 'unavailable' ||
      (readouts?.user.grants.includes('admin') ?? false));
  // Figures no refresh has vouched for lately read as unavailable.
  const stale = useShellFiguresStale();
  const value = (figure: string | undefined) =>
    shown ? (stale ? UNAVAILABLE : (figure ?? UNAVAILABLE)) : undefined;

  // The runner figure expires at its producers' own deadline, as the
  // Bridge's fleet chip does, even while refreshes still succeed.
  const fleetExpired = useDeadlinePassed(readouts?.fleet?.expiresAt);
  const fleet = fleetExpired ? undefined : readouts?.fleet;
  const blocks = [
    {
      key: 'fleet',
      modifier: 'short',
      label: 'CI runners online',
      value: value(
        fleet?.online === undefined
          ? undefined
          : fleet.capacity === undefined
            ? String(fleet.online)
            : `${fleet.online}/${fleet.capacity}`,
      ),
    },
    {
      key: 'queue',
      modifier: 'medium',
      label: 'Queue depth',
      value: value(
        readouts?.queueDepth === undefined
          ? undefined
          : String(readouts.queueDepth).padStart(2, '0'),
      ),
    },
    {
      key: 'tokens',
      modifier: 'tall',
      label: 'Tokens · 24h sessions',
      value: value(
        readouts?.tokens24h === undefined
          ? undefined
          : `${compactNumber(readouts.tokens24h)}${readouts.tokens24hPartial ? '+' : ''}`,
      ),
    },
    {
      key: 'merged',
      modifier: 'fill',
      label: 'Merged · 24h',
      value: value(
        readouts?.merged24h === undefined
          ? undefined
          : `${readouts.merged24h}${readouts.merged24hPartial ? '+' : ''}`,
      ),
    },
  ];

  return {
    blocks:
      area === 'Diagnostics'
        ? blocks
        : blocks.filter(({ key }) => key === 'queue' || key === 'merged'),
    now,
    maintainer,
  };
}

export function RailReadouts({ area }: { area: ConsoleArea }) {
  const { blocks, now } = useRailFigures(area);
  return (
    <div className="lcars-rail-body" aria-label="Fleet readouts" role="region">
      {blocks.map((block) => (
        <div
          key={block.key}
          className={`lcars-rail-block lcars-rail-block--${block.modifier}`}
          data-testid={`rail-readout-${block.key}`}
        >
          {block.value !== undefined ? (
            <>
              <b>{block.value}</b>
              <span>{block.label}</span>
            </>
          ) : null}
        </div>
      ))}
      <div className="lcars-rail-block lcars-rail-block--end">
        {now ? <b>{stardate(now)}</b> : null}
      </div>
    </div>
  );
}

/** Short labels so the strip fits a phone line; the rail's own read in full. */
const STRIP_LABELS: Record<string, string> = {
  fleet: 'CI runners',
  queue: 'queue',
  tokens: 'tokens 24h',
  merged: 'merged 24h',
};

/** Below 64em the rail is hidden, so its readouts ride a line under the
 * header: the date and the same figures, short-labelled, wrapping rather
 * than clipping on the narrowest phones. */
export function ReadoutStrip({ area }: { area: ConsoleArea }) {
  const { blocks, now, maintainer } = useRailFigures(area);
  // The date and figures arrive after mount, so the strip reserves the lines
  // they fill (global.css) rather than pushing the page down twice. Only
  // Diagnostics' four figures wrap on a phone; Developer's two fit one line.
  return (
    <div
      className="lcars-readout-strip"
      role="region"
      aria-label="Fleet readouts, compact"
      data-figures={maintainer && area === 'Diagnostics' ? '' : undefined}
    >
      {now ? (
        <span className="lcars-readout-strip__date">{stardate(now)}</span>
      ) : null}
      {blocks.map((block) =>
        block.value !== undefined ? (
          <span key={block.key} data-testid={`strip-readout-${block.key}`}>
            <b>{block.value}</b> {STRIP_LABELS[block.key] ?? block.label}
          </span>
        ) : null,
      )}
    </div>
  );
}

/** The signed-in identity and its grants, on the Settings page: the one place
 * grants are listed, and where narrow headers, which drop the identity block,
 * still say who is signed in. */
export function AccountIdentity() {
  const identity = useShellIdentity();
  if (!identity) return null;
  const { user } = identity;
  return (
    <div
      className="console-account-identity"
      data-testid="console-identity-account"
    >
      <span className="console-identity__avatar" aria-hidden="true">
        {user.initials}
      </span>
      <span>
        {user.login}
        {user.grants.length > 0 ? (
          <span className="console-identity__grants">
            {' '}
            {user.grants.join(' · ')}
          </span>
        ) : null}
      </span>
    </div>
  );
}

/** The rail head's environment line: the host this console serves. */
export function RailEnvironment() {
  const environment = useShellIdentity()?.environment;
  // The line is held even when empty: the head sits on its bottom edge, so a
  // line arriving late lifted the brand above it.
  return (
    <span className="lcars-rail-code" data-testid="rail-environment">
      {environment || '\u00a0'}
    </span>
  );
}

const headerClock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
  timeZoneName: 'short',
});
function clockTime(at: number): string {
  return headerClock.format(at);
}

/** "■ LIVE · synced 14:32:08" for routes with a live stream; otherwise the
 * time the page was loaded, labelled as a snapshot. */
export function ConsoleLiveStatus({
  dataAt,
  compact = false,
}: {
  dataAt?: string;
  /** A full-width line below the title where the header's sync block does not fit
   * (below 80em): the same status, without the refresh hint. */
  compact?: boolean;
} = {}) {
  const live = useLiveState();
  const navigating = useNavigationPending();
  // The page's own load time, captured once: a snapshot does not advance.
  const [loadedAt, setLoadedAt] = useState<number>();
  useEffect(() => setLoadedAt(Date.now()), []);
  // A snapshot served from cached sources says how old its data is, not when
  // the page loaded. Formatted after mount: relative time differs between the
  // server render and hydration.
  // The minute clock re-reads the age, as the rail's figures do.
  const now = useMinuteClock();
  const [dataAge, setDataAge] = useState<string>();
  useEffect(() => {
    if (dataAt && now) setDataAge(formatCompactRelativeTime(dataAt));
  }, [dataAt, now]);
  const mode = live?.mode;
  const tone = navigating
    ? 'loading'
    : mode === 'live' || mode === 'updating'
      ? 'ok'
      : mode === undefined
        ? 'idle'
        : 'warn';
  const headline = navigating
    ? 'Loading'
    : mode === undefined
      ? 'Snapshot'
      : mode === 'live'
        ? 'Live'
        : mode === 'updating'
          ? 'Updating'
          : mode === 'connecting'
            ? 'Connecting'
            : 'Degraded';
  // A live route shows a sync time only after a sync actually happened.
  const at = mode === undefined ? loadedAt : live?.syncedAt;
  return (
    <div
      className={
        compact
          ? 'console-live-status console-live-status--compact'
          : 'console-live-status'
      }
      data-tone={tone}
      data-testid={
        compact ? 'console-live-status-compact' : 'console-live-status'
      }
      role={navigating ? 'status' : undefined}
      aria-live={navigating ? 'polite' : undefined}
      title={navigating ? 'Loading next view' : live?.label}
    >
      <b>■ {headline}</b>
      {navigating ? (
        <span>{' · switching view'}</span>
      ) : mode === undefined && dataAge !== undefined ? (
        <span>
          {' · '}data {dataAge}
        </span>
      ) : at !== undefined ? (
        <span>
          {' · '}
          {mode === undefined ? 'loaded' : 'synced'}{' '}
          <time dateTime={new Date(at).toISOString()}>{clockTime(at)}</time>
        </span>
      ) : mode === undefined ? (
        // The load time is read after mount; its slot is held so the
        // header's commands do not slide when it fills.
        <span className="console-live-status__reserve" aria-hidden="true">
          {' · loaded 12:00:00 PM PST'}
        </span>
      ) : null}
      {compact ? null : (
        <>
          <br />
          <span>
            {navigating
              ? 'keeping current view'
              : mode === undefined
                ? 'refresh to update'
                : 'auto-refresh 5 s'}
          </span>
        </>
      )}
    </div>
  );
}

/** The signed-in session's initials avatar. The login is its accessible name
 * and tooltip; Settings (`AccountIdentity`) lists it with the grants. */
export function ConsoleIdentity() {
  const identity = useShellIdentity();
  if (!identity) return null;
  const { user } = identity;
  const name = `Signed in as ${user.login}`;
  return (
    <div className="console-identity" data-testid="console-identity">
      <span
        className="console-identity__avatar"
        role="img"
        aria-label={name}
        title={name}
      >
        {user.initials}
      </span>
    </div>
  );
}
