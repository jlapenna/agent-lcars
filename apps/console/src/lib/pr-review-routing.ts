import {
  AGENT_LABELS,
  type AgentPipeline,
  DISPATCH_PIPELINES,
} from '@agent-lcars/dispatch-contracts';

export const UNIFIED_REVIEW_LABEL = 'review';
export const UNIFIED_REVIEW_COMMAND = '/review';

/** A push and recovery of its missed review must share the admission key. */
export function pullRequestHeadReviewRequestId(
  number: number,
  head: string,
): string {
  return `pr-rereview:${number}:${head.slice(0, 16)}`;
}

const DEPENDENCY_BOT_LOGINS = new Set([
  'renovate[bot]',
  'app/renovate',
  'dependabot[bot]',
  'app/dependabot',
]);

const AUTOMATED_BOT_LOGINS = new Set([
  ...DEPENDENCY_BOT_LOGINS,
  'github-actions[bot]',
]);

/**
 * The Renovate group in `jlapenna/agent-lcars` whose updates change the native
 * runtime CLI pins and require explicit review + qualification. The fleet
 * qualifies the draft, then marks it ready for review (`renovate.json`).
 * Updates of the Anthropic review dependency are not in it: they land
 * unattended like any other dependency update.
 */
const QUALIFICATION_REQUIRED_RENOVATE_REF_RE =
  /^renovate\/(?:major-)?runner-cli-runtimes$/iu;

const ATTEMPT_CLAIM_RE = /<!--\s*attempt-claim:g\d+:([^\s>]+)\s*-->/gu;

/**
 * Extracts the originating Run ID from the last `<!-- attempt-claim:g<n>:<runId> -->`
 * marker in a pull request body, if present.
 */
export function parseAttemptClaimRunId(
  body: string | null | undefined,
): string | undefined {
  if (!body) return undefined;
  let lastRunId: string | undefined;
  for (const match of body.matchAll(ATTEMPT_CLAIM_RE)) {
    if (match[1]) lastRunId = match[1];
  }
  return lastRunId;
}

export function isDependencyBotLogin(login: string | undefined): boolean {
  return login !== undefined && DEPENDENCY_BOT_LOGINS.has(login.toLowerCase());
}

export function isAutomatedReviewExcludedAuthor(
  login: string | undefined,
): boolean {
  if (!login) return false;
  return AUTOMATED_BOT_LOGINS.has(login.toLowerCase());
}

export function isUnattendedDependencyBotPullRequest(input: {
  userLogin: string | undefined;
  headRef?: string | undefined;
  action?: string | undefined;
  senderLogin?: string | undefined;
}): boolean {
  if (!input.userLogin) return false;
  if (!DEPENDENCY_BOT_LOGINS.has(input.userLogin.toLowerCase())) return false;
  if (
    input.action !== 'ready_for_review' &&
    input.senderLogin !== undefined &&
    !DEPENDENCY_BOT_LOGINS.has(input.senderLogin.toLowerCase())
  ) {
    return false;
  }
  const normalizedRef = input.headRef ?? '';
  return !QUALIFICATION_REQUIRED_RENOVATE_REF_RE.test(normalizedRef);
}

/**
 * A dependency update nobody but the bot has touched: every commit on the
 * pull request is authored by the bot and signed by GitHub. LCARS approves
 * these without a review run (CI gates the merge); the qualification branches
 * are never covered, and a commit from anyone else ends the exemption.
 *
 * Author plus GitHub's signature is the proof. GitHub signs a commit made
 * through its API or web interface only when the request carries no custom
 * author, committer or signature, so a GitHub-signed commit whose author is
 * the bot was made by the bot's own authenticated installation. Its committer
 * is GitHub's web-flow identity, never the bot, so the committer is no test.
 */
export function isVerifiedDependencyUpdate(input: {
  /** Normalized author login, e.g. `renovate[bot]`. */
  authorLogin: string | undefined;
  headRef: string | undefined;
  headOid: string;
  commits:
    | {
        totalCount: number;
        nodes: readonly {
          oid: string;
          authorLogin: string | undefined;
          signedByGitHub: boolean;
        }[];
      }
    | undefined;
}): boolean {
  if (QUALIFICATION_REQUIRED_RENOVATE_REF_RE.test(input.headRef ?? '')) {
    return false;
  }
  return isDependencyBotOnlyHead(input);
}

/** Every commit up to the head was written by the PR's dependency bot and
 *  signed by GitHub: nobody else has put content on the branch. */
export function isDependencyBotOnlyHead(input: {
  authorLogin: string | undefined;
  headOid: string;
  commits:
    | {
        totalCount: number;
        nodes: readonly {
          oid: string;
          authorLogin: string | undefined;
          signedByGitHub: boolean;
        }[];
      }
    | undefined;
}): boolean {
  const author = input.authorLogin?.toLowerCase();
  if (author === undefined || !DEPENDENCY_BOT_LOGINS.has(author)) return false;
  if (!author.endsWith('[bot]')) return false;
  const commits = input.commits;
  if (commits === undefined) return false;
  if (commits.totalCount < 1 || commits.totalCount > 100) return false;
  if (commits.nodes.length !== commits.totalCount) return false;
  if (!commits.nodes.some((commit) => commit.oid === input.headOid)) {
    return false;
  }
  return commits.nodes.every(
    (commit) =>
      commit.authorLogin?.toLowerCase() === author && commit.signedByGitHub,
  );
}

export interface PullRequestAuthorSignals {
  /** Authoritative pipeline from the store's originating implement Run. */
  authorPipelineFromStore?: AgentPipeline;
  labels?: readonly { name: string }[];
  userLogin?: string;
  body?: string | null;
  headRef?: string;
}

function detectAuthorFromBody(
  body: string | null | undefined,
): AgentPipeline | undefined {
  if (!body) return undefined;
  // Commit trailers (`Claude-Session:`, `Co-Authored-By: Claude`) and the
  // footer Claude Code writes into PR descriptions: a "Generated with
  // [Claude Code]" line and the session URL on a line of its own.
  if (
    /\bClaude-Session:\s*https?:\/\/claude\.ai\/code\/session_/iu.test(body) ||
    /Co-Authored-By:\s*Claude\b/iu.test(body) ||
    /Generated with \[Claude Code\]/iu.test(body) ||
    /^\s*https?:\/\/claude\.ai\/code\/session_\S+\s*$/imu.test(body)
  ) {
    return 'claude';
  }
  if (/Co-Authored-By:\s*Codex\b/iu.test(body)) {
    return 'codex';
  }
  if (/Co-Authored-By:\s*(?:Antigravity|Gemini)\b/iu.test(body)) {
    return 'agy';
  }
  if (/Co-Authored-By:\s*Pi\b/iu.test(body)) return 'pi';
  if (/Co-Authored-By:\s*OpenCode\b/iu.test(body)) {
    return 'opencode';
  }
  return undefined;
}

function detectAuthorFromHeadRef(
  headRef: string | undefined,
): AgentPipeline | undefined {
  if (!headRef) return undefined;
  const normalized = headRef.toLowerCase();
  if (normalized.startsWith('claude/')) return 'claude';
  if (normalized.startsWith('codex/')) return 'codex';
  if (normalized.startsWith('agy/') || normalized.startsWith('antigravity/')) {
    return 'agy';
  }
  if (normalized.startsWith('pi/')) return 'pi';
  if (normalized.startsWith('opencode/')) return 'opencode';
  return undefined;
}

/**
 * Determines which agent pipeline authored a pull request so review intake
 * can select an opposite model and avoid self-review.
 */
export function detectPullRequestAuthorPipeline(
  input: PullRequestAuthorSignals,
): AgentPipeline | undefined {
  if (input.authorPipelineFromStore !== undefined) {
    return input.authorPipelineFromStore;
  }

  const agentLabels = [
    ...new Set(
      (input.labels ?? [])
        .map((label) => AGENT_LABELS.get(label.name))
        .filter(
          (pipeline): pipeline is AgentPipeline => pipeline !== undefined,
        ),
    ),
  ];
  if (agentLabels.length === 1) {
    return agentLabels[0];
  }

  const login = input.userLogin?.toLowerCase();
  if (login === 'claude[bot]') {
    return 'claude';
  }

  const fromBody = detectAuthorFromBody(input.body);
  if (fromBody !== undefined) {
    return fromBody;
  }

  const fromBranch = detectAuthorFromHeadRef(input.headRef);
  if (fromBranch !== undefined) {
    return fromBranch;
  }

  // `agent-lcars[bot]` opens PRs for every fleet pipeline (#3619 kept author
  // identities), so the login alone names no model. Unknown is honest: every
  // reviewer is then cross-model except by chance, never by a wrong guess.
  return undefined;
}

export interface CrossModelReviewSelection {
  pipeline: AgentPipeline;
  fallbackPipelines: AgentPipeline[];
  crossModelOverride: boolean;
}

/**
 * The one reviewer preference order for every pull request. OpenCode runs the
 * local Spark model, a different model from every hosted reviewer, so it is a
 * cross-model reviewer for all of them; it comes after the hosted reviewers
 * because it is one serialized lane on a shared backend (#3701).
 */
const REVIEWER_ORDER: readonly AgentPipeline[] = [
  'claude',
  'codex',
  'agy',
  'opencode',
];

/**
 * Selects the primary reviewer pipeline and ordered quota-fallback pipelines
 * for a pull request from one rule, the same for every author:
 * 1. an explicit `review:<pipeline>` request, unless it names the authoring
 *    model (then `crossModelOverride` drops it, so an agent never reviews its
 *    own PR first);
 * 2. `REVIEWER_ORDER` without the authoring model;
 * 3. the authoring model last. Fallback only advances on a provider limit or
 *    cooldown, so it reviews its own PR only when every opposite model is out
 *    of quota: a same-model review beats no review.
 * Pipelines the repository does not support are left out at every step.
 */
export function selectCrossModelReviewer(input: {
  repo: string;
  authorPipeline?: AgentPipeline;
  requestedPipeline?: AgentPipeline;
  supportedPipelines?: readonly AgentPipeline[];
}): CrossModelReviewSelection {
  const repoSupported = input.supportedPipelines ?? DISPATCH_PIPELINES;
  const supportedSet = new Set<AgentPipeline>(
    repoSupported.length > 0 ? repoSupported : DISPATCH_PIPELINES,
  );
  // Pi and OpenCode use the same Homelab model. Don't ask it to review
  // its own change first or retry it through a second CLI on quota failure.
  const model = (pipeline: AgentPipeline) =>
    pipeline === 'pi' ? 'opencode' : pipeline;
  const author = input.authorPipeline;
  const crossModelOverride =
    input.requestedPipeline !== undefined &&
    author !== undefined &&
    model(input.requestedPipeline) === model(author);
  const requested = crossModelOverride ? undefined : input.requestedPipeline;

  const ordered: AgentPipeline[] = [];
  for (const candidate of [
    ...(requested === undefined ? [] : [requested]),
    ...REVIEWER_ORDER.filter(
      (pipeline) => !author || model(pipeline) !== model(author),
    ),
    ...(author === undefined ? [] : [author]),
  ]) {
    if (
      supportedSet.has(candidate) &&
      !ordered.some((other) => model(other) === model(candidate))
    )
      ordered.push(candidate);
  }

  const [pipeline, ...fallbackPipelines] =
    ordered.length > 0 ? ordered : [requested ?? 'claude'];
  return { pipeline, fallbackPipelines, crossModelOverride };
}

export interface PullRequestRemediationSelection {
  pipeline: AgentPipeline;
  fallbackPipelines: AgentPipeline[];
}

const DEFAULT_REMEDIATION_ORDER: readonly AgentPipeline[] = [
  'claude',
  'codex',
  'agy',
];

/**
 * Selects the primary coding pipeline and ordered quota-fallback pipelines
 * for remediating review comments or merge conflicts on a pull request.
 * Prefers the authoring pipeline first, then falls back across the remaining
 * supported coding providers so a single provider's quota limit never stalls
 * PR remediation or loops a human in.
 */
export function selectPullRequestRemediation(input: {
  authorPipeline?: AgentPipeline;
  preferredPipeline?: AgentPipeline;
  supportedPipelines?: readonly AgentPipeline[];
}): PullRequestRemediationSelection {
  const repoSupported = input.supportedPipelines ?? DISPATCH_PIPELINES;
  const supportedSet = new Set<AgentPipeline>(
    repoSupported.length > 0 ? repoSupported : DISPATCH_PIPELINES,
  );
  const candidates: AgentPipeline[] = [];
  for (const candidate of [
    input.preferredPipeline,
    input.authorPipeline,
    ...DEFAULT_REMEDIATION_ORDER,
  ]) {
    if (
      candidate !== undefined &&
      supportedSet.has(candidate) &&
      !candidates.includes(candidate)
    ) {
      candidates.push(candidate);
    }
  }
  const [pipeline = 'claude', ...fallbackPipelines] = candidates;
  return { pipeline, fallbackPipelines };
}
