import { type RunResult } from '@agent-lcars/orchestrator';
import { outcomeReferenceSchema } from '@agent-lcars/work';

const OK_OUTCOMES: ReadonlySet<string> = new Set([
  'pull-request',
  'merged-deliverable',
  'comment',
  'review',
  'no-op',
  'park',
  'report',
]);

const REVIEW_OUTCOMES: ReadonlySet<string> = new Set(['review', 'park']);

const REPORT_ITEM_OUTCOMES: ReadonlySet<string> = new Set([
  'report',
  'park',
  'no-op',
]);

type ArtifactReference = ReturnType<typeof outcomeReferenceSchema.parse>;
interface ReferenceContext {
  /** Immutable GitHub anchor, absent for native work. */
  issue?: number;
  mode?: string;
  /** The stored native Work spec opted into `deliverable: report`. */
  report?: boolean;
  /** The runner recovered the report after this non-zero provider exit. */
  recoveredAfterProviderExit?: number;
}

/** Restrict REST-sourced permalinks to this repository, anchor and artifact.
 * http(s) alone is not evidence that a URL identifies the verified comment. */
function artifactUrl(
  repo: string,
  reference: ArtifactReference,
  context?: ReferenceContext,
): string | undefined {
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repo)) return undefined;
  if (reference.kind === 'pull-request') {
    return `https://github.com/${repo}/pull/${reference.number}`;
  }
  if (
    context?.issue !== reference.number ||
    (reference.kind === 'review' && context?.mode !== 'review')
  )
    return undefined;
  const bases = reference.kind === 'comment' ? ['issues', 'pull'] : ['pull'];
  const fragment =
    reference.kind === 'comment' ? 'issuecomment' : 'pullrequestreview';
  return bases.some(
    (base) =>
      reference.url ===
      `https://github.com/${repo}/${base}/${reference.number}#${fragment}-${reference.id}`,
  )
    ? reference.url
    : undefined;
}

/** Whether a worker's final message ends with the protocol's
 * `PARK <blocker and resume trigger>` paragraph. */
export function endsWithPark(message: string | undefined): boolean {
  return /^PARK\s+\S/u.test(
    message
      ?.trim()
      .split(/\n\s*\n/u)
      .at(-1)
      ?.trim() ?? '',
  );
}

/** Converts the QueueExecutor's Work API completion report into the run
 * result, carrying the whole message (never truncated) for storage. The `runs-router` contract test exercises the public
 * `/runs/{runId}/complete` boundary, including its result and item state. */
export function toRunResult(
  repo: string,
  outcome: unknown,
  outcomeReference: unknown,
  message?: unknown,
  context?: ReferenceContext,
): RunResult {
  const summary = typeof outcome === 'string' ? outcome : undefined;
  const parsedRef = outcomeReferenceSchema.safeParse(outcomeReference);
  // A report's deliverable is its message, never a GitHub artifact.
  const ref =
    parsedRef.success &&
    typeof outcome === 'string' &&
    OK_OUTCOMES.has(outcome) &&
    outcome !== 'report'
      ? artifactUrl(repo, parsedRef.data, context)
      : undefined;
  const relatedRefs =
    parsedRef.success && ref !== undefined
      ? parsedRef.data.related?.flatMap((reference) => {
          const url = artifactUrl(repo, reference, context);
          return url === undefined || url === ref ? [] : [url];
        })
      : undefined;
  // A runner that sends no message, or a malformed one, is not an error:
  // the round is still a real outcome, it just has no rendered turn. The
  // message is kept whole; `externalizeRunMessage` decides how it is stored.
  const finalMessage =
    typeof message === 'string' && message.length > 0 ? message : undefined;
  // Declared report deliverable (#2845): a report succeeds only for
  // an item that opted in, with a nonblank message, and an opted-in
  // read-only item succeeds only as a report, park or no-op -- never as a PR
  // or other artifact. Anything else is a failed round.
  // A GitHub review dispatch succeeds only with a review or a park: a comment,
  // no-op or pull request answers no review gate (#3715 made the runner's
  // verifier say the same; this holds it for any runner image).
  const reviewDispatch =
    context?.mode === 'review' && context.issue !== undefined;
  const ok =
    typeof outcome === 'string' &&
    OK_OUTCOMES.has(outcome) &&
    (!reviewDispatch || REVIEW_OUTCOMES.has(outcome)) &&
    (context?.report === true
      ? REPORT_ITEM_OUTCOMES.has(outcome) &&
        (outcome !== 'report' || (finalMessage?.trim() ?? '') !== '')
      : outcome !== 'report');
  return {
    ok,
    ...(summary === undefined ? {} : { summary }),
    ...(ref === undefined ? {} : { ref }),
    ...(relatedRefs === undefined || relatedRefs.length === 0
      ? {}
      : { relatedRefs }),
    ...(finalMessage === undefined ? {} : { message: finalMessage }),
    // Only a settled report can have been recovered from its saved body.
    ...(ok &&
    outcome === 'report' &&
    context?.recoveredAfterProviderExit !== undefined
      ? { recoveredAfterProviderExit: context.recoveredAfterProviderExit }
      : {}),
  };
}

/** A claw run's completion. Its spec permits exactly one successful
 * outcome, a nonblank `report` whose message is the deliverable; claw runs
 * have no repository, so no outcome reference is ever recorded. Everything
 * else is a failed attempt. `setup-failed` -- the pinned definition failed a
 * check the image decides by itself -- is kept as its own summary, which the
 * orchestrator settles without a replay (`TERMINAL_FAILURE_SUMMARIES`);
 * `provider-capacity` -- the model backend did not answer -- is kept too, so
 * it opens the lane's capacity hold and is not replayed either
 * (`isClawCapacityStop`); any other failure is `runner-failed`, which the
 * finite retry policy owns. */
export function toClawRunResult(
  outcome: unknown,
  message?: unknown,
): RunResult {
  const finalMessage =
    typeof message === 'string' && message.length > 0 ? message : undefined;
  const ok = outcome === 'report' && (finalMessage?.trim() ?? '') !== '';
  // Only four summaries are ever stored for claw work. Any other outcome --
  // a blank report, a repository outcome, or the reserved `park`, which
  // item-state derivation treats as a human handoff -- is normalized to
  // `runner-failed`, so an exhausted claw investigation reads as failed,
  // never as parked (claw work refuses the reply/redispatch controls a
  // parked item would offer).
  return {
    ok,
    summary: ok
      ? 'report'
      : outcome === 'setup-failed' || outcome === 'provider-capacity'
        ? outcome
        : 'runner-failed',
    ...(finalMessage === undefined ? {} : { message: finalMessage }),
  };
}
