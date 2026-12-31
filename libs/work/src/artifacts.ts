import { createHash } from 'node:crypto';

import { z } from 'zod';

import {
  agentEventSessionIdSchema,
  agentEventWorkIdSchema,
  parseAgentEventKey,
  parseSubscriptionAddress,
} from './agent-events';

/**
 * Pure, side-effect-free LCARS artifact pointer contract (docs/artifacts.md).
 *
 * Keeps all file bytes, prose, comments, and anchors on LAN services while
 * LCARS stores canonical pointers, provenance, and Console visibility.
 * Must stay free of Firestore or server-only imports so CLI bundles can
 * depend on `@agent-lcars/work`.
 */

export const MAX_ARTIFACTS_PER_SESSION = 64;
export const MAX_ARTIFACTS_PER_WORK = 64;
export const MAX_ARTIFACTS_PER_GITHUB_ANCHOR = 64;
export const MAX_ARTIFACT_FILES = 32;
export const MAX_ARTIFACT_USED_BY = 64;
export const MAX_ARTIFACT_RECORD_BYTES = 32 * 1024;
export const MAX_ARTIFACT_URL_BYTES = 1024;
export const MAX_ARTIFACT_LIST_LIMIT = 64;
export const DEFAULT_ARTIFACT_LIST_LIMIT = 20;

export const ARTIFACT_SLUG_PATTERN = /^[a-z][a-z0-9-]{0,31}$/u;
export const ARTIFACT_EXTERNAL_ID_PATTERN =
  /^[A-Za-z0-9][A-Za-z0-9._/@:-]{0,383}$/u;
export const ARTIFACT_URI_PATTERN =
  /^lcars:\/\/artifact\/([a-z][a-z0-9-]{0,31})\/([A-Za-z0-9][A-Za-z0-9._/@:-]{0,383})$/u;
export const ARTIFACT_ID_PATTERN = /^[0-9a-f]{64}$/u;
export const ARTIFACT_SHA256_PATTERN = /^[0-9a-f]{64}$/u;
export const ARTIFACT_HOST_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/u;
export const ARTIFACT_REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;

const FORBIDDEN_QUERY_PARAM_EXACT: ReadonlySet<string> = new Set([
  'awsaccesskeyid',
  'signature',
  'sig',
  'token',
  'access_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'auth',
  'credential',
]);

const BUILTIN_PROVIDER_ORIGINS: Readonly<Record<string, readonly string[]>> = {
  outline: [
    'https://outline.lan.jlapenna.net',
    'https://share.lan.jlapenna.net',
  ],
  public: ['https://pub.jlapenna.net'],
};

/** Validates an artifact URL (`viewerUrl`, `files[].viewerUrl`, `downloadUrl`).
 * Rejects non-https, embedded userinfo, oversized URLs, and credential or
 * presigned-URL query parameters (never strips silently). */
export function artifactUrlValidationError(
  raw: string,
  provider?: string,
): string | undefined {
  if (Buffer.byteLength(raw, 'utf8') > MAX_ARTIFACT_URL_BYTES) {
    return `URL exceeds ${MAX_ARTIFACT_URL_BYTES} UTF-8 bytes`;
  }
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return 'Malformed URL';
  }
  if (parsed.protocol !== 'https:') {
    return 'URL must use https:';
  }
  if (parsed.username !== '' || parsed.password !== '') {
    return 'URL must not contain userinfo credentials';
  }
  for (const key of parsed.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower.startsWith('x-amz-') || FORBIDDEN_QUERY_PARAM_EXACT.has(lower)) {
      return `URL contains forbidden credential or presigned parameter: ${key}`;
    }
  }
  if (provider !== undefined) {
    const allowed = BUILTIN_PROVIDER_ORIGINS[provider];
    if (allowed !== undefined && !allowed.includes(parsed.origin)) {
      return `URL origin ${parsed.origin} is not allowed for provider ${provider}`;
    }
  }
  return undefined;
}

export const artifactSlugSchema = z.string().regex(ARTIFACT_SLUG_PATTERN);

export const artifactExternalIdSchema = z
  .string()
  .min(1)
  .max(384)
  .regex(ARTIFACT_EXTERNAL_ID_PATTERN)
  .refine(
    (value) => !value.split('/').includes('..'),
    'externalId must not contain ".." path segments',
  );

export const artifactUriSchema = z
  .string()
  .max(512)
  .regex(ARTIFACT_URI_PATTERN)
  .refine(
    (value) => !value.split('/').includes('..'),
    'uri must not contain ".." path segments',
  );

export const artifactIdSchema = z.string().regex(ARTIFACT_ID_PATTERN);
export const artifactSha256Schema = z.string().regex(ARTIFACT_SHA256_PATTERN);

export const artifactUrlSchema = z
  .string()
  .min(1)
  .max(MAX_ARTIFACT_URL_BYTES)
  .superRefine((value, ctx) => {
    const error = artifactUrlValidationError(value);
    if (error !== undefined) {
      ctx.addIssue({ code: 'custom', message: error });
    }
  });

export const artifactTitleSchema = z
  .string()
  .min(1)
  .max(256)
  .refine(
    (value) => !/[\r\n]/u.test(value),
    'title must be a single line without line breaks',
  );

export const artifactDisplayNameSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (value) => !/[\r\n]/u.test(value),
    'displayName must be a single line without line breaks',
  );

export const artifactRemoteRevisionSchema = z.union([
  z.number().int().nonnegative(),
  z.string().min(1).max(128),
]);
export type ArtifactRemoteRevision = z.infer<
  typeof artifactRemoteRevisionSchema
>;

export const artifactSourceSchema = z.enum(['cli', 'hook-passive', 'register']);
export type ArtifactSource = z.infer<typeof artifactSourceSchema>;

export const artifactFileEntrySchema = z.strictObject({
  name: z
    .string()
    .min(1)
    .max(256)
    .refine((value) => !/[\r\n]/u.test(value), 'file name must be single-line'),
  attachmentId: z.string().min(1).max(128).optional(),
  mimeType: z.string().min(1).max(128).optional(),
  bytes: z.number().int().nonnegative().optional(),
  sha256: artifactSha256Schema.optional(),
  viewer: artifactSlugSchema.optional(),
  viewerUrl: artifactUrlSchema.optional(),
  downloadUrl: artifactUrlSchema.optional(),
});
export type ArtifactFileEntry = z.infer<typeof artifactFileEntrySchema>;

export const artifactOwnerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('session'),
    host: z.string().regex(ARTIFACT_HOST_PATTERN),
    sessionId: agentEventSessionIdSchema,
  }),
  z.strictObject({
    kind: z.literal('work'),
    workId: agentEventWorkIdSchema,
    latestRunId: z.string().min(1).max(128).optional(),
    jobOccurrence: z.string().regex(ARTIFACT_ID_PATTERN).optional(),
  }),
  z.strictObject({
    kind: z.literal('github'),
    repo: z.string().regex(ARTIFACT_REPO_PATTERN),
    issue: z.number().int().positive(),
    latestRunId: z.string().min(1).max(128),
  }),
]);
export type ArtifactOwner = z.infer<typeof artifactOwnerSchema>;

/** The public copy of an artifact (docs/artifacts.md §5.3). */
export const artifactPublicCopySchema = z.strictObject({
  /** The folder on the public site. */
  name: artifactExternalIdSchema,
  url: artifactUrlSchema,
  /** The record's `revision` the copy was made from. */
  revision: z.number().int().positive(),
});
export type ArtifactPublicCopy = z.infer<typeof artifactPublicCopySchema>;

/** Caller-supplied fields for artifact pointer upserts. Server-derived fields
 * (`id`, `revision`, `owner`, `jobOccurrence`, `repository`, `createdAt`,
 * `updatedAt`) are never accepted from callers. */
export const artifactUpsertInputSchema = z
  .strictObject({
    uri: artifactUriSchema,
    provider: artifactSlugSchema,
    viewer: artifactSlugSchema.optional(),
    displayName: artifactDisplayNameSchema.optional(),
    externalId: artifactExternalIdSchema,
    title: artifactTitleSchema,
    contentSha256: artifactSha256Schema.optional(),
    remoteRevision: artifactRemoteRevisionSchema.optional(),
    viewerUrl: artifactUrlSchema.optional(),
    // Stored trimmed, so a blank one would fail the record schema on every read.
    watchKey: z
      .string()
      .min(1)
      .max(512)
      .refine((key) => key.trim() !== '', 'A watch address cannot be blank')
      .optional(),
    totalFiles: z.number().int().nonnegative(),
    files: z.array(artifactFileEntrySchema).max(MAX_ARTIFACT_FILES),
    source: artifactSourceSchema,
    /** `--watch` (true) or `--no-watch` (false); unset follows the default.
     * Steers the watch move and is never stored. */
    watch: z.boolean().optional(),
    /** The original a public publish was made from, at the `revision` read
     * before the upload (§5.3); never stored as sent. */
    copyOf: z
      .strictObject({
        uri: artifactUriSchema,
        revision: z.number().int().positive(),
      })
      .optional(),
    /** `unpublish`: the public item is gone (§5.3); never stored. */
    unpublished: z.literal(true).optional(),
  })
  .superRefine((input, ctx) => {
    const publicOnly = input.provider === 'public' && input.source === 'cli';
    if ((input.copyOf !== undefined || input.unpublished) && !publicOnly) {
      ctx.addIssue({
        code: 'custom',
        path: ['copyOf'],
        message: 'copyOf and unpublished apply only to a public publish',
      });
    }
    if (
      input.copyOf !== undefined &&
      (input.copyOf.uri.startsWith('lcars://artifact/public/') ||
        input.viewerUrl === undefined ||
        input.unpublished)
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['copyOf'],
        message:
          'copyOf needs a viewerUrl and an original that is not itself public',
      });
    }
    const expectedUri = `lcars://artifact/${input.provider}/${input.externalId}`;
    if (input.uri !== expectedUri) {
      ctx.addIssue({
        code: 'custom',
        path: ['uri'],
        message: `uri must equal ${expectedUri}`,
      });
    }
    if (input.totalFiles < input.files.length) {
      ctx.addIssue({
        code: 'custom',
        path: ['totalFiles'],
        message: 'totalFiles cannot be less than files.length',
      });
    }
    if (input.source !== 'register') {
      if (input.viewerUrl !== undefined) {
        const err = artifactUrlValidationError(input.viewerUrl, input.provider);
        if (err !== undefined) {
          ctx.addIssue({ code: 'custom', path: ['viewerUrl'], message: err });
        }
      }
      for (const [idx, file] of input.files.entries()) {
        for (const field of ['viewerUrl', 'downloadUrl'] as const) {
          const url = file[field];
          if (url !== undefined) {
            const err = artifactUrlValidationError(url, input.provider);
            if (err !== undefined) {
              ctx.addIssue({
                code: 'custom',
                path: ['files', idx, field],
                message: err,
              });
            }
          }
        }
      }
    }
  });
export type ArtifactUpsertInput = z.infer<typeof artifactUpsertInputSchema>;

export const artifactRecordSchema = z.strictObject({
  id: artifactIdSchema,
  uri: artifactUriSchema,
  provider: artifactSlugSchema,
  viewer: artifactSlugSchema.optional(),
  displayName: artifactDisplayNameSchema.optional(),
  externalId: artifactExternalIdSchema,
  title: artifactTitleSchema,
  revision: z.number().int().positive(),
  contentSha256: artifactSha256Schema.optional(),
  remoteRevision: artifactRemoteRevisionSchema.optional(),
  viewerUrl: artifactUrlSchema.optional(),
  watchKey: z.string().min(1).max(512).optional(),
  totalFiles: z.number().int().nonnegative(),
  files: z.array(artifactFileEntrySchema).max(MAX_ARTIFACT_FILES),
  /** The current session, Work item or issue. */
  owner: artifactOwnerSchema,
  /** Every `ownerIdentityKey` and `job:<occurrence>` that worked on it. */
  usedBy: z.array(z.string().min(1).max(256)).max(MAX_ARTIFACT_USED_BY),
  jobOccurrence: z.string().regex(ARTIFACT_ID_PATTERN).optional(),
  repository: z.string().regex(ARTIFACT_REPO_PATTERN).optional(),
  source: artifactSourceSchema,
  /** `null` once a public item with no original is unpublished (§5.3). */
  publicCopy: artifactPublicCopySchema.nullable().optional(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export type ArtifactRecord = z.infer<typeof artifactRecordSchema>;

/** Times the Console keeps beside a record and never returns (§8.1). Each
 * only moves forward. */
export interface ArtifactMarks {
  /** The latest accepted human comment or edit. */
  readonly feedbackAt?: string;
  /** The latest agent reply, edit or published version. */
  readonly repliedAt?: string;
}
export type StoredArtifactRecord = ArtifactRecord & ArtifactMarks;

export function toArtifactRecord({
  feedbackAt: _feedbackAt,
  repliedAt: _repliedAt,
  ...record
}: StoredArtifactRecord): ArtifactRecord {
  return record;
}

export function hasNewFeedback({ feedbackAt, repliedAt }: ArtifactMarks) {
  return (
    feedbackAt !== undefined &&
    (repliedAt === undefined || feedbackAt > repliedAt)
  );
}

/** The object key of a watch address. A record keeps the address as
 * registered, options and all; every lookup compares this key. */
export function canonicalWatchKey(watchKey: string): string | undefined {
  const address = parseSubscriptionAddress({ key: watchKey });
  if (!address.ok) return undefined;
  const parsed = parseAgentEventKey(address.value.key);
  return parsed.ok ? parsed.value.key : address.value.key;
}

/** The key a tool reports human feedback on; undefined when it sends none. */
export function artifactFeedbackKey(
  watchKey: string | undefined,
): string | undefined {
  const key = watchKey === undefined ? undefined : canonicalWatchKey(watchKey);
  return key !== undefined &&
    /^(?:outline:doc:[0-9a-f-]{36}|hook:[a-z][a-z0-9-]*:.+)$/u.test(key)
    ? key
    : undefined;
}

export const artifactSummarySchema = artifactRecordSchema.omit({
  files: true,
  contentSha256: true,
  usedBy: true,
});
export type ArtifactSummary = z.infer<typeof artifactSummarySchema>;

export function toArtifactSummary(
  record: StoredArtifactRecord,
): ArtifactSummary {
  const {
    files: _files,
    contentSha256: _sha,
    usedBy: _usedBy,
    feedbackAt: _feedbackAt,
    repliedAt: _repliedAt,
    ...summary
  } = record;
  return summary;
}

/** A row of `GET /artifacts` (§8.1). */
export const artifactListingSchema = artifactSummarySchema.extend({
  feedback: z.enum(['new', 'none', 'not-reported']),
  listening: z.enum(['watching', 'pending', 'none']),
});
export type ArtifactListing = z.infer<typeof artifactListingSchema>;

/** Whether the artifact is on the internet: it has a public copy, or is a
 * public item's own record that is not unpublished (§5.3). */
export function isPublicArtifact(
  record: Pick<ArtifactRecord, 'provider' | 'publicCopy'>,
): boolean {
  return record.publicCopy === undefined
    ? record.provider === 'public'
    : record.publicCopy !== null;
}

export function ownerIdentityKey(owner: ArtifactOwner): string {
  switch (owner.kind) {
    case 'session':
      return `session:${owner.host}:${owner.sessionId}`;
    case 'work':
      return `work:${owner.workId}`;
    case 'github':
      return `github:${owner.repo.toLowerCase()}#${owner.issue}`;
  }
}

export function jobUsedByKey(jobOccurrence: string): string {
  return `job:${jobOccurrence}`;
}

export function artifactRecordId(uri: string): string {
  return createHash('sha256').update(uri).digest('hex');
}

export function artifactRecordByteLength(record: ArtifactRecord): number {
  return Buffer.byteLength(JSON.stringify(record), 'utf8');
}
