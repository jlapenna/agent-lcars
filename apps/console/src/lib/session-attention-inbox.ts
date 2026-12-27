import 'server-only';

import { logger } from '@agent-lcars/logging';
import type { CliSessionDoc, SessionDoc } from '@agent-lcars/telemetry';
import {
  getAgentTelemetryReaderFirestore,
  getSessionDocsByIds,
} from '@agent-lcars/telemetry/server';

import type { SessionAttentionCard } from '../app/inbox-card';
import { toCliSession } from './cli-sessions';
import { shareInFlight } from './in-flight';
import {
  type SessionAttentionStore,
  sessionAttentionStore,
  type StoredSessionAttention,
} from './session-attention-store';

/** A wait its host has not confirmed for this long is not listed. The host
 * confirms a standing wait every fifteen minutes, so three misses mean its
 * agent stopped and can no longer clear it. */
export const SESSION_ATTENTION_FRESH_MS = 45 * 60_000;

export interface SessionAttentionRead {
  cards: SessionAttentionCard[];
  /** False when the waits could not be read: an empty list then means
   * "unknown", never "nobody waits". */
  available: boolean;
  warnings: string[];
}

export interface SessionAttentionReadDeps {
  store: SessionAttentionStore;
  getSessionDocs: (sessionIds: readonly string[]) => Promise<SessionDoc[]>;
  now: () => Date;
}

function listed(
  doc: SessionDoc | undefined,
  stored: StoredSessionAttention,
): doc is CliSessionDoc {
  return (
    doc?.source === 'cli' &&
    // A verified host name is lower case; telemetry keeps the host's own
    // spelling, as the report handler allows for.
    doc.host?.toLowerCase() === stored.host &&
    // Only a recorded end rules a session out: nothing is written while it
    // waits, so its display liveness ages to ended long before it is seen.
    doc.liveness !== 'ended' &&
    doc.liveness !== 'stale'
  );
}

export async function readSessionAttentionCards(
  deps: SessionAttentionReadDeps,
): Promise<SessionAttentionRead> {
  try {
    const now = deps.now();
    const stored = (await deps.store.list()).filter(
      (entry) =>
        // A session at its prompt needs nobody.
        entry.attention === 'blocked' &&
        now.getTime() - Date.parse(entry.reportedAt) <=
          SESSION_ATTENTION_FRESH_MS,
    );
    const docs = new Map(
      (await deps.getSessionDocs(stored.map((entry) => entry.sessionId))).map(
        (doc) => [doc.sessionId, doc],
      ),
    );
    const nowIso = now.toISOString();
    return {
      available: true,
      warnings: [],
      cards: stored.flatMap((entry) => {
        const doc = docs.get(entry.sessionId);
        if (!listed(doc, entry)) return [];
        // The terminal the host found the session in, not the one
        // telemetry last recorded: another session may hold that by now.
        const { herdrPaneId: _recorded, ...session } = toCliSession(
          doc,
          nowIso,
        );
        return [
          {
            // Its host vouches for the terminal by reporting the wait, so
            // the live view stays offered past telemetry's idle hour.
            session: {
              ...session,
              // Telemetry's own block names what the session needs.
              liveness: session.blocked
                ? 'blocked'
                : session.liveness === 'live'
                  ? 'live'
                  : 'idle',
              ...(entry.terminal !== undefined && {
                herdrPaneId: entry.terminal,
              }),
            },
            host: entry.host,
            since: entry.since,
            ...(doc.titleSource === 'declared' && {
              titleDeclared: true as const,
            }),
          },
        ];
      }),
    };
  } catch (error) {
    logger.warn(
      'agent-lcars: session attention read failed; local sessions that need you are not listed:',
      error,
    );
    return {
      available: false,
      cards: [],
      warnings: [
        'Local sessions that need you could not be read; the Inbox may be missing them.',
      ],
    };
  }
}

/** The local sessions blocked on a dialog. Pages and the frame's
 * readouts ask at the same moment and share one read in flight. */
export function getSessionAttentionCards(): Promise<SessionAttentionRead> {
  return shareInFlight('session-attention-cards', () =>
    readSessionAttentionCards({
      store: sessionAttentionStore,
      getSessionDocs: async (ids) =>
        getSessionDocsByIds(await getAgentTelemetryReaderFirestore(), ids),
      now: () => new Date(),
    }),
  );
}
