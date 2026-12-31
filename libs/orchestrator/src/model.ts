import {
  humanNeededActionsSchema,
  providerRoutingSchema,
  QUEUE_PRIORITIES,
  recoveredProviderExitSchema,
  RUN_MESSAGE_MAX_BYTES,
  RUN_MESSAGE_PREVIEW_MAX,
  runPlacementSchema,
  triagePublicationSchema,
} from '@agent-lcars/dispatch-contracts';
import {
  RUN_PARAMS_MAX_BYTES,
  serializedJsonBytes,
  trackerIssueDisplaySchema,
  trackerIssueSchema,
  WORK_PARAM_TEXT_MAX_BYTES,
  WORK_PAYLOAD_MAX_BYTES,
} from '@agent-lcars/dispatch-contracts';
import { z } from 'zod';

/**
 * The orchestrator is a durable per-task mutex with an audit trail.
 *
 * A task is a GitHub issue someone wants worked. A run is one execution of
 * it. The one invariant the orchestrator owns is that a task never has two
 * live runs at once. It takes no view of what a run produced — results are
 * opaque, and judging them belongs to the task, not the orchestrator.
 *
 * A task may be worked any number of times, sequentially. A request while a
 * run is live is refused, preserving the mutex invariant.
 */

export { providerRoutingSchema } from '@agent-lcars/dispatch-contracts';
export {
  RUN_PARAMS_MAX_BYTES,
  WORK_PARAM_TEXT_MAX_BYTES,
  WORK_PAYLOAD_MAX_BYTES,
} from '@agent-lcars/dispatch-contracts';

const isoUtc = z.iso.datetime({ offset: false });

/**
 * A task is identified by where the work lives. Two anchors exist:
 *
 * - a GitHub issue or pull request, `{ repo, issue }` -- the shape every
 *   persisted document already carries, kept byte-for-byte;
 * - a native work item, `{ workId }`, a ULID minted by the caller.
 *
 * The variants are discriminated by which key is present. Both are current
 * Work anchors and share the same strict persisted Task/Run/Outbox contract.
 */
/** GitHub limits an owner/name repository full name to 140 characters
 * (39-character owner, slash, 100-character repository). */
export const GITHUB_REPO_MAX_LENGTH = 140;

/** Zod's integer check is safe-integer bounded; name that ceiling so the
 * task-key and run-id bounds below stay coupled to accepted input. */
export const GITHUB_ISSUE_MAX = Number.MAX_SAFE_INTEGER;

export const githubAnchorSchema = z.strictObject({
  repo: z
    .string()
    .max(GITHUB_REPO_MAX_LENGTH)
    .regex(/^[\w.-]+\/[\w.-]+$/u),
  issue: z.number().int().positive().max(GITHUB_ISSUE_MAX),
});
export type GithubAnchor = z.infer<typeof githubAnchorSchema>;

/**
 * The console-facing snapshot of a GitHub anchor. GitHub remains the source
 * of this metadata, but a webhook delivery writes the snapshot into the
 * control plane so the queue never has to enumerate repositories at render
 * time. It intentionally contains presentation and routing facts only;
 * Task/Run remain the lifecycle authority.
 */
export const githubAnchorProjectionSchema = z.strictObject({
  anchor: githubAnchorSchema,
  kind: z.enum(['issue', 'pr']),
  state: z.enum(['open', 'closed']),
  title: z.string().min(1).max(256),
  body: z.string().max(65_536),
  url: z.string().min(1).max(2_048),
  author: z.string().min(1).max(256).optional(),
  labels: z.array(z.string().min(1).max(256)).max(256),
  assigneeLogins: z.array(z.string().min(1).max(256)).max(256),
  lastComment: z
    .object({
      id: z.string().min(1).max(256).optional(),
      body: z.string().max(65_536),
      url: z.string().min(1).max(2_048),
      author: z.string().min(1).max(256).optional(),
      createdAt: isoUtc.optional(),
      updatedAt: isoUtc.optional(),
    })
    .optional(),
  parentNumber: z.number().int().positive().max(GITHUB_ISSUE_MAX).optional(),
  subIssues: z
    .object({
      total: z.number().int().nonnegative(),
      completed: z.number().int().nonnegative(),
    })
    .optional(),
  linkedIssueNumbers: z
    .array(z.number().int().positive().max(GITHUB_ISSUE_MAX))
    .max(256)
    .optional(),
  /** GitHub-observed PR creation facts; absent on legacy snapshots. */
  createdAt: isoUtc.optional(),
  headRefName: z.string().min(1).max(1024).optional(),
  headSha: z
    .string()
    .regex(/^[a-f0-9]{40}$/u)
    .optional(),
  headRepository: z.string().min(1).max(140).optional(),
  draft: z.boolean().optional(),
  /** PR merge evidence from GitHub. null means known unmerged; omitted is
   * unknown (including projections written before this field existed). */
  mergedAt: isoUtc.nullable().optional(),
  mergeCommit: z
    .string()
    .regex(/^[a-f0-9]{40}$/u)
    .optional(),
  mergeableState: z
    .enum([
      'clean',
      'dirty',
      'blocked',
      'unstable',
      'behind',
      'draft',
      'unknown',
    ])
    .optional(),
  /** Observed merge policy; unknown must never hide a review request. */
  autoMergeEnabled: z.boolean().optional(),
  reviewRequirement: z.enum(['required', 'not-required', 'unknown']).optional(),
  requestedReviewerLogins: z
    .array(z.string().min(1).max(256))
    .max(256)
    .optional(),
  failingChecks: z
    .array(
      z.object({
        name: z.string().min(1).max(256),
        url: z.string().min(1).max(2_048),
      }),
    )
    .max(100)
    .optional(),
  checkRuns: z
    .array(
      z.object({
        name: z.string().min(1).max(256),
        url: z.string().min(1).max(2_048),
        status: z.string().min(1).max(64),
        conclusion: z.string().max(64).nullable(),
      }),
    )
    .max(100)
    .optional(),
  ciRunning: z.boolean().optional(),
  unresolvedReviewThreadCount: z.number().int().nonnegative().optional(),
  /** IDs are a bounded diagnostic sample from the exact current snapshot. */
  unresolvedReviewThreadIds: z
    .array(z.string().min(1).max(256))
    .max(100)
    .optional(),
  checksTruncated: z.boolean().optional(),
  reviewThreadsTruncated: z.boolean().optional(),
  /** GitHub's own updated_at, retained for presentation ordering. */
  sourceUpdatedAt: isoUtc,
  /** When this control plane accepted the delivery. */
  observedAt: isoUtc,
});
export type GithubAnchorProjection = z.infer<
  typeof githubAnchorProjectionSchema
>;

/** The projection fields that decide whether a session's pull request merged
 * and was the session's own (session spend, which matches the session link in
 * the PR body): read with a field mask, so a PR's comments, labels, title and
 * other fields are not transferred to count it. */
export const GITHUB_ANCHOR_MERGE_EVIDENCE_FIELDS = [
  'anchor',
  'kind',
  'state',
  'mergedAt',
  'createdAt',
  'author',
  'headRepository',
  'headSha',
  'headRefName',
  'body',
] as const;
export const githubAnchorMergeEvidenceSchema =
  githubAnchorProjectionSchema.pick({
    anchor: true,
    kind: true,
    state: true,
    mergedAt: true,
    createdAt: true,
    author: true,
    headRepository: true,
    headSha: true,
    headRefName: true,
    body: true,
  });
export type GithubAnchorMergeEvidence = z.infer<
  typeof githubAnchorMergeEvidenceSchema
>;

/** Crockford base32, 26 characters: a ULID. Excludes I, L, O, U. */
export const WORK_ID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/u;

export const workAnchorSchema = z.strictObject({
  workId: z.string().regex(WORK_ID_RE),
});
export type WorkAnchor = z.infer<typeof workAnchorSchema>;

export const taskIdSchema = z.union([githubAnchorSchema, workAnchorSchema]);
export type TaskId = z.infer<typeof taskIdSchema>;

export function isWorkAnchor(id: TaskId): id is WorkAnchor {
  return 'workId' in id;
}

/**
 * `repo#issue` for GitHub anchors (unchanged) and `work:<ulid>` for native
 * ones. `:` is outside the repo-name charset, so the two can never collide
 * as Firestore document ids.
 */
export function taskKey(id: TaskId): string {
  return isWorkAnchor(id) ? `work:${id.workId}` : `${id.repo}#${id.issue}`;
}

/** `mintRun` appends `/r${task.runCount + 1}`. A persisted task accepts a
 * safe-integer `runCount`; its one final legal increment still has 16 digits.
 * The longest GitHub key is therefore 140 + `#` + 16 + `/r` + 16 = 175.
 * Native Work run IDs are only 49 characters, so GitHub sets this bound. */
export const RUN_ID_MAX_LENGTH =
  GITHUB_REPO_MAX_LENGTH +
  1 + // #
  String(GITHUB_ISSUE_MAX).length +
  2 + // /r
  String(GITHUB_ISSUE_MAX + 1).length;

/** Orchestrator-generated dependent IDs must admit the longest run ID too. */
const DEPENDENT_REQUEST_ID_MAX_LENGTH = 'fallback:'.length + RUN_ID_MAX_LENGTH;
const OUTBOX_ENTRY_ID_MAX_LENGTH =
  'delivery-outcome/'.length + RUN_ID_MAX_LENGTH;

/**
 * A run's lifecycle. `lost` is the orchestrator's own verdict, reached when
 * a live run outlives its lease without reporting; its only meaning is that
 * the task's lock is released. It says nothing about what the run did.
 */
export const runStateSchema = z.enum([
  'pending', // decided, dispatch not yet confirmed
  'running', // dispatch confirmed: handed to the queue, not proof a worker runs
  'finished', // the run reported a terminal result
  'canceled', // an operator asked for it to stop
  'lost', // lease expired with no report
]);
export type RunState = z.infer<typeof runStateSchema>;

/** Shared queue vocabulary; omitted historical records decode as normal. */
export const queuePrioritySchema = z.enum(QUEUE_PRIORITIES);
export type QueuePriority = z.infer<typeof queuePrioritySchema>;

/** Distinguishes arbitrary caller idempotency keys from orchestrator-owned
 * automatic retry keys. The raw requestId remains caller-visible; this source
 * exists only for the durable request-history namespace. */
export const requestSourceSchema = z.enum([
  'caller',
  'auto-retry',
  'provider-fallback',
  'delivery-correction',
  // An event a dispatched run subscribed to resumed its Work (#3570).
  'event',
]);
export type RequestSource = z.infer<typeof requestSourceSchema>;

/** A collision-proof durable idempotency identity. Caller input is arbitrary,
 * so a raw value such as `retry:<runId>` must not suppress the orchestrator's
 * own lease-expiry retry for that run. */
export function requestHistoryKey(
  source: RequestSource,
  requestId: string,
): string {
  return `${source}:${requestId}`;
}

const LIVE_STATES: readonly RunState[] = ['pending', 'running'];

export function isLive(state: RunState): boolean {
  return LIVE_STATES.includes(state);
}

/** The one owner of "an unfinished delivery still owns this task": a bound PR
 * that has not merged. It blocks reuse, keeps the item running and names the
 * fleet as the anchor owner until the PR merges or the binding is dropped. */
export function deliveryWaiting(task: {
  delivery?: { state: 'waiting' | 'complete' } | undefined;
}): boolean {
  return task.delivery?.state === 'waiting';
}

/**
 * Whatever the run reported, recorded verbatim and never interpreted.
 * `summary` is bounded so a runaway report cannot bloat the record.
 */
/** Names the whole final message stored out of line beside its run: the
 * SHA-256 of its UTF-8 bytes and how it was split. Content-addressed, so a
 * refused or duplicate completion can never replace a settled message. */
export const runMessageOverflowSchema = z.strictObject({
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  /** Whole-message length in JavaScript string units. */
  chars: z.number().int().positive(),
  bytes: z.number().int().positive().max(RUN_MESSAGE_MAX_BYTES),
  chunks: z.number().int().positive().max(64),
});
export type RunMessageOverflow = z.infer<typeof runMessageOverflowSchema>;

export const runResultSchema = z.strictObject({
  ok: z.boolean(),
  /** An authenticated implementation yielded for its admitted agent Work. */
  dependencyWorkId: z
    .string()
    .regex(/^[0-9A-HJKMNP-TV-Z]{26}$/u)
    .optional(),
  summary: z.string().max(4_096).optional(),
  /** e.g. a PR URL; opaque to the orchestrator. */
  ref: z.string().max(1_024).optional(),
  /** Additional exact deliverable, e.g. the blocker comment beside a partial PR. */
  relatedRefs: z.array(z.string().max(1_024)).max(1).optional(),
  /**
   * The agent's own final message for this round -- its question when it
   * parked, its summary when it opened a PR. A provider that failed before
   * writing one gets the runner's redacted tail of its output instead.
   * Durable so every surface can render the round without reading a
   * transcript. Opaque to the orchestrator, exactly like `summary` and `ref`.
   *
   * Inline it is at most a preview: a longer message keeps its first
   * `RUN_MESSAGE_PREVIEW_MAX` characters here and the whole text out of line
   * (`messageOverflow`, `./run-message`). Never a truncated deliverable.
   */
  message: z.string().max(RUN_MESSAGE_PREVIEW_MAX).optional(),
  /** Present only when `message` is a preview of a longer message stored
   * beside this run. Absent on every run whose message fit inline. */
  messageOverflow: runMessageOverflowSchema.optional(),
  /** A `report` settled from its saved body after this non-zero provider
   * exit; its message starts with the runner's recovered header. Absent on
   * every report delivered by a clean exit. */
  recoveredAfterProviderExit: recoveredProviderExitSchema.optional(),
  /** Optional LLM reading aid derived by Console from this parked message. */
  humanNeededActions: humanNeededActionsSchema.optional(),
});
export type RunResult = z.infer<typeof runResultSchema>;

export const runDriveSchema = z.enum(['driver', 'cli']);
export type RunDrive = z.infer<typeof runDriveSchema>;

/** A queue run's claim state, written directly onto the run document by the
 *  outbox drain and by `POST /runs/claim` — see the design spec's "Queue
 *  state machine". Absent means not yet drained. `tokenHash` is `sha256(token)` hex, never the raw
 *  token; `apps/console/src/lib/run-token.ts` mints/hashes it. */
export const runQueueSchema = z.strictObject({
  state: z.enum(['queued', 'claimed', 'retired']),
  placement: runPlacementSchema.optional(),
  /** Claims skip this run until this instant: its start time, or a retry
   * after a lifecycle lookup could not verify it, so one broken GitHub anchor
   * cannot block its whole pipeline. */
  deferredUntil: isoUtc.optional(),
  claimedAt: isoUtc.optional(),
  /** Finite observer/bootstrap budget, independent of worker heartbeats.
   * Negotiated Pending observations renew it until placement; legacy claims
   * start bootstrap at claim. Every claim writes it; only settled runs claimed
   * before it existed lack it. */
  startDeadlineAt: isoUtc.optional(),
  /** Negotiated executor observations keep placement wait separate from the
   * worker's bootstrap clock. Never evidence of worker/provider liveness. */
  startupPlacement: z
    .strictObject({
      state: z.enum(['waiting', 'placed']),
      observedAt: isoUtc,
      jobUid: z.string().min(1).max(256).optional(),
    })
    .optional(),
  /** First accepted worker heartbeat; dispatch/claim alone is not liveness. */
  firstHeartbeatAt: isoUtc.optional(),
  /** First accepted run-token report that the provider executable was spawned.
   * Server observation clock; not claim, heartbeat, authentication or first
   * model response. Optional on legacy workers; never inferred or backfilled. */
  providerProcessStartedAt: isoUtc.optional(),
  /** The worker reported a driver with that spawn, so it takes messages.
   * Absent for Goose and claw jobs. `cli` is only on older runs. */
  drive: runDriveSchema.optional(),
  /** First restore observation for this claim. Never supplied by admission. */
  sessionRestore: z
    .strictObject({
      status: z.enum(['restored', 'failed']),
      observedAt: isoUtc,
      resumedAt: isoUtc.optional(),
    })
    .optional(),
  /** The executor's self-reported runner name. Unauthenticated: it labels
   * the claim and must match a later exit report, but grants nothing alone. */
  claimedBy: z.string().min(1).max(256).optional(),
  /** The authenticated subject (lower-cased verified identity) of the
   * executor principal that claimed this run. Every claim records it; only
   * that principal may report the run's worker exit. Optional only so
   * documents persisted before the field existed still parse; such a claim
   * has no provable owner and refuses every exit report. */
  claimedBySubject: z.string().min(1).max(256).optional(),
  tokenHash: z
    .string()
    .length(64)
    .regex(/^[0-9a-f]{64}$/u)
    .optional(),
});

/** A server-recorded action through an authenticated operator boundary.
 * This proves an authorized API intervention, never that the caller is human. */
export const operationalInterventionSchema = z.strictObject({
  kind: z.enum(['work-api-cancel', 'work-api-reply', 'work-api-redispatch']),
  principal: z.string().min(1).max(128),
});
export type OperationalIntervention = z.infer<
  typeof operationalInterventionSchema
>;

/** One recorded transition. The list of these is the run's whole history. */
export const runEventSchema = z.strictObject({
  at: isoUtc,
  to: runStateSchema,
  /** Which path caused the transition. `operator` names the cancel path,
   * not a person: anchor-close webhooks, provider switches, label handoffs
   * and workflow cancels all write it. Only `intervention` records a human
   * act. */
  by: z.enum([
    'request',
    'dispatch',
    'report',
    'operator',
    'expiry',
    'executor',
    'provider-fallback',
  ]),
  note: z.string().max(1_024).optional(),
  /** Set by the trusted ingress, never inferred from by/note or worker params. */
  intervention: operationalInterventionSchema.optional(),
});
export type RunEvent = z.infer<typeof runEventSchema>;

/** A recoverable external CAS, authorized by the existing queue claim. No
 * credential bytes or raw token are persisted here. Each action is prepared
 * atomically before IO; its generation must be completed/fenced before removal. */
const credentialFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/u);
const credentialGenerationSchema = z
  .string()
  .regex(/^[0-9]+$/u)
  .max(32);
export const credentialMutationSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('lease-write'),
    id: z.string().min(1).max(128),
    expectedGeneration: credentialGenerationSchema,
    repository: z.string().min(1).max(256),
    expiresAt: isoUtc,
  }),
  z.strictObject({
    kind: z.literal('auth-write'),
    id: z.string().min(1).max(128),
    expectedGeneration: z
      .string()
      .regex(/^[1-9][0-9]*$/u)
      .max(32),
    sha256: credentialFingerprintSchema,
  }),
]);
export type CredentialMutation = z.infer<typeof credentialMutationSchema>;
export const credentialOperationSchema = z.strictObject({
  id: z.string().min(1).max(128),
  kind: z.enum(['restore', 'renew', 'persist', 'cleanup']),
  claimFingerprint: credentialFingerprintSchema,
  startedAt: isoUtc,
  mutationSequence: z.number().int().min(0).max(100),
  /** Recovery scheduling only: passing this time never removes authority. */
  recoverAfter: isoUtc,
  mutation: credentialMutationSchema.optional(),
});
export type CredentialOperation = z.infer<typeof credentialOperationSchema>;
export const credentialWriteReceiptSchema = z.strictObject({
  operationId: z.string().min(1).max(128),
  claimFingerprint: credentialFingerprintSchema,
  expectedGeneration: credentialGenerationSchema,
  sha256: credentialFingerprintSchema,
});
export type CredentialWriteReceipt = z.infer<
  typeof credentialWriteReceiptSchema
>;

/** Quota waits per review before it settles as an ordinary failure. */
export const MAX_PROVIDER_WAITS = 7;

/** Server-authorized request policy, never accepted as a raw caller identity. */
const uniquePipelineList = z
  .array(z.string().min(1).max(128))
  .refine((pipelines) => new Set(pipelines).size === pipelines.length, {
    message: 'Provider fallback pipeline lists must be unique',
  });
export const providerFallbackSchema = z
  .strictObject({
    principal: z.string().min(1).max(128),
    /** Retain the signed OIDC repository boundary when present at admission. */
    sourceRepository: githubAnchorSchema.shape.repo.optional(),
    // A restarted round can retain the admission lane alongside eight alternatives.
    allowedPipelines: uniquePipelineList.min(1).max(9),
    attemptedPipelines: uniquePipelineList.min(1).max(9),
    originalRunId: z.string().min(1).max(RUN_ID_MAX_LENGTH),
    fromRunId: z.string().min(1).max(RUN_ID_MAX_LENGTH).optional(),
    trigger: z
      .strictObject({
        reason: z.enum([
          'provider-limit',
          'provider-cooldown',
          'agent-timeout',
          'agent-failed',
          'queue-stall',
        ]),
        failureRunId: z.string().min(1).max(RUN_ID_MAX_LENGTH),
        limitedPipeline: z.string().min(1).max(128),
      })
      .optional(),
    /** Every authorized provider stopped on its limit or capacity; this
     * review waits instead of failing. The decision bounds `attempt` by
     * `MAX_PROVIDER_WAITS`; the schema does not, so lowering it cannot make
     * stored runs unreadable. */
    providerWait: z
      .strictObject({
        attempt: z.number().int().min(1),
        afterRunId: z.string().min(1).max(RUN_ID_MAX_LENGTH),
        retryAt: isoUtc,
      })
      .optional(),
  })
  .refine(
    (policy) =>
      (policy.fromRunId === undefined) === (policy.trigger === undefined),
    {
      message: 'Fallback provenance requires both predecessor and trigger',
    },
  );
export type ProviderFallback = z.infer<typeof providerFallbackSchema>;
export interface ProviderFallbackRequest {
  readonly principal: string;
  readonly allowedPipelines: readonly string[];
  readonly sourceRepository?: string;
}

/** Logical delivery ownership survives normal execution settlement. Only trusted
 * exact-head GitHub reads may advance this binding; it is not capacity state.
 * Not strict: bindings stored before the runtime gate was retired still carry
 * `runtimeGate`/`runtimeEvidence`, which parsing drops. */
export const deliveryBindingSchema = z
  .object({
    runId: z.string().min(1).max(RUN_ID_MAX_LENGTH),
    /** The run whose attempt marker the PR carries, when it is not `runId`: a
     * correction that needed no change owns the binding without republishing. */
    claimRunId: z.string().min(1).max(RUN_ID_MAX_LENGTH).optional(),
    repo: githubAnchorSchema.shape.repo,
    number: githubAnchorSchema.shape.issue,
    baseRef: z.string().min(1).max(255),
    head: z.string().regex(/^[a-f0-9]{40}$/u),
    state: z.enum(['waiting', 'complete']),
    /** Explicit native draft handoff; immutable intake names its release owner. */
    hold: z
      .object({
        kind: z.literal('draft'),
        releasePrincipal: z.string().min(1).max(256),
      })
      .optional(),
    correctionRunId: z.string().min(1).max(RUN_ID_MAX_LENGTH).optional(),
    observedAt: isoUtc,
    mergeCommit: z
      .string()
      .regex(/^[a-f0-9]{40}$/u)
      .optional(),
  })
  .refine((binding) => !binding.hold || binding.state === 'waiting', {
    message: 'A draft hold cannot be complete',
  });
export type DeliveryBinding = z.infer<typeof deliveryBindingSchema>;

export function deliveryHeld(task: { delivery?: DeliveryBinding }): boolean {
  return task.delivery?.hold?.kind === 'draft';
}

/**
 * A native work item's payload -- who asked and what for. The orchestrator
 * stores it and never interprets it, exactly as it treats `Run.params`;
 * `libs/work` owns the shape. `WORK_PAYLOAD_MAX_BYTES`
 * (`@agent-lcars/dispatch-contracts`) keeps the task document, which can
 * hold two payloads, within Firestore's 1 MiB limit.
 */
export const workPayloadSchema = z
  .record(z.string().max(64), z.unknown())
  .refine((value) => serializedJsonBytes(value) <= WORK_PAYLOAD_MAX_BYTES, {
    message: `work payload exceeds ${WORK_PAYLOAD_MAX_BYTES} bytes`,
  });
export type WorkPayload = z.infer<typeof workPayloadSchema>;

/** An immutable source revision; retries retain its key and input. */
export const workRevisionSchema = z.strictObject({
  key: z.string().min(1).max(128),
  input: workPayloadSchema,
  observedAt: z.record(z.string(), z.iso.datetime()).optional(),
});
export type WorkRevision = z.infer<typeof workRevisionSchema>;

/** `Run.params`: each value fits `WORK_PARAM_TEXT_MAX_BYTES`, the bound the
 * direct runner's environment and prompt argument impose, and the record
 * fits `RUN_PARAMS_MAX_BYTES`, its share of the run document. `requestRun`
 * refuses params outside it, so no path can persist an unreadable run. */
export const runParamsSchema = z
  .record(
    z.string().max(64),
    z
      .string()
      .refine(
        (value) => serializedJsonBytes(value) <= WORK_PARAM_TEXT_MAX_BYTES,
        {
          message: `run parameter exceeds ${WORK_PARAM_TEXT_MAX_BYTES} bytes`,
        },
      ),
  )
  .refine((value) => serializedJsonBytes(value) <= RUN_PARAMS_MAX_BYTES, {
    message: `run parameters exceed ${RUN_PARAMS_MAX_BYTES} bytes`,
  });

/** `params` flag, `'true'` on work that continues an open pull request. Queue
 * claims take it before new work (docs/lifecycle/dispatch.md#claim-order). */
export const PULL_REQUEST_WORK_PARAM = 'pullRequestWork';

export const issueSnapshotIdSchema = z.string().regex(/^[a-f0-9]{64}$/u);
export const runIssueSnapshotSchema = trackerIssueDisplaySchema.extend({
  id: issueSnapshotIdSchema,
});

/** Result summary of a review the Console refused as superseded mid-run
 *  (`Run.reviewSuperseded`): a routine race, settled quietly. */
export const REVIEW_SUPERSEDED_SUMMARY = 'review-superseded';

/** At most this many events wait for one busy Work; they resume it together. */
export const MAX_PENDING_EVENT_RESUMES = 8;
/** How many accepted event ids a Work remembers, so a repeat is dropped. */
export const EVENT_RESUME_MEMORY = 32;
/** The longest notice one waiting event carries (the router's own bound). */
export const EVENT_RESUME_NOTICE_MAX = 4_096;

export const pendingEventResumeSchema = z.strictObject({
  /** Position in the Work's sequence of accepted events; names the run. */
  seq: z.number().int().positive(),
  /** The router's delivery id, `<subscriptionId>:<eventId>`. */
  deliveryId: z.string().min(1).max(400),
  /** LCARS-generated notice text; never third-party content. */
  notice: z.string().min(1).max(EVENT_RESUME_NOTICE_MAX),
  receivedAt: isoUtc,
});

export type PendingEventResume = z.infer<typeof pendingEventResumeSchema>;

/** How many messages one run's harness may accept; the rest wait for it to
 * settle. */
export const MAX_ACCEPTED_STEERS = 8;

/** Messages of both kinds that may wait for a run when a reply arrives. */
export const MAX_WAITING_MESSAGES = 8;
/** A longer reply is not a steer: waiting ones share the task document, and
 * its 1 MiB limit, with two work payloads and the waiting events. */
export const STEER_REPLY_MAX_BYTES = 16 * 1024;
const STEER_ID_MAX = 400;

/** An authorized human reply waiting for the live run, or for the run it
 * starts if none takes it: that run's request, without its session. */
export const waitingReplySchema = z.strictObject({
  /** The run that was working when the reply arrived; its receipt names it. */
  runId: z.string().min(1),
  /** The caller request id of the run it starts. */
  requestId: z.string().min(1).max(STEER_ID_MAX),
  /** The provider the reply was authorized for. */
  pipeline: z.string().min(1).max(128),
  params: runParamsSchema,
  priority: queuePrioritySchema.optional(),
  providerFallback: z
    .strictObject({
      principal: z.string().min(1),
      allowedPipelines: z.array(z.string().min(1).max(128)),
      sourceRepository: z.string().min(1).optional(),
    })
    .optional(),
  githubKind: z.enum(['pr', 'issue']).optional(),
  receivedAt: isoUtc,
});
export type WaitingReply = z.infer<typeof waitingReplySchema>;

export const acceptedSteerSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('event'),
    event: pendingEventResumeSchema,
    acceptedAt: isoUtc,
  }),
  z.strictObject({
    kind: z.literal('reply'),
    reply: waitingReplySchema,
    acceptedAt: isoUtc,
  }),
]);
export type AcceptedSteer = z.infer<typeof acceptedSteerSchema>;

export const runSchema = z.strictObject({
  runId: z.string().min(1).max(RUN_ID_MAX_LENGTH),
  task: taskIdSchema,
  state: runStateSchema,
  /** The agent/pipeline asked to do the work; opaque routing data. */
  pipeline: z.string().min(1).max(128),
  priority: queuePrioritySchema.default('normal'),
  /** Idempotency: the request that created this run. A retry of the same
   *  request maps to this run instead of creating a second one. */
  requestId: z.string().min(1).max(DEPENDENT_REQUEST_ID_MAX_LENGTH),
  /** Namespace for requestId in the durable idempotency ledger. */
  requestSource: requestSourceSchema,
  /** Opaque dispatch parameters (e.g. mode, reply text) recorded at request
   *  time and handed verbatim to the executor. Never interpreted here.
   *  Bounded by `runParamsSchema`; the Work API refuses oversized reply
   *  and context text before it reaches here. */
  params: runParamsSchema.optional(),
  /** The admission decision survives changes to session telemetry. */
  sessionDecision: z
    .strictObject({
      scope: z.enum(['issue', 'work', 'pr']),
      reason: z.enum([
        'resume',
        'selected',
        'explicit-fresh',
        'provider-changed',
        'access-changed',
        'history-changed',
        'incompatible-history',
        'unsupported-provider',
        'telemetry-unavailable',
        'no-session',
        'missing-archive',
      ]),
    })
    .optional(),
  /** One authenticated GitHub label delivery, never copied to a successor. */
  operatorReviewRequest: z
    .strictObject({
      actor: z.string().min(1),
      label: z.string().min(1),
      deliveryId: z.string().min(1).max(DEPENDENT_REQUEST_ID_MAX_LENGTH),
      head: z.string().regex(/^[0-9a-f]{40}$/u),
    })
    .optional(),
  /** The Console refused this review's submission or park because the pull
   *  request's head had moved past `params.reviewHead`: the head it observed
   *  and when. Never copied to a successor. */
  reviewSuperseded: z
    .strictObject({
      head: z.string().regex(/^[0-9a-f]{40}$/u),
      observedAt: isoUtc,
    })
    .optional(),
  /** Messages this run's harness accepted while it was working. */
  acceptedSteers: z
    .array(acceptedSteerSchema)
    .max(MAX_ACCEPTED_STEERS)
    .optional(),
  issueSnapshot: runIssueSnapshotSchema.optional(),
  sourceRevision: workRevisionSchema.optional(),
  revisionAttempt: z.number().int().positive().optional(),
  /** Queue order when it differs from createdAt: a capacity-wait requeue,
   * and a provider-fallback successor of a run no executor claimed (a
   * queue-stall or queued-cooldown reroute), keep the predecessor's place in
   * line; a deferred claim release queues from its deferredUntil, and a run
   * with a start time from that time (queueOrderAt). */
  queuedSince: isoUtc.optional(),
  /** Earliest start its creator asked for (libs/work/README.md, "Start time").
   * Only an item's first run has one; no successor copies it. */
  startAt: isoUtc.optional(),
  /** Consecutive capacity waits this run's lineage has requeued through
   * (lostBeforePlacement); bounded by MAX_PLACEMENT_WAITS. */
  placementWaits: z.number().int().positive().optional(),
  /** Explicit provider alternatives and the exact fresh-attempt provenance. */
  providerFallback: providerFallbackSchema.optional(),
  /** Queue claim state -- see `runQueueSchema`. */
  queue: runQueueSchema.optional(),
  /** First authenticated executor-exit report, independent of settlement. */
  executorExitObservedAt: isoUtc.optional(),
  delivery: deliveryBindingSchema.optional(),
  triagePublication: triagePublicationSchema.optional(),
  credentialOperation: credentialOperationSchema.optional(),
  /** Successful restore receipt; authority remains the current queue hash. */
  credentialRestoredClaimFingerprint: credentialFingerprintSchema.optional(),
  /** A timely completion accepted while external IO is unresolved. Recovery
   * settles this exact result atomically before releasing task ownership. */
  credentialPendingResult: z
    .strictObject({
      claimFingerprint: credentialFingerprintSchema,
      requestedAt: isoUtc,
      result: runResultSchema,
    })
    .optional(),
  /** Last confirmed rotation, allowing an exact retry without a second write. */
  credentialWriteReceipt: credentialWriteReceiptSchema.optional(),
  /** A live run must renew before this instant or it is presumed lost. */
  leaseExpiresAt: isoUtc,
  result: runResultSchema.optional(),
  // Transitions append here for the run's whole life; a count cap would make
  // a long-lived run unreadable. Events are small and the run document's
  // 1 MiB limit is the real bound.
  events: z.array(runEventSchema),
  createdAt: isoUtc,
  updatedAt: isoUtc,
});
/** Input records admit pre-priority history; the schema's output fills normal. */
export type Run = z.input<typeof runSchema>;
export type FreshSessionReason = Exclude<
  NonNullable<Run['sessionDecision']>['reason'],
  'resume' | 'selected'
>;

export function isScheduledDream(run: Run) {
  return (
    run.pipeline === 'opencode' && run.params?.['scheduledDream'] === 'true'
  );
}

export function hasOperatorReviewRequest(
  run: Pick<
    Run,
    'params' | 'operatorReviewRequest' | 'requestSource' | 'requestId'
  >,
): boolean {
  const request = run.operatorReviewRequest;
  return (
    request !== undefined &&
    run.requestSource === 'caller' &&
    run.requestId === request.deliveryId &&
    run.params?.['mode'] === 'review' &&
    run.params['reviewHead'] === request.head
  );
}

/** Coding agents an operator turned off, and when each one that was off was
 * last turned on (docs/lifecycle/provider-drive.md#turning-a-coding-agent-off). */
export interface AgentDispatchHolds {
  off: readonly string[];
  onSince: Readonly<Record<string, string | undefined>>;
}

export interface ReviewClaimPolicy {
  excludeReviews?: boolean;
  allowOperatorReviewRequests?: boolean;
  automaticReviewsEnabledSince?: string | null;
}

export function reviewRunAllowed(run: Run, policy: ReviewClaimPolicy): boolean {
  if (run.params?.['mode'] !== 'review') return true;
  if (run.operatorReviewRequest !== undefined)
    return (
      policy.allowOperatorReviewRequests === true &&
      hasOperatorReviewRequest(run)
    );
  return (
    !policy.excludeReviews &&
    (!policy.automaticReviewsEnabledSince ||
      run.params['reviewPolicyEpoch'] === policy.automaticReviewsEnabledSince)
  );
}

/** An automatic review the code-review policy will never let an executor
 * claim (#4070). Paused or pre-cutoff reviews stay ineligible after a resume,
 * because resuming sets a new cutoff epoch, so this hold is permanent.
 * Operator label requests have their own eligibility and are never held here. */
export function isPolicyHeldAutomaticReview(
  run: Run,
  policy: ReviewClaimPolicy,
): boolean {
  return (
    run.params?.['mode'] === 'review' &&
    run.operatorReviewRequest === undefined &&
    !reviewRunAllowed(run, policy)
  );
}

export function runRequestHistoryKey(
  run: Pick<Run, 'requestId' | 'requestSource'>,
): string {
  return requestHistoryKey(run.requestSource, run.requestId);
}

/**
 * Event-resume (#3570): a dispatched run subscribes to an event on behalf of
 * its native Work and ends its turn; the event later resumes the Work with a
 * new run whose input is the event's notice. This is distinct from a human
 * reply: it carries no principal, never resets PR remediation rounds, and an
 * event that arrives while a run holds the Work waits here instead of being
 * refused.
 *
 * At most this many event-resume runs in a row without a human reply; a
 * reply resets the count. Bounds a subscription that keeps waking its own
 * Work (for example one that subscribes to its own `lcars:work` state).
 */
export const MAX_EVENT_RESUMES = 10;

export const eventResumeStateSchema = z.strictObject({
  /** Events ever accepted for this Work; the next one's `seq` is this + 1. */
  received: z.number().int().nonnegative(),
  /** Event-resume runs admitted since the last human reply. */
  admitted: z.number().int().nonnegative(),
  /** Accepted events not yet handed to a run, oldest first. New events stop
   * at MAX_PENDING_EVENT_RESUMES; a lost run can return its own on top. */
  pending: z
    .array(pendingEventResumeSchema)
    .max(MAX_PENDING_EVENT_RESUMES + MAX_ACCEPTED_STEERS),
  /** The most recently accepted delivery ids, so a repeat is a no-op. */
  recent: z.array(z.string().min(1).max(400)).max(EVENT_RESUME_MEMORY),
  /** An operator canceled the item: no event resumes it until a caller
   * request (a human reply or a redispatch) reopens it. */
  canceledAt: isoUtc.optional(),
});
export type EventResumeState = z.infer<typeof eventResumeStateSchema>;

export const taskSchema = z.strictObject({
  task: taskIdSchema,
  delivery: deliveryBindingSchema.optional(),
  /** Explicit release survives a later PR withdrawal that clears delivery. */
  draftRelease: z
    .strictObject({
      runId: z.string().min(1).max(RUN_ID_MAX_LENGTH),
      head: z.string().regex(/^[a-f0-9]{40}$/u),
      principal: z.string().min(1).max(128),
      observedAt: isoUtc,
    })
    .optional(),
  /** The mutex. Set iff a run is live. */
  activeRunId: z.string().min(1).max(RUN_ID_MAX_LENGTH).optional(),
  /** Monotonic count of runs ever started, for run-id minting. */
  runCount: z.number().int().nonnegative(),
  /** How many runs in a row have gone `lost`, since the last one that
   *  `finished` or was `canceled`. Drives the bounded auto-retry budget in
   *  `decide.ts`'s `expireLease`/`MAX_AUTO_RETRIES`. */
  consecutiveLost: z.number().int().nonnegative(),
  /** Retired scheduler-preemption recovery counter (#2520). Nothing reads or
   *  writes it; it stays in the strict schema only so tasks persisted while
   *  it existed still parse. */
  schedulerDisruptions: z.number().int().nonnegative().optional(),
  /** The work item's payload, written once when the task is created by
   *  its first request and never modified by the orchestrator afterward.
   *  A native anchor and a GitHub anchor both carry one. */
  work: workPayloadSchema,
  issue: trackerIssueSchema.optional(),
  /** Latest admitted source input; updated under the same task mutex. */
  desiredRevision: workRevisionSchema.optional(),
  sourceObservedAt: z.record(z.string(), z.iso.datetime()).optional(),
  providerRouting: providerRoutingSchema.optional(),
  /** Native anchors only: events waiting to resume this Work (#3570). */
  eventResumes: eventResumeStateSchema.optional(),
  /** Replies the live run has not accepted, oldest first. A lost run can
   * return its own on top of the admission limit. */
  waitingReplies: z
    .array(waitingReplySchema)
    .max(MAX_WAITING_MESSAGES + MAX_ACCEPTED_STEERS)
    .optional(),
  /** Native anchors only: set by `closeTask` when an operator closes an
   *  item that has no live run. A closed task refuses further requests. */
  closedAt: isoUtc.optional(),
  updatedAt: isoUtc,
});
export type Task = z.infer<typeof taskSchema>;

/** The durable task document includes the mutex revision alongside its task.
 * Kept next to {@link taskSchema} so every persisted-record tool validates
 * exactly the same fixed document shape as the normal store. */
/**
 * A task's item state as `libs/work`'s `deriveItemState` computes it from the
 * task and its runs, stored with the task so readers can query by it (#3566).
 * Written in the same transaction as the task and runs it derives from.
 * Not strict, unlike the task document: it is a cache of derivable values,
 * so a reader ignores fields a newer writer adds instead of failing.
 */
export const taskDerivedSchema = z.object({
  /** An `ItemState` (`running`, `parked`, `failed`, `done`, `canceled`). */
  state: z.string().min(1).max(32),
  latestRunId: z.string().min(1).max(RUN_ID_MAX_LENGTH).optional(),
  /** Some run carries a `sourceRevision` (event-driven work). */
  event: z.boolean(),
  /** The task's `updatedAt` while it is parked or failed, else absent. A
   * query ordered by this field skips documents without it, so the newest
   * stopped tasks need only the automatic single-field index. */
  stoppedAt: z.iso.datetime({ offset: false }).optional(),
  /** The task's `updatedAt` for event-driven work, else absent: the same
   * ordering trick for the newest event items. */
  eventAt: z.iso.datetime({ offset: false }).optional(),
});
export type TaskDerived = z.infer<typeof taskDerivedSchema>;

export const taskDocumentSchema = z.strictObject({
  task: taskSchema,
  revision: z.number().int().nonnegative(),
  derived: taskDerivedSchema.optional(),
});

/** A Work item's state, derived from its task and runs (`deriveItemState`). */
export const itemStateSchema = z.enum([
  'running',
  'done',
  'parked',
  'failed',
  'canceled',
]);

/**
 * Effects that must survive the transaction that decided them. A worker
 * drains this; the decision and its side effect are never in one step.
 */
const outboxEntryBaseSchema = z.strictObject({
  entryId: z.string().min(1).max(OUTBOX_ENTRY_ID_MAX_LENGTH),
  kind: z.enum([
    'dispatch-run',
    'report-outcome',
    'monitor-delivery',
    'admit-handoff-summary',
    'publish-triage',
    'publish-issue-start',
    'agent-event',
    'event-resume',
    'reply-resume',
    'wait-for-agent',
  ]),
  task: taskIdSchema,
  runId: z.string().min(1).max(RUN_ID_MAX_LENGTH),
  /** `agent-event` entries only: the native Work item's state after the
   *  transition that wrote the entry (`itemStateEventOutbox`). */
  itemState: itemStateSchema.optional(),
  /** Incremented by every `claimPendingOutbox` claim, including expired-
   *  lease recovery -- so this counts how many times the entry has been
   *  handed to a worker, not how many times delivery was actually
   *  attempted (a claim can be lost to a crash before a single GitHub call
   *  happens). Retirement/backoff below deliberately do NOT key off this
   *  field for that reason. It is the primary claim-fairness sort key
   *  (`byOutboxClaimFairness`: never-handed entries go first) and is
   *  surfaced in `orchestrator-dispatch.ts`'s failure logging. */
  attempts: z.number().int().nonnegative(),
  /** #1548 follow-up: when this entry first failed an *actual* delivery
   *  attempt -- set once, by `orchestrator-dispatch.ts`'s
   *  `settleRetryableFailure`, and never touched by a mere claim or by
   *  expired-lease recovery (see `attempts` above). Retirement
   *  (`OUTBOX_RETIRE_AFTER_MS`) is gated on elapsed time since this
   *  instant, not on `attempts`, so a burst of claim traffic during a
   *  transient GitHub outage can no longer exhaust a retry budget within
   *  minutes. Additive/optional: absent means "has not failed a delivery
   *  attempt (yet)" -- both for a `pending` entry with no history, and for
   *  any entry persisted before this field existed, which is treated as
   *  "failing for the first time now" the moment a failure IS next
   *  recorded for it, never backdated. */
  firstFailedAt: isoUtc.optional(),
  /** #1548 follow-up: backoff. An entry that just failed a delivery
   *  attempt is not eligible to be reclaimed again until this instant, so
   *  the fast dispatch/completion drain cadence (on top of the 5-minute
   *  maintenance tick) can't hammer an entry that is currently failing -- see
   *  `OUTBOX_BACKOFF_BASE_MS`/`_CAP_MS`. Additive/optional: absent means
   *  claimable immediately, which is every entry's state before its first
   *  delivery failure. */
  nextAttemptAt: isoUtc.optional(),
  /** #1548 follow-up: how many *actual* delivery attempts have failed in a
   *  row -- exponential backoff's exponent. Unlike `attempts`, never
   *  incremented by a claim or by lease recovery on their own; only by
   *  `settleRetryableFailure` recording a real failed delivery. Additive/
   *  optional: absent means zero. */
  deliveryFailures: z.number().int().nonnegative().optional(),
  createdAt: isoUtc,
  updatedAt: isoUtc,
});

/**
 * Delivery bookkeeping, owned by the drain worker. A `leased` entry has one
 * exclusive owner until `leaseExpiresAt`; `claimId` fences settlement so an
 * expired owner cannot overwrite a later retry's claim.
 *
 * `pending` and `done` deliberately retain their original document shape so
 * entries written before leasing was introduced remain valid without a data
 * migration. `failed` is additive the same way (#1548): a terminal
 * dead-letter state for an entry that has been failing actual delivery
 * attempts for longer than `OUTBOX_RETIRE_AFTER_MS` (in
 * `orchestrator-dispatch.ts`) without ever delivering, so it stops being
 * retried forever instead of either retrying indefinitely or being
 * misrecorded as `done` (which means "delivered"). Existing
 * `pending`/`leased`/`done` documents parse unchanged; no migration needed
 * for this either, nor for `firstFailedAt`/`nextAttemptAt`/
 * `deliveryFailures` above (same additive-optional treatment).
 */
export const outboxEntrySchema = z.discriminatedUnion('state', [
  outboxEntryBaseSchema.extend({ state: z.literal('pending') }),
  outboxEntryBaseSchema.extend({
    state: z.literal('leased'),
    claimId: z.uuid(),
    leaseExpiresAt: isoUtc,
  }),
  outboxEntryBaseSchema.extend({ state: z.literal('done') }),
  outboxEntryBaseSchema.extend({ state: z.literal('failed') }),
]);
export type OutboxEntry = z.infer<typeof outboxEntrySchema>;
export type LeasedOutboxEntry = Extract<OutboxEntry, { state: 'leased' }>;

export interface OutboxSettlement {
  entryId: string;
  claimId: string;
  state: 'pending' | 'done' | 'failed';
  now: string;
  firstFailedAt?: string;
  nextAttemptAt?: string;
  deliveryFailures?: number;
  /** This attempt succeeded, so the entry's failure clock starts over: a
   *  pending entry that is re-released after a success (a delivery monitor
   *  that read its PR and is still waiting) must not carry an old
   *  `firstFailedAt` toward retirement. */
  recovered?: boolean;
}

/** A webhook wake: a pending entry still waiting out `nextAttemptAt` becomes
 * claimable at `now`. Leased, settled, missing or already-due entries are left
 * exactly as they are, so a wake can never race a drain or revive a retiree. */
export function wakeOutboxEntry(
  entry: OutboxEntry | undefined,
  now: string,
): OutboxEntry | undefined {
  if (
    entry === undefined ||
    entry.state !== 'pending' ||
    entry.nextAttemptAt === undefined ||
    Date.parse(entry.nextAttemptAt) <= Date.parse(now)
  )
    return undefined;
  return { ...entry, nextAttemptAt: now, updatedAt: now };
}

/** An operator retirement (#3699): a pending entry that can never deliver
 * stops retrying now instead of waiting out `OUTBOX_RETIRE_AFTER_MS`. Only a
 * pending entry moves; a leased entry belongs to a live drain, and a settled
 * one is already final. */
export function retireOutboxEntry(
  entry: OutboxEntry | undefined,
  now: string,
): OutboxEntry | undefined {
  if (entry === undefined || entry.state !== 'pending') return undefined;
  return { ...entry, state: 'failed', updatedAt: now };
}

/** Settle only the current lease owner; omitted retry fields retain history
 * unless the settlement is `recovered`. */
export function settleOutboxEntry(
  entry: OutboxEntry | undefined,
  input: OutboxSettlement,
): OutboxEntry | undefined {
  if (
    entry === undefined ||
    entry.state !== 'leased' ||
    entry.claimId !== input.claimId
  ) {
    return undefined;
  }
  const { claimId: _claimId, leaseExpiresAt: _leaseExpiresAt, ...rest } = entry;
  const {
    firstFailedAt: _firstFailedAt,
    deliveryFailures: _deliveryFailures,
    ...recovered
  } = rest;
  return {
    ...(input.recovered ? recovered : rest),
    state: input.state,
    updatedAt: input.now,
    ...(input.firstFailedAt === undefined
      ? {}
      : { firstFailedAt: input.firstFailedAt }),
    ...(input.nextAttemptAt === undefined
      ? {}
      : { nextAttemptAt: input.nextAttemptAt }),
    ...(input.deliveryFailures === undefined
      ? {}
      : { deliveryFailures: input.deliveryFailures }),
  };
}

/**
 * Claim order for due, pending outbox entries -- shared by `MemoryStore`
 * and `FirestoreStore` so both `claimPendingOutbox` implementations agree
 * (see their contract in `store-contract.ts`).
 *
 * Ascending by `attempts`, so an entry that has never been handed to a
 * worker always outranks one that has, however many already-attempted
 * entries are also due; ties (most commonly two entries that have never
 * been attempted) break ascending by `createdAt`, oldest first, for a
 * deterministic order rather than an incidental one.
 *
 * #1553 stopped one persistently-failing entry from blocking every *other*
 * entry within a single drain invocation (`excludeEntryIds`), but neither
 * store's claim query was ordered at all: a large recurring set of
 * due-again, already-failing entries (e.g. every PR-anchored
 * `report-outcome` entry before the permission fix in `github-app-tokens
 * .ts`) can still occupy the entire claim `limit` on every invocation,
 * forever, crowding out entries that have never been claimed even once --
 * exactly the production shape measured: 60 pending entries untouched
 * across 20 reconcile passes, 40 of them over 72 hours old with
 * `attempts: 0`. Sorting by `attempts` first fixes that: every entry gets
 * its first attempt before any entry gets a second, so a due entry can
 * never be starved indefinitely by a smaller or larger set of entries that
 * keep failing and coming back due.
 *
 * Deliberately a client-side sort of an already-fetched, equality-filtered
 * page rather than a Firestore `orderBy` -- `attempts` combined with the
 * existing `state == 'pending'` equality filter would need a new composite
 * index, and the pending population this sorts is already read in full
 * client-side for the same reason (see `FirestoreStore.claimPendingOutbox`'s
 * own comment on `pendingSnapshot`).
 */
export function byOutboxClaimFairness(a: OutboxEntry, b: OutboxEntry): number {
  return (
    a.attempts - b.attempts || Date.parse(a.createdAt) - Date.parse(b.createdAt)
  );
}

/** Effective recovery deadline. Unclaimed queue waits never expire. */
export function runRecoveryDeadline(run: Run): string | undefined {
  if (run.queue?.state === 'queued') return undefined;
  const start =
    run.queue?.state === 'claimed' && run.queue.firstHeartbeatAt === undefined
      ? run.queue.startDeadlineAt
      : undefined;
  return start !== undefined &&
    Date.parse(start) < Date.parse(run.leaseExpiresAt)
    ? start
    : run.leaseExpiresAt;
}

/** A run's place in the queue: a capacity-wait requeue and a reroute of a
 * never-claimed run keep their predecessor's (queuedSince), a deferred claim
 * release queues from its deferredUntil and a run with a start time from
 * startAt (queuedSince); every other run queues from its creation. */
export function queueOrderAt(
  run: Pick<Run, 'createdAt' | 'queuedSince'>,
): string {
  return run.queuedSince ?? run.createdAt;
}

/** A live run whose start time has not come. Nothing can claim it yet, so it
 * is neither queue depth nor a stall. */
export function awaitsStartTime(
  run: Pick<Run, 'state' | 'startAt'>,
  now: number,
): boolean {
  return (
    isLive(run.state) &&
    run.startAt !== undefined &&
    Date.parse(run.startAt) > now
  );
}

/** The queue entry the outbox drain writes for a run it dispatches. */
export function initialQueue(
  run: Pick<Run, 'startAt'>,
): NonNullable<Run['queue']> {
  return {
    state: 'queued',
    ...(run.startAt === undefined ? {} : { deferredUntil: run.startAt }),
  };
}

export function startDeadlineElapsed(run: Run, now: string): boolean {
  return (
    run.queue?.state === 'claimed' &&
    run.queue.firstHeartbeatAt === undefined &&
    run.queue.startDeadlineAt !== undefined &&
    Date.parse(run.queue.startDeadlineAt) <= Date.parse(now)
  );
}

/** The claimed run's recovery deadline has passed at `now`. A queued run has
 * no deadline and never elapses; callers fence the claim first. */
export function recoveryDeadlineElapsed(run: Run, now: string): boolean {
  const deadline = runRecoveryDeadline(run);
  return deadline !== undefined && Date.parse(deadline) <= Date.parse(now);
}

/** The exact queue claimant: the run is claimed and `claimFingerprint` is its
 * claim token hash. Every token-authenticated callback fences on this before
 * it may touch the run. */
export function isClaimant(run: Run, claimFingerprint: string): boolean {
  return (
    run.queue?.state === 'claimed' && run.queue.tokenHash === claimFingerprint
  );
}

/** A recipe may explicitly consume the shared Codex provider lineage. The
 * Console separately reauthorizes its exact occurrence/profile before IO. */
export function usesCodexCredentials(
  run: Pick<Run, 'pipeline' | 'params'>,
): boolean {
  return (
    run.pipeline === 'codex' ||
    (run.pipeline === 'goose' && run.params?.['providerAuth'] === 'codex')
  );
}

/** Durable physical-exit observation while exact credential cleanup blocks retirement. */
export const RECIPE_EXIT_PENDING_CREDENTIAL_CLEANUP =
  'Worker exited; credential cleanup pending';
