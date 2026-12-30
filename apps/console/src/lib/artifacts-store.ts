import 'server-only';

import { isDeepStrictEqual } from 'node:util';

import { required } from '@agent-lcars/util-server';
import {
  type ArtifactMarks,
  type ArtifactOwner,
  type ArtifactRecord,
  artifactRecordByteLength,
  artifactRecordId,
  type ArtifactSummary,
  type ArtifactUpsertInput,
  canonicalWatchKey,
  DEFAULT_ARTIFACT_LIST_LIMIT,
  jobUsedByKey,
  MAX_ARTIFACT_LIST_LIMIT,
  MAX_ARTIFACT_RECORD_BYTES,
  MAX_ARTIFACT_USED_BY,
  MAX_ARTIFACTS_PER_GITHUB_ANCHOR,
  MAX_ARTIFACTS_PER_SESSION,
  MAX_ARTIFACTS_PER_WORK,
  ownerIdentityKey,
  planArtifactMerge,
  type StoredArtifact,
  type StoredArtifactRecord,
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

export interface UpsertArtifactResult {
  readonly record: ArtifactRecord;
  /** The key the record held before this write: the only watch it may end. */
  readonly priorWatchKey?: string;
}

export interface ArtifactStore {
  upsert(params: UpsertArtifactParams): Promise<UpsertArtifactResult>;
  /** `uri` lets a record the sweep has not reached be found (§12). */
  get(id: string, uri?: string): Promise<StoredArtifactRecord | undefined>;
  /** Artifacts `key` (see `usedBy`) worked on, newest first. */
  listUsedBy(key: string, limit?: number): Promise<ArtifactSummary[]>;
  /** `listUsedBy` with the marks a listing needs. */
  recordsUsedBy(key: string, limit?: number): Promise<StoredArtifactRecord[]>;
  /** Every record, for the Artifacts list (§8.1). */
  listAll(): Promise<StoredArtifactRecord[]>;
  /** Moves `mark` forward to `at` on every record watching the object key
   * `watchKey`, however its address is spelled. */
  markActivity(
    watchKey: string,
    mark: keyof ArtifactMarks,
    at: string,
  ): Promise<void>;
  /** Records `holder` owns, including ones the §12 merge has not reached. */
  listOwnedBy(holder: WatchHolder): Promise<OwnedArtifact[]>;
}

export type WatchHolder =
  | { readonly kind: 'session'; readonly sessionId: string }
  | { readonly kind: 'work'; readonly workId: string };

export type OwnedArtifact = Pick<ArtifactRecord, 'id' | 'owner' | 'watchKey'>;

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

/** An address with options is kept as sent, because the publisher subscribes
 * with the stored value. */
function storedWatchKey(watchKey: string | undefined): string | undefined {
  if (watchKey === undefined || watchKey.includes('?')) return watchKey;
  return canonicalWatchKey(watchKey) ?? watchKey;
}

/** The schemes of the addresses that differ from their object key. */
const WATCH_ADDRESS_PREFIXES = ['lcars://', 'https://'];

function watches(
  record: Pick<ArtifactRecord, 'watchKey'>,
  key: string,
): boolean {
  return (
    record.watchKey !== undefined && canonicalWatchKey(record.watchKey) === key
  );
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
    contentSha256: input.contentSha256 ?? existing.contentSha256,
    remoteRevision: input.remoteRevision ?? existing.remoteRevision,
    ...(input.files.length === 0 && input.totalFiles === 0
      ? { files: existing.files, totalFiles: existing.totalFiles }
      : {}),
  };
}

function buildRecord(
  params: UpsertArtifactParams,
  existing: StoredArtifactRecord | undefined,
): { record: StoredArtifactRecord; unchanged: boolean } {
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
  let record: StoredArtifactRecord;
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
      // Fixed once set, so a caller cannot point a handoff at another watch.
      watchKey: existing?.watchKey ?? storedWatchKey(fields.watchKey),
      feedbackAt: existing?.feedbackAt,
      repliedAt: publishedNewVersion(params.input, existing)
        ? later(existing?.repliedAt, nowIso)
        : existing?.repliedAt,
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
  records: StoredArtifactRecord[],
  limit: number | undefined,
): StoredArtifactRecord[] {
  return records
    .sort(
      (a, b) =>
        b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
    )
    .slice(0, clampLimit(limit));
}

/** A publish that creates the artifact or changes its content. A publish of
 * an existing record that sends no hash or revision shows no new version. */
function publishedNewVersion(
  input: ArtifactUpsertInput,
  existing: ArtifactRecord | undefined,
): boolean {
  if (input.source !== 'cli') return false;
  const { contentSha256, remoteRevision } = input;
  if (existing === undefined) return true;
  return (
    (contentSha256 !== undefined && contentSha256 !== existing.contentSha256) ||
    (remoteRevision !== undefined && remoteRevision !== existing.remoteRevision)
  );
}

function later(current: string | undefined, at: string): string {
  return current !== undefined && current > at ? current : at;
}

export type MergeOutcome = 'merged' | 'unchanged' | 'too-large';

/** Merges the records of one `uri` (§12): the sweep's step, and what a write
 * or by-id read runs first so it sees the earlier history. */
export async function mergeLegacyArtifact(
  firestore: Firestore,
  uri: string,
): Promise<MergeOutcome> {
  const collection = firestore.collection(ARTIFACTS_COLLECTION);
  // Read inside the transaction so a concurrent write is never lost.
  return firestore.runTransaction(async (tx) => {
    const current = await tx.get(collection.where('uri', '==', uri));
    const plan = planArtifactMerge(
      current.docs.map((doc) => ({
        id: doc.id,
        data: doc.data() as StoredArtifact['data'],
      })),
    );
    if (plan === undefined) return 'unchanged';
    if (artifactRecordByteLength(plan.write) > MAX_ARTIFACT_RECORD_BYTES) {
      return 'too-large';
    }
    tx.set(collection.doc(plan.write.id), plan.write);
    for (const id of plan.deleteIds) tx.delete(collection.doc(id));
    return 'merged';
  });
}

export class FirestoreArtifactStore implements ArtifactStore {
  constructor(private readonly firestore: () => Firestore) {}

  private collection() {
    return this.firestore().collection(ARTIFACTS_COLLECTION);
  }

  private usedByQuery(key: string) {
    return this.collection().where('usedBy', 'array-contains', key);
  }

  async upsert(params: UpsertArtifactParams): Promise<UpsertArtifactResult> {
    const owner = normalizeOwner(params.owner);
    const ownerKey = ownerIdentityKey(owner);
    const ref = this.collection().doc(artifactRecordId(params.input.uri));
    const outcome = await mergeLegacyArtifact(
      this.firestore(),
      params.input.uri,
    );
    // Writing past unmerged records would skip their scope and owners.
    if (outcome === 'too-large') {
      throw new ArtifactTooLargeError(
        `The older records of ${params.input.uri} are too large to merge`,
      );
    }

    return this.firestore().runTransaction(async (tx) => {
      const existingSnap = await tx.get(ref);
      const existing = existingSnap.exists
        ? (existingSnap.data() as StoredArtifactRecord)
        : undefined;
      const { record, unchanged } = buildRecord({ ...params, owner }, existing);
      if (!existing?.usedBy.includes(ownerKey)) {
        const counted = await tx.get(this.usedByQuery(ownerKey).count());
        assertUnderCap(owner, counted.data().count);
      }
      if (!unchanged) {
        tx.set(ref, record);
      }
      return { record, priorWatchKey: existing?.watchKey };
    });
  }

  async get(
    id: string,
    uri?: string,
  ): Promise<StoredArtifactRecord | undefined> {
    if (uri !== undefined) await mergeLegacyArtifact(this.firestore(), uri);
    const snap = await this.collection().doc(id).get();
    return snap.exists ? (snap.data() as StoredArtifactRecord) : undefined;
  }

  async listUsedBy(key: string, limit?: number): Promise<ArtifactSummary[]> {
    return (await this.recordsUsedBy(key, limit)).map(toArtifactSummary);
  }

  async recordsUsedBy(
    key: string,
    limit?: number,
  ): Promise<StoredArtifactRecord[]> {
    // The per-owner caps bound the result, so it is sorted here and needs no
    // composite index.
    const snap = await this.usedByQuery(key).get();
    return newestFirst(
      snap.docs.map((doc) => doc.data() as StoredArtifactRecord),
      limit,
    );
  }

  async listAll(): Promise<StoredArtifactRecord[]> {
    const snap = await this.collection().get();
    return snap.docs.map((doc) => {
      const data = doc.data() as StoredArtifactRecord;
      // A record the §12 merge has not reached has no `usedBy`.
      return { ...data, usedBy: data.usedBy ?? [] };
    });
  }

  async markActivity(
    watchKey: string,
    mark: keyof ArtifactMarks,
    at: string,
  ): Promise<void> {
    await this.firestore().runTransaction(async (tx) => {
      // The key itself, then every longer spelling an address can take.
      const queries = [
        this.collection().where('watchKey', '==', watchKey),
        ...WATCH_ADDRESS_PREFIXES.map((prefix) =>
          this.collection()
            .where('watchKey', '>=', prefix)
            .where('watchKey', '<', `${prefix}\uf8ff`),
        ),
      ];
      const found = await Promise.all(queries.map((query) => tx.get(query)));
      for (const doc of found.flatMap((snapshot) => snapshot.docs)) {
        const data = doc.data() as StoredArtifactRecord;
        const current = data[mark];
        if (
          watches(data, watchKey) &&
          (current === undefined || current < at)
        ) {
          tx.update(doc.ref, { [mark]: at });
        }
      }
    });
  }

  async listOwnedBy(holder: WatchHolder): Promise<OwnedArtifact[]> {
    // Legacy records have an owner but no `usedBy`.
    const snap = await (
      holder.kind === 'session'
        ? this.collection().where('owner.sessionId', '==', holder.sessionId)
        : this.collection().where('owner.workId', '==', holder.workId)
    ).get();
    return snap.docs.map((doc) => doc.data() as ArtifactRecord);
  }
}

export class MemoryArtifactStore implements ArtifactStore {
  readonly documents = new Map<string, StoredArtifactRecord>();

  private usedByRecords(key: string): StoredArtifactRecord[] {
    return [...this.documents.values()].filter((doc) =>
      doc.usedBy.includes(key),
    );
  }

  async upsert(params: UpsertArtifactParams): Promise<UpsertArtifactResult> {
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
    return {
      record: structuredClone(record),
      priorWatchKey: existing?.watchKey,
    };
  }

  async get(id: string): Promise<StoredArtifactRecord | undefined> {
    const found = this.documents.get(id);
    return found === undefined ? undefined : structuredClone(found);
  }

  async listUsedBy(key: string, limit?: number): Promise<ArtifactSummary[]> {
    return (await this.recordsUsedBy(key, limit)).map(toArtifactSummary);
  }

  async recordsUsedBy(
    key: string,
    limit?: number,
  ): Promise<StoredArtifactRecord[]> {
    return newestFirst(structuredClone(this.usedByRecords(key)), limit);
  }

  async listAll(): Promise<StoredArtifactRecord[]> {
    return structuredClone([...this.documents.values()]);
  }

  async markActivity(
    watchKey: string,
    mark: keyof ArtifactMarks,
    at: string,
  ): Promise<void> {
    for (const [id, record] of this.documents) {
      const current = record[mark];
      if (!watches(record, watchKey)) continue;
      if (current === undefined || current < at) {
        this.documents.set(id, { ...record, [mark]: at });
      }
    }
  }

  async listOwnedBy(holder: WatchHolder): Promise<OwnedArtifact[]> {
    return structuredClone(
      [...this.documents.values()].filter(({ owner }) =>
        holder.kind === 'session'
          ? owner.kind === 'session' && owner.sessionId === holder.sessionId
          : owner.kind === 'work' && owner.workId === holder.workId,
      ),
    );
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
