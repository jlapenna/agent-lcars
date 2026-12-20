'use client';

import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';

import type { ShellIdentity, ShellReadouts } from '../lib/shell-readouts';

/* ---- Live status ----
   `LiveDashboard` (mounted by the live routes) publishes its stream state
   here so the header can show it. Routes without a live stream leave the
   store empty and the header reports a page snapshot instead. */

export type LiveMode = 'live' | 'connecting' | 'degraded' | 'updating';

export interface LiveState {
  mode: LiveMode;
  /** The stream's own human-readable state, for the accessible label. */
  label: string;
  /** When the page last applied fresh data. */
  syncedAt?: number;
}

let liveState: LiveState | undefined;
const liveListeners = new Set<() => void>();

export function publishLiveState(next: LiveState | undefined) {
  liveState = next;
  for (const listener of liveListeners) listener();
}

function subscribeLive(listener: () => void) {
  liveListeners.add(listener);
  return () => liveListeners.delete(listener);
}

export function useLiveState(): LiveState | undefined {
  return useSyncExternalStore(
    subscribeLive,
    () => liveState,
    () => undefined,
  );
}

/* ---- Frame readouts ----
   One request per page load for the rail, the destination counts and the
   identity block, refreshed every 30s. Absent figures render as
   unavailable, never zero. (Not on every live-stream refresh: each read
   rebuilds the decision snapshot, and the stream can refresh every 5s.) */

const READOUTS_URL = '/api/console/shell-readouts';
export const READOUTS_REFRESH_MS = 30_000;
/** How long a due refresh gets to answer before the figures it would have
 * replaced read as unavailable. */
export const READOUTS_REFRESH_GRACE_MS = 10_000;

type ReadoutsState =
  | { status: 'loading' }
  | {
      status: 'ready';
      readouts: ShellReadouts;
      /** When these figures were fetched (client clock). */
      fetchedAt: number;
    }
  | { status: 'unavailable' };

const LOADING: ReadoutsState = { status: 'loading' };
let readoutsState: ReadoutsState = LOADING;
let inFlight: Promise<void> | undefined;
let fetchedAt = Number.NEGATIVE_INFINITY;
let timer: ReturnType<typeof setTimeout> | undefined;
let subscribers = 0;
const readoutListeners = new Set<() => void>();

function setReadouts(next: ReadoutsState) {
  readoutsState = next;
  for (const listener of readoutListeners) listener();
}

export function refreshShellReadouts(): Promise<void> {
  inFlight ??= fetch(READOUTS_URL, { cache: 'no-store' })
    .then(async (response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const readouts = (await response.json()) as ShellReadouts;
      fetchedAt = Date.now();
      setReadouts({ status: 'ready', readouts, fetchedAt });
    })
    .catch(() => {
      // Keep the last good identity across a transient failure; its
      // figures go unavailable on their own once stale
      // (`useShellFiguresStale`).
      if (readoutsState.status !== 'ready')
        setReadouts({ status: 'unavailable' });
    })
    .finally(() => {
      inFlight = undefined;
    });
  return inFlight;
}

function subscribeReadouts(listener: () => void) {
  readoutListeners.add(listener);
  if (++subscribers === 1) {
    // A client navigation unmounts the old page's frame before mounting the
    // new one, so the count passes through zero on every route change. Keep
    // the refresh cadence anchored to the last fetch rather than restarting
    // it: figures older than one period refresh now, fresher ones when their
    // period ends.
    const age = Date.now() - fetchedAt;
    const refreshEveryPeriod = () => {
      void refreshShellReadouts();
      timer = setInterval(
        () => void refreshShellReadouts(),
        READOUTS_REFRESH_MS,
      );
    };
    if (age >= READOUTS_REFRESH_MS) refreshEveryPeriod();
    else timer = setTimeout(refreshEveryPeriod, READOUTS_REFRESH_MS - age);
  }
  return () => {
    readoutListeners.delete(listener);
    if (--subscribers === 0) {
      // Timeout and interval handles share one id space.
      clearTimeout(timer);
      timer = undefined;
    }
  };
}

export function useShellReadouts(): ReadoutsState {
  return useSyncExternalStore(
    subscribeReadouts,
    () => readoutsState,
    () => LOADING,
  );
}

/** True once the frame's figures are older than one refresh period plus the
 * refresh's grace: refreshes are failing (401, network) or hanging, so the
 * last good figures can no longer be vouched for and show as unavailable,
 * never as a frozen number. */
export function useShellFiguresStale(): boolean {
  const state = useShellReadouts();
  const at = state.status === 'ready' ? state.fetchedAt : undefined;
  const [stale, setStale] = useState(false);
  useEffect(() => {
    if (at === undefined) {
      setStale(false);
      return;
    }
    const limit = READOUTS_REFRESH_MS + READOUTS_REFRESH_GRACE_MS;
    const check = () => setStale(Date.now() - at > limit);
    check();
    const timer = setTimeout(check, Math.max(0, at + limit - Date.now() + 1));
    return () => clearTimeout(timer);
  }, [at]);
  return stale;
}

/** True once `deadline` (an ISO instant) has passed. A missing or invalid
 * deadline fails closed: only a producer's own deadline vouches for a
 * figure. Re-checked at the deadline and when the page regains focus. */
export function useDeadlinePassed(deadline: string | undefined): boolean {
  const [passed, setPassed] = useState(false);
  useEffect(() => {
    const at = Date.parse(deadline ?? '');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      const now = Date.now();
      setPassed(!Number.isFinite(at) || now > at);
      if (Number.isFinite(at) && now <= at) {
        timer = setTimeout(check, Math.min(at - now + 1, 2_147_483_647));
      }
    };
    check();
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', check);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', check);
    };
  }, [deadline]);
  return passed;
}

/* ---- Identity ----
   The root layout reads who is signed in, so the identity block and the
   environment line render with the first paint instead of shifting the
   header when the readouts arrive. The readouts' copy wins once present. */

const IdentityContext = createContext<ShellIdentity | undefined>(undefined);

export function ShellIdentityProvider({
  identity,
  children,
}: {
  identity: ShellIdentity | undefined;
  children: ReactNode;
}) {
  return (
    <IdentityContext.Provider value={identity}>
      {children}
    </IdentityContext.Provider>
  );
}

export function useShellIdentity(): ShellIdentity | undefined {
  const state = useShellReadouts();
  const served = useContext(IdentityContext);
  return state.status === 'ready' ? state.readouts : served;
}

/** For tests: forget cached figures and live state between renders. */
export function resetShellStateForTests() {
  readoutsState = LOADING;
  inFlight = undefined;
  fetchedAt = Number.NEGATIVE_INFINITY;
  liveState = undefined;
}

/* ---- Formatting ---- */

export function compactNumber(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
  if (value >= 10_000) return `${(value / 1_000).toFixed(1)}k`;
  return value.toLocaleString('en-US');
}

/** Year and day of year, e.g. 2026.286 (UTC). */
export function stardate(date: Date): string {
  const start = Date.UTC(date.getUTCFullYear(), 0, 0);
  const day = Math.floor((date.getTime() - start) / 86_400_000);
  return `${date.getUTCFullYear()}.${String(day).padStart(3, '0')}`;
}

/** Re-renders once a minute so time-derived text stays current. */
export function useMinuteClock(): Date | undefined {
  const [now, setNow] = useState<Date>();
  useEffect(() => {
    setNow(new Date());
    const id = setInterval(() => setNow(new Date()), 60_000);
    return () => clearInterval(id);
  }, []);
  return now;
}
