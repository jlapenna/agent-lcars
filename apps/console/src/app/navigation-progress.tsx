'use client';

import { usePathname, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useSyncExternalStore } from 'react';

const NAV_PENDING_DELAY_MS = 120;
const NAV_PENDING_SAFETY_TIMEOUT_MS = 15_000;

let pending = false;
let delayTimer: ReturnType<typeof setTimeout> | undefined;
let safetyTimer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function clearTimers() {
  if (delayTimer !== undefined) {
    clearTimeout(delayTimer);
    delayTimer = undefined;
  }
  if (safetyTimer !== undefined) {
    clearTimeout(safetyTimer);
    safetyTimer = undefined;
  }
}

export function beginNavigationPending() {
  clearTimers();
  delayTimer = setTimeout(() => {
    delayTimer = undefined;
    if (!pending) {
      pending = true;
      notify();
    }
  }, NAV_PENDING_DELAY_MS);
  safetyTimer = setTimeout(() => {
    finishNavigationPending();
  }, NAV_PENDING_SAFETY_TIMEOUT_MS);
}

export function finishNavigationPending() {
  clearTimers();
  if (pending) {
    pending = false;
    notify();
  }
}

export function resetNavigationPendingForTests() {
  clearTimers();
  pending = false;
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useNavigationPending(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => pending,
    () => false,
  );
}

function isInternalNavigationClick(event: MouseEvent): boolean {
  if (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  ) {
    return false;
  }
  const target = event.target;
  if (!(target instanceof Element)) return false;
  const anchor = target.closest('a[href]');
  if (!(anchor instanceof HTMLAnchorElement)) return false;
  if (anchor.hasAttribute('download')) return false;
  const anchorTarget = anchor.getAttribute('target');
  if (anchorTarget && anchorTarget !== '_self') return false;

  const href = anchor.getAttribute('href');
  if (!href || href.startsWith('#')) return false;

  let destination: URL;
  try {
    destination = new URL(anchor.href, window.location.href);
  } catch {
    return false;
  }
  if (destination.origin !== window.location.origin) return false;
  if (
    destination.pathname === window.location.pathname &&
    destination.search === window.location.search
  ) {
    return false;
  }
  return true;
}

function NavigationRouteObserver() {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const searchKey = searchParams.toString();

  useEffect(() => {
    finishNavigationPending();
  }, [pathname, searchKey]);

  return null;
}

/**
 * Global client-navigation indicator: tracks in-app link and menu transitions,
 * stays invisible for fast (<120 ms) swaps, and renders the top-edge LCARS
 * signal bar once a page transition takes longer. `ConsoleLiveStatus` reads the
 * same store so the header status block flips to `■ Loading` in lockstep.
 */
export function NavigationProgress() {
  const isPending = useNavigationPending();

  useEffect(() => {
    const onClick = (event: MouseEvent) => {
      if (isInternalNavigationClick(event)) {
        beginNavigationPending();
      }
    };
    const onPopState = () => {
      finishNavigationPending();
    };
    // Capture phase runs before Next.js `<Link>`'s bubble-phase `onClick` calls
    // `event.preventDefault()` to trigger a client-side transition.
    document.addEventListener('click', onClick, true);
    window.addEventListener('popstate', onPopState);
    return () => {
      document.removeEventListener('click', onClick, true);
      window.removeEventListener('popstate', onPopState);
    };
  }, []);

  return (
    <>
      <Suspense fallback={null}>
        <NavigationRouteObserver />
      </Suspense>
      {isPending ? (
        <div
          className="lcars-nav-progress"
          role="progressbar"
          aria-label="Loading page"
        />
      ) : null}
    </>
  );
}
