'use client';

import { type ReactNode, useEffect, useEffectEvent, useState } from 'react';

/**
 * Whether a shared live window has passed its expiry, by this tab's own
 * clock. Everything drawn from the window uses this one guard, so it all
 * disappears at expiry even when no refresh can reach the server
 * (docs/console-information-architecture.md, "Session transcript": a
 * revoked, superseded or expired window must disappear).
 */
export function useLiveExpired(expiresAt: string, onExpire?: () => void) {
  const [expired, setExpired] = useState('');
  const notify = useEffectEvent(() => onExpire?.());
  useEffect(() => {
    const timer = setTimeout(
      () => {
        setExpired(expiresAt);
        notify();
      },
      Math.max(0, Date.parse(expiresAt) - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [expiresAt]);
  return expired === expiresAt;
}

/** Content copied from a shared live window: gone once the window expires. */
export function UntilLiveExpiry({
  expiresAt,
  children,
}: {
  expiresAt: string;
  children: ReactNode;
}) {
  return useLiveExpired(expiresAt) ? null : children;
}
