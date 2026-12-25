import {
  mergeTranscriptTimelinePages,
  type TranscriptTextEvent,
} from '@agent-lcars/telemetry';

import type {
  TranscriptPageApiResponse,
  TurnContext,
} from '../../../lib/session-transcript';
import { transcriptLink, turnIndex } from '../../../lib/transcript-link';
import { loadedEvents, type TimelineEntry } from './timeline-tools';

export type Archive = {
  events: TimelineEntry[];
  next?: string;
  warning?: string;
};
export class PageFailure extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

export async function readArchive(
  sessionId: string,
  archive: Archive,
  signal: AbortSignal,
  onProgress?: (pages: number) => void,
): Promise<Archive> {
  let { events, next, warning } = archive;
  const seen = new Set<string>();
  while (next) {
    signal.throwIfAborted();
    if (seen.has(next))
      throw new PageFailure(
        'Transcript cursor did not advance. Reload the session.',
        409,
      );
    seen.add(next);
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/transcript?cursor=${encodeURIComponent(next)}`,
      { credentials: 'same-origin', cache: 'no-store', signal },
    );
    const page: Partial<TranscriptPageApiResponse> | undefined = await response
      .json()
      .catch(() => undefined);
    signal.throwIfAborted();
    if (!response.ok) {
      const fallback =
        response.status === 410
          ? 'Transcript unavailable (archive retention expired).'
          : response.status === 409
            ? 'Transcript snapshot changed. Reload the session.'
            : 'Failed to load more transcript events. Try again.';
      throw new PageFailure(page?.warning || fallback, response.status);
    }
    if (
      !Array.isArray(page?.events) ||
      typeof page.hasMore !== 'boolean' ||
      (page.hasMore &&
        (typeof page.nextCursor !== 'string' || !page.nextCursor))
    )
      throw new Error('Invalid transcript page');
    const incoming = loadedEvents(page.events);
    // Only the boundary can join a sidechain. Avoid copying the whole
    // transcript on each page of an archive read.
    if (events === archive.events) events = events.slice();
    const boundary = events.pop();
    const merged = mergeTranscriptTimelinePages(
      boundary ? [boundary] : [],
      incoming,
    );
    for (const event of merged) events.push(event);
    next = page.hasMore ? page.nextCursor : undefined;
    warning ||= page.warning;
    if (!onProgress) break;
    onProgress(seen.size);
  }
  return { events, next, warning };
}

export function parseTurnLink(hash: string, snapshot?: string) {
  const match = /^#turn=([\w-]{1,64})\.([1-9]\d{0,8})\.[a-f0-9]{24}$/.exec(
    hash,
  );
  if (!match || match[1] !== snapshot) return;
  return Number(match[2]);
}

export interface TurnSelection {
  event: TranscriptTextEvent;
  context?: TurnContext;
}

export async function locateTurn(
  sessionId: string,
  archive: Archive,
  snapshot: string,
  hash: string,
  fromEnd: number,
  signal: AbortSignal,
): Promise<TurnSelection | undefined> {
  let context: TurnContext | undefined;
  if (archive.next) {
    const params = new URLSearchParams({
      view: 'turn-context',
      snapshot,
      fromEnd: String(fromEnd),
    });
    const response = await fetch(
      `/api/sessions/${encodeURIComponent(sessionId)}/transcript?${params}`,
      {
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
      },
    );
    if (response.status === 404) return;
    if (!response.ok)
      throw new PageFailure(
        response.status === 409
          ? 'Transcript snapshot changed. Reload the session.'
          : response.status === 410
            ? 'Transcript unavailable (archive retention expired).'
            : 'Failed to load message context. Reload the session.',
        response.status,
      );
    context = await response.json();
    signal.throwIfAborted();
    if (!Array.isArray(context?.events) || !Number.isInteger(context.index))
      return;
  }
  const events = context?.events ?? loadedEvents(archive.events);
  const event = events[context?.index ?? turnIndex(events, fromEnd)];
  if (
    event?.kind !== 'text' ||
    (await transcriptLink(snapshot, fromEnd, event)) !== hash
  )
    return;
  return { event, context };
}
