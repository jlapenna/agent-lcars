import 'server-only';

import {
  artifactFeedbackKey,
  type ArtifactListing,
  canonicalWatchKey,
  DEFAULT_ARTIFACT_LIST_LIMIT,
  hasNewFeedback,
  isPendingSubscription,
  isPendingSubscriptionExpired,
  type StoredArtifactRecord,
  toArtifactSummary,
} from '@agent-lcars/work';

import type { AgentEventSubscriptionStore } from './agent-event-store';
import type { ArtifactStore } from './artifacts-store';

export type OutlineDocumentReader = (
  documentId: string,
) => Promise<{ readonly agentCreated: boolean } | undefined>;

export interface ArtifactListingDeps {
  readonly subscriptions: Pick<AgentEventSubscriptionStore, 'listForKey'>;
  readonly outlineDocument: OutlineDocumentReader;
  readonly now: () => Date;
}

async function listeningState(
  watchKey: string | undefined,
  deps: ArtifactListingDeps,
): Promise<ArtifactListing['listening']> {
  const key = watchKey === undefined ? undefined : canonicalWatchKey(watchKey);
  if (key === undefined) return 'none';
  const subscriptions = await deps.subscriptions.listForKey(key);
  if (subscriptions.some((s) => !isPendingSubscription(s))) return 'watching';
  const now = deps.now().getTime();
  return subscriptions.some((s) => !isPendingSubscriptionExpired(s, now))
    ? 'pending'
    : 'none';
}

async function feedbackState(
  record: StoredArtifactRecord,
  deps: ArtifactListingDeps,
): Promise<ArtifactListing['feedback']> {
  const key = artifactFeedbackKey(record.watchKey);
  if (key === undefined) return 'not-reported';
  if (hasNewFeedback(record)) return 'new';
  // LCARS reports nothing for a document no agent created.
  if (key.startsWith('outline:doc:')) {
    const document = await deps.outlineDocument(
      key.slice('outline:doc:'.length),
    );
    if (document?.agentCreated === false) return 'not-reported';
  }
  return 'none';
}

/** Adds what §8.1 reads at request time; nothing here is stored. */
export function toArtifactListings(
  records: readonly StoredArtifactRecord[],
  deps: ArtifactListingDeps,
): Promise<ArtifactListing[]> {
  return Promise.all(
    records.map(async (record) => {
      const [feedback, listening] = await Promise.all([
        feedbackState(record, deps),
        listeningState(record.watchKey, deps),
      ]);
      return { ...toArtifactSummary(record), feedback, listening };
    }),
  );
}

export interface ArtifactPageQuery {
  readonly visible?: (record: StoredArtifactRecord) => boolean;
  readonly newFeedback?: boolean;
  readonly provider?: string;
  readonly publicOnly?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
}

export interface ArtifactPage {
  readonly artifacts: ArtifactListing[];
  readonly next?: string;
  /** The tools among every visible record, for the tool filter. */
  readonly providers: string[];
}

type Position = readonly [fresh: number, updatedAt: string, id: string];

function position(record: StoredArtifactRecord): Position {
  return [Number(hasNewFeedback(record)), record.updatedAt, record.id];
}

/** New feedback first, then most recently updated. */
function compare(a: Position, b: Position): number {
  return b[0] - a[0] || b[1].localeCompare(a[1]) || a[2].localeCompare(b[2]);
}

function decodeCursor(cursor: string): Position | undefined {
  try {
    const value: unknown = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    );
    if (
      Array.isArray(value) &&
      typeof value[0] === 'number' &&
      typeof value[1] === 'string' &&
      typeof value[2] === 'string'
    ) {
      return [value[0], value[1], value[2]];
    }
  } catch {
    // Not a cursor this list issued.
  }
  return undefined;
}

/** One page of every artifact; undefined for a cursor it did not issue. */
export async function listAllArtifacts(
  deps: ArtifactListingDeps & {
    readonly store: Pick<ArtifactStore, 'listAll'>;
  },
  query: ArtifactPageQuery,
): Promise<ArtifactPage | undefined> {
  const after =
    query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  if (query.cursor !== undefined && after === undefined) return undefined;
  const visible = (await deps.store.listAll()).filter(
    (record) => query.visible?.(record) ?? true,
  );
  const matching = visible
    .filter(
      (record) =>
        (!query.newFeedback || hasNewFeedback(record)) &&
        (query.provider === undefined || record.provider === query.provider) &&
        // Step 3 adds artifacts that have a public copy.
        (!query.publicOnly || record.provider === 'public') &&
        (after === undefined || compare(after, position(record)) < 0),
    )
    .sort((a, b) => compare(position(a), position(b)));
  const limit = query.limit ?? DEFAULT_ARTIFACT_LIST_LIMIT;
  const page = matching.slice(0, limit);
  const last = page.at(-1);
  return {
    artifacts: await toArtifactListings(page, deps),
    ...(matching.length > page.length &&
      last !== undefined && {
        next: Buffer.from(JSON.stringify(position(last))).toString('base64url'),
      }),
    providers: [...new Set(visible.map((record) => record.provider))].sort(),
  };
}
