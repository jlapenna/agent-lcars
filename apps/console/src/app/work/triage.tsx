'use client';

import { Button, Switch } from '@mantine/core';
import { useRouter } from 'next/navigation';
import {
  createContext,
  type ReactNode,
  useContext,
  useEffect,
  useState,
} from 'react';

import { homeLink } from './home-link';

const Resolution = createContext<(id: string) => boolean>(() => false);
export function useResolution() {
  return useContext(Resolution);
}

function place(scope: string, href?: string) {
  try {
    const key = 'work:place:' + scope;
    if (href) sessionStorage.setItem(key, href);
    else return sessionStorage.getItem(key);
  } catch {
    // Storage may be disabled. Ordinary navigation still works.
  }
  return undefined;
}

export function RestorePlace({ scope }: { scope: string }) {
  useEffect(() => {
    const href = place(scope);
    if (!href || document.activeElement !== document.body) return;
    const row = Array.from(
      document.querySelectorAll<HTMLAnchorElement>('.desk-row'),
    ).find((link) => link.getAttribute('href') === href);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: 'nearest' });
  }, [scope]);
  return null;
}

export function Triage({
  repo,
  focus,
  ids,
  children,
}: {
  repo?: string;
  focus: string;
  ids: string[];
  children: ReactNode;
}) {
  const router = useRouter();
  const scope = homeLink(repo, 'review');
  const [auto, setAuto] = useState(true);
  const [order] = useState(ids);
  // Keep the current pass stable across live refreshes. Remove resolved
  // entries and append new arrivals after the original set.
  const queue = [
    ...order.filter((id) => ids.includes(id)),
    ...ids.filter((id) => !order.includes(id)),
  ];
  const index = queue.indexOf(focus);
  const next = queue.length > 1 ? queue[(index + 1) % queue.length] : undefined;
  const previous =
    queue.length > 1
      ? queue[(index + queue.length - 1) % queue.length]
      : undefined;
  const current = homeLink(repo, 'review', focus);
  useEffect(() => {
    if (index < 0) return;
    place(scope, current);
    function keyboard(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.metaKey ||
        e.altKey ||
        e.ctrlKey ||
        e.shiftKey ||
        e.repeat ||
        e.isComposing ||
        Array.from(
          document.querySelectorAll<HTMLElement>(
            '[role="dialog"],[role="menu"],dialog[open]',
          ),
        ).some((el) => el.getClientRects().length > 0) ||
        (e.target instanceof HTMLElement &&
          (e.target.isContentEditable ||
            e.target.closest(
              'input,textarea,select,[role="textbox"],[role="combobox"]',
            )))
      )
        return;
      const target =
        e.key === 'j' ? next : e.key === 'k' ? previous : undefined;
      if (target || e.key === 'Escape') {
        e.preventDefault();
        router.replace(target ? homeLink(repo, 'review', target) : scope);
      }
    }
    document.addEventListener('keydown', keyboard);
    return () => document.removeEventListener('keydown', keyboard);
  }, [index, scope, current, repo, next, previous, router]);

  function resolved(id: string) {
    if (
      index < 0 ||
      !auto ||
      id !== focus ||
      new URLSearchParams(window.location.search).get('focus') !== focus
    )
      return false;
    router.replace(homeLink(repo, 'review', next));
    return true;
  }
  return (
    <Resolution.Provider value={resolved}>
      {index >= 0 && (
        <nav className="desk-triage" aria-label="Work through Needs you">
          <strong aria-live="polite">
            {index + 1} of {queue.length}
          </strong>
          <Button
            variant="default"
            size="compact-sm"
            disabled={!previous}
            aria-keyshortcuts="k"
            onClick={() => router.replace(homeLink(repo, 'review', previous))}
          >
            Previous · K
          </Button>
          <Button
            variant="default"
            size="compact-sm"
            disabled={!next}
            aria-keyshortcuts="j"
            onClick={() => router.replace(homeLink(repo, 'review', next))}
          >
            Next · J
          </Button>
          <Switch
            label="Advance after resolving"
            checked={auto}
            onChange={(event) => setAuto(event.currentTarget.checked)}
          />
        </nav>
      )}
      {children}
    </Resolution.Provider>
  );
}
