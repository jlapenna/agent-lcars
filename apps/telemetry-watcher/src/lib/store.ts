import { logger } from '@agent-lcars/logging';
import {
  parentSessionIdOf,
  parseTranscriptArchive,
  SESSION_WRITTEN_AT_FIELD,
  sessionSpendForWrite,
  type SessionWrite,
} from '@agent-lcars/telemetry';
import {
  type DocumentSnapshot,
  FieldValue,
  Firestore,
} from '@google-cloud/firestore';

const AGENT_TELEMETRY_DATABASE_ID =
  process.env['AGENT_TELEMETRY_DATABASE_ID'] ?? '(default)';
const SESSIONS_COLLECTION = 'sessions';

export interface SessionStore {
  /** Takes a {@link SessionWrite}, never a bare doc plus extra arguments —
   * see that type's doc comment (`@agent-lcars/telemetry`'s `types.ts`) for
   * why a caller cannot describe a write this value doesn't already carry. */
  upsertSession(write: SessionWrite): Promise<void>;
  /** Whether the operator deleted the transcript of this session or of the one
   * it is a subagent of, so that it must not be archived again. */
  isTranscriptDeleted(sessionId: string): Promise<boolean>;
}

const isDeleted = (entry: DocumentSnapshot) =>
  parseTranscriptArchive(entry.data()?.['transcriptArchive'])?.status ===
  'deleted';

export interface FirestoreStoreOptions {
  projectId: string;
  /** Parsed contents of the `AGENT_TELEMETRY_WRITER_KEY_JSON` secret. */
  credentials?: { client_email: string; private_key: string };
  /** Overrides the emulator host normally read from `FIRESTORE_EMULATOR_HOST`. */
  emulatorHost?: string;
}

/**
 * Writer-scoped Firestore client for the session store's database — the id
 * `AGENT_TELEMETRY_DATABASE_ID` names, which is the project's `(default)` in the
 * deployed project. That is the same database the app writes; no separate
 * `agent-telemetry` database exists (see infra/terraform/main.tf).
 */
export function createFirestoreStore(
  options: FirestoreStoreOptions,
): SessionStore {
  const firestore = new Firestore({
    projectId: options.projectId,
    databaseId: AGENT_TELEMETRY_DATABASE_ID,
    ...(options.credentials && { credentials: options.credentials }),
    ...(options.emulatorHost && {
      host: options.emulatorHost,
      ssl: false,
    }),
  });

  /** The session's entry, then that of the session it is a subagent of. */
  const owners = (sessionId: string) => {
    const parent = parentSessionIdOf({ sessionId });
    return [sessionId, ...(parent ? [parent] : [])].map((id) =>
      firestore.collection(SESSIONS_COLLECTION).doc(id),
    );
  };

  return {
    isTranscriptDeleted: async (sessionId) =>
      (await Promise.all(owners(sessionId).map((ref) => ref.get()))).some(
        isDeleted,
      ),
    async upsertSession(write: SessionWrite): Promise<void> {
      const { doc, clearFields, transcriptOnly } = write;
      // `clearFields` (issue #1257) maps to this SDK's own `FieldValue
      // .delete()` — not `firebase-admin/firestore`'s re-export, which
      // `libs/telemetry/src/server/store.ts` uses instead for the same
      // reason that module's own comment explains for `Timestamp`: mixing
      // the two SDKs' sentinel classes on one client risks a cross-chunk
      // `instanceof` failure (#2762). This module is a plain
      // `@google-cloud/firestore` client, so it stays on that package's own
      // `FieldValue` throughout.
      const ref = firestore.collection(SESSIONS_COLLECTION).doc(doc.sessionId);
      await firestore.runTransaction(async (transaction) => {
        const [snapshot, parent] = await Promise.all(
          owners(doc.sessionId).map((owner) => transaction.get(owner)),
        );
        if (!snapshot || isDeleted(snapshot) || (parent && isDeleted(parent)))
          return;
        if (transcriptOnly && snapshot.exists) {
          const { liveness, transcriptArchive } = doc;
          const gone = FieldValue.delete();
          transaction.set(
            ref,
            {
              liveness,
              // An earlier run's addresses do not describe this transcript.
              ...(doc.source === 'issue-agent' &&
              doc.transcriptGcsUri !== undefined
                ? {
                    transcriptGcsUri: doc.transcriptGcsUri,
                    resumeGcsUri: doc.resumeGcsUri ?? gone,
                    renderable: doc.renderable,
                  }
                : {
                    transcriptGcsUri: gone,
                    resumeGcsUri: gone,
                    renderable: gone,
                  }),
              ...(transcriptArchive && { transcriptArchive }),
              blocked: FieldValue.delete(),
              [SESSION_WRITTEN_AT_FIELD]: FieldValue.serverTimestamp(),
            },
            { merge: true },
          );
          return;
        }
        transaction.set(
          ref,
          {
            ...doc,
            spend: sessionSpendForWrite(write, snapshot.data()),
            ...Object.fromEntries(
              clearFields.map((field) => [field, FieldValue.delete()]),
            ),
            [SESSION_WRITTEN_AT_FIELD]: FieldValue.serverTimestamp(),
          },
          { merge: true },
        );
      });
    },
  };
}

/**
 * Fallback store used when no writer credentials are configured (e.g. the
 * standalone bundle smoke test with no GCP access). Logs what it would
 * have written instead of failing outright — consistent with
 * the "fails soft" posture required everywhere else in the watcher.
 */
export function createLogOnlyStore(): SessionStore {
  return {
    isTranscriptDeleted: async () => false,
    async upsertSession(write: SessionWrite): Promise<void> {
      logger.warn(
        `[log-only store] no writer credentials configured; would upsert sessions/${write.doc.sessionId}`,
        { write },
      );
    },
  };
}
