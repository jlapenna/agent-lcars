'use client';

import { type ReactNode, useEffect, useLayoutEffect, useRef } from 'react';

interface Place {
  round?: string;
  inConversation?: boolean;
  offset: number;
  y: number;
}

function readPlace(key: string): Place | undefined {
  try {
    const place: unknown = JSON.parse(sessionStorage.getItem(key) ?? 'null');
    if (
      place &&
      typeof place === 'object' &&
      'y' in place &&
      typeof place.y === 'number' &&
      Number.isFinite(place.y) &&
      place.y >= 0 &&
      'offset' in place &&
      typeof place.offset === 'number' &&
      Number.isFinite(place.offset) &&
      (!('round' in place) || typeof place.round === 'string') &&
      (!('inConversation' in place) ||
        typeof place.inConversation === 'boolean')
    )
      return place as Place;
  } catch {
    // Reading a conversation never depends on browser storage.
  }
  return undefined;
}

function restore(root: HTMLElement, place: Place) {
  const round =
    place.inConversation &&
    Array.from(root.querySelectorAll<HTMLElement>('[data-run-id]')).find(
      (node) => node.dataset.runId === place.round,
    );
  window.scrollTo(
    0,
    round
      ? window.scrollY + round.getBoundingClientRect().top - place.offset
      : place.y,
  );
}

export function ConversationPosition({
  task,
  enterLatest,
  children,
}: {
  task: string;
  enterLatest: boolean;
  children: ReactNode;
}) {
  const root = useRef<HTMLElement>(null);
  const ready = useRef(false);
  const current = useRef<Place | undefined>(undefined);
  const latestOnEntry = useRef(enterLatest);
  // Server refreshes can change the height above the round being read.
  useLayoutEffect(() => {
    if (ready.current && current.current && root.current)
      restore(root.current, current.current);
  }, [children]);

  useEffect(() => {
    const key = 'work:reading:' + task;
    let active = true;
    let interacted = false;
    let frame = 0;
    ready.current = false;
    current.current = readPlace(key);
    const interact = () => {
      interacted = true;
    };
    function save() {
      if (!ready.current || !root.current) return;
      const inConversation = root.current.getBoundingClientRect().top <= 0;
      const round =
        inConversation &&
        Array.from(
          root.current.querySelectorAll<HTMLElement>('[data-run-id]'),
        ).find((node) => node.getBoundingClientRect().bottom > 0);
      const place = {
        inConversation,
        round: round ? round.dataset.runId : undefined,
        offset: round ? round.getBoundingClientRect().top : 0,
        y: window.scrollY,
      };
      current.current = place;
      try {
        sessionStorage.setItem(key, JSON.stringify(place));
      } catch {
        // The in-memory anchor still preserves position across live refreshes.
      }
    }
    function scroll() {
      if (!ready.current) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(save);
    }
    for (const name of ['wheel', 'touchstart', 'pointerdown', 'keydown'])
      window.addEventListener(name, interact, { passive: true });
    void (document.fonts?.ready ?? Promise.resolve()).then(() => {
      frame = requestAnimationFrame(() => {
        if (!active || !root.current) return;
        if (!window.location.hash && !interacted) {
          if (current.current) restore(root.current, current.current);
          else if (latestOnEntry.current)
            root.current
              .querySelector('#latest-turn')
              ?.scrollIntoView({ block: 'start' });
        }
        ready.current = true;
        save();
      });
    });
    window.addEventListener('scroll', scroll, { passive: true });
    window.addEventListener('pagehide', save);
    window.addEventListener('hashchange', scroll);
    return () => {
      active = false;
      ready.current = false;
      cancelAnimationFrame(frame);
      for (const name of ['wheel', 'touchstart', 'pointerdown', 'keydown'])
        window.removeEventListener(name, interact);
      window.removeEventListener('scroll', scroll);
      window.removeEventListener('pagehide', save);
      window.removeEventListener('hashchange', scroll);
    };
  }, [task]);
  return (
    <section
      ref={root}
      className="desk-conversation"
      aria-labelledby="conversation-start"
    >
      {children}
    </section>
  );
}
