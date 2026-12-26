import { useSyncExternalStore } from 'react';

const subscribeNever = () => () => undefined;

/** False in the server's HTML and until React handles this component's
 * events. A choice made in a control before then changes only what the browser
 * shows: React never sees it and a later save would store the old value. */
export function useHydrated(): boolean {
  return useSyncExternalStore(
    subscribeNever,
    () => true,
    () => false,
  );
}
