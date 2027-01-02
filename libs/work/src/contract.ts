import {
  AGENT_HARNESSES,
  DISPATCH_PIPELINES,
  fitsWorkParamText,
  humanNeededActionsSchema,
  issueCommentSchema,
  issueReferenceSchema,
  providerRoutingSchema,
  recoveredProviderExitSchema,
  RUN_MESSAGE_MAX_BYTES,
  runEvidenceReportSchema,
  runEvidenceSchema,
  runMessageBytes,
  runPlacementSchema,
  trackerIssueDisplaySchema,
  trackerIssueProjectionSchema,
  trackerIssueSchema,
  triagePublicationSchema,
  WORK_PARAM_TEXT_TOO_LARGE,
} from '@agent-lcars/dispatch-contracts';
import { oc } from '@orpc/contract';
import { openapi, type OpenAPIV3_2 } from '@orpc/openapi';
import { z } from 'zod';

import {
  AGENT_EVENT_SOURCES,
  agentEventDeliveryModeSchema,
  agentEventSchema,
  agentEventSessionIdSchema,
  agentEventSubscriptionIdSchema,
  agentEventSubscriptionRequestSchema,
  agentEventSubscriptionStatusSchema,
  agentEventTargetSchema,
  agentEventWorkIdSchema,
  commentReceiptSchema,
} from './agent-events';
import {
  ARTIFACT_HOST_PATTERN,
  ARTIFACT_ID_PATTERN,
  ARTIFACT_REPO_PATTERN,
  artifactIdSchema,
  artifactListingSchema,
  artifactRecordSchema,
  artifactSlugSchema,
  artifactSummarySchema,
  artifactUpsertInputSchema,
  DEFAULT_ARTIFACT_LIST_LIMIT,
  MAX_ARTIFACT_LIST_LIMIT,
} from './artifacts';
import { parseCron } from './cron';
import {
  handoffConflictSchema,
  handoffViewSchema,
  recordHandoffInputSchema,
  releaseHandoffInputSchema,
} from './handoff';
import { interactionSchema, interactionViewSchema } from './interactions';
import {
  jobCredentialObservationSchema,
  jobSecretDeliverySchema,
} from './job-secrets';
import { outlineSourceReportSchema } from './outline-events';
import { repositoryAgentObservationSchema } from './repository-agents';
import {
  sessionAttentionSchema,
  sessionAttentionTerminalSchema,
} from './session-attention';
import { sessionMessageReportSchema } from './session-message';
import {
  clawWorkSpecSchema,
  fallbackPipelinesSchema,
  PIPELINES,
  storedWorkSpecSchema,
  WORK_TITLE_MAX,
  workOriginSchema,
  workSpecSchema,
  workTargetSchema,
} from './spec';
import { workIdSchema } from './work-id';
import { workflowPlanSchema, workflowViewSchema } from './workflow';

/**
 * Crockford base32, 26 characters: a ULID. Excludes I, L, O, U.
 *
 * Kept as a literal here (rather than imported from
 * `@agent-lcars/orchestrator`) so this module — and everything that only
 * needs the contract, like a future CLI bundle — never pulls in the
 * orchestrator's Firestore store. `contract.spec.ts` pins this equal to the
 * orchestrator's own `WORK_ID_RE` via a test-only import.
 */
export { WORK_ID_PATTERN, workIdSchema } from './work-id';
/** Free text that becomes one run parameter (a reply or dispatch context).
 * No character cap: only the runner's real per-argument limit
 * (`WORK_PARAM_TEXT_MAX_BYTES`) bounds it, and oversize is refused. */
export const workParamTextSchema = z.string().refine(fitsWorkParamText, {
  message: `Text ${WORK_PARAM_TEXT_TOO_LARGE}`,
});
export const workReplyTextSchema = z
  .string()
  .min(1)
  .refine(fitsWorkParamText, { message: `Reply ${WORK_PARAM_TEXT_TOO_LARGE}` });
export const workReplyRequestIdSchema = z.string().min(1).max(128);

const githubArtifactIdSchema = z.number().int().positive();
const githubArtifactReferenceSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('pull-request'),
    number: githubArtifactIdSchema,
  }),
  z.strictObject({
    kind: z.enum(['comment', 'review']),
    number: githubArtifactIdSchema,
    id: githubArtifactIdSchema,
    url: z.string().max(1_024),
  }),
]);

/** Trusted runner metadata from the exact-marker verifier, never parsed from
 * the agent's final message. A parked partial PR can retain its blocker link. */
export const outcomeReferenceSchema = z.discriminatedUnion('kind', [
  githubArtifactReferenceSchema.options[0].extend({
    related: z.array(githubArtifactReferenceSchema).max(1).optional(),
  }),
  githubArtifactReferenceSchema.options[1].extend({
    related: z.array(githubArtifactReferenceSchema).max(1).optional(),
  }),
]);

const runResultSchema = z.strictObject({
  ok: z.boolean(),
  dependencyWorkId: workIdSchema.optional(),
  summary: z.string().max(4_096).optional(),
  recoveredAfterProviderExit: recoveredProviderExitSchema.optional(),
  ref: z.string().max(1_024).optional(),
  /** Additional exact deliverable, e.g. the blocker comment beside a partial PR. */
  relatedRefs: z.array(z.string().max(1_024)).max(1).optional(),
  /** The saved report body (final provider reply for legacy two-line reports), the agent's
   *  question when it parked, or the runner's redacted output tail for a
   *  provider that failed before one. Single-item reads (`GET /items/{id}`
   *  and every route answering one item) return it whole. A listing returns
   *  the first 16,384 characters of a longer message together with
   *  `messageOverflow`; read the item for the rest. */
  message: z
    .string()
    .describe(
      'The run message, including the saved report body for a report (final provider reply for legacy two-line reports). Single-item reads return it whole. Listings return its first 16,384 characters when messageOverflow is present.',
    )
    .optional(),
  /** Present only when `message` is a preview: names the whole message's
   *  size and digest. Mirrors `@agent-lcars/orchestrator`'s
   *  `runMessageOverflowSchema`. */
  messageOverflow: z
    .strictObject({
      sha256: z.string().regex(/^[a-f0-9]{64}$/u),
      chars: z.number().int().positive(),
      bytes: z.number().int().positive(),
      chunks: z.number().int().positive(),
    })
    .describe(
      'Present only when message is a preview; GET /items/{id} returns the whole message.',
    )
    .optional(),
  /** Optional LLM reading aid derived by Console from this parked message. */
  humanNeededActions: humanNeededActionsSchema.optional(),
});

const deliveryBindingSchema = z
  .object({
    runId: z.string(),
    repo: z.string(),
    number: z.number().int().positive(),
    baseRef: z.string().min(1).max(255),
    head: z.string().regex(/^[a-f0-9]{40}$/u),
    state: z.enum(['waiting', 'complete']),
    hold: z
      .object({
        kind: z.literal('draft'),
        releasePrincipal: z.string().min(1).max(256),
      })
      .optional(),
    correctionRunId: z.string().optional(),
    observedAt: z.string(),
    mergeCommit: z
      .string()
      .regex(/^[a-f0-9]{40}$/u)
      .optional(),
  })
  .refine((binding) => !binding.hold || binding.state === 'waiting', {
    message: 'A draft hold cannot be complete',
  });

/** An unambiguous instant: `Z` or an offset is required. Year 9999 is out: a
 * run's own times follow its start, and none may leave the four-digit years a
 * stored run can hold, or every read of the live queue would fail. */
export const startAtSchema = z.iso
  .datetime({ offset: true })
  .refine(
    (value) => new Date(value).getUTCFullYear() < 9999,
    'Start time is out of range',
  );

export const itemRunViewSchema = z.strictObject({
  issue: trackerIssueSchema.optional(),
  triagePublication: triagePublicationSchema.optional(),
  delivery: deliveryBindingSchema.optional(),
  runId: z.string(),
  state: z.enum(['pending', 'running', 'finished', 'canceled', 'lost']),
  pipeline: z.string(),
  priority: workSpecSchema.shape.priority,
  createdAt: z.string(),
  updatedAt: z.string(),
  settledAt: z.iso.datetime().optional(),
  executorExitObservedAt: z.iso.datetime().optional(),
  /** The run's earliest start, when its creator set one. */
  startAt: z.string().optional(),
  result: runResultSchema.optional(),
  sourceRevision: z
    .strictObject({
      key: z.string(),
      input: z.record(z.string(), z.unknown()),
      observedAt: z.record(z.string(), z.iso.datetime()).optional(),
    })
    .optional(),
  revisionAttempt: z.number().int().positive().optional(),
  providerFallback: z
    .strictObject({
      allowedPipelines: z.array(z.string()),
      attemptedPipelines: z.array(z.string()),
      originalRunId: z.string(),
      fromRunId: z.string().optional(),
      trigger: z
        .strictObject({
          reason: z.enum([
            'provider-limit',
            'provider-cooldown',
            'agent-timeout',
            'agent-failed',
            'queue-stall',
          ]),
          failureRunId: z.string(),
          limitedPipeline: z.string(),
        })
        .optional(),
    })
    .optional(),
  /** The human turn that opened this round, for a `mode: reply` run.
   *  Round 1's human turn is `spec.description`, not a reply. Mirrors
   *  `@agent-lcars/work/derive`'s `ItemRunView`. */
  reply: z.string().optional(),
  replyChannel: z.string().max(64).optional(),
  replyPrincipal: z.string().max(256).optional(),
  queue: z
    .strictObject({
      state: z.enum(['queued', 'claimed', 'retired']),
      claimedBy: z.string().optional(),
      claimedAt: z.string().optional(),
      firstHeartbeatAt: z.string().optional(),
      providerProcessStartedAt: z.string().optional(),
      drive: z.enum(['driver', 'cli']).optional(),
      startDeadlineAt: z.string().optional(),
      placement: runPlacementSchema.optional(),
    })
    .optional(),
  /** What the run's worker saw its agent do: tool calls by label, token
   *  usage and why the turn stopped, read from the agent's protocol session.
   *  Present on single-item reads of a run whose worker reported it. */
  evidence: runEvidenceSchema
    .describe(
      "What the run's worker saw its agent do; present on single-item reads of a run that reported it.",
    )
    .optional(),
});

export const itemSessionViewSchema = z.strictObject({
  sessionId: z.string(),
  runId: z.string(),
  startedAt: z.string(),
  lastActivityAt: z.string(),
  title: z.string().optional(),
  status: z.string().optional(),
  transcriptGcsUri: z.string().optional(),
});

export const itemStateSchema = z.enum([
  'running',
  'done',
  'parked',
  'failed',
  'canceled',
]);

const itemTimelineEventSchema = z.strictObject({
  at: z.iso.datetime({ offset: true }),
  label: z.string(),
  detail: z.string().optional(),
  runId: z.string().optional(),
  sessionId: z.string().optional(),
});
export type ItemTimelineEvent = z.infer<typeof itemTimelineEventSchema>;

export const itemViewSchema = z.strictObject({
  id: workIdSchema,
  state: itemStateSchema,
  delivery: deliveryBindingSchema.optional(),
  spec: storedWorkSpecSchema,
  origin: workOriginSchema,
  issue: trackerIssueSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  closedAt: z.string().optional(),
  providerRouting: providerRoutingSchema.optional(),
  /** The working agent reads a reply during its current run. */
  takesReplies: z.literal(true).optional(),
  /** Why a retry would be refused: a repository job's run (`job`) or a pull
   *  request still being delivered (`delivery`). */
  retryBlocked: z.enum(['job', 'delivery']).optional(),
  runs: z.array(itemRunViewSchema),
  sessions: z.array(itemSessionViewSchema),
  /** The item's handoff record, on single-item reads. */
  handoff: handoffViewSchema.optional(),
});

const listedItemViewSchema = itemViewSchema.extend({
  runs: z.array(
    itemRunViewSchema.extend({ issue: trackerIssueDisplaySchema.optional() }),
  ),
});

const bearer = { security: [{ bearerAuth: [] }] };
const withBearer = <T extends object>(current: T) => ({
  ...current,
  ...bearer,
});

const base = oc.meta(openapi({ tags: ['items'], spec: withBearer }));

export const executorExitObservationSchema = z.strictObject({
  observedAt: z.iso.datetime(),
  windowSeconds: z.literal(3600),
  providers: z
    .array(
      z.strictObject({
        pipeline: z.enum([...DISPATCH_PIPELINES, 'unknown']),
        terminal: z.number().int().min(0).max(1000),
        observed: z.number().int().min(0).max(1000),
        unknown: z.number().int().min(0).max(1000),
      }),
    )
    .length(DISPATCH_PIPELINES.length + 1)
    .refine(
      (rows) =>
        new Set(rows.map((row) => row.pipeline)).size === rows.length &&
        rows.every((row) => row.observed + row.unknown === row.terminal) &&
        rows.reduce((sum, row) => sum + row.terminal, 0) <= 1000,
    ),
});

export const maintenanceTickOutputSchema = z.strictObject({
  executionExits: executorExitObservationSchema.optional(),
  jobCredentials: jobCredentialObservationSchema.optional(),
  repositoryAgents: repositoryAgentObservationSchema.optional(),
  dreamSuccesses: z
    .array(
      z.strictObject({
        repository: z.string().min(1).max(160),
        lastSuccess: z.iso.datetime().nullable(),
      }),
    )
    .max(32)
    .optional(),
  sessionReuse: z
    .strictObject({
      observedAt: z.iso.datetime(),
      providers: z
        .array(
          z.strictObject({
            pipeline: z.enum([...DISPATCH_PIPELINES, 'unknown']),
            eligible: z.number().int().nonnegative(),
            confirmed: z.number().int().nonnegative(),
            failed: z.number().int().nonnegative(),
            unconfirmed: z.number().int().nonnegative(),
            explicit_fresh: z.number().int().nonnegative(),
            automatic_fresh: z.number().int().nonnegative(),
          }),
        )
        .length(DISPATCH_PIPELINES.length + 1),
    })
    .optional(),
  queueBacklog: z
    .strictObject({
      observedAt: z.iso.datetime(),
      providers: z
        .array(
          z.strictObject({
            pipeline: z.enum([...DISPATCH_PIPELINES, 'unknown']),
            oldestQueuedSeconds: z.number().nonnegative(),
            oldestQueuedReviewSeconds: z.number().nonnegative(),
            oldestQueuedBackgroundSeconds: z.number().nonnegative(),
            providerWaitRuns: z.number().int().nonnegative(),
            reviewTurnWaitRuns: z.number().int().nonnegative(),
          }),
        )
        .length(DISPATCH_PIPELINES.length + 1),
    })
    .optional(),
  credentialRecovery: z
    .strictObject({
      recovered: z.array(z.string()),
      unresolved: z.array(z.string()),
    })
    .optional(),
  lost: z.array(z.string()),
  retried: z.array(
    z.strictObject({ lostRunId: z.string(), newRunId: z.string() }),
  ),
  rerouted: z
    .array(z.strictObject({ fromRunId: z.string(), newRunId: z.string() }))
    .optional(),
  dispatched: z.array(z.string()),
  reported: z.array(z.string()),
  outboxProcessed: z.number().int().nonnegative(),
  outboxContinuationNeeded: z.boolean(),
  outboxDrainFailed: z
    .array(z.strictObject({ entryId: z.string(), error: z.string() }))
    .optional(),
});

export type MaintenanceTickOutput = z.output<
  typeof maintenanceTickOutputSchema
>;

/** A GitHub issue or pull request is one durable orchestrator task anchor.
 * Pull requests use GitHub's issue number, so no separate `type` selector is
 * needed at the Work API boundary. */
export const githubDispatchAnchorSchema = z.strictObject({
  repo: z
    .string()
    .max(140)
    .regex(/^[\w.-]+\/[\w.-]+$/u),
  issue: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});

/**
 * Who Console says is working one GitHub anchor (#2502). Read-only: it is a
 * projection of state Console already holds -- the orchestrator task and its
 * runs, plus recent CLI session telemetry matched to the anchor the same way
 * the Agents page matches it -- never a second claim record.
 *
 * - `fleet-run`: the task holds execution or durable delivery ownership.
 * - `interactive-session`: no live run, but a live or idle CLI session's
 *   repository and branch or recorded PR reference this anchor.
 * - `none`: neither, among CLI sessions active in the last 72 hours. When
 *   `complete` is false the telemetry read failed or may have been
 *   truncated, so `none` is not proof that nobody is working the anchor.
 */
export const anchorOwnerVerdictSchema = z.enum([
  'fleet-run',
  'interactive-session',
  'none',
]);

export const anchorOwnerCliSessionSchema = z.strictObject({
  sessionId: z.string(),
  agent: z.string(),
  liveness: z.enum(['live', 'blocked', 'idle', 'ended', 'stale']),
  host: z.string().optional(),
  branch: z.string().optional(),
  pr: z.strictObject({ number: z.number().int(), url: z.string() }).optional(),
  title: z.string().optional(),
  status: z.string().optional(),
  startedAt: z.string(),
  lastActivityAt: z.string(),
});

export const pausedReviewWaitSchema = z.enum([
  'manual-review-active',
  'paused-approval-eligible',
  'paused-approval-pending',
  'draft-or-held',
  'independent-review-required',
  'work-active',
  'evidence-unavailable',
]);
export type PausedReviewWait = z.output<typeof pausedReviewWaitSchema>;

export const anchorOwnerSchema = z.strictObject({
  anchor: z.union([githubDispatchAnchorSchema, issueReferenceSchema]),
  identifier: z.string().optional(),
  repository: z.string().optional(),
  workId: workIdSchema.optional(),
  observedAt: z.iso.datetime(),
  verdict: anchorOwnerVerdictSchema,
  /** False when CLI session telemetry could not be read in full. */
  complete: z.boolean(),
  warnings: z.array(z.string()),
  /** Absent when the orchestrator has no task document for the anchor. */
  task: z
    .strictObject({
      state: itemStateSchema,
      pipeline: z.string(),
      /** Runs ever started; the live run's attempt number. */
      runCount: z.number().int().nonnegative(),
      activeRunId: z.string().optional(),
      updatedAt: z.string(),
      /** The live run when there is one, otherwise the newest run. */
      run: itemRunViewSchema.optional(),
      /** Fleet worker sessions recorded for `run`. */
      runSessions: z.array(itemSessionViewSchema),
    })
    .optional(),
  /** Recent CLI sessions that reference the anchor, newest first. Only
   *  `live`/`idle` ones count toward `interactive-session`. */
  cliSessions: z.array(anchorOwnerCliSessionSchema),
  /** The anchor's handoff record, when a session gave it to the fleet or
   *  took it over. A standing record adjusts which sessions count. */
  handoff: handoffViewSchema.optional(),
  /** A pull-request anchor's review objects on GitHub, read live (#3706):
   *  whether its current head carries an LCARS verdict GitHub counts, which
   *  run outcomes alone cannot prove. Absent for an issue, or when the read
   *  failed (then `warnings` says so). Not part of the ownership verdict. */
  pullRequest: z
    .strictObject({
      head: z.string(),
      state: z.string(),
      reviewDecision: z.string().nullable(),
      pausedReviewWait: pausedReviewWaitSchema.optional(),
      lcarsVerdict: z.enum(['passed', 'blocked', 'dismissed', 'none']),
      approvedBy: z.array(z.string()),
      /** False when only the newest page of reviews was read. */
      complete: z.boolean(),
    })
    .optional(),
});
export type AnchorOwner = z.output<typeof anchorOwnerSchema>;

export const issueLookupSchema = z
  .strictObject({
    tracker: z.enum(['github', 'linear']),
    issue: z.string().min(1).max(256),
    repo: workTargetSchema.shape.repo.optional(),
  })
  .refine(
    (input) =>
      input.tracker !== 'github' ||
      (input.repo !== undefined && /^[1-9][0-9]*$/u.test(input.issue)),
    {
      message:
        'GitHub issue lookup requires a repository and positive issue number',
    },
  );
export const issueSourceViewSchema = trackerIssueProjectionSchema.extend({
  workId: workIdSchema.optional(),
});

export const itemsContract = {
  issueOwner: base
    .meta(
      openapi({
        method: 'GET',
        path: '/issues/owner',
        operationId: 'getIssueOwner',
        summary: 'Read authoritative ownership for a GitHub or Linear issue',
      }),
    )
    .errors({
      FORBIDDEN: { message: 'Tracker or repository access denied' },
      NOT_FOUND: { message: 'Issue source unavailable' },
      CONFLICT: { message: 'Issue source conflicts with existing Work' },
      BAD_REQUEST: { message: 'Invalid issue source request' },
    })
    .input(issueLookupSchema)
    .output(anchorOwnerSchema),
  issueGet: base
    .meta(
      openapi({
        method: 'GET',
        path: '/issues/source',
        operationId: 'getIssueSource',
        summary: 'Read an issue and its existing Work binding',
      }),
    )
    .errors({
      FORBIDDEN: { message: 'Tracker or repository access denied' },
      NOT_FOUND: { message: 'Issue source unavailable' },
      CONFLICT: { message: 'Issue source conflicts with existing Work' },
      BAD_REQUEST: { message: 'Invalid issue source request' },
    })
    .input(issueLookupSchema)
    .output(issueSourceViewSchema),
  issueList: base
    .meta(
      openapi({
        method: 'GET',
        path: '/issues',
        operationId: 'listIssueSources',
        summary: 'Browse current issue projections without dispatching work',
      }),
    )
    .errors({
      FORBIDDEN: { message: 'Tracker or repository access denied' },
      NOT_FOUND: { message: 'Issue source unavailable' },
      CONFLICT: { message: 'Issue source conflicts with existing Work' },
      BAD_REQUEST: { message: 'Invalid issue source request' },
    })
    .input(
      z.strictObject({
        tracker: z.enum(['github', 'linear']),
        repo: workTargetSchema.shape.repo.optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
        cursor: z.string().max(2048).optional(),
      }),
    )
    .output(
      z.strictObject({
        issues: z.array(issueSourceViewSchema),
        nextCursor: z.string().optional(),
      }),
    ),
  issueRefresh: base
    .meta(
      openapi({
        method: 'POST',
        path: '/issues/refresh',
        operationId: 'refreshIssueSources',
        summary: 'Refresh one bounded page of configured tracker issues',
      }),
    )
    .errors({
      FORBIDDEN: { message: 'Tracker or repository access denied' },
      NOT_FOUND: { message: 'Issue source unavailable' },
      CONFLICT: { message: 'Issue source conflicts with existing Work' },
      BAD_REQUEST: { message: 'Invalid issue source request' },
    })
    .input(
      z.strictObject({
        tracker: z.enum(['github', 'linear']),
        teamId: z.uuid().optional(),
        cursor: z.string().max(2048).optional(),
      }),
    )
    .output(
      z.strictObject({
        refreshed: z.number().int().nonnegative(),
        nextCursor: z.string().optional(),
      }),
    ),
  issueDispatch: base
    .meta(
      openapi({
        method: 'POST',
        path: '/issues/dispatch',
        operationId: 'dispatchIssue',
        summary:
          'Dispatch or continue an issue through its canonical Work pipeline',
      }),
    )
    .errors({
      FORBIDDEN: { message: 'Tracker or repository access denied' },
      NOT_FOUND: { message: 'Issue source unavailable' },
      CONFLICT: { message: 'Issue source conflicts with existing Work' },
      BAD_REQUEST: { message: 'Invalid issue source request' },
    })
    .input(
      z.strictObject({
        issue: issueReferenceSchema,
        repo: workTargetSchema.shape.repo.optional(),
        pipeline: z.enum(PIPELINES),
        requestId: z.string().min(1).max(128),
        resume: z.boolean().optional(),
      }),
    )
    .output(
      z.strictObject({
        runId: z.string(),
        workId: workIdSchema.optional(),
        location: z.string(),
      }),
    ),
  recordHandoff: base
    .meta(
      openapi({
        method: 'PUT',
        path: '/handoffs',
        operationId: 'recordHandoff',
        summary: 'Record which side holds work: a local session or the fleet',
        description:
          'Records that a local CLI session gave an admitted anchor to the ' +
          'fleet (`to: fleet`) or took it over (`to: session`). The newest ' +
          'record replaces the one before it, except that the standing ' +
          'record of another session that took the anchor over is replaced ' +
          'only with `replace`. It starts, stops and refuses no run. ' +
          'Requires work.operator; the session must be a live or idle CLI ' +
          'session, and a GitHub anchor must be in a control-plane ' +
          'repository. Not available to a repository-bound identity.',
      }),
    )
    .errors({
      FORBIDDEN: { message: 'Principal may not hand off this anchor' },
      NOT_FOUND: { message: 'Anchor is not admitted Work' },
      BAD_REQUEST: { message: 'Session is not a live local session' },
      CONFLICT: {
        message: 'The anchor cannot be handed off as asked',
        data: handoffConflictSchema,
      },
    })
    .input(recordHandoffInputSchema)
    .output(z.strictObject({ handoff: handoffViewSchema })),
  releaseHandoff: base
    .meta(
      openapi({
        method: 'POST',
        path: '/handoffs/release',
        operationId: 'releaseHandoff',
        summary: "Remove an anchor's handoff record",
        description:
          'With `sessionId`, removes the record only when it is that ' +
          "session's, and refuses another session's. Without it, removes " +
          'the record whoever holds it. Requires work.operator. Not ' +
          'available to a repository-bound identity.',
      }),
    )
    .errors({
      FORBIDDEN: { message: 'Principal may not hand off this anchor' },
      CONFLICT: {
        message: "The record is another session's",
        data: handoffConflictSchema,
      },
    })
    .input(releaseHandoffInputSchema)
    .output(z.strictObject({ released: z.boolean() })),
  anchorOwner: base
    .meta(
      openapi({
        method: 'GET',
        path: '/anchors/github/owner',
        operationId: 'getGithubAnchorOwner',
        summary: 'Who Console says is working a GitHub issue or pull request',
        description:
          'Read-only. Answers from the orchestrator task and runs for the ' +
          'anchor, from recent CLI session telemetry and from its handoff ' +
          'record; it records no claim. ' +
          'Call it before starting work on an issue. Requires work.operator or ' +
          'work.reader; ' +
          'the repository must be a control-plane repository, and a GitHub ' +
          'Actions principal may read only its own repository.',
      }),
    )
    .errors({
      FORBIDDEN: {
        message: 'Principal may not read this repository',
      },
    })
    .input(
      z.strictObject({
        repo: githubDispatchAnchorSchema.shape.repo,
        issue: z.coerce.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      }),
    )
    .output(anchorOwnerSchema),
  lifecycleMetrics: base
    .meta(
      openapi({
        method: 'GET',
        path: '/metrics/lifecycle',
        operationId: 'getLifecycleMetrics',
        summary:
          'Bounded lifecycle observations; review-metrics.reader receives review usage only',
      }),
    )
    .input(z.strictObject({}))
    .output(
      z.strictObject({
        observedAt: z.iso.datetime(),
        windowSeconds: z.literal(3600),
        complete: z.boolean(),
        prometheus: z.string(),
      }),
    ),
  outboxList: base
    .meta(
      openapi({
        method: 'GET',
        path: '/outbox',
        operationId: 'listOutbox',
        summary:
          'Outstanding durable outbox entries, oldest first (work.operator)',
      }),
    )
    .input(z.strictObject({}))
    .output(
      z.strictObject({
        entries: z
          .array(
            z.strictObject({
              entryId: z.string(),
              kind: z.string(),
              state: z.enum(['pending', 'leased']),
              runId: z.string(),
              attempts: z.number().int().nonnegative(),
              deliveryFailures: z.number().int().nonnegative(),
              createdAt: z.iso.datetime(),
              firstFailedAt: z.iso.datetime().optional(),
              nextAttemptAt: z.iso.datetime().optional(),
            }),
          )
          .max(200),
        truncated: z.boolean(),
      }),
    ),
  outboxRetire: base
    .meta(
      openapi({
        method: 'POST',
        path: '/outbox/{entryId}/retire',
        operationId: 'retireOutboxEntry',
        summary:
          'Retire one pending outbox entry that can never deliver (work.operator)',
      }),
    )
    .errors({
      CONFLICT: { message: 'Entry is not pending' },
    })
    .input(
      z.strictObject({
        entryId: z.string().min(1).max(512),
        reason: z.string().trim().min(1).max(500),
      }),
    )
    .output(
      z.strictObject({ entryId: z.string(), state: z.literal('failed') }),
    ),
  maintenanceTick: base
    .meta(
      openapi({
        method: 'POST',
        path: '/maintenance/tick',
        operationId: 'tickMaintenance',
        summary: 'Run bounded control-plane maintenance (work.cron required)',
        tags: ['cron'],
      }),
    )
    .input(z.strictObject({}))
    .output(maintenanceTickOutputSchema),
  create: base
    .meta(
      openapi({
        method: 'PUT',
        path: '/items/{id}',
        operationId: 'createItem',
        summary: 'Create a work item (idempotent by client ULID)',
        // One status for one operation. A replay of the same id, spec and startAt
        // also answers 201, carrying the item that already exists rather
        // than starting a second run -- oRPC's OpenAPI codec resolves the
        // success status from this meta alone, so a handler cannot vary it
        // per call, and idempotency (one run per id) is the guarantee
        // worth stating, not a 200/201 distinction the client cannot act
        // on differently anyway.
        successStatus: 201,
        successDescription:
          'Created. A replay of the same id, spec and startAt returns the existing item.',
      }),
    )
    .errors({
      FORBIDDEN: { message: 'Principal may not request this pipeline' },
      CONFLICT: { message: 'Item exists with a different spec or start time' },
      BAD_REQUEST: {
        message: 'Start time has already passed',
        data: z.object({ reason: z.literal('START_PASSED') }),
      },
    })
    .input(
      z.strictObject({
        id: workIdSchema,
        spec: workSpecSchema,
        /** Earliest start of the first run (README, "Start time"). Omitted
         *  means now. */
        startAt: startAtSchema.optional(),
        /** Caller-supplied delivery address, e.g. Slack's root message
         *  `team/channel/ts` -- it is the caller's own address, so naming
         *  it is fine. The *channel* it is delivered through is never
         *  accepted here (see `workOriginSchema.channel`'s doc comment):
         *  it is derived from the authenticated principal's grant, never
         *  from the request body. */
        thread: z.string().max(512).optional(),
      }),
    )
    .output(itemViewSchema),
  /** Admit one round of a repository-owned claw agent
   *  (docs/repository-agents.md). Requires `work.claw.admit` and a grant
   *  listing the runtime pipeline of the agent's profile. */
  admitAgentRun: base
    .meta(
      openapi({
        method: 'POST',
        path: '/claw/agents/{owner}/{repo}/{name}/runs',
        operationId: 'admitAgentRun',
        summary:
          'Admit a run of a repository-owned claw agent (work.claw.admit required)',
        description:
          'Runs the agent cataloged at `.lcars/agents/{name}` of ' +
          '`{owner}/{repo}`. The round pins the enabled definition and the ' +
          'message. `sourceKey` names one Work item per caller: the same ' +
          'message (and `requestId`) returns its existing round, and a new ' +
          'one supersedes a queued round. Without `sourceKey` every call ' +
          'admits a new item. The report is the settled run message.',
        successStatus: 202,
        successDescription: 'Admitted, or the existing round for this input.',
      }),
    )
    .errors({
      FORBIDDEN: { message: 'Principal may not run this agent' },
      NOT_FOUND: { message: 'No enabled agent by that name' },
      CONFLICT: { message: 'Source key names incompatible Work' },
    })
    .input(
      z.strictObject({
        owner: z.string().regex(/^[\w.-]+$/u),
        repo: z.string().regex(/^[\w.-]+$/u),
        name: z.string().regex(/^[a-z][a-z0-9-]*$/u),
        message: z.string().min(1),
        requestId: z.string().min(1).optional(),
        sourceKey: z.string().min(1).optional(),
      }),
    )
    .output(itemViewSchema),
  get: base
    .meta(
      openapi({
        method: 'GET',
        path: '/items/{id}',
        operationId: 'getItem',
        summary: 'Read a work item',
        description:
          'Requires `work.operator`, `console.admin` or `work.reaper`, except claw work, which its admitting principal, holding `work.claw.admit` for its pipeline, may also read. A caller holding only `work.claw.admit` receives 404 for every item it may not read.',
      }),
    )
    .errors({ NOT_FOUND: { message: 'No such item' } })
    .input(
      z.strictObject({
        id: workIdSchema,
        timeline: z
          .literal('full')
          .optional()
          .describe('Include recorded item events in chronological order.'),
      }),
    )
    .output(
      itemViewSchema.extend({
        timeline: z.array(itemTimelineEventSchema).optional(),
      }),
    ),
  list: base
    .meta(
      openapi({
        method: 'GET',
        path: '/items',
        operationId: 'listItems',
        summary: 'List work items',
        description:
          'Pages over native items newest-first. A response carrying ' +
          '`nextCursor` may still have more behind it -- pass that value ' +
          'back as `cursor` to continue. `state`/`principal`/`repo` filter ' +
          'each page after it is read, so an empty `items` array with a ' +
          '`nextCursor` present means "none on this page", not "no more ' +
          'pages" -- keep paging until `nextCursor` is absent to see every ' +
          'matching item (issue #1546).',
      }),
    )
    .input(
      z.strictObject({
        state: itemStateSchema.optional(),
        principal: z.string().max(128).optional(),
        repo: z.string().max(256).optional(),
        limit: z.coerce.number().int().min(1).max(200).default(50),
        // Additive (issue #1546): the previous `workId` page's *last* raw
        // native task, i.e. a prior response's `nextCursor`. Omitted, a
        // caller sees the first (newest) page exactly as before this
        // field existed -- an old client that never sends it is
        // unaffected.
        cursor: workIdSchema.optional(),
      }),
    )
    .output(
      z.strictObject({
        items: z.array(listedItemViewSchema),
        // Present only when more native tasks may exist behind this page
        // (see `description` above); absent means the underlying store is
        // exhausted, not that this page happened to come back non-empty.
        nextCursor: workIdSchema.optional(),
      }),
    ),
  releaseDraft: base
    .meta(
      openapi({
        method: 'POST',
        path: '/items/{id}/release-draft',
        operationId: 'releaseDraftItem',
        summary:
          'Explicitly release a requested draft after protected publication',
      }),
    )
    .errors({
      NOT_FOUND: { message: 'No such item' },
      FORBIDDEN: {
        message:
          'Only the release owner or a granted administrator may release this draft',
      },
      CONFLICT: { message: 'Draft or reviewed head cannot be released' },
      SERVICE_UNAVAILABLE: { message: 'Delivery evidence unavailable' },
    })
    .input(
      z.strictObject({
        id: workIdSchema,
        head: z.string().regex(/^[a-f0-9]{40}$/u),
      }),
    )
    .output(itemViewSchema),
  cancel: base
    .meta(
      openapi({
        method: 'POST',
        path: '/items/{id}/cancel',
        operationId: 'cancelItem',
        summary: 'Cancel a work item',
        description:
          'Requires `work.operator`, except claw work, which only its ' +
          'admitting principal, holding `work.claw.admit` for its pipeline, ' +
          'may cancel. A caller holding only `work.claw.admit` receives 404 ' +
          'for every item it may not cancel.',
      }),
    )
    .errors({
      NOT_FOUND: { message: 'No such item' },
      FORBIDDEN: { message: 'Principal may not cancel this item' },
      CONFLICT: { message: 'Item already settled' },
    })
    .input(z.strictObject({ id: workIdSchema }))
    .output(itemViewSchema),
  update: base
    .meta(
      openapi({
        method: 'PATCH',
        path: '/items/{id}',
        operationId: 'updateItem',
        summary: "Edit a work item's title and description",
      }),
    )
    .errors({
      NOT_FOUND: { message: 'No such item' },
      CONFLICT: {
        message: 'A run is live, so the item cannot be edited right now',
      },
    })
    .input(
      z.strictObject({
        id: workIdSchema,
        title: workSpecSchema.shape.title,
        description: workSpecSchema.shape.description,
      }),
    )
    .output(itemViewSchema),
  redispatch: base
    .meta(
      openapi({
        method: 'POST',
        path: '/items/{id}/redispatch',
        operationId: 'redispatchItem',
        summary: 'Mint a fresh run for a parked or failed item',
      }),
    )
    .errors({
      NOT_FOUND: { message: 'No such item' },
      // Redispatch mints a fresh run, so it re-checks the same two
      // capabilities `create` did -- the pipeline grant and control-plane
      // membership of the target repo -- against the grants and repository
      // list as they stand NOW, not as they stood when the item was
      // created. Declared here so the published document lists 403 for
      // this path.
      FORBIDDEN: {
        message: 'Principal may not request this pipeline or repository',
      },
      CONFLICT: {
        message:
          'Only a parked or failed item can be redispatched, or the named session has no archived transcript',
      },
      // Sub-project 6: `resumeSessionId` names a session that either
      // doesn't exist, doesn't belong to a run of this item, or isn't a
      // claude-code session -- a malformed request, not a state conflict.
      BAD_REQUEST: {
        message:
          'resumeSessionId does not name a resumable session for this item',
      },
    })
    .input(
      z.strictObject({
        id: workIdSchema,
        // Session ids are opaque UUIDs from the agent CLI, not ULIDs --
        // bounded generously above any real id.
        resumeSessionId: z.string().min(1).max(256).optional(),
        resume: z.boolean().optional(),
        fallbackPipelines: fallbackPipelinesSchema.optional(),
      }),
    )
    .output(itemViewSchema),
  reply: base
    .meta(
      openapi({
        method: 'POST',
        path: '/items/{id}/reply',
        operationId: 'replyToItem',
        summary: "Answer a stopped item's agent and resume its session",
      }),
    )
    .errors({
      NOT_FOUND: { message: 'No such item' },
      FORBIDDEN: {
        message: 'Principal may not request this pipeline or repository',
      },
      // `task-busy` (a run is live) and `task-closed` (canceled) are both
      // state conflicts, reusing the orchestrator's own refusal vocabulary
      // rather than inventing a second one at this boundary.
      CONFLICT: {
        message: 'The item cannot take a reply in its current state',
      },
    })
    .input(
      z.strictObject({
        id: workIdSchema,
        /** The human's turn. Bounded only by the serialized run-parameter
         *  budget the runner can deliver (`WORK_PARAM_TEXT_MAX_BYTES`). */
        text: workReplyTextSchema,
        /** Retries with this key return the original admitted round. Scoped
         * to the item and authenticated principal; changed input conflicts. */
        requestId: workReplyRequestIdSchema.optional(),
        expectedParkedRunId: z
          .string()
          .min(1)
          .max(256)
          .optional()
          .describe(
            'Only admit a new reply if this park still owns the decision.',
          ),
        /** Defaults to true. False starts a fresh session that still
         *  carries the reply text. */
        resume: z.boolean().optional(),
        pipeline: z.enum(PIPELINES).optional(),
        fallbackPipelines: fallbackPipelinesSchema.optional(),
      }),
    )
    .output(
      z.strictObject({
        ...itemViewSchema.shape,
        /** The immutable round accepted by this reply. The current history
         * may already contain a newer round when the response is read. */
        admittedRunId: itemRunViewSchema.shape.runId.describe(
          'Run admitted by this reply, independent of current item history',
        ),
        /** Whether that admitted round is bound to a saved transcript.
         * Admission does not mean an executor has started or resumed yet. */
        resumed: z.boolean(),
        /** The live run named by `admittedRunId` was working and takes this
         * reply. If it settles first, the reply starts a run of its own. */
        steered: z.literal(true).optional(),
      }),
    ),
};
export type ItemsContract = typeof itemsContract;

const githubDispatchModeSchema = z.enum(['implement', 'review']);

/** GitHub permits issue and pull-request bodies up to 65,536 characters.
 * GitHub-anchor dispatch accepts that complete caller shape; the stored Work
 * payload budget keeps any such body whole (see `WORK_PAYLOAD_MAX_BYTES`). */
export const GITHUB_DISPATCH_DESCRIPTION_MAX = 65_536;

/** The ingress-only spec for a GitHub anchor. Title, pipeline, and target use
 * the ordinary Work constraints; description is intentionally wider and may
 * be empty because an empty GitHub body is valid. The route turns it into a
 * stored `WorkSpec` before grant checks or orchestrator storage. */
export const githubDispatchSpecSchema = z.strictObject({
  priority: workSpecSchema.shape.priority,
  title: z.string().min(1).max(WORK_TITLE_MAX),
  description: z.string().max(GITHUB_DISPATCH_DESCRIPTION_MAX),
  pipeline: z.enum(PIPELINES),
  fallbackPipelines: fallbackPipelinesSchema.optional(),
  target: workTargetSchema,
});

/** One explicit response shape for the GitHub-anchor admission path. A
 * duplicate or busy result is a successful, actionable idempotency/mutex
 * answer rather than an HTTP failure: both name the existing durable run. */
const githubDispatchResultSchema = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('accepted'),
    runId: z.string(),
    dispatched: z.boolean(),
  }),
  z.strictObject({ outcome: z.literal('duplicate'), runId: z.string() }),
  z.strictObject({ outcome: z.literal('busy'), runId: z.string() }),
]);

const dispatchBase = oc.meta(
  openapi({ tags: ['dispatches'], spec: withBearer }),
);

/**
 * Contract-first GitHub-anchor admission. The explicit Work spec means this
 * has the same stored Work payload and QueueExecutor brief as every other
 * Work API admission.
 */
export const dispatchesContract = {
  github: dispatchBase
    .meta(
      openapi({
        method: 'POST',
        path: '/dispatches/github',
        operationId: 'dispatchGithubAnchor',
        summary: 'Request a run for a GitHub issue or pull-request anchor',
      }),
    )
    .errors({
      FORBIDDEN: {
        message:
          'Principal may not request this pipeline, repository, or anchor',
      },
      BAD_REQUEST: {
        message: 'Anchor repository must equal the Work target repository',
      },
      CONFLICT: {
        message: 'GitHub anchor already has an immutable Work specification',
      },
    })
    .input(
      z.strictObject({
        anchor: githubDispatchAnchorSchema,
        spec: githubDispatchSpecSchema,
        mode: githubDispatchModeSchema,
        reply: workParamTextSchema.optional(),
        runbook: z.string().min(1).max(128).optional(),
        context: workParamTextSchema.optional(),
        /** Caller-controlled idempotency key. A retry with this same value
         * receives the existing durable run instead of minting another. */
        requestId: z.string().min(1).max(128),
      }),
    )
    .output(githubDispatchResultSchema),
  githubRedispatch: dispatchBase
    .meta(
      openapi({
        method: 'POST',
        path: '/dispatches/github/redispatch',
        operationId: 'redispatchGithubAnchor',
        summary: 'Request another run of an admitted GitHub anchor',
        description:
          'Reuses the immutable Work specification stored by the first ' +
          'GitHub-anchor admission. Callers provide only fresh run ' +
          'parameters and an idempotency key.',
      }),
    )
    .errors({
      NOT_FOUND: { message: 'GitHub anchor has not been admitted' },
      FORBIDDEN: {
        message:
          'Principal may not request this pipeline, repository, or anchor',
      },
      CONFLICT: { message: 'GitHub anchor cannot be redispatched' },
    })
    .input(
      z.strictObject({
        anchor: githubDispatchAnchorSchema,
        mode: githubDispatchModeSchema,
        reply: workParamTextSchema.optional(),
        runbook: z.string().min(1).max(128).optional(),
        context: workParamTextSchema.optional(),
        /** Caller-controlled idempotency key for this redispatch. */
        requestId: z.string().min(1).max(128),
        fallbackPipelines: fallbackPipelinesSchema.optional(),
      }),
    )
    .output(githubDispatchResultSchema),
  githubCancel: dispatchBase
    .meta(
      openapi({
        method: 'POST',
        path: '/dispatches/github/cancel',
        operationId: 'cancelGithubAnchorAttempt',
        summary: 'Cancel the unclaimed active run of a GitHub anchor',
        description:
          'Settles an attempt no executor has claimed, such as one queued ' +
          'on a provider that is out of quota. The anchor stays open, so a ' +
          'later redispatch, label or comment admits a fresh run. A claimed ' +
          'run is a live provider conversation and is refused. `runId` ' +
          'fences a newer attempt from a stale cancel; when omitted, the ' +
          "anchor's current active run is canceled.",
      }),
    )
    .errors({
      NOT_FOUND: {
        message: 'GitHub anchor has not been admitted or has no active run',
      },
      FORBIDDEN: {
        message: 'Principal may not cancel runs of this repository',
      },
      CONFLICT: {
        message: 'The run was claimed, settled, or is not the active attempt',
      },
    })
    .input(
      z.strictObject({
        anchor: githubDispatchAnchorSchema,
        runId: z.string().min(1).max(256).optional(),
      }),
    )
    .output(
      z.strictObject({ outcome: z.literal('canceled'), runId: z.string() }),
    ),
};

/** A `cron` field is only accepted once it parses: `parseCron` throws on
 *  anything malformed, so a bad expression is refused at the API's input
 *  validation boundary (400) rather than reaching the store. */
const cronExpressionSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(
    (value) => {
      try {
        parseCron(value);
        return true;
      } catch {
        return false;
      }
    },
    { message: 'must be a valid 5-field UTC cron expression' },
  );

const scheduleViewSchema = z.strictObject({
  id: workIdSchema,
  cron: z.string(),
  // Optional, not required: a stored `spec` that no longer validates
  // (a schema tightened out from under an already-stored schedule, or a
  // hand-edited document -- the same case the tick handler's own
  // `workSpecSchema.parse` guards against) must not 500 `list`/`get`, or
  // block `enable`/`disable` on a schedule an operator needs to touch
  // precisely because it is broken. See `viewSafe` (`schedule-router.ts`).
  spec: workSpecSchema.optional(),
  enabled: z.boolean(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastSlotAt: z.string().optional(),
  lastItemId: workIdSchema.optional(),
  disabledReason: z.enum(['grant-revoked', 'operator', 'invalid']).optional(),
  revision: z.number().int().nonnegative(),
  nextDueAt: z.iso.datetime().optional(),
  pendingItemId: workIdSchema.optional(),
  lastClosedSlotAt: z.iso.datetime({ offset: false }).optional(),
});

const scheduleBase = oc.meta(
  openapi({ tags: ['schedules'], spec: withBearer }),
);

export const schedulesContract = {
  create: scheduleBase
    .meta(
      openapi({
        method: 'PUT',
        path: '/schedules/{id}',
        operationId: 'createSchedule',
        summary: 'Create a cron schedule (idempotent by client ULID)',
        successStatus: 201,
        successDescription:
          'Created. A replay of the same id, cron, and spec returns the existing schedule.',
      }),
    )
    .errors({
      FORBIDDEN: { message: 'Principal may not request this pipeline' },
      CONFLICT: {
        message: 'Schedule exists with a different cron or spec',
      },
      // Declared explicitly (rather than left to oRPC's automatic 400 on
      // a zod input-validation failure) so the generated OpenAPI document
      // lists 400 for this route -- see `contract.spec.ts`'s "documents
      // every status" test. The router's create handler (Task 5) also
      // throws this explicitly for the one case zod's `cronExpressionSchema`
      // cannot catch: a syntactically valid cron that never fires.
      BAD_REQUEST: { message: 'Malformed cron expression' },
    })
    .input(
      z.strictObject({
        id: workIdSchema,
        cron: cronExpressionSchema,
        spec: workSpecSchema,
        enabled: z.boolean().optional(),
      }),
    )
    .output(scheduleViewSchema),
  update: scheduleBase
    .meta(
      openapi({
        method: 'PATCH',
        path: '/schedules/{id}',
        operationId: 'updateSchedule',
        summary: 'Edit a schedule at its current configuration revision',
      }),
    )
    .errors({
      NOT_FOUND: { message: 'No such schedule' },
      FORBIDDEN: {
        message: 'No grant for this schedule or requested pipeline',
      },
      CONFLICT: { message: 'Schedule changed; reload before editing' },
      BAD_REQUEST: { message: 'Malformed or impossible cron expression' },
    })
    .input(
      z.strictObject({
        id: workIdSchema,
        expectedRevision: z.number().int().nonnegative(),
        cron: cronExpressionSchema,
        spec: workSpecSchema,
        enabled: z.boolean(),
      }),
    )
    .output(scheduleViewSchema),
  delete: scheduleBase
    .meta(
      openapi({
        method: 'DELETE',
        path: '/schedules/{id}',
        operationId: 'deleteSchedule',
        summary:
          'Delete future recurrence; an already admitted occurrence may finish',
      }),
    )
    .errors({
      NOT_FOUND: { message: 'No such schedule' },
      FORBIDDEN: { message: 'No grant for this schedule' },
      CONFLICT: { message: 'Schedule changed; reload before deleting' },
    })
    .input(
      z.strictObject({
        id: workIdSchema,
        expectedRevision: z.number().int().nonnegative(),
      }),
    )
    .output(
      z.strictObject({
        id: workIdSchema,
        deleted: z.literal(true),
        pendingItemId: workIdSchema.optional(),
      }),
    ),
  get: scheduleBase
    .meta(
      openapi({
        method: 'GET',
        path: '/schedules/{id}',
        operationId: 'getSchedule',
        summary: 'Read a cron schedule',
      }),
    )
    .errors({ NOT_FOUND: { message: 'No such schedule' } })
    .input(z.strictObject({ id: workIdSchema }))
    .output(scheduleViewSchema),
  list: scheduleBase
    .meta(
      openapi({
        method: 'GET',
        path: '/schedules',
        operationId: 'listSchedules',
        summary: 'List cron schedules',
      }),
    )
    .input(
      z.strictObject({
        limit: z.coerce.number().int().min(1).max(200).default(50),
      }),
    )
    .output(z.strictObject({ schedules: z.array(scheduleViewSchema) })),
  enable: scheduleBase
    .meta(
      openapi({
        method: 'POST',
        path: '/schedules/{id}/enable',
        operationId: 'enableSchedule',
        summary: 'Enable a cron schedule',
      }),
    )
    .errors({
      NOT_FOUND: { message: 'No such schedule' },
      FORBIDDEN: { message: 'No grant for this schedule' },
      CONFLICT: { message: 'Schedule changed; reload before toggling' },
      BAD_REQUEST: {
        message: 'Repair the invalid schedule before enabling it',
      },
    })
    .input(
      z.strictObject({
        id: workIdSchema,
        expectedRevision: z.number().int().nonnegative(),
      }),
    )
    .output(scheduleViewSchema),
  disable: scheduleBase
    .meta(
      openapi({
        method: 'POST',
        path: '/schedules/{id}/disable',
        operationId: 'disableSchedule',
        summary: 'Disable a cron schedule',
      }),
    )
    .errors({
      NOT_FOUND: { message: 'No such schedule' },
      FORBIDDEN: { message: 'No grant for this schedule' },
      CONFLICT: { message: 'Schedule changed; reload before toggling' },
      BAD_REQUEST: {
        message: 'Repair the invalid schedule before enabling it',
      },
    })
    .input(
      z.strictObject({
        id: workIdSchema,
        expectedRevision: z.number().int().nonnegative(),
      }),
    )
    .output(scheduleViewSchema),
  tick: scheduleBase
    .meta(
      openapi({
        method: 'POST',
        path: '/schedules/tick',
        operationId: 'tickSchedules',
        summary:
          "Mint items for every enabled schedule's latest due slot (work.cron required)",
        // The route remains visibly distinct from schedule CRUD: only a
        // Google-authenticated service principal with work.cron may tick it.
        // The ordinary bearer scheme is accurate because authorization is
        // the server-owned grant, not a GitHub workflow identity.
        tags: ['cron'],
      }),
    )
    .input(z.strictObject({}))
    .output(
      z.strictObject({
        ticked: z.number(),
        minted: z.array(
          z.strictObject({ scheduleId: workIdSchema, itemId: workIdSchema }),
        ),
        disabled: z.array(workIdSchema),
        // One schedule's unexpected failure (a `mintItem` or store-write
        // rejection -- anything not already handled by `disabled`)
        // never aborts the rest of the tick; it lands here
        // instead so the caller (and its logs) can see which schedule and
        // why without the whole route failing closed.
        errors: z.array(
          z.strictObject({ scheduleId: workIdSchema, message: z.string() }),
        ),
      }),
    ),
};

/** A broker run id, owned and minted by the orchestrator. The orchestrator's
 * longest legal GitHub run ID is 175 characters (140-char owner/repository,
 * 16-digit issue, and 16-digit generation); keep this standalone contract
 * literal in sync without importing the storage-oriented orchestrator lib. */
const runIdSchema = z.string().min(1).max(175);

/** Authenticated identity only: no dispatch payload or credential material. */
export const runIntrospectionSchema = z.strictObject({
  version: z.literal(1),
  runId: runIdSchema,
  repository: workTargetSchema.shape.repo.max(140),
  anchor: z.union([
    z.strictObject({
      repo: workTargetSchema.shape.repo.max(140),
      issue: z.number().int().positive(),
    }),
    z.strictObject({ workId: workIdSchema }),
  ]),
  issueUrl: z.url().max(256).nullable(),
  verifiedAt: z.iso.datetime(),
  /** Effective existing authentication deadline, never a lease renewal. */
  validUntil: z.iso.datetime(),
});

export const runClaimResponseSchema = z.strictObject({
  placementAware: z.literal(true).optional(),
  runId: runIdSchema,
  /** Present for native Work anchors only. */
  workId: workIdSchema.optional(),
  pipeline: z.string(),
  /** The run's Work mode. The executor launches `review` runs with its
   * smaller review shape when one is configured. */
  mode: z.string().min(1).max(64).optional(),
  /** The run's priority. The executor labels the worker Pod with it. */
  priority: workSpecSchema.shape.priority,
  /** A goose recipe whose admitted profile runs its tools on Claude or
   * Antigravity; the executor projects that credential only into that worker. */
  providerAuth: z.enum(['claude', 'agy']).optional(),
  token: z.string(),
  expiresAt: z.string(),
});

const runBriefSharedSchema = {
  issue: trackerIssueSchema.optional(),
  pipeline: z.string(),
  /** The worker behavior requested at admission, never inferred from labels. */
  mode: z.string(),
  reply: z.string(),
  /** Channel and principal of a reply round's human turn, from
   *  `Run.params.replyChannel`/`replyPrincipal`. Empty for every other
   *  mode, the same convention `reply` itself already uses. */
  replyChannel: z.string(),
  replyPrincipal: z.string(),
  runbook: z.string(),
  context: z.string(),
  /** The exact pull-request commit a review run was dispatched to review
   *  (`Run.params.reviewHead`); the runner checks it out and binds the
   *  review's `commit_id` to it. */
  reviewHead: z
    .string()
    .regex(/^[0-9a-f]{40}$/u)
    .optional(),
  attemptId: z.string(),
  generation: z.number().int().positive(),
  intentId: z.string(),
  /** This Console accepts an authenticated investigator dependency wait. */
  agentDependencyWait: z.literal(true).optional(),
  /** Terminal evidence for this successor's exact admitted dependency. */
  agentDependency: z
    .strictObject({
      workId: workIdSchema,
      state: z.enum(['done', 'failed', 'canceled', 'parked', 'unavailable']),
      runId: runIdSchema.optional(),
      ok: z.boolean().optional(),
      summary: z.string().optional(),
      report: z.string().optional(),
      reportAvailability: z.enum(['complete', 'partial', 'unavailable']),
    })
    .optional(),
  // Present iff the run's params carried a resume request. The same shape the
  // old hosted `work` input carried, so one provider adapter can consume it.
  resume: z
    .strictObject({
      sessionId: z.string(),
      transcriptGcsUri: z.string(),
    })
    .optional(),
  /** True iff `Run.params.crossRepo === 'true'` (#1993's
   *  `agent-option:cross-repo`) -- the runner's `checkoutToken` grants then
   *  cover every watched repository's owner, not just the anchor's own.
   *  Never present as `false`; absent means the option was not requested. */
  crossRepo: z.boolean().optional(),
  /** Optional run-level execution timeout override (1..80 minutes) for
   *  repository harness jobs (`execution.timeout`). */
  timeoutMinutes: z.number().int().min(1).max(80).optional(),
  /** True iff this repository job run's profile pins a credential set; the
   *  runner fetches `GET /runs/{runId}/job-secrets` before starting the
   *  provider process and cleans up materialized secret files on exit. */
  jobSecrets: z.literal(true).optional(),
  /** True iff this repository job runs a Claude Code workflow; the runner then
   *  lets background work run until the run's own deadline. */
  jobWorkflow: z.literal(true).optional(),
  /** True iff this report job's profile documents follow-up issues in its
   *  target repository (docs/repository-jobs.md, `oncall-retro`). */
  followUpIssues: z.literal(true).optional(),
};

/** Native Work preserves its existing top-level `id`/`spec` fields so an
 * already-deployed direct runner can consume the brief while the GitHub-anchor
 * branch rolls out. */
const nativeRunBriefSchema = z.strictObject({
  id: workIdSchema,
  spec: storedWorkSpecSchema,
  draftHandoff: z
    .strictObject({ releasePrincipal: z.string().min(1).max(128) })
    .optional(),
  anchor: z.strictObject({
    type: z.literal('work'),
    id: workIdSchema,
    title: z.string(),
    body: z.string(),
    target_repo: z.string(),
    html_url: z.string(),
  }),
  ...runBriefSharedSchema,
});

/** GitHub issue and PR anchors carry the Work specification that every
 * QueueExecutor direct runner uses to prepare its dispatch. */
const githubRunBriefSchema = z.strictObject({
  anchor: z.strictObject({
    type: z.literal('github'),
    repo: z.string(),
    issue: z.number().int().positive(),
    html_url: z.string(),
  }),
  work: z.strictObject({ spec: workSpecSchema }),
  ...runBriefSharedSchema,
});

export { AGENT_HARNESSES };
export const agentHarnessSchema = z.enum(AGENT_HARNESSES);
export type AgentHarness = z.infer<typeof agentHarnessSchema>;

/** A harness's ACP session mode. What it controls is the harness's own:
 * the permission policy for Codex (`read-only`) and Claude Code (`plan`), a
 * thinking level for OpenClaw, whose tool permissions come from its config
 * and exec approvals. */
export const agentModeSchema = z.string().regex(/^[A-Za-z][\w-]{0,63}$/u);

const agentBriefFileSchema = z.strictObject({
  path: z.string().min(1),
  mode: z.enum(['100644', '100755']),
  sha: z.string().regex(/^[a-f0-9]{40}$/u),
  content: z.string(),
});
const agentBriefFields = {
  agent: z.string(),
  revision: z.string().regex(/^[a-f0-9]{40}$/u),
  digest: z.string().regex(/^[a-f0-9]{64}$/u),
  requireToolEvidence: z.boolean(),
  message: z.string().min(1),
};

/** A repository-owned agent's round (docs/repository-agents.md): the pinned
 * definition read from GitHub by blob SHA, and the message that is the
 * agent's brief. The launcher materializes the files (base64 content, git
 * mode) and verifies `digest` before running the agent.
 *
 * A round that names a harness or a mode carries its files as `definition`,
 * and only such a round has the definition's `home/` settings applied. A
 * launcher from before harnesses reads only `files`, so it refuses such a
 * brief instead of running the agent on OpenClaw under a policy its
 * definition never asked for. */
export const agentRunBriefSchema = z.union([
  z.strictObject({
    ...agentBriefFields,
    files: z.array(agentBriefFileSchema),
  }),
  z.strictObject({
    ...agentBriefFields,
    /** The harness that runs the turn; omitted means OpenClaw. */
    harness: agentHarnessSchema.optional(),
    /** The ACP session mode to select before the prompt. Omitted means the
     * mode the launcher runs that harness in: the harness's own default for
     * OpenClaw and Claude Code, `workspace-write` for Codex. */
    mode: agentModeSchema.optional(),
    definition: z.array(agentBriefFileSchema),
  }),
]);
export type AgentRunBrief = z.infer<typeof agentRunBriefSchema>;

/** An invoked agent round as its invoking run sees it: the item state and,
 * once settled, whether it produced a report and the report itself. */
export const agentRunStatusSchema = z.strictObject({
  workId: workIdSchema,
  state: z.string(),
  ok: z.boolean().optional(),
  summary: z.string().optional(),
  report: z.string().optional(),
});
export type AgentRunStatus = z.infer<typeof agentRunStatusSchema>;

/** A claw run reads its zone, not a repository: its anchor names no
 * `target_repo`. `claw` carries the agent's pinned definition and message
 * the launcher hands to its single turn. */
const clawRunBriefSchema = z.strictObject({
  id: workIdSchema,
  spec: clawWorkSpecSchema,
  anchor: z.strictObject({
    type: z.literal('work'),
    id: workIdSchema,
    title: z.string(),
    body: z.string(),
    html_url: z.string(),
  }),
  ...runBriefSharedSchema,
  mode: z.literal('claw'),
  claw: agentRunBriefSchema,
});

export const runBriefSchema = z.union([
  nativeRunBriefSchema,
  githubRunBriefSchema,
  clawRunBriefSchema,
]);

/** `claim` is called by a runner authenticating with its own console
 *  bearer token (the same `bearerAuth` scheme `itemsContract` uses) --
 *  there is no run token yet, since claiming a run is what mints one. The
 *  other run routes are called by the runner presenting the token
 *  `claim` returned, hence the distinct `runToken` scheme. */
const runToken = { security: [{ runToken: [] }] };
const withRunToken = (current: OpenAPIV3_2.OperationObject) => ({
  ...current,
  ...runToken,
});

const runBase = oc.meta(openapi({ tags: ['runs'] }));

const runCheckout = runBase
  .errors({
    UNAUTHORIZED: { message: 'Invalid or expired run token' },
    CONFLICT: { message: 'Worker generation or credential refused' },
    FORBIDDEN: { message: 'Recipe occurrence or execution profile refused' },
  })
  .input(z.strictObject({ runId: runIdSchema }))
  .output(
    z.strictObject({
      // The anchor repo's own credential -- unchanged meaning, present
      // and unchanged whether or not `grants` is. When `grants` is
      // present, `token`/`expiresAt` are simply that grant's own owner's
      // token (see `runs-router.ts`'s `checkoutToken` handler).
      token: z.string(),
      expiresAt: z.string().nullable(),
      repository: z.string(),
      /** Dedicated App identity; present only for review-mode credentials. */
      reviewerLogin: z.string().optional(),
      /** Explicit personal credential selection for a Goose occurrence. */
      refreshAt: z.string().optional(),
      identity: z
        .strictObject({
          login: z.string().regex(/^[a-zA-Z0-9-]{1,39}$/u),
          git: z.strictObject({ name: z.string(), email: z.string() }),
        })
        .optional(),
      gitIdentity: z
        .strictObject({ name: z.string(), email: z.string() })
        .optional(),
      /** Present iff the run's `agent-option:cross-repo` was requested
       *  (`params.crossRepo === 'true'`, #1993): one entry per distinct
       *  GitHub owner among the fleet's watched repositories, including
       *  the anchor's own, each token scoped to every watched repo name
       *  under that owner. A single installation token can never span
       *  two owners. Absent entirely -- never an empty array -- when the
       *  option was not requested. */
      grants: z
        .array(
          z.strictObject({
            owner: z.string(),
            repositories: z.array(z.string()),
            token: z.string(),
            expiresAt: z.string(),
          }),
        )
        .optional(),
    }),
  );

export const runsContract = {
  /** A dispatched run invokes a repository-owned agent (`lcars investigate`,
   *  docs/repository-agents.md) as `run:<runId>`, when the agent's profile
   *  opts in to run callers. One round per `requestId` for this run. */
  invokeAgent: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/agents/{owner}/{repo}/{name}',
        operationId: 'invokeRunAgent',
        summary: 'Admit an agent round on behalf of a live run',
        spec: withRunToken,
        successStatus: 202,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      FORBIDDEN: { message: 'This run may not invoke that agent' },
      NOT_FOUND: { message: 'No enabled agent by that name' },
      CONFLICT: { message: 'Request id names an incompatible round' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        owner: z.string().regex(/^[\w.-]+$/u),
        repo: z.string().regex(/^[\w.-]+$/u),
        name: z.string().regex(/^[a-z][a-z0-9-]*$/u),
        requestId: z.string().min(1),
        message: z.string().min(1),
      }),
    )
    .output(agentRunStatusSchema),
  /** Read back an agent round this run invoked. */
  agentRun: runBase
    .meta(
      openapi({
        method: 'GET',
        path: '/runs/{runId}/agent-runs/{workId}',
        operationId: 'getRunAgentRun',
        summary: 'Read an agent round this live run invoked',
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      NOT_FOUND: { message: 'No agent round by that id for this run' },
    })
    .input(z.strictObject({ runId: runIdSchema, workId: workIdSchema }))
    .output(agentRunStatusSchema),
  jobSecrets: runBase
    .meta(
      openapi({
        method: 'GET',
        path: '/runs/{runId}/job-secrets',
        operationId: 'getRunJobSecrets',
        summary: 'Resolve the admitted credential set for a live recipe run',
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      FORBIDDEN: { message: 'Job credential grant refused' },
      CONFLICT: { message: 'Selected secret unavailable' },
    })
    .input(z.strictObject({ runId: runIdSchema }))
    .output(jobSecretDeliverySchema),
  issueSource: runBase
    .meta(
      openapi({
        method: 'GET',
        path: '/runs/{runId}/issue-source',
        operationId: 'getRunIssueSource',
        summary: 'Read this run’s issue source and a bounded page of comments',
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      NOT_FOUND: { message: 'Run has no issue source' },
      FORBIDDEN: {
        message: 'Source moved outside the admitted repository scope',
      },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        cursor: z.string().max(2048).optional(),
      }),
    )
    .output(
      z.strictObject({
        issue: trackerIssueSchema,
        admittedIssue: trackerIssueSchema.optional(),
        comments: z.array(issueCommentSchema),
        nextCursor: z.string().optional(),
      }),
    ),
  claim: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/claim',
        operationId: 'claimRun',
        summary:
          'Claim the oldest queued run allowed to the executor principal',
        successStatus: 200,
        spec: withBearer,
      }),
    )
    // oRPC's OpenAPI *doc generator* (unlike its runtime error encoder)
    // only documents a status for an error the contract names explicitly
    // -- it does not fall back to `COMMON_ERROR_STATUSES` the way the
    // request-time handler does. `claim`'s 401 comes from the router-level
    // `executor` middleware (Task 7), which throws a bare
    // `ORPCError('UNAUTHORIZED')`; naming it here is what makes the
    // published document list 401 for this route at all.
    .errors({
      UNAUTHORIZED: { message: 'work.executor scope required' },
    })
    .input(
      z.strictObject({
        runner: z.string().min(1).max(256),
        placementAware: z.literal(true).optional(),
        reviewOnly: z.literal(true).optional(),
        /** Set while a background Pod waits for room; returns other work. */
        skipBackground: z.literal(true).optional(),
      }),
    )
    .output(runClaimResponseSchema.optional()),
  recipeBrief: runBase
    .meta(
      openapi({
        method: 'GET',
        path: '/runs/{runId}/recipe',
        operationId: 'recipeBrief',
        summary: 'Fetch an admitted recipe',
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      FORBIDDEN: { message: 'Recipe occurrence or execution profile refused' },
      CONFLICT: { message: 'Worker generation refused' },
    })
    .input(z.strictObject({ runId: runIdSchema }))
    .output(z.record(z.string(), z.unknown())),
  recipeComplete: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/recipe',
        operationId: 'recipeComplete',
        summary: 'Complete an admitted recipe',
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      FORBIDDEN: { message: 'Not a recipe occurrence' },
      CONFLICT: { message: 'Worker generation or completion refused' },
    })
    .input(z.strictObject({ runId: runIdSchema, result: z.unknown() }))
    .output(z.strictObject({ runId: runIdSchema, state: z.string() })),
  brief: runBase
    .meta(
      openapi({
        method: 'GET',
        path: '/runs/{runId}/brief',
        operationId: 'getRunBrief',
        summary: "Fetch a claimed run's dispatch brief",
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      CONFLICT: { message: 'Worker generation refused' },
    })
    .input(z.strictObject({ runId: runIdSchema }))
    .output(runBriefSchema),
  introspect: runBase
    .meta(
      openapi({
        method: 'GET',
        path: '/runs/{runId}/introspect',
        operationId: 'introspectRun',
        summary: 'Verify live run identity without renewing or changing it',
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      CONFLICT: { message: 'Worker generation refused' },
    })
    .input(z.strictObject({ runId: runIdSchema }))
    .output(runIntrospectionSchema),
  heartbeat: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/heartbeat',
        operationId: 'heartbeatRun',
        summary: "Renew a claimed run's lease",
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      CONFLICT: { message: 'Worker generation refused' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        /** Trusted worker observed successful OS spawn of the provider CLI.
         * Omit for bootstrap/ordinary liveness; server records the first report. */
        providerProcessStarted: z.literal(true).optional(),
        /** Archive restore result only. Provider activity is separate. */
        sessionRestore: z.enum(['restored', 'failed']).optional(),
        /** The provider's driver takes messages; read with
         * `providerProcessStarted`. Goose and claw jobs have no driver. */
        drive: z.literal('driver').optional(),
      }),
    )
    .output(
      z.strictObject({
        runId: runIdSchema,
        expiresAt: z.string(),
        reviewerLogin: z.string().optional(),
        /** The Console refused this review's verdict or park because the
         *  pull request moved on; the run settles without a correction. */
        reviewSuperseded: z.literal(true).optional(),
      }),
    ),
  acceptSteers: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/control/ack',
        operationId: 'acceptRunSteers',
        summary: 'Report the waiting messages the harness accepted',
        spec: withRunToken,
      }),
    )
    .errors({ UNAUTHORIZED: { message: 'Invalid or expired run token' } })
    .input(
      z.strictObject({
        runId: runIdSchema,
        ids: z.array(z.string().min(1).max(400)).min(1).max(32),
      }),
    )
    .output(z.strictObject({ runId: runIdSchema })),
  placement: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/placement',
        operationId: 'observeRunPlacement',
        summary: 'Report exact-claim scheduler placement',
        spec: withBearer,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'work.executor scope required' },
      FORBIDDEN: { message: 'executor may not observe this claim' },
      NOT_FOUND: { message: 'unknown run' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        runner: z.string().min(1).max(256),
        claimFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        placement: runPlacementSchema,
      }),
    )
    .output(z.strictObject({ runId: runIdSchema })),
  startupPlacement: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/startup-placement',
        operationId: 'observeRunStartupPlacement',
        summary: 'Report exact executor-owned worker placement',
        spec: withBearer,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'work.executor scope required' },
      FORBIDDEN: {
        message: 'executor does not own this placement-aware claim',
      },
      CONFLICT: { message: 'Placement observation refused' },
      NOT_FOUND: { message: 'unknown run' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        runner: z.string().min(1).max(256),
        claimFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        jobUid: z.string().min(1).max(256),
        observedAt: z.iso.datetime(),
        placed: z.boolean(),
      }),
    )
    .output(
      z.strictObject({
        runId: runIdSchema,
        jobUid: z.string(),
        expiresAt: z.string(),
      }),
    ),
  claimStatus: runBase
    .meta(
      openapi({
        method: 'GET',
        path: '/runs/{runId}/claim-status',
        operationId: 'getRunClaimStatus',
        summary: "Read the authenticated executor's exact claim liveness",
        spec: withBearer,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'work.executor scope required' },
      FORBIDDEN: { message: 'executor may not inspect this claim' },
      NOT_FOUND: { message: 'unknown run' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        runner: z.string().min(1).max(256),
        claimFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .output(
      z.strictObject({
        runId: runIdSchema,
        runner: z.string(),
        claimFingerprint: z.string(),
        status: z.enum(['live', 'settled']),
      }),
    ),
  /** The executor's own report that the container or Job it launched for
   *  a claimed run has terminated. Authenticated like `claim` (the
   *  executor's `work.executor` bearer, not the run token, which lives only
   *  inside the worker), and only by the principal that claimed the run,
   *  reporting the same `runner` name it claimed with -- anything else is
   *  403. A still-live run is settled `lost` immediately and auto-retried;
   *  an already-settled run is returned unchanged to its claimant, so the
   *  executor may report every exit it observes. */
  exit: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/exit',
        operationId: 'reportRunExit',
        summary: "Report that a claimed run's worker terminated",
        successStatus: 200,
        spec: withBearer,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'work.executor scope required' },
      FORBIDDEN: { message: 'executor may not report this run' },
      NOT_FOUND: { message: 'unknown run' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        runner: z.string().min(1).max(256),
        /** Required for live settlement; absent legacy reports are terminal-only. */
        claimFingerprint: z
          .string()
          .regex(/^[a-f0-9]{64}$/)
          .optional(),
      }),
    )
    .output(
      z.strictObject({
        runId: runIdSchema,
        state: z.string(),
        /** A finished run's result, for the executor's bounded outcome
         * metrics; absent for any other state. */
        ok: z.boolean().optional(),
      }),
    ),
  /** What a claimed run's worker saw its agent do, reported before the run
   *  completes. It never decides the run's outcome: `complete` does. */
  evidence: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/evidence',
        operationId: 'reportRunEvidence',
        summary: "Record what a claimed run's agent did",
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        evidence: runEvidenceReportSchema,
      }),
    )
    .output(z.strictObject({ runId: runIdSchema })),
  complete: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/complete',
        operationId: 'completeRun',
        summary: "Report a claimed run's outcome",
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      CONFLICT: { message: 'Worker generation refused' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        outcome: z.unknown(),
        outcomeReference: z.unknown().optional(),
        /** The agent's whole final message for this round (spec: "Runner
         *  changes"), stored whole and never truncated. Bounded only by
         *  `RUN_MESSAGE_MAX_BYTES` UTF-8 bytes, refused at the boundary. */
        message: z
          .string()
          .refine((value) => runMessageBytes(value) <= RUN_MESSAGE_MAX_BYTES, {
            message: `Message exceeds ${RUN_MESSAGE_MAX_BYTES} UTF-8 bytes`,
          })
          .describe(
            `The whole final message, stored and returned whole; at most ${RUN_MESSAGE_MAX_BYTES} UTF-8 bytes.`,
          )
          .optional(),
        /** A report settled from its saved body after this non-zero
         *  provider exit (libs/work/README.md "Report deliverable"). */
        recoveredAfterProviderExit: recoveredProviderExitSchema
          .describe(
            'The non-zero provider exit a report was recovered after; set only with outcome report.',
          )
          .optional(),
      }),
    )
    .output(z.strictObject({ runId: runIdSchema, state: z.string() })),
  checkoutToken: runCheckout.meta(
    openapi({
      method: 'GET',
      path: '/runs/{runId}/checkout-token',
      operationId: 'getRunCheckoutToken',
      summary:
        "Mint a short-lived GitHub token for a claimed run's target repo",
      spec: withRunToken,
    }),
  ),
  reviewerCheckoutToken: runCheckout.meta(
    openapi({
      method: 'GET',
      path: '/runs/{runId}/reviewer-checkout-token',
      operationId: 'getRunReviewerCheckoutToken',
      summary: 'Mint a GitHub token for a run bound to the reviewer App',
      spec: withRunToken,
    }),
  ),
  submitReview: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/review',
        operationId: 'submitRunReview',
        summary:
          'Submit a verdict on the claimed review run’s pull request and head',
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      FORBIDDEN: { message: 'Not a GitHub review run' },
      CONFLICT: { message: 'Review head or verdict refused' },
      UNPROCESSABLE_CONTENT: {
        status: 422,
        message: 'GitHub rejected the review payload',
      },
      BAD_GATEWAY: { message: 'GitHub review unavailable' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        commit_id: z.string().regex(/^[0-9a-f]{40}$/),
        event: z.enum(['APPROVE', 'REQUEST_CHANGES']),
        body: z.string().trim().min(1).max(60_000),
        comments: z
          .array(
            z.strictObject({
              path: z.string().min(1).max(4096),
              body: z.string().trim().min(1).max(10_000),
              line: z.number().int().positive(),
              side: z.enum(['LEFT', 'RIGHT']),
              start_line: z.number().int().positive().optional(),
              start_side: z.enum(['LEFT', 'RIGHT']).optional(),
            }),
          )
          .max(30),
      }),
    )
    .output(z.strictObject({ id: z.number().int(), html_url: z.url() })),
  parkReview: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/review-park',
        operationId: 'parkRunReview',
        summary:
          'Park the claimed review run with a structured blocker comment on its pull request',
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      FORBIDDEN: { message: 'Not a GitHub review run' },
      CONFLICT: { message: 'Review park refused' },
      BAD_GATEWAY: { message: 'GitHub review unavailable' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        body: z.string().trim().min(1).max(60_000),
      }),
    )
    .output(z.strictObject({ id: z.number().int(), html_url: z.url() })),
  resolveReviewThreads: runBase
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/review-threads/resolve',
        operationId: 'resolveRunReviewThreads',
        summary:
          "Resolve the LCARS reviewer's own fixed review threads on the claimed review run's pull request",
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      FORBIDDEN: { message: 'Not a GitHub review run' },
      CONFLICT: { message: 'Review thread resolution refused' },
      BAD_GATEWAY: { message: 'GitHub review unavailable' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        threadIds: z.array(z.string().min(1).max(200)).min(1).max(50),
      }),
    )
    .output(
      z.strictObject({
        resolved: z.array(z.string()),
        refused: z.array(z.string()),
      }),
    ),
  codexAuth: runBase
    .meta(
      openapi({
        method: 'GET',
        path: '/runs/{runId}/codex-auth',
        operationId: 'getRunCodexAuth',
        summary:
          'Restore the centrally owned Codex lineage for an authorized run',
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid, expired, or non-Codex run token' },
      NOT_FOUND: { message: 'Codex authentication is not seeded' },
      CONFLICT: { message: 'Codex subscription authentication is in use' },
      INTERNAL_SERVER_ERROR: {
        message: 'Codex authentication storage is unavailable',
      },
    })
    .input(z.strictObject({ runId: runIdSchema }))
    .output(
      z.strictObject({
        authBase64: z
          .string()
          .min(1)
          .max(512 * 1024),
        generation: z.string().regex(/^\d+$/u),
        sha256: z.string().regex(/^[0-9a-f]{64}$/u),
      }),
    ),
  persistCodexAuth: runBase
    .meta(
      openapi({
        method: 'PUT',
        path: '/runs/{runId}/codex-auth',
        operationId: 'persistRunCodexAuth',
        summary:
          "Persist an authorized Codex run's conditionally rotated central lineage",
        spec: withRunToken,
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Invalid, expired, or non-Codex run token' },
      BAD_REQUEST: { message: 'Codex authentication payload is invalid' },
      CONFLICT: { message: 'Codex authentication was already rotated' },
      INTERNAL_SERVER_ERROR: {
        message: 'Codex authentication storage is unavailable',
      },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        generation: z.string().regex(/^[1-9]\d*$/u),
        restoredSha256: z.string().regex(/^[0-9a-f]{64}$/u),
        authBase64: z
          .string()
          .min(1)
          .max(512 * 1024),
        authFailure: z
          .enum([
            'access-token-refresh-failed',
            'refresh-token-reused',
            'codex-login-401',
          ])
          .optional(),
      }),
    )
    .output(
      z.strictObject({
        status: z.enum(['updated', 'unchanged', 'skipped-burned']),
      }),
    ),
};

export const agentEventSubscriptionViewSchema = z.strictObject({
  /** This host must hold the native stream for this non-App PR. */
  githubStream: z.boolean().optional(),
  id: agentEventSubscriptionIdSchema,
  key: z.string(),
  source: z.enum(
    Object.keys(AGENT_EVENT_SOURCES) as [
      keyof typeof AGENT_EVENT_SOURCES,
      ...(keyof typeof AGENT_EVENT_SOURCES)[],
    ],
  ),
  kinds: z.array(z.string()).optional(),
  until: z.string().optional(),
  excludeActors: z.array(z.string()).optional(),
  excludeSelf: z.boolean().optional(),
  deliver: agentEventDeliveryModeSchema.optional(),
  status: agentEventSubscriptionStatusSchema.optional(),
  pendingExpiresAt: z.iso.datetime().optional(),
  target: agentEventTargetSchema,
  createdAt: z.iso.datetime(),
});
export type AgentEventSubscriptionView = z.output<
  typeof agentEventSubscriptionViewSchema
>;

const eventsBase = oc.meta(openapi({ tags: ['events'], spec: withBearer }));

/**
 * Subscriptions that route events to agents (#3538). Two callers:
 *
 * - a host's delivery agent, as its `svc:agent-events-<host>` principal with
 *   `events.deliver`. The host is the one named by that verified identity,
 *   never a request field, so a host can subscribe only for sessions its own
 *   telemetry reports and can see or remove only its own subscriptions;
 * - a dispatched run of native Work (#3570), with its run token as the
 *   bearer and its `runId` in the request. Its subscriptions target its own
 *   Work, which a matching event resumes; it sees and removes only those.
 */
export const agentEventsContract = {
  commentReceipt: eventsBase
    .meta(
      openapi({
        method: 'POST',
        path: '/events/comment-receipts',
        operationId: 'recordAgentCommentReceipt',
        summary:
          'Reserve or confirm a comment creation for the caller’s own exact-self watches',
        description:
          'Send a fresh operation UUID and canonical key before writing; repeat with the same UUID and the provider commentId to confirm. Only the caller’s existing watches can be affected.',
      }),
    )
    .errors({
      BAD_REQUEST: { message: 'Invalid comment receipt' },
      CONFLICT: { message: 'Comment receipt conflict' },
      FORBIDDEN: { message: 'Verified live session or native Work required' },
    })
    .input(
      commentReceiptSchema.extend({
        sessionId: agentEventSessionIdSchema.optional(),
        runId: runIdSchema.optional(),
      }),
    )
    .output(z.strictObject({ recorded: z.boolean() })),
  reportOutline: eventsBase
    .meta(
      openapi({
        method: 'POST',
        path: '/events/outline',
        operationId: 'reportOutlineSourceEvent',
        summary: 'Report pike-authorized Outline identifiers',
      }),
    )
    .errors({
      SERVICE_UNAVAILABLE: { message: 'Awaiting comment write receipt' },
      FORBIDDEN: {
        message: 'Only the configured Outline source may report authorization',
      },
    })
    .input(outlineSourceReportSchema)
    .output(
      z.strictObject({
        eventId: z.string(),
        delivered: z.number().int().nonnegative(),
      }),
    ),
  observeOutline: eventsBase
    .meta(
      openapi({
        method: 'POST',
        path: '/events/outline/observations',
        operationId: 'reportOutlineDocumentObservation',
        summary: 'Record pike-verified document creator metadata',
      }),
    )
    .errors({
      FORBIDDEN: {
        message:
          'Only the configured Outline source may attest document creators',
      },
    })
    .input(
      z.strictObject({
        documentId: z.uuid(),
        agentCreated: z.boolean(),
      }),
    )
    .output(z.strictObject({ ok: z.literal(true) })),
  fallbackOutline: eventsBase
    .meta(
      openapi({
        method: 'POST',
        path: '/events/outline/fallback',
        operationId: 'reportOutlineDeliveryFailure',
        summary:
          'Report an undeliverable Outline notice addressed to this host',
      }),
    )
    .errors({
      FORBIDDEN: { message: 'No Outline delivery receipt for this host' },
      SERVICE_UNAVAILABLE: { message: 'Outline fallback is not active' },
    })
    .input(z.strictObject({ deliveryId: z.string().min(1).max(400) }))
    .output(z.strictObject({ ok: z.literal(true) })),
  subscribe: eventsBase
    .meta(
      openapi({
        method: 'POST',
        path: '/events/subscriptions',
        operationId: 'createAgentEventSubscription',
        summary:
          "Subscribe a live session on the calling host, or a dispatched run's Work, to an event key",
        description:
          'With events.deliver: accepted only when the session telemetry ' +
          'reports the calling host and the session has not ended. With a ' +
          'run token and runId: the subscription targets the run’s own native ' +
          'Work (a workId naming any other Work is refused), and a matching ' +
          'event starts a resume run of that Work with the event notice as ' +
          'its input. Sources without an available producer are refused. ' +
          'key accepts a GitHub URL or lcars://<source>/<object>/<id> (encode # as %23). ' +
          'URI query options kinds, until, exclude-self, exclude-actors and deliver may each appear once, in the URI or the corresponding request field. List values are comma-separated. ' +
          'kinds entries are kinds, kind:outcome selectors such as ' +
          'review:changes_requested or checks-finished:failed, or the ' +
          'attention preset, stored expanded (for a host GitHub stream, to ' +
          'the kinds it supports); until is a kind or kind:outcome selector. ' +
          'excludeSelf skips events a producer attributes to the subscribing session or Work. Unknown origins remain eligible. ' +
          'Events caused by an excludeActors login are not delivered, ' +
          'unless the event ends the subscription. ' +
          'Idempotent: the same target, key, kinds, until, delivery mode and excludeActors ' +
          'return the existing subscription.',
        successStatus: 201,
      }),
    )
    .errors({
      BAD_REQUEST: { message: 'Malformed key, kinds, until or excludeActors' },
      FORBIDDEN: {
        message:
          'No live session on the calling host, not the run’s own resumable Work, or source unavailable',
      },
      CONFLICT: {
        message: 'Subscription limit reached for the session or Work',
      },
      SERVICE_UNAVAILABLE: {
        message:
          'Outline creator verification is pending on its trusted source host',
      },
    })
    .input(
      agentEventSubscriptionRequestSchema.extend({
        /** Host callers: the session to deliver to. */
        sessionId: agentEventSessionIdSchema.optional(),
        /** A verified host agent can offer its native GitHub stream. */
        githubStream: z.boolean().optional(),
        /** Run callers: the run whose token is the bearer. */
        runId: runIdSchema.optional(),
        /** Run callers: optional, and must be the run's own Work. */
        workId: agentEventWorkIdSchema.optional(),
      }),
    )
    .output(agentEventSubscriptionViewSchema),
  list: eventsBase
    .meta(
      openapi({
        method: 'GET',
        path: '/events/subscriptions',
        operationId: 'listAgentEventSubscriptions',
        summary:
          "List the calling host's event subscriptions, or a run's Work's",
      }),
    )
    .input(
      z.strictObject({
        sessionId: agentEventSessionIdSchema.optional(),
        runId: runIdSchema.optional(),
      }),
    )
    .output(
      z.strictObject({
        subscriptions: z.array(agentEventSubscriptionViewSchema),
      }),
    ),
  reportGithub: eventsBase
    .meta(
      openapi({
        method: 'POST',
        path: '/events/github',
        operationId: 'reportHostGitHubEvent',
        summary:
          'Route a host native GitHub stream event only to that host’s non-App subscriptions',
      }),
    )
    .errors({
      BAD_REQUEST: { message: 'Malformed GitHub stream event' },
      FORBIDDEN: { message: 'Host-only non-App GitHub PR source required' },
    })
    .input(
      z.strictObject({
        event: agentEventSchema,
        /** GitHub's ID of a new comment, compared with writers' receipts. */
        createdCommentId: z
          .string()
          .regex(/^[1-9][0-9]{0,19}$/u)
          .optional(),
      }),
    )
    .output(
      z.strictObject({
        eventId: z.string(),
        delivered: z.number().int().nonnegative(),
        /** A subscriber's own comment write is unconfirmed: report again. */
        receiptPending: z.literal(true).optional(),
      }),
    ),
  reportSession: eventsBase
    .meta(
      openapi({
        method: 'POST',
        path: '/events/session',
        operationId: 'reportAgentSessionEvent',
        summary: 'Report that a session on the calling host went idle or ended',
        description:
          'Requires events.deliver. An idle report is accepted only for a ' +
          'session the telemetry reports live on the calling host; an ended ' +
          'report for any CLI session the telemetry reports from that host, ' +
          'live or not. Routes an lcars:session:<id> event whose id is ' +
          'derived from the session, kind and occurredAt, so a repeated ' +
          'report is not delivered twice.',
      }),
    )
    .errors({
      BAD_REQUEST: { message: 'Malformed report' },
      FORBIDDEN: { message: 'No such session on the calling host' },
    })
    .input(
      z.strictObject({
        sessionId: agentEventSessionIdSchema,
        kind: z.enum(AGENT_EVENT_SOURCES['lcars:session'].kinds),
        occurredAt: z.iso.datetime(),
      }),
    )
    .output(
      z.strictObject({
        eventId: z.string(),
        /** Subscriptions the event was published to now. */
        delivered: z.number().int().nonnegative(),
      }),
    ),
  reportSessionAttention: eventsBase
    .meta(
      openapi({
        method: 'POST',
        path: '/events/session/attention',
        operationId: 'reportAgentSessionAttention',
        summary:
          'Report whether a session on the calling host is blocked on a dialog',
        description:
          'Requires events.deliver. blocked is accepted for a ' +
          'CLI session the telemetry attributes to the calling host and has ' +
          'not recorded as ended; sending the same report again confirms ' +
          'the wait, and terminal names the herdr-core terminal the session ' +
          'was found in. Telemetry that cannot be read answers 5xx, to be ' +
          'retried. none clears only a wait the calling host reported. ' +
          'waiting, which older host agents send for a finished turn, is ' +
          'accepted as blocked is and never listed. ' +
          'This is a state the Inbox lists, not an event: nothing is routed ' +
          'to subscribers. A report older than the stored one is ignored.',
      }),
    )
    .errors({
      BAD_REQUEST: { message: 'Malformed report' },
      FORBIDDEN: { message: 'No such unended session on the calling host' },
    })
    .input(
      z.strictObject({
        sessionId: agentEventSessionIdSchema,
        attention: sessionAttentionSchema,
        /** When the session entered this state. */
        occurredAt: z.iso.datetime(),
        /** The herdr-core terminal the host just found the session in. */
        terminal: sessionAttentionTerminalSchema.optional(),
      }),
    )
    .output(
      z.strictObject({
        /** False when a newer report, or another host's, already stands. */
        recorded: z.boolean(),
      }),
    ),
  reportSessionMessage: eventsBase
    .meta(
      openapi({
        method: 'POST',
        path: '/events/session/message',
        operationId: 'reportAgentSessionMessage',
        summary:
          'Report what became of a message an admin sent to a session on the calling host',
        description:
          'Requires events.deliver. The message must have been addressed to ' +
          'the calling host. The first outcome stands: a later report for ' +
          'the same message is accepted and changes nothing. Messages are ' +
          'sent from the Console by an admin; no Work API procedure sends one.',
      }),
    )
    .errors({
      BAD_REQUEST: { message: 'Malformed report' },
      FORBIDDEN: { message: 'No such message for the calling host' },
    })
    .input(sessionMessageReportSchema)
    .output(
      z.strictObject({
        /** False when an outcome already stood. */
        recorded: z.boolean(),
      }),
    ),
  unsubscribe: eventsBase
    .meta(
      openapi({
        method: 'DELETE',
        path: '/events/subscriptions/{id}',
        operationId: 'deleteAgentEventSubscription',
        summary:
          "Remove one of the calling host's, or a run's Work's, event subscriptions",
      }),
    )
    .errors({
      NOT_FOUND: { message: 'No such subscription for this caller' },
      CONFLICT: {
        message:
          'The subscription changed during deletion. Check current watches before retrying.',
      },
    })
    .input(
      z.strictObject({
        id: agentEventSubscriptionIdSchema,
        expectedCreatedAt: z.iso.datetime().optional(),
        runId: runIdSchema.optional(),
      }),
    )
    .output(
      z.strictObject({
        id: agentEventSubscriptionIdSchema,
        createdAt: z.iso.datetime().optional(),
        deleted: z.literal(true),
      }),
    ),
};

const artifactsBase = oc.meta(
  openapi({ tags: ['artifacts'], spec: withBearer }),
);

const artifactListLimitSchema = z.coerce
  .number()
  .int()
  .min(1)
  .max(MAX_ARTIFACT_LIST_LIMIT)
  .default(DEFAULT_ARTIFACT_LIST_LIMIT);

/**
 * Zero-content artifact pointers (docs/artifacts.md).
 *
 * Dual-path write/read surfaces:
 * - `/events/artifacts` (`events.deliver`): host delivery agent for a live
 *   workstation session.
 * - `/runs/{runId}/artifacts` (`runToken`): active claimed runner for a run.
 * - `/artifacts` & `/artifacts/{id}` (Auth.js viewer or `work.operator`):
 *   Console UI and operator reads.
 */
export const artifactsContract = {
  eventsUpsert: artifactsBase
    .meta(
      openapi({
        method: 'POST',
        path: '/events/artifacts',
        operationId: 'upsertHostSessionArtifact',
        summary:
          'Register or update an artifact pointer for a live session on the calling host',
      }),
    )
    .errors({
      BAD_REQUEST: { message: 'Invalid artifact pointer or URL' },
      FORBIDDEN: { message: 'No live session on the calling host' },
      CONFLICT: { message: 'Artifact limit reached for the session' },
    })
    .input(
      z.strictObject({
        sessionId: agentEventSessionIdSchema,
        artifact: artifactUpsertInputSchema,
      }),
    )
    .output(z.strictObject({ artifact: artifactSummarySchema })),
  eventsRead: artifactsBase
    .meta(
      openapi({
        method: 'GET',
        path: '/events/artifacts',
        operationId: 'readHostSessionArtifacts',
        summary:
          'List artifact summaries or fetch one artifact record for a session on the calling host',
      }),
    )
    .errors({
      BAD_REQUEST: { message: 'Invalid artifact query' },
      FORBIDDEN: { message: 'No live session on the calling host' },
    })
    .input(
      z.strictObject({
        sessionId: agentEventSessionIdSchema,
        id: artifactIdSchema.optional(),
        limit: artifactListLimitSchema.optional(),
      }),
    )
    .output(
      z.union([
        z.strictObject({ artifacts: z.array(artifactSummarySchema) }),
        z.strictObject({ artifact: artifactRecordSchema.nullable() }),
      ]),
    ),
  runsUpsert: oc
    .meta(openapi({ tags: ['artifacts'], spec: withRunToken }))
    .meta(
      openapi({
        method: 'POST',
        path: '/runs/{runId}/artifacts',
        operationId: 'upsertRunArtifact',
        summary:
          'Register or update an artifact pointer for an active claimed run',
      }),
    )
    .errors({
      FORBIDDEN: { message: 'This run may not update the artifact' },
      BAD_REQUEST: { message: 'Invalid artifact pointer or URL' },
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
      CONFLICT: { message: 'Artifact limit reached for the run owner' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        artifact: artifactUpsertInputSchema,
      }),
    )
    .output(
      z.strictObject({
        artifact: artifactSummarySchema,
        canWatch: z.boolean(),
      }),
    ),
  runsRead: oc
    .meta(openapi({ tags: ['artifacts'], spec: withRunToken }))
    .meta(
      openapi({
        method: 'GET',
        path: '/runs/{runId}/artifacts',
        operationId: 'readRunArtifacts',
        summary:
          'List artifact summaries or fetch one artifact record for an active claimed run',
      }),
    )
    .errors({
      BAD_REQUEST: { message: 'Invalid artifact query' },
      UNAUTHORIZED: { message: 'Invalid or expired run token' },
    })
    .input(
      z.strictObject({
        runId: runIdSchema,
        id: artifactIdSchema.optional(),
        limit: artifactListLimitSchema.optional(),
      }),
    )
    .output(
      z.union([
        z.strictObject({ artifacts: z.array(artifactSummarySchema) }),
        z.strictObject({ artifact: artifactRecordSchema.nullable() }),
      ]),
    ),
  list: artifactsBase
    .meta(
      openapi({
        method: 'GET',
        path: '/artifacts',
        operationId: 'listArtifacts',
        summary:
          'List artifacts for one owner filter, or every visible artifact',
      }),
    )
    .errors({
      BAD_REQUEST: { message: 'Invalid artifact filters' },
      UNAUTHORIZED: { message: 'Authentication required' },
      FORBIDDEN: { message: 'Access to requested artifacts denied' },
    })
    .input(
      z.strictObject({
        workId: agentEventWorkIdSchema.optional(),
        jobOccurrence: z.string().regex(ARTIFACT_ID_PATTERN).optional(),
        repo: z.string().regex(ARTIFACT_REPO_PATTERN).optional(),
        issue: z.coerce.number().int().positive().optional(),
        host: z.string().regex(ARTIFACT_HOST_PATTERN).optional(),
        sessionId: agentEventSessionIdSchema.optional(),
        limit: artifactListLimitSchema.optional(),
        /** The rest apply only without an owner filter. */
        feedback: z.literal('new').optional(),
        provider: artifactSlugSchema.optional(),
        public: z.literal('true').optional(),
        cursor: z.string().max(512).optional(),
      }),
    )
    .output(
      z.strictObject({
        artifacts: z.array(artifactListingSchema),
        next: z.string().optional(),
        providers: z.array(z.string()).optional(),
      }),
    ),
  get: artifactsBase
    .meta(
      openapi({
        method: 'GET',
        path: '/artifacts/{id}',
        operationId: 'getArtifact',
        summary: 'Fetch one artifact pointer record by id',
      }),
    )
    .errors({
      UNAUTHORIZED: { message: 'Authentication required' },
      FORBIDDEN: { message: 'Access to artifact denied' },
      NOT_FOUND: { message: 'Artifact not found' },
    })
    .input(z.strictObject({ id: artifactIdSchema }))
    .output(z.strictObject({ artifact: artifactRecordSchema })),
};

export const interactionsContract = {
  interact: base
    .meta(
      openapi({
        method: 'POST',
        path: '/interactions',
        operationId: 'interactWithWork',
        summary: 'Ask, read or answer a native Work question',
        spec: (current) => ({
          ...current,
          security: [{ bearerAuth: [] }, { runToken: [] }] as Record<
            string,
            string[]
          >[],
        }),
      }),
    )
    .errors({
      FORBIDDEN: { message: 'Not authorized for this interaction' },
      CONFLICT: { message: 'This question changed' },
      NOT_FOUND: { message: 'No such item' },
      BAD_REQUEST: { message: 'Invalid form submission' },
    })
    .input(interactionSchema)
    .output(interactionViewSchema),
};

const workflowBase = oc
  .meta(openapi({ tags: ['workflows'], spec: withBearer }))
  .errors({
    UNAUTHORIZED: { message: 'Work operator required' },
    FORBIDDEN: { message: 'Access denied' },
    NOT_FOUND: { message: 'Workflow or linked item unavailable' },
    BAD_REQUEST: { message: 'Invalid workflow' },
    CONFLICT: { message: 'Workflow id already in use' },
  });
export const workflowsContract = {
  create: workflowBase
    .meta(
      openapi({
        method: 'PUT',
        path: '/workflows/{id}',
        operationId: 'createWorkflow',
        summary: 'Admit a workflow by immutable plan id',
      }),
    )
    .input(z.strictObject({ id: workIdSchema, plan: workflowPlanSchema }))
    .output(workflowViewSchema),
  get: workflowBase
    .meta(
      openapi({
        method: 'GET',
        path: '/workflows/{id}',
        operationId: 'getWorkflow',
        summary: 'Inspect a workflow and its dependencies',
      }),
    )
    .input(z.strictObject({ id: workIdSchema }))
    .output(workflowViewSchema),
  list: workflowBase
    .meta(
      openapi({
        method: 'GET',
        path: '/workflows',
        operationId: 'listWorkflows',
        summary: 'List your recent workflows',
      }),
    )
    .input(z.strictObject({}))
    .output(z.strictObject({ workflows: z.array(workflowViewSchema) })),
  cancel: workflowBase
    .meta(
      openapi({
        method: 'POST',
        path: '/workflows/{id}/cancel',
        operationId: 'cancelWorkflow',
        summary: 'Stop a workflow and its unfinished owned steps',
      }),
    )
    .input(z.strictObject({ id: workIdSchema }))
    .output(workflowViewSchema),
};
