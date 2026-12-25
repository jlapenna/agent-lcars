import {
  getFirestoreEmulatorHost,
  getProjectId,
} from '@agent-lcars/util-server';
import {
  AggregateField,
  Firestore,
  Query,
  type QueryDocumentSnapshot,
  Timestamp,
} from '@google-cloud/firestore';
import { App, getApps, initializeApp } from 'firebase-admin/app';
import {
  FieldValue as AdminFieldValue,
  Firestore as AdminFirestore,
  getFirestore as getAdminFirestore,
  Timestamp as AdminTimestamp,
} from 'firebase-admin/firestore';

import {
  activeSinceRangeLowerBound,
  canonicalActiveSince,
  parseSessionDoc,
  SESSION_WRITTEN_AT_FIELD,
} from '../lib/session-doc';
import { sessionSpendForWrite } from '../lib/session-spend';
import {
  SessionDoc,
  SessionRepository,
  SessionSource,
  SessionWrite,
} from '../lib/types';
import { AGENT_TELEMETRY_DATABASE_ID } from './firestore-client';

export const SESSIONS_COLLECTION = 'sessions';

let cachedApp: App | null = null;
let cachedWriterFirestore: AdminFirestore | null = null;

function getOrCreateApp(): App {
  if (cachedApp) {
    return cachedApp;
  }
  const apps = getApps();
  cachedApp = (apps[0] as App) ?? initializeApp({ projectId: getProjectId() });
  return cachedApp;
}

/**
 * Write-side Firestore client for the session store's database — the id that
 * `AGENT_TELEMETRY_DATABASE_ID` names, which is the project's `(default)` in the
 * deployed project (see firestore-client.ts). Used only by `upsertSession` (the
 * CLI `agent-telemetry upsert` command / host watchers). Relies on ambient
 * Application Default Credentials — a
 * WIF-impersonated token for runner sessions, or the
 * `AGENT_TELEMETRY_WRITER_KEY_JSON` key file for host watchers (see
 * infra/terraform/main.tf's `telemetry_writer` resources) — never a
 * credential hardcoded in this module. Distinct from
 * `getAgentTelemetryReaderFirestore` in firestore-client.ts, which runs as
 * the console's own runtime identity read-only and cannot use to write.
 */
export function getAgentTelemetryWriterFirestore(): AdminFirestore {
  if (cachedWriterFirestore) {
    return cachedWriterFirestore;
  }

  const app = getOrCreateApp();
  cachedWriterFirestore = getAdminFirestore(app, AGENT_TELEMETRY_DATABASE_ID);

  const emulatorHost = getFirestoreEmulatorHost();
  if (emulatorHost) {
    cachedWriterFirestore.settings({ host: emulatorHost, ssl: false });
  }

  return cachedWriterFirestore;
}

/**
 * Upserts a session write at `sessions/{sessionId}` in the telemetry
 * database. `expireAt` is written as a Firestore `Timestamp` (not the ISO
 * string `SessionDoc` carries it as) because the collection's TTL policy —
 * see issue #2708 — only recognizes a native Timestamp field.
 *
 * `getAgentTelemetryWriterFirestore` is a `firebase-admin` client, so the
 * `Timestamp` and the `write.clearFields` delete sentinel come from the
 * `firebase-admin/firestore` re-exports (`AdminTimestamp`,
 * `AdminFieldValue`), not from the direct `@google-cloud/firestore` import
 * `listSessionDocs` uses. The SDK validates writes with `instanceof`, so a
 * value must come from the same loaded copy of the package as the client.
 * #2762 ("not a valid Firestore document") hit that for `Timestamp`, and
 * #1257 applied the same rule to `FieldValue`, when Next bundled
 * `@google-cloud/firestore` into server chunks while `firebase-admin` stayed
 * external. The console now externalizes `@google-cloud/firestore` too
 * (apps/console/next.config.js `serverExternalPackages`; `firebase-admin` is
 * on Next's default external list), and both resolve to the same physical
 * package, so the classes are identical today. Taking them from the client's own SDK keeps writes
 * correct regardless of how a consumer bundles the two imports.
 *
 * Takes a {@link SessionWrite}, never a bare `SessionDoc` plus extra
 * arguments — see that type's doc comment in `types.ts` for why a caller
 * cannot describe a write this value doesn't already carry.
 */
export async function upsertSession(write: SessionWrite): Promise<void> {
  const { doc, clearFields } = write;
  const firestore = getAgentTelemetryWriterFirestore();
  const ref = firestore.collection(SESSIONS_COLLECTION).doc(doc.sessionId);
  await firestore.runTransaction(async (transaction) => {
    const snapshot = await transaction.get(ref);
    transaction.set(
      ref,
      {
        ...doc,
        spend: sessionSpendForWrite(write, snapshot.data()),
        ...(doc.expireAt && {
          expireAt: AdminTimestamp.fromDate(new Date(doc.expireAt)),
        }),
        ...Object.fromEntries(
          clearFields.map((field) => [field, AdminFieldValue.delete()]),
        ),
        [SESSION_WRITTEN_AT_FIELD]: AdminFieldValue.serverTimestamp(),
      },
      { merge: true },
    );
  });
}

/**
 * Sets or clears only `expireAt` on an existing session doc -- the write a
 * native work item's lifecycle needs, as opposed to `upsertSession`'s full
 * reduce-then-merge write. `expireAt: null` deletes the field, which keeps
 * the doc out of the collection's Firestore TTL policy entirely (an open
 * item's sessions); an ISO string stamps the horizon (a closed item's
 * sessions). Same `AdminTimestamp` conversion `upsertSession` applies, for
 * the reason its doc comment gives.
 *
 * `.update`, not `.set(..., { merge: true })`: a doc that is already gone
 * (TTL-deleted, or never written) must stay gone rather than be resurrected
 * as a field-less ghost. Resolves `false` in that case, `true` otherwise.
 */
export async function setSessionExpiry(
  sessionId: string,
  expireAt: string | null,
): Promise<boolean> {
  const firestore = getAgentTelemetryWriterFirestore();
  try {
    await firestore
      .collection(SESSIONS_COLLECTION)
      .doc(sessionId)
      .update({
        expireAt:
          expireAt === null
            ? AdminFieldValue.delete()
            : AdminTimestamp.fromDate(new Date(expireAt)),
        [SESSION_WRITTEN_AT_FIELD]: AdminFieldValue.serverTimestamp(),
      });
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/**
 * Session ids of every doc tagged with one of `intentIds` (the orchestrator
 * run ids of one work item), read through the writer client. Unlike the
 * console's read path, which degrades to an empty list, this propagates any
 * read failure: the session-expiry workflow must fail loudly rather than
 * succeed having touched nothing.
 */
export async function sessionIdsForIntents(
  intentIds: readonly string[],
): Promise<string[]> {
  const firestore = getAgentTelemetryWriterFirestore();
  const perIntent = await Promise.all(
    intentIds.map((intentId) =>
      firestore
        .collection(SESSIONS_COLLECTION)
        .where('intentId', '==', intentId)
        .select()
        .get(),
    ),
  );
  return perIntent.flatMap((snapshot) => snapshot.docs.map((doc) => doc.id));
}

/** gRPC NOT_FOUND (5), as the Firestore SDKs report a missing doc. */
function isNotFound(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: unknown }).code === 5
  );
}

/** Default retained result size for dashboard and scoped session readers.
 * Archive consumers explicitly opt into exhaustive streamed results. */
const DEFAULT_LIST_LIMIT = 100;
/** Maximum retained result size for bounded readers. Exhaustive archive
 * reads retain all matches in their selected time window instead. */
export const MAX_LIST_LIMIT = 200;

export interface ListSessionDocsOptions {
  /** Only return sessions with `lastActivityAt` at or after this ISO
   * timestamp. Without it the listing is unbounded - the collection grows
   * by one doc per session forever (200+ within the first weeks of
   * rollout) - so every recurring reader should pass a cutoff. */
  activeSince?: string;
  /** Narrows to one source. Combined with `activeSince` this is a
   * range+equality compound query, requiring a source+lastActivityAt
   * composite index on `sessions`. */
  source?: SessionSource;
  /** Narrows to one repository through the persisted canonical
   * `repo.owner`/`repo.name` map fields (exact match: the writer stores the
   * canonical spelling). Combined with `source` and `activeSince` it needs
   * the source+repo.owner+repo.name+lastActivityAt composite index
   * (`sessions_source_repo_last_activity` in infra/terraform/main.tf). */
  repo?: SessionRepository;
  /** Narrows to one issue-agent session's issue. Combined with
   * `activeSince` this is also a compound query - see the
   * issueNumber+lastActivityAt (and source+issueNumber+lastActivityAt)
   * composite indexes alongside the `source` ones. */
  issueNumber?: number;
  /** Narrows to the sessions of one orchestrator run
   * (`IssueAgentSessionDoc.intentId` -- the join key from a native work
   * item's run to its telemetry). Equality-only, so it composes with
   * `source` without a composite index; add `activeSince` and it becomes a
   * compound query needing an intentId+lastActivityAt index, which is why
   * the work API's session join deliberately passes no cutoff -- a run's
   * session set is bounded by the run itself. */
  intentId?: string;
  /** Caps the number of docs returned (post-sort, newest activity first).
   * Clamped to [1, {@link MAX_LIST_LIMIT}]; defaults to
   * {@link DEFAULT_LIST_LIMIT} when omitted. */
  limit?: number;
  /** Retain every matching session for archive rows and aggregate totals.
   * The query is still streamed, with SDK backpressure; callers should supply
   * activeSince to bound the time window. Overrides limit. */
  exhaustive?: boolean;
}

/** A stored session document as a {@link SessionDoc}: the native `expireAt`
 * Timestamp becomes the ISO string the type carries, and the
 * `writtenAt` storage stamp is dropped. */
function sessionFromStored(stored: Record<string, unknown>): SessionDoc {
  const { [SESSION_WRITTEN_AT_FIELD]: _writtenAt, ...data } = stored;
  const expireAt = data['expireAt'];
  return parseSessionDoc({
    ...data,
    ...(expireAt instanceof Timestamp && {
      expireAt: expireAt.toDate().toISOString(),
    }),
  });
}

function readSessionSnapshot(snapshot: QueryDocumentSnapshot): SessionDoc {
  return sessionFromStored(snapshot.data());
}

/** Sum of the indexed `spend.tokens` over sessions active at or after
 * `activeSince`: one aggregation instead of reading every session in the
 * window. Served by the `lastActivityAt` + `spend.tokens` composite index.
 * The bound is the second-precision prefix `listSessionDocs` also uses, and
 * sessions without a stored `spend` are not counted (docs/cost-ledger.md). */
export async function sumSessionTokensActiveSince(
  firestore: Firestore,
  activeSince: string,
): Promise<number> {
  const snapshot = await firestore
    .collection(SESSIONS_COLLECTION)
    .where('lastActivityAt', '>=', activeSinceRangeLowerBound(activeSince))
    .aggregate({ tokens: AggregateField.sum('spend.tokens') })
    .get();
  return snapshot.data().tokens;
}

/** Session documents written at or after `since`, with the time the read
 * observed. Every commit at or before `readTime` is reflected, so passing
 * it back as the next `since` misses no write. Served by the automatic
 * single-field `writtenAt` index. */
export async function listSessionDocsWrittenSince(
  firestore: Firestore,
  since: Timestamp,
): Promise<{ docs: SessionDoc[]; readTime: Timestamp }> {
  const snapshot = await firestore
    .collection(SESSIONS_COLLECTION)
    .where(SESSION_WRITTEN_AT_FIELD, '>=', since)
    .get();
  return {
    docs: snapshot.docs.map(readSessionSnapshot),
    readTime: snapshot.readTime,
  };
}

/** Firestore's maximum number of values in one `in` filter. */
const IN_FILTER_MAX = 30;

/**
 * The session docs of the given runs (`IssueAgentSessionDoc.runId`), read by
 * key. A page joins telemetry to the few dozen runs it renders; listing the
 * activity window instead reads every session in it (hundreds a day). The
 * automatic single-field `runId` index serves the `in` filter, so this needs
 * no composite index. A run can hold several sessions (one per provider
 * session, including subagents); every one is returned.
 */
export async function listSessionDocsByRunIds(
  firestore: Firestore,
  runIds: Iterable<string>,
  options: { limitPerChunk?: number } = {},
): Promise<SessionDoc[]> {
  const unique = [...new Set(runIds)];
  const chunks: string[][] = [];
  for (let start = 0; start < unique.length; start += IN_FILTER_MAX) {
    chunks.push(unique.slice(start, start + IN_FILTER_MAX));
  }
  const collection = firestore.collection(SESSIONS_COLLECTION);
  const pages = await Promise.all(
    chunks.map(async (chunk) => {
      const docs: SessionDoc[] = [];
      const query = collection.where('runId', 'in', chunk);
      const limit = options.limitPerChunk;
      const snapshots = (limit === undefined
        ? query
        : query.limit(limit)
      ).stream() as unknown as AsyncIterable<QueryDocumentSnapshot>;
      for await (const snapshot of snapshots) {
        docs.push(readSessionSnapshot(snapshot));
        if (docs.length === limit)
          throw new Error('Run session read reached its limit');
      }
      return docs;
    }),
  );
  return pages.flat();
}

/**
 * Lists session docs in the session store's database — the id that
 * `AGENT_TELEMETRY_DATABASE_ID` names, which is `(default)` in the deployed
 * project — newest activity first. Read-only by design (the console's SA cannot
 * write - see
 * firestore-client.ts); callers narrow by `liveness` themselves (not a
 * stored/queryable field in the sense that matters here - see
 * `displayLiveness`, which recomputes it at read time).
 */
export async function listSessionDocs(
  firestore: Firestore,
  options: ListSessionDocsOptions = {},
): Promise<SessionDoc[]> {
  const collection = firestore.collection(SESSIONS_COLLECTION);
  // The range bound is deliberately wider than the cutoff: stored UTC ISO
  // spellings do not all carry the same fractional precision, so a canonical
  // `…ss.500Z` bound would miss an `…ssZ` doc that sorts after it as text even
  // though its instant is earlier. Widen to the second's prefix and decide
  // membership by parsed instant below,
  // so the coverage dry run and the reader see exactly the same sessions.
  // source/issueNumber/intentId remain plain equality filters; composing any of
  // them with the range filter needs the composite indexes documented above.
  const activeSinceMs = options.activeSince
    ? Date.parse(canonicalActiveSince(options.activeSince))
    : undefined;
  let query: Query = collection;
  if (options.activeSince) {
    query = query.where(
      'lastActivityAt',
      '>=',
      activeSinceRangeLowerBound(options.activeSince),
    );
  }
  if (options.source) {
    query = query.where('source', '==', options.source);
  }
  if (options.repo !== undefined) {
    query = query
      .where('repo.owner', '==', options.repo.owner)
      .where('repo.name', '==', options.repo.name);
  }
  if (options.issueNumber !== undefined) {
    query = query.where('issueNumber', '==', options.issueNumber);
  }
  if (options.intentId !== undefined) {
    query = query.where('intentId', '==', options.intentId);
  }
  const limit = Math.min(
    Math.max(1, options.limit ?? DEFAULT_LIST_LIMIT),
    MAX_LIST_LIMIT,
  );
  const docs: SessionDoc[] = [];
  // Keep the existing query and indexes: taking the newest page with a new
  // orderBy would require new composite indexes for scoped session joins.
  // The SDK streams QueryDocumentSnapshots, despite its generic Node stream
  // iterator type. Backpressure avoids retaining an all-document snapshot.
  const snapshots =
    query.stream() as unknown as AsyncIterable<QueryDocumentSnapshot>;
  for await (const snapshot of snapshots) {
    const doc = readSessionSnapshot(snapshot);
    if (activeSinceMs !== undefined) {
      const activityMs = Date.parse(doc.lastActivityAt);
      if (!Number.isFinite(activityMs) || activityMs < activeSinceMs) {
        continue;
      }
    }
    if (options.exhaustive) {
      docs.push(doc);
      continue;
    }
    // Stable descending insertion keeps at most the requested page. Equal
    // activity clocks retain query order, matching the previous stable sort.
    let low = 0;
    let high = docs.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (docs[middle]!.lastActivityAt.localeCompare(doc.lastActivityAt) >= 0)
        low = middle + 1;
      else high = middle;
    }
    if (low < limit) {
      docs.splice(low, 0, doc);
      if (docs.length > limit) docs.pop();
    }
  }
  if (options.exhaustive)
    docs.sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt));
  return docs;
}

/**
 * Fetches a single session doc by id, or `undefined` if it doesn't exist
 * (never throws for a missing doc - only for a real Firestore failure, left
 * to the caller). Powers the /sessions/[id] detail page.
 */
export async function getSessionDoc(
  firestore: Firestore,
  sessionId: string,
): Promise<SessionDoc | undefined> {
  const snapshot = await firestore
    .collection(SESSIONS_COLLECTION)
    .doc(sessionId)
    .get();
  if (!snapshot.exists) {
    return undefined;
  }
  const data = snapshot.data();
  if (!data) {
    return undefined;
  }
  return sessionFromStored(data);
}

/**
 * The session docs with these ids, in one batched read; ids with no doc are
 * left out. A real Firestore failure is left to the caller.
 */
export async function getSessionDocsByIds(
  firestore: Firestore,
  sessionIds: readonly string[],
): Promise<SessionDoc[]> {
  if (sessionIds.length === 0) return [];
  const collection = firestore.collection(SESSIONS_COLLECTION);
  const snapshots = await firestore.getAll(
    ...sessionIds.map((sessionId) => collection.doc(sessionId)),
  );
  return snapshots.flatMap((snapshot) => {
    const data = snapshot.data();
    return data ? [sessionFromStored(data)] : [];
  });
}

/** @internal Reset cached clients for testing only. */
export function _resetForTesting(): void {
  cachedApp = null;
  cachedWriterFirestore = null;
}
