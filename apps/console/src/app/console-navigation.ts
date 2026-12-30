export type NavKey =
  | 'deck'
  | 'inbox'
  | 'shuttlebay'
  | 'agents'
  // 'work' joined the destinations in sub-project 2. Its sub-pages
  // (/work/schedules, /work/jobs, /work/issues) set it as current too.
  | 'work'
  | 'sessions'
  | 'artifacts'
  | 'costs'
  // Settings is reached from the console menu, not the rail, so it has no
  // entry in CONSOLE_DESTINATIONS and takes the default accent.
  | 'settings';
export type NavAccent = 'amber' | 'blue' | 'teal' | 'gold' | 'violet';

export type ConsoleArea = 'Developer' | 'Diagnostics';

interface Destination {
  key: NavKey;
  href: string;
  label: string;
  accent: NavAccent;
}

/** The first destination in each area is its home. */
export const CONSOLE_DESTINATIONS: Record<ConsoleArea, readonly Destination[]> =
  {
    Developer: [
      { key: 'work', href: '/work', label: 'Work', accent: 'violet' },
      { key: 'inbox', href: '/inbox', label: 'Inbox', accent: 'blue' },
      { key: 'sessions', href: '/sessions', label: 'Sessions', accent: 'teal' },
      {
        key: 'artifacts',
        href: '/artifacts',
        label: 'Artifacts',
        accent: 'gold',
      },
    ],
    Diagnostics: [
      { key: 'deck', href: '/', label: 'Bridge', accent: 'amber' },
      { key: 'agents', href: '/agents', label: 'Agents', accent: 'teal' },
      {
        key: 'shuttlebay',
        href: '/shuttlebay',
        label: 'Shuttlebay',
        accent: 'blue',
      },
      { key: 'costs', href: '/costs', label: 'Costs', accent: 'gold' },
    ],
  };

export function consoleArea(current: NavKey): ConsoleArea {
  return CONSOLE_DESTINATIONS.Diagnostics.some(({ key }) => key === current)
    ? 'Diagnostics'
    : 'Developer';
}

/** Apply the layout's access filter before choosing a switch target.
 * Restricted sessions can only navigate to Work, even on the 404 shell. */
export function consoleAreas(current: NavKey, allowed?: readonly NavKey[]) {
  const active = consoleArea(current);
  const order: ConsoleArea[] = [
    active,
    active === 'Developer' ? 'Diagnostics' : 'Developer',
  ];
  return order
    .map((name) => ({
      name,
      pages: CONSOLE_DESTINATIONS[name].filter(
        ({ key }) => !allowed || allowed.includes(key),
      ),
    }))
    .filter((group) => group.pages.length > 0);
}

/** The one place a route key becomes a color. `ConsolePageShell` stamps the
 * result as `data-accent`, which global.css's accent table turns into the
 * inherited `--lcars-accent` every LCARS surface and control reads. */
export function accentForNavKey(key: NavKey): NavAccent {
  return (
    CONSOLE_DESTINATIONS[consoleArea(key)].find((item) => item.key === key)
      ?.accent ?? 'amber'
  );
}
