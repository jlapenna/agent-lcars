import { z } from 'zod';

/** Aggregate metadata only; this response never contains logical names or values. */
export const jobCredentialObservationSchema = z.strictObject({
  version: z.literal(1),
  observedAt: z.iso.datetime(),
  configured: z.boolean(),
  metadataAvailable: z.boolean(),
  dependency: z.enum(['disabled', 'idle', 'ready', 'unavailable', 'unknown']),
  counts: z
    .strictObject({
      total: z.number().int().min(0),
      ready: z.number().int().min(0),
      disabled: z.number().int().min(0),
      unpromoted: z.number().int().min(0),
      expired: z.number().int().min(0),
      expiring: z.number().int().min(0),
      unknown: z.number().int().min(0),
    })
    .optional(),
  deliveries: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  deliveryTimed: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  deliveryDurationSeconds: z
    .number()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  admissionRefusals: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  deliveryRefusals: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .optional(),
  lastDeliveryAt: z.iso.datetime().optional(),
  lastRefusalAt: z.iso.datetime().optional(),
});
export type JobCredentialObservation = z.infer<
  typeof jobCredentialObservationSchema
>;

export const jobSecretNameSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);
const repository = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u);
const revision = z.number().int().positive().max(1000000);
export const credentialSetReferenceSchema = z.strictObject({
  name: jobSecretNameSchema,
  revision,
});
/** A Google service-account email; never a project, URL or other principal. */
export const jobServiceAccountSchema = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/u,
  );
export const jobSecretRecordSchema = z
  .strictObject({
    name: jobSecretNameSchema,
    kind: z.enum(['github', 'opaque', 'gcp-service-account']),
    login: z
      .string()
      .regex(/^[A-Za-z0-9-]{1,39}$/u)
      .optional(),
    serviceAccount: jobServiceAccountSchema.optional(),
    enabled: z.boolean(),
    promotedVersion: z
      .string()
      .regex(/^[1-9][0-9]*$/u)
      .optional(),
    expiresAt: z.iso.datetime().nullable().optional(),
    validatedAt: z.iso.datetime().optional(),
    lastUsedAt: z.iso.datetime().optional(),
    updatedAt: z.iso.datetime(),
    updatedBy: z.string().min(1).max(128),
  })
  .refine(
    (record) => (record.kind === 'github') === (record.login !== undefined),
    'GitHub secrets require an expected login; other kinds cannot declare one',
  )
  .refine(
    (record) =>
      (record.kind === 'gcp-service-account') ===
        (record.serviceAccount !== undefined) &&
      (record.kind !== 'gcp-service-account' ||
        (record.promotedVersion === undefined &&
          record.expiresAt === undefined)),
    'Service-account records require an email and store no version; other kinds cannot declare one',
  );
export type JobSecretRecord = z.infer<typeof jobSecretRecordSchema>;
const environmentName = z
  .string()
  .regex(/^[A-Z][A-Z0-9_]{0,127}$/u)
  .refine(
    (key) =>
      !/^(?:PATH|HOME|ENV|SHELL|IFS|TMPDIR|USER|LOGNAME|WORKSPACE|REPOSITORY|SHELLOPTS|BASHOPTS|CDPATH|GLOBIGNORE|NODE_OPTIONS|NODE_PATH)$/u.test(
        key,
      ) &&
      !/^(?:LCARS_|AGENT_|GOOSE_|GIT_|GITHUB_|GH_|ACTIONS_|RUNNER_|PROVIDER_|AUTH_|GOOGLE_|GCP_|BASH_|LD_|DYLD_|PYTHON|NPM_|PNPM_)/u.test(
        key,
      ),
    'Reserved runtime environment variable',
  );
const bindings = z
  .record(environmentName, jobSecretNameSchema)
  .refine((value) => Object.keys(value).length <= 16, 'Too many bindings');
export const credentialSetSchema = z
  .strictObject({
    ...credentialSetReferenceSchema.shape,
    github: jobSecretNameSchema.optional(),
    environment: bindings.default({}),
    files: z
      .record(jobSecretNameSchema, jobSecretNameSchema)
      .refine(
        (value) => Object.keys(value).length <= 16,
        'Too many file bindings',
      )
      .default({}),
  })
  .refine(
    (set) =>
      (set.github ? 1 : 0) +
        Object.keys(set.environment).length +
        Object.keys(set.files).length >
        0 &&
      (set.github ? 1 : 0) +
        Object.keys(set.environment).length +
        Object.keys(set.files).length <=
        16,
    'Credential sets must contain between 1 and 16 bindings',
  );
export type CredentialSet = z.infer<typeof credentialSetSchema>;
export const jobCredentialGrantSchema = z.strictObject({
  repository,
  job: jobSecretNameSchema,
  profile: jobSecretNameSchema,
  credentialSet: credentialSetReferenceSchema,
  principals: z.array(z.string().min(1).max(128)).min(1).max(32),
  allowScheduled: z.boolean(),
  enabled: z.boolean(),
});
export type JobCredentialGrant = z.infer<typeof jobCredentialGrantSchema>;
export const jobSecretSnapshotSchema = z.strictObject({
  credentialSet: credentialSetReferenceSchema,
  // A concrete Secret Manager version, or the pinned service account of a
  // `gcp-service-account` binding.
  versions: z.record(
    jobSecretNameSchema,
    z.union([z.string().regex(/^[1-9][0-9]*$/u), jobServiceAccountSchema]),
  ),
});
export type JobSecretSnapshot = z.infer<typeof jobSecretSnapshotSchema>;
export const githubJobSecretSchema = z.strictObject({
  token: z.string().min(1).max(1024).regex(/^\S+$/u),
  expiresAt: z.iso.datetime().nullable(),
});
/** Secret Manager's maximum secret version payload. */
export const JOB_SECRET_VALUE_MAX_BYTES = 64 * 1024;
export const jobSecretValueSchema = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.includes('\0') &&
      new TextEncoder().encode(value).length <= JOB_SECRET_VALUE_MAX_BYTES,
    'Secret must be UTF-8 text without NUL and at most 64 KiB',
  );
export const jobSecretDeliverySchema = z.strictObject({
  environment: z.record(environmentName, jobSecretValueSchema),
  files: z.record(jobSecretNameSchema, jobSecretValueSchema),
});
