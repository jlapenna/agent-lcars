/**
 * The fleet's one definition of which coding-agent pipelines exist and how
 * each is named.
 *
 * Before this module the same provider facts (control label, review label,
 * reply command, bot login) were hand-copied into at least
 * six places that had no way to notice each other drifting: normalize.mjs's
 * `AGENT_LABELS`/`REVIEW_LABELS`/`COMMANDS`, github-api.mjs's
 * `workerConfigurations`/`WORKER_WORKFLOWS`/`RECONCILE_DISCOVERY_LABELS`,
 * broker.mjs's `PIPELINES`, the console's `DEFAULT_AGENT_INTEGRATIONS` and
 * `AGENT_AUTHOR_LOGINS`.
 * Adding a pipeline meant five correct edits or it would be recognized in
 * some systems and invisible in others.
 */

export type AgentPipeline = 'claude' | 'codex' | 'opencode' | 'agy' | 'pi';

export interface PipelineContract {
  /** Stable identifier used as the orchestrator's
   *   `pipeline` value and the router's `pipeline` workflow input. */
  pipeline: AgentPipeline;
  /** Human-facing name; the worker workflow's
   *   `AGENT_NAME` env value. */
  displayName: string;
  /** Durable `agent:*` control label selecting this
   *   pipeline for implement mode. */
  label: string;
  /** Durable `review:*` control label selecting
   *   this pipeline for review mode on a pull request. */
  reviewLabel: string;
  /** Canonical comment command that hands a
   *   parked thread back to this pipeline. */
  replyTrigger: string;
  /** Additional comment commands
   *   accepted as equivalent to `replyTrigger`. */
  replyTriggerAliases: readonly string[];
  /** The spelling used in human-facing
   *   failure comments (`report-failure`'s `REDISPATCH_COMMAND`). Deliberately
   *   allowed to differ from `replyTrigger`: opencode's console affordance offers
   *   the short `/oc` while its failure comments spell out `/opencode`. Both are
   *   accepted commands; this field records which one we print. */
  redispatchCommand: string;
  /** REST-shaped login (docs/bot-identity-formats.md)
   *   this pipeline comments, reviews, and authors pull requests under. Not
   *   unique per pipeline — codex and opencode share `agent-lcars[bot]`. This
   *   is why the native outcome verifier identifies a run's own deliverable by its
   *   exact attempt-claim marker (marker.ts's `formatClaimMarker`) rather
   *   than by this login (#815). */
  botLogin: string;
}

export const PIPELINE_CONTRACTS: Readonly<
  Record<AgentPipeline, PipelineContract>
> = Object.freeze({
  claude: Object.freeze({
    pipeline: 'claude',
    displayName: 'Claude',
    label: 'agent:claude',
    reviewLabel: 'review:claude',
    replyTrigger: '@claude',
    replyTriggerAliases: Object.freeze(['@agent']),
    redispatchCommand: '@claude',
    botLogin: 'claude[bot]',
  }),
  codex: Object.freeze({
    pipeline: 'codex',
    displayName: 'Codex',
    label: 'agent:codex',
    reviewLabel: 'review:codex',
    replyTrigger: '/codex',
    replyTriggerAliases: Object.freeze([]),
    redispatchCommand: '/codex',
    botLogin: 'agent-lcars[bot]',
  }),
  opencode: Object.freeze({
    pipeline: 'opencode',
    displayName: 'OpenCode',
    label: 'agent:opencode',
    reviewLabel: 'review:opencode',
    replyTrigger: '/oc',
    replyTriggerAliases: Object.freeze(['/opencode']),
    redispatchCommand: '/opencode',
    botLogin: 'agent-lcars[bot]',
  }),
  agy: Object.freeze({
    pipeline: 'agy',
    displayName: 'Antigravity',
    label: 'agent:agy',
    reviewLabel: 'review:agy',
    replyTrigger: '/agy',
    replyTriggerAliases: Object.freeze(['/antigravity']),
    redispatchCommand: '/agy',
    botLogin: 'agent-lcars[bot]',
  }),
  pi: Object.freeze({
    pipeline: 'pi',
    displayName: 'Pi',
    label: 'agent:pi',
    reviewLabel: 'review:pi',
    replyTrigger: '/pi',
    replyTriggerAliases: Object.freeze([]),
    redispatchCommand: '/pi',
    botLogin: 'agent-lcars[bot]',
  }),
} as Record<AgentPipeline, PipelineContract>);

/** Every pipeline the broker can dispatch. */
export const DISPATCH_PIPELINES = Object.freeze(
  Object.keys(PIPELINE_CONTRACTS) as AgentPipeline[],
);

/**
 * `agent:*` label -> pipeline. Selects implement mode.
 */
export const AGENT_LABELS: ReadonlyMap<string, AgentPipeline> = new Map(
  DISPATCH_PIPELINES.map((pipeline): [string, AgentPipeline] => [
    PIPELINE_CONTRACTS[pipeline].label,
    pipeline,
  ]),
);

/**
 * `review:*` label -> pipeline. A pull request only: drives `mode: 'review'`
 * (leave a review, don't push), independent of and coexistable with `agent:*`
 * on the same PR, which drives `mode: 'implement'`. The two families are never
 * contradictory with each other — only within their own namespace.
 */
export const REVIEW_LABELS: ReadonlyMap<string, AgentPipeline> = new Map(
  DISPATCH_PIPELINES.map((pipeline): [string, AgentPipeline] => [
    PIPELINE_CONTRACTS[pipeline].reviewLabel,
    pipeline,
  ]),
);

/**
 * Exact comment command -> pipeline, aliases included.
 */
export const REPLY_COMMANDS: ReadonlyMap<string, AgentPipeline> = new Map(
  DISPATCH_PIPELINES.flatMap((pipeline) => {
    const contract = PIPELINE_CONTRACTS[pipeline];
    return [contract.replyTrigger, ...contract.replyTriggerAliases].map(
      (command): [string, AgentPipeline] => [command, pipeline],
    );
  }),
);

/** Dedicated review identity; implementation authors retain their pipeline identity. */
export const REVIEWER_BOT_LOGIN = 'agent-lcars-reviewer[bot]';

/**
 * REST-shaped logins of every pipeline that opens pull requests or comments
 * under its own identity, deduplicated. Must equal the `AGENT_BOT_LOGINS` repo
 * variable that agent-automerge.yml reads. That variable is deployment
 * configuration and cannot import this module, and no current check validates
 * the live variable against this list; keep the two in step by hand.
 */
export const AGENT_BOT_LOGINS: readonly string[] = Object.freeze([
  ...new Set([
    ...DISPATCH_PIPELINES.map(
      (pipeline) => PIPELINE_CONTRACTS[pipeline].botLogin,
    ),
    REVIEWER_BOT_LOGIN,
  ]),
]);

export function isDispatchPipeline(
  pipeline: string,
): pipeline is AgentPipeline {
  return Object.hasOwn(PIPELINE_CONTRACTS, pipeline);
}

export function pipelineContract(pipeline: AgentPipeline): PipelineContract {
  const contract = PIPELINE_CONTRACTS[pipeline];
  if (!contract) throw new Error(`Unsupported worker pipeline: ${pipeline}`);
  return contract;
}
