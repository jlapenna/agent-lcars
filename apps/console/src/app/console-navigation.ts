export type NavKey =
  | 'deck'
  | 'inbox'
  | 'agents'
  | 'shuttlebay'
  // 'work' joined the destinations in sub-project 2. Its sub-pages
  // (/work/schedules, /work/issues) set it as current too.
  | 'work'
  // Jobs is a rail destination that opens Work's Jobs sub-page; /work/jobs
  // and its credentials view set it as current.
  | 'jobs'
  | 'sessions'
  | 'costs'
  // Settings is reached from the console menu, not the rail, so it has no
  // entry in CONSOLE_DESTINATIONS and takes the default accent.
  | 'settings';
export type NavAccent =
  'amber' | 'blue' | 'periwinkle' | 'teal' | 'gold' | 'violet';

/** One registry drives the desktop rail and the mobile overflow menu. */
export const CONSOLE_DESTINATIONS: ReadonlyArray<{
  key: NavKey;
  href: string;
  label: string;
  accent: NavAccent;
}> = [
  { key: 'deck', href: '/', label: 'Bridge', accent: 'amber' },
  { key: 'inbox', href: '/inbox', label: 'Inbox', accent: 'blue' },
  { key: 'agents', href: '/agents', label: 'Agents', accent: 'periwinkle' },
  {
    key: 'shuttlebay',
    href: '/shuttlebay',
    label: 'Shuttlebay',
    accent: 'blue',
  },
  { key: 'work', href: '/work', label: 'Work', accent: 'violet' },
  { key: 'jobs', href: '/work/jobs', label: 'Jobs', accent: 'violet' },
  { key: 'sessions', href: '/sessions', label: 'Sessions', accent: 'teal' },
  { key: 'costs', href: '/costs', label: 'Costs', accent: 'gold' },
];

/** The one place a route key becomes a color. `ConsolePageShell` stamps the
 * result as `data-accent`, which global.css's accent table turns into the
 * inherited `--lcars-accent` every LCARS surface and control reads. */
export function accentForNavKey(key: NavKey): NavAccent {
  return (
    CONSOLE_DESTINATIONS.find((item) => item.key === key)?.accent ?? 'amber'
  );
}

/** The same selection drives the desktop rail and mobile menu. */
export function consoleDestinations(navigationKeys?: readonly NavKey[]) {
  return navigationKeys === undefined
    ? CONSOLE_DESTINATIONS
    : CONSOLE_DESTINATIONS.filter((item) => navigationKeys.includes(item.key));
}
