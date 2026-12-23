import Link from 'next/link';
import type { ReactNode } from 'react';

import { repoScopedConsoleHrefs } from '../console-hrefs';
import { workListHref, type WorkListParams } from './work-list-query';

const STATES = [
  ['', 'All states'],
  ['running', 'In progress'],
  ['parked', 'Parked'],
  ['failed', 'Failed'],
  ['done', 'Completed'],
] as const;

/** Jump to the existing list or decision queue. No second read or partial counts. */
export function ItemPaths({
  query,
  inbox,
  create,
}: {
  query: WorkListParams;
  inbox?: { repo?: string };
  create?: ReactNode;
}) {
  return (
    <div className="item-paths">
      {create && (
        <div className="item-path">
          <span className="lcars-eyebrow">Start work</span>
          {create}
        </div>
      )}
      <nav className="item-path" aria-label="Continue work">
        <span className="lcars-eyebrow">Continue work</span>
        {inbox && (
          <Link
            href={repoScopedConsoleHrefs(inbox.repo)?.inbox ?? '/inbox'}
            prefetch={false}
          >
            Answer decisions →
          </Link>
        )}
        <div className="console-subnav">
          {/* Match the GET filter form and pagination links. A new document
              also resets the toolbar's uncontrolled fields to this query. */}
          {STATES.map(([state, label]) => {
            const selected = (query.state ?? '') === state;
            return (
              <a
                key={state}
                className="console-subnav__option"
                href={workListHref({ ...query, cursor: undefined, state })}
                data-active={selected ? '' : undefined}
                aria-current={selected ? 'page' : undefined}
              >
                {label}
              </a>
            );
          })}
        </div>
      </nav>
    </div>
  );
}
