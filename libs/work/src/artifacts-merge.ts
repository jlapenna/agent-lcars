/** One-time merge to one record per artifact (docs/artifacts.md §12). Remove
 * with `tools/merge-artifact-records.mts` once an operator has run it. */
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
  const [winner] = [...records].sort(
    (a, b) =>
      b.data.updatedAt.localeCompare(a.data.updatedAt) ||
      a.id.localeCompare(b.id),
  );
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
  return {
    write: { ...winner.data, id, usedBy: [...usedBy, currentKey] },
    deleteIds: records.map((record) => record.id).filter((old) => old !== id),
  };
}
