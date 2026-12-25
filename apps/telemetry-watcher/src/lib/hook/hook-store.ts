import {
  isNewerHookWrite,
  parseSessionDoc,
  SESSION_WRITTEN_AT_FIELD,
  type SessionDoc,
  type SessionEventV1,
  sessionSpendForWrite,
  type SessionWrite,
  sessionWriteForEvent,
} from '@agent-lcars/telemetry';
import { FieldValue, Firestore, Timestamp } from '@google-cloud/firestore';

import { type HookWriterCredentials } from './hook-config';

/**
 * Applies hook events straight to the `sessions` collection as the
 * `telemetry-writer` service account (docs/hooks-telemetry-design.md §4.4),
 * the same identity `runner finalize` writes as. Each
 * event is one transaction: re-read the stored doc, refuse it if a newer
 * event from the same host already landed, otherwise merge the write.
 */
export type HookEventOutcome = 'applied' | 'stale' | 'invalid';

export interface HookEventWriter {
  apply(event: SessionEventV1, now: string): Promise<HookEventOutcome>;
}

const SESSIONS_COLLECTION = 'sessions';

/** gRPC status codes worth retrying: network, contention, quota, and auth
 *  (a rotated key is fixed by replacing the file, not by dropping events). */
const TRANSIENT_CODES = new Set([2, 4, 8, 10, 14, 16]);

/** Whether a Firestore failure may succeed later. Anything without a gRPC
 *  code (a network-level error) is treated as transient. */
export function isTransientFirestoreError(error: unknown): boolean {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code !== 'number' || TRANSIENT_CODES.has(code);
}

export function hookEventPayload(write: SessionWrite): Record<string, unknown> {
  const { doc, clearFields } = write;
  return {
    ...doc,
    // A merged map must not retain an old identity after a contradictory
    // bridge observation, old checkout credit after bounded overflow, or
    // what an earlier prompt asked once another replaced it.
    deliverables: {
      ...doc.deliverables,
      claudeSessionId: doc.deliverables.claudeSessionId ?? FieldValue.delete(),
      publicationCheckouts:
        doc.deliverables.publicationCheckouts ?? FieldValue.delete(),
    },
    ...(doc.blocked && {
      blocked: { ...doc.blocked, ask: doc.blocked.ask ?? FieldValue.delete() },
    }),
    ...(doc.expireAt && {
      expireAt: Timestamp.fromDate(new Date(doc.expireAt)),
    }),
    ...Object.fromEntries(
      clearFields.map((field) => [field, FieldValue.delete()]),
    ),
    [SESSION_WRITTEN_AT_FIELD]: FieldValue.serverTimestamp(),
  };
}

function parseStored(data: unknown): SessionDoc | undefined {
  if (typeof data !== 'object' || data === null) return undefined;
  const { [SESSION_WRITTEN_AT_FIELD]: _writtenAt, ...record } = data as Record<
    string,
    unknown
  >;
  // Firestore hands TTL fields back as Timestamps; the doc contract is ISO.
  const expireAt = record['expireAt'];
  if (expireAt instanceof Timestamp) {
    record['expireAt'] = expireAt.toDate().toISOString();
  }
  try {
    return parseSessionDoc(record);
  } catch {
    return undefined;
  }
}

/** Firestore rejects non-strings, empty/whitespace IDs, slashes, dot segments,
 * `__.*__` reserved names, and IDs over 1,500 UTF-8 bytes synchronously in
 * `.doc(id)`. Validating up front keeps malformed spool records on the
 * `'invalid'` drop path instead of retrying them forever. */
export function isValidSessionDocumentId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.trim().length > 0 &&
    !value.includes('/') &&
    value !== '.' &&
    value !== '..' &&
    !/^__.*__$/.test(value) &&
    Buffer.byteLength(value, 'utf8') <= 1500
  );
}

export function createHookEventWriter(
  options: HookWriterCredentials,
  databaseId = process.env['AGENT_TELEMETRY_DATABASE_ID'] ?? '(default)',
): HookEventWriter {
  const firestore = new Firestore({
    projectId: options.projectId,
    databaseId,
    ...(options.credentials && { credentials: options.credentials }),
    ...(options.credentialsFile && { keyFilename: options.credentialsFile }),
    ...(options.emulatorHost && { host: options.emulatorHost, ssl: false }),
  });
  return {
    async apply(event, now) {
      if (
        typeof event !== 'object' ||
        event === null ||
        Array.isArray(event) ||
        !isValidSessionDocumentId(event.sessionId)
      ) {
        return 'invalid';
      }
      let ref;
      try {
        ref = firestore.collection(SESSIONS_COLLECTION).doc(event.sessionId);
      } catch {
        return 'invalid';
      }
      try {
        return await firestore.runTransaction(async (transaction) => {
          const snapshot = await transaction.get(ref);
          const stored = snapshot.exists ? snapshot.data() : undefined;
          let payload: Record<string, unknown>;
          let observer: SessionWrite['doc']['observer'];
          try {
            const write = sessionWriteForEvent(event, parseStored(stored), now);
            if (!write) return 'invalid' as const;
            observer = write.doc.observer;
            payload = {
              ...hookEventPayload(write),
              spend: sessionSpendForWrite(write, stored),
            };
          } catch {
            // Deterministic: retrying this event can never succeed.
            return 'invalid' as const;
          }
          if (!isNewerHookWrite(stored?.['observer'], observer)) {
            return 'stale' as const;
          }
          transaction.set(ref, payload, { merge: true });
          return 'applied' as const;
        });
      } catch (error: unknown) {
        if (isTransientFirestoreError(error)) throw error;
        return 'invalid';
      }
    },
  };
}
