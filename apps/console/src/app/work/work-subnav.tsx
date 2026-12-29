import Link from 'next/link';

import { CompactDisclosure } from './compact-disclosure';

export type WorkSubpage =
  | 'home'
  | 'items'
  | 'workflows'
  | 'schedules'
  | 'jobs'
  | 'issues'
  | 'performance';

/** Work's sub-pages, in the order docs/console-information-architecture.md
 * lists them. Job credentials is part of Jobs and has no entry of its own. */
export const WORK_SUBPAGES: ReadonlyArray<{
  key: WorkSubpage;
  href: string;
  label: string;
}> = [
  { key: 'home', href: '/work', label: 'Home' },
  { key: 'items', href: '/work?view=items', label: 'Items' },
  { key: 'workflows', href: '/work/workflows', label: 'Workflows' },
  { key: 'schedules', href: '/work/schedules', label: 'Schedules' },
  { key: 'jobs', href: '/work/jobs', label: 'Jobs' },
  { key: 'issues', href: '/work/issues', label: 'Issue sources' },
  { key: 'performance', href: '/work/performance', label: 'Performance' },
];

/**
 * The one sub-navigation row every Work sub-page renders first in its body,
 * above its workspace. The links render on the server; a phone disclosure
 * keeps secondary navigation compact. A page
 * renders it whatever its own access rule decided: a sub-page that refuses a
 * login still shows where the other sub-pages are.
 */
export function WorkSubnav({
  current,
  repo,
}: {
  current: WorkSubpage;
  repo?: string;
}) {
  return (
    <nav className="console-subnav" aria-label="Work pages">
      <CompactDisclosure
        label={
          'Work pages · ' +
          WORK_SUBPAGES.find((page) => page.key === current)?.label
        }
      >
        {WORK_SUBPAGES.map((page) => (
          <Link
            key={page.key}
            href={
              repo && (page.key === 'home' || page.key === 'items')
                ? page.href +
                  (page.key === 'home' ? '?' : '&') +
                  new URLSearchParams({ repo })
                : page.href
            }
            className="console-subnav__option"
            data-wide={page.key === 'issues' ? '' : undefined}
            data-active={page.key === current ? '' : undefined}
            aria-current={page.key === current ? 'page' : undefined}
          >
            {page.label}
          </Link>
        ))}
      </CompactDisclosure>
    </nav>
  );
}
