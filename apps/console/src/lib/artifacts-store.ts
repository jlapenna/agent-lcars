import 'server-only';

import { isDeepStrictEqual } from 'node:util';

import { required } from '@agent-lcars/util-server';
import {
  type ArtifactOwner,
  type ArtifactRecord,
  artifactRecordByteLength,
  artifactRecordId,
  type ArtifactSummary,
  type ArtifactUpsertInput,
  DEFAULT_ARTIFACT_LIST_LIMIT,
  jobUsedByKey,
  MAX_ARTIFACT_LIST_LIMIT,
  MAX_ARTIFACT_RECORD_BYTES,
  MAX_ARTIFACT_USED_BY,
  MAX_ARTIFACTS_PER_GITHUB_ANCHOR,
  MAX_ARTIFACTS_PER_SESSION,
  MAX_ARTIFACTS_PER_WORK,
  ownerIdentityKey,
  toArtifactSummary,
} from '@agent-lcars/work';
import { Firestore } from '@google-cloud/firestore';

export const ARTIFACTS_COLLECTION = 'artifacts';

export class ArtifactLimitError extends Error {
  override name = 'ArtifactLimitError';
}

export class ArtifactTooLargeError extends Error {
  override name = 'ArtifactTooLargeError';
}

export class ArtifactForbiddenError extends Error {
  override name = 'ArtifactForbiddenError';
}

export interface UpsertArtifactParams {
  readonly input: ArtifactUpsertInput;
  /** The caller. It becomes current unless this is a passive capture. */
  readonly owner: ArtifactOwner;
  readonly repository?: string;
  /** A dispatched run's write, refused unless `runMayUpdate`. */
  readonly dispatchedRun?: boolean;
  readonly now: Date;
}

export interface ArtifactStore {
  upsert(params: UpsertArtifactParams): Promise<ArtifactRecord>;
  get(id: string): Promise<ArtifactRecord | undefined>;
  /** Artifacts `key` (see `usedBy`) worked on, newest first. */
  listUsedBy(key: string, limit?: number): Promise<ArtifactSummary[]>;
}

/** A run may update (and read by id) a record of its own repository, or one
 * its owner already used. */
export function runMayUpdate(
  record: Pick<ArtifactRecord, 'repository' | 'usedBy'>,
  ownerKey: string,
  repository: string | undefined,
): boolean {
  return (
    record.usedBy.includes(ownerKey) ||
    (repository !== undefined &&
      record.repository?.toLowerCase() === repository.toLowerCase())
  );
}

function clampLimit(limit: number | undefined): number {
  if (limit === undefined) return DEFAULT_ARTIFACT_LIST_LIMIT;
  return Math.max(1, Math.min(MAX_ARTIFACT_LIST_LIMIT, Math.trunc(limit)));
}

function ownerCap(owner: ArtifactOwner): number {
  switch (owner.kind) {
    case 'session':
      return MAX_ARTIFACTS_PER_SESSION;
    case 'work':
      return MAX_ARTIFACTS_PER_WORK;
    case 'github':
      return MAX_ARTIFACTS_PER_GITHUB_ANCHOR;
  }
}

function assertUnderCap(owner: ArtifactOwner, count: number): void {
  const cap = ownerCap(owner);
  if (count >= cap) {
    throw new ArtifactLimitError(
      `Artifact limit (${cap}) reached for ${ownerIdentityKey(owner)}`,
    );
  }
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) result[key] = value;
  }
  return result as T;
}

function normalizeOwner(owner: ArtifactOwner): ArtifactOwner {
  if (owner.kind === 'github') {
    return {
      kind: 'github',
      repo: owner.repo.toLowerCase(),
      issue: owner.issue,
      latestRunId: owner.latestRunId,
    };
  }
  if (owner.kind === 'work') {
    return stripUndefined({
      kind: 'work' as const,
      workId: owner.workId,
      latestRunId: owner.latestRunId,
      jobOccurrence: owner.jobOccurrence,
    });
  }
  return {
    kind: 'session',
    host: owner.host.toLowerCase(),
    sessionId: owner.sessionId,
  };
}

/** Appends the caller's keys, dropping the oldest ones that are not the
 * current owner's when the list is full. */
function addUsedBy(
  usedBy: readonly string[],
  caller: ArtifactOwner,
  currentKey: string,
): string[] {
  const added = [
    ownerIdentityKey(caller),
    ...(caller.kind === 'work' && caller.jobOccurrence !== undefined
      ? [jobUsedByKey(caller.jobOccurrence)]
      : []),
  ];
  const next = [...usedBy.filter((key) => !added.includes(key)), ...added];
  while (next.length > MAX_ARTIFACT_USED_BY) {
    next.splice(
      next.findIndex((key) => key !== currentKey),
      1,
    );
  }
  return next;
}

/** What an explicit registration that uploads nothing leaves as stored. */
function registeredFields(
  input: ArtifactUpsertInput,
  existing: ArtifactRecord | undefined,
) {
  const { watch: _watch, ...fields } = input;
  if (existing === undefined || input.source !== 'register') return fields;
  return {
    ...fields,
    viewer: input.viewer ?? existing.viewer,
    displayName: input.displayName ?? existing.displayName,
    viewerUrl: input.viewerUrl ?? existing.viewerUrl,
    watchKey: input.watchKey ?? existing.watchKey,
    contentSha256: input.contentSha256 ?? existing.contentSha256,
    remoteRevision: input.remoteRevision ?? existing.remoteRevision,
    ...(input.files.length === 0 && input.totalFiles === 0
      ? { files: existing.files, totalFiles: existing.totalFiles }
      : {}),
  };
}

function buildRecord(
  params: UpsertArtifactParams,
  existing: ArtifactRecord | undefined,
): { record: ArtifactRecord; unchanged: boolean } {
  const caller = params.owner;
  const callerKey = ownerIdentityKey(caller);
  if (
    existing !== undefined &&
    params.dispatchedRun &&
    !runMayUpdate(existing, callerKey, params.repository)
  ) {
    throw new ArtifactForbiddenError(
      'This artifact belongs to another repository and this run has not used it',
    );
  }
  const nowIso = params.now.toISOString();
  let record: ArtifactRecord;
  if (existing !== undefined && params.input.source === 'hook-passive') {
    record = {
      ...existing,
      usedBy: addUsedBy(
        existing.usedBy,
        caller,
        ownerIdentityKey(existing.owner),
      ),
    };
  } else {
    const fields = registeredFields(params.input, existing);
    const revision =
      existing === undefined
        ? 1
        : fields.contentSha256 !== undefined &&
            fields.contentSha256 !== existing.contentSha256
          ? existing.revision + 1
          : existing.revision;
    record = stripUndefined({
      ...fields,
      id: artifactRecordId(fields.uri),
      revision,
      files: fields.files.map((entry) => stripUndefined({ ...entry })),
      owner: caller,
      usedBy: addUsedBy(existing?.usedBy ?? [], caller, callerKey),
      jobOccurrence: caller.kind === 'work' ? caller.jobOccurrence : undefined,
      // Fixed at creation, even when absent: a later caller never widens who
      // can read the retained files.
      repository:
        existing === undefined ? params.repository : existing.repository,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: existing?.updatedAt ?? nowIso,
    });
  }
  if (existing !== undefined && isDeepStrictEqual(record, existing)) {
    return { record: existing, unchanged: true };
  }
  // A passive capture changes only `usedBy`, so it never reorders lists.
  if (existing === undefined || params.input.source !== 'hook-passive') {
    record = { ...record, updatedAt: nowIso };
  }

  if (artifactRecordByteLength(record) > MAX_ARTIFACT_RECORD_BYTES) {
    throw new ArtifactTooLargeError(
      `Artifact record exceeds ${MAX_ARTIFACT_RECORD_BYTES} UTF-8 bytes`,
    );
  }
  return { record, unchanged: false };
}

function newestFirst(
  records: ArtifactRecord[],
  limit: number | undefined,
): ArtifactSummary[] {
  return records
    .sort(
      (a, b) =>
        b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
    )
    .slice(0, clampLimit(limit))
    .map(toArtifactSummary);
}

export class FirestoreArtifactStore implements ArtifactStore {
  constructor(private readonly firestore: () => Firestore) {}

  private collection() {
    return this.firestore().collection(ARTIFACTS_COLLECTION);
  }

  private usedByQuery(key: string) {
    return this.collection().where('usedBy', 'array-contains', key);
  }

  async upsert(params: UpsertArtifactParams): Promise<ArtifactRecord> {
    const owner = normalizeOwner(params.owner);
    const ownerKey = ownerIdentityKey(owner);
    const ref = this.collection().doc(artifactRecordId(params.input.uri));

    return this.firestore().runTransaction(async (tx) => {
      const existingSnap = await tx.get(ref);
      const existing = existingSnap.exists
        ? (existingSnap.data() as ArtifactRecord)
        : undefined;
      const { record, unchanged } = buildRecord({ ...params, owner }, existing);
      if (!existing?.usedBy.includes(ownerKey)) {
        const counted = await tx.get(this.usedByQuery(ownerKey).count());
        assertUnderCap(owner, counted.data().count);
      }
      if (!unchanged) {
        tx.set(ref, record);
      }
      return record;
    });
  }

  async get(id: string): Promise<ArtifactRecord | undefined> {
    const snap = await this.collection().doc(id).get();
    return snap.exists ? (snap.data() as ArtifactRecord) : undefined;
  }

  async listUsedBy(key: string, limit?: number): Promise<ArtifactSummary[]> {
    // The per-owner caps bound the result, so it is sorted here and needs no
    // composite index.
    const snap = await this.usedByQuery(key).get();
    return newestFirst(
      snap.docs.map((doc) => doc.data() as ArtifactRecord),
      limit,
    );
  }
}

export class MemoryArtifactStore implements ArtifactStore {
  readonly documents = new Map<string, ArtifactRecord>();

  private usedByRecords(key: string): ArtifactRecord[] {
    return [...this.documents.values()].filter((doc) =>
      doc.usedBy.includes(key),
    );
  }

  async upsert(params: UpsertArtifactParams): Promise<ArtifactRecord> {
    const owner = normalizeOwner(params.owner);
    const ownerKey = ownerIdentityKey(owner);
    const id = artifactRecordId(params.input.uri);
    const existing = this.documents.get(id);
    const { record, unchanged } = buildRecord({ ...params, owner }, existing);
    if (!existing?.usedBy.includes(ownerKey)) {
      assertUnderCap(owner, this.usedByRecords(ownerKey).length);
    }
    if (!unchanged) {
      this.documents.set(id, structuredClone(record));
    }
    return structuredClone(record);
  }

  async get(id: string): Promise<ArtifactRecord | undefined> {
    const found = this.documents.get(id);
    return found === undefined ? undefined : structuredClone(found);
  }

  async listUsedBy(key: string, limit?: number): Promise<ArtifactSummary[]> {
    return newestFirst(structuredClone(this.usedByRecords(key)), limit);
  }
}

let firestore: Firestore | undefined;
export function artifactsFirestore(): Firestore {
  return (firestore ??= new Firestore({
    projectId: required('PROJECT_ID'),
    databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
  }));
}
export const artifactStore: ArtifactStore = new FirestoreArtifactStore(
  artifactsFirestore,
);
