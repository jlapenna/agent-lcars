import 'server-only';

import { required } from '@agent-lcars/util-server';
import {
  type ArtifactOwner,
  type ArtifactRecord,
  artifactRecordByteLength,
  artifactRecordId,
  type ArtifactSummary,
  type ArtifactUpsertInput,
  DEFAULT_ARTIFACT_LIST_LIMIT,
  MAX_ARTIFACT_LIST_LIMIT,
  MAX_ARTIFACT_RECORD_BYTES,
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

export interface UpsertArtifactParams {
  readonly input: ArtifactUpsertInput;
  readonly owner: ArtifactOwner;
  readonly repository?: string;
  readonly now: Date;
}

export interface ArtifactStore {
  upsert(params: UpsertArtifactParams): Promise<ArtifactRecord>;
  get(id: string): Promise<ArtifactRecord | undefined>;
  listBySession(
    host: string,
    sessionId: string,
    limit?: number,
  ): Promise<ArtifactSummary[]>;
  listByWork(workId: string, limit?: number): Promise<ArtifactSummary[]>;
  listByJobOccurrence(
    jobOccurrence: string,
    limit?: number,
  ): Promise<ArtifactSummary[]>;
  listByGithubAnchor(
    repo: string,
    issue: number,
    limit?: number,
  ): Promise<ArtifactSummary[]>;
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

function buildRecord(
  params: UpsertArtifactParams,
  existing: ArtifactRecord | undefined,
): { record: ArtifactRecord; unchanged: boolean } {
  const owner = normalizeOwner(params.owner);
  const id = artifactRecordId(owner, params.input.uri);
  const nowIso = params.now.toISOString();
  const jobOccurrence = owner.kind === 'work' ? owner.jobOccurrence : undefined;

  if (
    existing !== undefined &&
    params.input.contentSha256 !== undefined &&
    existing.contentSha256 === params.input.contentSha256
  ) {
    return { record: existing, unchanged: true };
  }

  const revision =
    existing === undefined
      ? 1
      : params.input.contentSha256 !== undefined &&
          params.input.contentSha256 !== existing.contentSha256
        ? existing.revision + 1
        : existing.revision;

  const record: ArtifactRecord = stripUndefined({
    id,
    uri: params.input.uri,
    provider: params.input.provider,
    viewer: params.input.viewer,
    displayName: params.input.displayName,
    externalId: params.input.externalId,
    title: params.input.title,
    revision,
    contentSha256: params.input.contentSha256,
    remoteRevision: params.input.remoteRevision,
    viewerUrl: params.input.viewerUrl,
    watchKey: params.input.watchKey,
    totalFiles: params.input.totalFiles,
    files: params.input.files.map((entry) => stripUndefined({ ...entry })),
    owner,
    jobOccurrence,
    repository: params.repository ?? existing?.repository,
    source: params.input.source,
    createdAt: existing?.createdAt ?? nowIso,
    updatedAt: nowIso,
  });

  if (artifactRecordByteLength(record) > MAX_ARTIFACT_RECORD_BYTES) {
    throw new ArtifactTooLargeError(
      `Artifact record exceeds ${MAX_ARTIFACT_RECORD_BYTES} UTF-8 bytes`,
    );
  }
  return { record, unchanged: false };
}

export class FirestoreArtifactStore implements ArtifactStore {
  constructor(private readonly firestore: () => Firestore) {}

  private collection() {
    return this.firestore().collection(ARTIFACTS_COLLECTION);
  }

  private ownerQuery(owner: ArtifactOwner) {
    switch (owner.kind) {
      case 'session':
        return this.collection()
          .where('owner.kind', '==', 'session')
          .where('owner.host', '==', owner.host.toLowerCase())
          .where('owner.sessionId', '==', owner.sessionId);
      case 'work':
        return this.collection()
          .where('owner.kind', '==', 'work')
          .where('owner.workId', '==', owner.workId);
      case 'github':
        return this.collection()
          .where('owner.kind', '==', 'github')
          .where('owner.repo', '==', owner.repo.toLowerCase())
          .where('owner.issue', '==', owner.issue);
    }
  }

  async upsert(params: UpsertArtifactParams): Promise<ArtifactRecord> {
    const owner = normalizeOwner(params.owner);
    const id = artifactRecordId(owner, params.input.uri);
    const ref = this.collection().doc(id);
    const cap = ownerCap(owner);

    return this.firestore().runTransaction(async (tx) => {
      const existingSnap = await tx.get(ref);
      const existing = existingSnap.exists
        ? (existingSnap.data() as ArtifactRecord)
        : undefined;

      if (existing === undefined) {
        const countSnap = await tx.get(this.ownerQuery(owner).count());
        if (countSnap.data().count >= cap) {
          throw new ArtifactLimitError(
            `Artifact limit (${cap}) reached for ${ownerIdentityKey(owner)}`,
          );
        }
      }

      const { record, unchanged } = buildRecord({ ...params, owner }, existing);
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

  async listBySession(
    host: string,
    sessionId: string,
    limit?: number,
  ): Promise<ArtifactSummary[]> {
    const snap = await this.collection()
      .where('owner.kind', '==', 'session')
      .where('owner.host', '==', host.toLowerCase())
      .where('owner.sessionId', '==', sessionId)
      .orderBy('updatedAt', 'desc')
      .limit(clampLimit(limit))
      .get();
    return snap.docs.map((doc) =>
      toArtifactSummary(doc.data() as ArtifactRecord),
    );
  }

  async listByWork(workId: string, limit?: number): Promise<ArtifactSummary[]> {
    const snap = await this.collection()
      .where('owner.kind', '==', 'work')
      .where('owner.workId', '==', workId)
      .orderBy('updatedAt', 'desc')
      .limit(clampLimit(limit))
      .get();
    return snap.docs.map((doc) =>
      toArtifactSummary(doc.data() as ArtifactRecord),
    );
  }

  async listByJobOccurrence(
    jobOccurrence: string,
    limit?: number,
  ): Promise<ArtifactSummary[]> {
    const snap = await this.collection()
      .where('jobOccurrence', '==', jobOccurrence)
      .orderBy('updatedAt', 'desc')
      .limit(clampLimit(limit))
      .get();
    return snap.docs.map((doc) =>
      toArtifactSummary(doc.data() as ArtifactRecord),
    );
  }

  async listByGithubAnchor(
    repo: string,
    issue: number,
    limit?: number,
  ): Promise<ArtifactSummary[]> {
    // Equality-only filter sorted in memory so no extra composite index is
    // needed until high-volume GitHub-anchor queries require one.
    const snap = await this.collection()
      .where('owner.kind', '==', 'github')
      .where('owner.repo', '==', repo.toLowerCase())
      .where('owner.issue', '==', issue)
      .get();
    return snap.docs
      .map((doc) => toArtifactSummary(doc.data() as ArtifactRecord))
      .sort(
        (a, b) =>
          b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
      )
      .slice(0, clampLimit(limit));
  }
}

export class MemoryArtifactStore implements ArtifactStore {
  readonly documents = new Map<string, ArtifactRecord>();

  async upsert(params: UpsertArtifactParams): Promise<ArtifactRecord> {
    const owner = normalizeOwner(params.owner);
    const id = artifactRecordId(owner, params.input.uri);
    const existing = this.documents.get(id);
    if (existing === undefined) {
      const key = ownerIdentityKey(owner);
      const count = [...this.documents.values()].filter(
        (doc) => ownerIdentityKey(doc.owner) === key,
      ).length;
      const cap = ownerCap(owner);
      if (count >= cap) {
        throw new ArtifactLimitError(
          `Artifact limit (${cap}) reached for ${key}`,
        );
      }
    }
    const { record, unchanged } = buildRecord({ ...params, owner }, existing);
    if (!unchanged) {
      this.documents.set(id, structuredClone(record));
    }
    return structuredClone(record);
  }

  async get(id: string): Promise<ArtifactRecord | undefined> {
    const found = this.documents.get(id);
    return found === undefined ? undefined : structuredClone(found);
  }

  private sortAndSlice(
    records: ArtifactRecord[],
    limit?: number,
  ): ArtifactSummary[] {
    return records
      .sort(
        (a, b) =>
          b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
      )
      .slice(0, clampLimit(limit))
      .map((record) => toArtifactSummary(structuredClone(record)));
  }

  async listBySession(
    host: string,
    sessionId: string,
    limit?: number,
  ): Promise<ArtifactSummary[]> {
    const lowerHost = host.toLowerCase();
    return this.sortAndSlice(
      [...this.documents.values()].filter(
        (doc) =>
          doc.owner.kind === 'session' &&
          doc.owner.host === lowerHost &&
          doc.owner.sessionId === sessionId,
      ),
      limit,
    );
  }

  async listByWork(workId: string, limit?: number): Promise<ArtifactSummary[]> {
    return this.sortAndSlice(
      [...this.documents.values()].filter(
        (doc) => doc.owner.kind === 'work' && doc.owner.workId === workId,
      ),
      limit,
    );
  }

  async listByJobOccurrence(
    jobOccurrence: string,
    limit?: number,
  ): Promise<ArtifactSummary[]> {
    return this.sortAndSlice(
      [...this.documents.values()].filter(
        (doc) => doc.jobOccurrence === jobOccurrence,
      ),
      limit,
    );
  }

  async listByGithubAnchor(
    repo: string,
    issue: number,
    limit?: number,
  ): Promise<ArtifactSummary[]> {
    const lowerRepo = repo.toLowerCase();
    return this.sortAndSlice(
      [...this.documents.values()].filter(
        (doc) =>
          doc.owner.kind === 'github' &&
          doc.owner.repo === lowerRepo &&
          doc.owner.issue === issue,
      ),
      limit,
    );
  }
}

let firestore: Firestore | undefined;
export const artifactStore: ArtifactStore = new FirestoreArtifactStore(
  () =>
    (firestore ??= new Firestore({
      projectId: required('PROJECT_ID'),
      databaseId: required('DISPATCH_FIRESTORE_DATABASE_ID'),
    })),
);
