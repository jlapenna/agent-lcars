'use client';

import { Button } from '@mantine/core';
import dynamic from 'next/dynamic';
import {
  type ReactNode,
  type RefObject,
  useLayoutEffect,
  useState,
} from 'react';

import type { QuickTaskSourceIdentity } from '../lib/quick-task-evidence';
import type { WatchedRepo } from '../lib/watched-repo';
import type {
  QuickTaskActivation,
  QuickTaskFollowUp,
} from './quick-task-dialog';

const QuickTaskDialog = dynamic(
  // eslint-disable-next-line no-restricted-syntax -- #2201 intentional browser-only on-demand chunk; a static import downloads creation/evidence code before any decision can be used.
  () => import('./quick-task-dialog').then((module) => module.QuickTaskDialog),
  {
    ssr: false,
    loading: () => null,
  },
);

export interface QuickTaskTriggerProps {
  disabled: boolean;
  'aria-haspopup': 'dialog';
  'aria-busy': boolean;
  onClick: () => void;
}

/** Keep secondary creation/evidence dependencies off the Inbox decision's
 * initial download path. Once opened, retain the dialog and its draft. */
export function QuickTaskButton({
  watchedRepos,
  initialRepoKey,
  initialDescription,
  label = 'New work',
  sourceIdentities,
  size = 'compact-sm',
  primary = false,
  openInWorkspace = false,
  followUp,
  retired = false,
  className,
  renderTrigger,
  returnFocusTarget,
}: {
  watchedRepos: WatchedRepo[];
  initialRepoKey?: string;
  initialDescription?: string;
  label?: string;
  sourceIdentities?: QuickTaskSourceIdentity[];
  size?: string;
  /** A route's primary toolbar action: a full route-accent block instead of
   * the header's compact command. */
  primary?: boolean;
  /** Open the admitted task in the developer workspace. */
  openInWorkspace?: boolean;
  followUp?: QuickTaskFollowUp;
  /** Another control replaced this one. It leaves the page unless someone has
   * opened it: their draft stays. */
  retired?: boolean;
  className?: string;
  /** Keep the dialog and its draft outside a trigger's transient menu. */
  renderTrigger?: (props: QuickTaskTriggerProps) => ReactNode;
  returnFocusTarget?: RefObject<HTMLElement | null>;
}) {
  const [hydrated, setHydrated] = useState(false);
  const [activation, setActivation] = useState<QuickTaskActivation | null>(
    null,
  );
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => setHydrated(true), []);
  if (retired && !activation) return null;
  const triggerProps = {
    disabled: !hydrated,
    'aria-haspopup': 'dialog' as const,
    'aria-busy': !!activation && !ready,
    onClick: () => {
      if (activation && !ready) return;
      // Capture context before a menu closes or the lazy dialog arrives.
      setActivation({
        pathname: window.location.pathname,
        search: window.location.search,
        identities: sourceIdentities ?? [],
        capturedAt: new Date().toISOString(),
      });
    },
  };
  return (
    <>
      {renderTrigger ? (
        renderTrigger(triggerProps)
      ) : (
        <Button
          {...triggerProps}
          className={[primary ? undefined : 'lcars-action-button', className]
            .filter(Boolean)
            .join(' ')}
          size={size}
        >
          {label}
        </Button>
      )}
      {activation && (
        <QuickTaskDialog
          watchedRepos={watchedRepos}
          initialRepoKey={initialRepoKey}
          initialDescription={initialDescription}
          openInWorkspace={openInWorkspace}
          followUp={followUp}
          activation={activation}
          onReady={() => setReady(true)}
          returnFocusTarget={returnFocusTarget}
        />
      )}
    </>
  );
}
