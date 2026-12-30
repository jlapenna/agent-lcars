import 'server-only';

import { logger } from '@agent-lcars/logging';
import { taskKey, type VersionedTask } from '@agent-lcars/orchestrator';
import type { SessionDoc } from '@agent-lcars/telemetry';
import {
  artifactFeedbackKey,
  type ArtifactListing,
  type ArtifactOwner,
  type ArtifactSummary,
  hasNewFeedback,
  isPublicArtifact,
  type StoredArtifactRecord,
  storedWorkPayloadSchema,
  toArtifactSummary,
} from '@agent-lcars/work';

import {
  type ArtifactListingDeps,
  toArtifactListings,
} from './artifacts-listing';
import type { ArtifactStore } from './artifacts-store';

export const ARTIFACTS_PAGE_SIZE = 30;

/** An artifact with the title of the session or Work that owns it. */
export type OwnedArtifact<T extends ArtifactSummary = ArtifactSummary> = T & {
  readonly ownerTitle?: string;
};

export interface ArtifactsPageDeps extends ArtifactListingDeps {
  readonly store: Pick<ArtifactStore, 'listAll'>;
  readonly getSessionDocs: (ids: readonly string[]) => Promise<SessionDoc[]>;
  readonly readTasks: (
    ids: readonly { workId: string }[],
  ) => Promise<ReadonlyMap<string, VersionedTask>>;
}

export interface ArtifactsPageQuery {
  readonly newFeedback?: boolean;
  readonly provider?: string;
  readonly publicOnly?: boolean;
  /** How many artifacts without new feedback to show. */
  readonly show: number;
}

export interface ArtifactsPage {
  /** Rows with new feedback, those nobody is listening to first. */
  readonly fresh: readonly OwnedArtifact<ArtifactListing>[];
  /** The newest of the others. */
  readonly quiet: readonly OwnedArtifact[];
  readonly quietTotal: number;
  /** Totals over every artifact, whatever the filters. */
  readonly counts: { readonly newFeedback: number; readonly public: number };
  readonly providers: readonly string[];
}

/** Whether a tool that reports feedback has some no agent has answered. */
function isFresh(record: StoredArtifactRecord): boolean {
  return (
    hasNewFeedback(record) && artifactFeedbackKey(record.watchKey) !== undefined
  );
}

function newestFirst(a: ArtifactSummary, b: ArtifactSummary): number {
  return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}

/** A title is a detail: without it the row still names the repository. */
async function ownerTitles(
  owners: readonly ArtifactOwner[],
  deps: ArtifactsPageDeps,
): Promise<(owner: ArtifactOwner) => string | undefined> {
  const sessionIds = new Set<string>();
  const workIds = new Set<string>();
  for (const owner of owners) {
    if (owner.kind === 'session') sessionIds.add(owner.sessionId);
    if (owner.kind === 'work') workIds.add(owner.workId);
  }
  const unread = (error: unknown) => {
    logger.error('agent-lcars: artifact owner titles unavailable:', error);
    return undefined;
  };
  const [docs, tasks] = await Promise.all([
    deps.getSessionDocs([...sessionIds]).catch(unread),
    deps.readTasks([...workIds].map((workId) => ({ workId }))).catch(unread),
  ]);
  const sessions = new Map(docs?.map((doc) => [doc.sessionId, doc.title]));
  const works = new Map(
    [...(tasks ?? [])].map(([key, { task }]) => [
      key,
      storedWorkPayloadSchema.safeParse(task.work).data?.spec.title,
    ]),
  );
  return (owner) => {
    switch (owner.kind) {
      case 'session':
        return sessions.get(owner.sessionId);
      case 'work':
        return works.get(taskKey({ workId: owner.workId }));
      case 'github':
        return `#${owner.issue}`;
    }
  };
}

/** What the Artifacts page draws (docs/console-ia/destinations.md). */
export async function readArtifactsPage(
  deps: ArtifactsPageDeps,
  query: ArtifactsPageQuery,
): Promise<ArtifactsPage> {
  const records = await deps.store.listAll();
  const matching = records
    .filter(
      (record) =>
        (!query.newFeedback || isFresh(record)) &&
        (query.provider === undefined || record.provider === query.provider) &&
        (!query.publicOnly || isPublicArtifact(record)),
    )
    .sort(newestFirst);
  const freshRecords = matching.filter(isFresh);
  const rest = matching.filter((record) => !isFresh(record));
  const shown = rest.slice(0, query.show);
  const [listings, titleOf] = await Promise.all([
    toArtifactListings(freshRecords, deps),
    ownerTitles(
      [...freshRecords, ...shown].map((record) => record.owner),
      deps,
    ),
  ]);
  const owned = <T extends ArtifactSummary>(artifact: T): OwnedArtifact<T> => ({
    ...artifact,
    ownerTitle: titleOf(artifact.owner),
  });
  return {
    fresh: listings
      .map(owned)
      .sort(
        (a, b) =>
          Number(b.listening === 'none') - Number(a.listening === 'none'),
      ),
    quiet: shown.map((record) => owned(toArtifactSummary(record))),
    quietTotal: rest.length,
    counts: {
      newFeedback: records.filter(isFresh).length,
      public: records.filter(isPublicArtifact).length,
    },
    providers: [...new Set(records.map((record) => record.provider))].sort(),
  };
}
