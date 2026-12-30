/** One-time merge to one record per artifact (docs/artifacts.md §12). Remove
 * with the Console's `artifacts-merge-runner.ts` once it has finished in
 * production. */
import {
  type ArtifactRecord,
  artifactRecordId,
  jobUsedByKey,
  MAX_ARTIFACT_USED_BY,
  ownerIdentityKey,
} from './artifacts';

export interface StoredArtifact {
  readonly id: string;
  /** A record written before the merge has no `usedBy`. */
  readonly data: Omit<ArtifactRecord, 'usedBy'> & {
    readonly usedBy?: readonly string[];
  };
}

export interface ArtifactMergePlan {
  readonly write: ArtifactRecord;
  readonly deleteIds: readonly string[];
}

/** What to change for the records of one `uri`; undefined when merged. */
export function planArtifactMerge(
  records: readonly StoredArtifact[],
): ArtifactMergePlan | undefined {
  // A passive capture never takes over, so it wins only when alone.
  const passive = ({ data }: StoredArtifact) =>
    Number(data.source === 'hook-passive');
  const ranked = [...records].sort(
    (a, b) =>
      passive(a) - passive(b) ||
      b.data.updatedAt.localeCompare(a.data.updatedAt) ||
      a.id.localeCompare(b.id),
  );
  const [winner] = ranked;
  if (winner === undefined) return undefined;
  const id = artifactRecordId(winner.data.uri);
  if (
    records.length === 1 &&
    winner.id === id &&
    winner.data.usedBy !== undefined
  ) {
    return undefined;
  }
  const currentKey = ownerIdentityKey(winner.data.owner);
  // Oldest first, so a full list keeps the most recent keys.
  const keys = [...records]
    .sort((a, b) => a.data.updatedAt.localeCompare(b.data.updatedAt))
    .flatMap(({ data }) => [
      ...(data.usedBy ?? []),
      ownerIdentityKey(data.owner),
      ...(data.jobOccurrence === undefined
        ? []
        : [jobUsedByKey(data.jobOccurrence)]),
    ]);
  const usedBy = [...new Set(keys.reverse())]
    .filter((key) => key !== currentKey)
    .slice(0, MAX_ARTIFACT_USED_BY - 1)
    .reverse();
  // Older records fill only what the winner lacks.
  const data = ranked.reduceRight(
    (merged, record) => ({ ...merged, ...record.data }),
    winner.data,
  );
  // The latest publish owns the manifest, even an empty one (a Markdown-only
  // replace). A record already in the new shape carries an inherited manifest.
  const published = (
    ranked.find(
      ({ data }) =>
        data.source === 'cli' ||
        (data.usedBy !== undefined && data.files.length > 0),
    ) ?? ranked.find(({ data }) => data.files.length > 0)
  )?.data;
  if (winner.data.jobOccurrence === undefined) delete data.jobOccurrence;
  // The scope is fixed at creation: the oldest record's, even when absent.
  const [oldest] = [...records].sort((a, b) =>
    a.data.createdAt.localeCompare(b.data.createdAt),
  );
  if (oldest?.data.repository === undefined) delete data.repository;
  return {
    write: {
      ...data,
      ...(oldest?.data.repository !== undefined && {
        repository: oldest.data.repository,
      }),
      ...(published && {
        files: published.files,
        totalFiles: published.totalFiles,
      }),
      owner: winner.data.owner,
      createdAt: records.map((record) => record.data.createdAt).sort()[0],
      id,
      usedBy: [...usedBy, currentKey],
    },
    deleteIds: records.map((record) => record.id).filter((old) => old !== id),
  };
}
