import {
  type AnchorOwner,
  formatHandoffAnchor,
  type HandoffAnchor,
  handoffConflictSchema,
  type HandoffView,
  type ItemsContract,
  parseHandoffAnchor,
} from '@agent-lcars/work';
import { ORPCError } from '@orpc/client';
import type { RouterContractClient } from '@orpc/contract';

import type { WorkCommandDeps } from './work-command-deps';

/**
 * `lcars work handoff | takeover | release`: record which side holds a piece
 * of work, a local session or the fleet (docs/lifecycle-systems.md, "Local
 * and fleet handoff"). They speak for the session they run in and start,
 * stop and refuse no run.
 */
export type HandoffSubcommand = 'handoff' | 'takeover' | 'release';

type Client = RouterContractClient<ItemsContract>;
type Run = NonNullable<NonNullable<AnchorOwner['task']>['run']>;

const TIMEOUT_MS = 15_000;
const signal = () => ({ signal: AbortSignal.timeout(TIMEOUT_MS) });

function fail(deps: WorkCommandDeps, message: string) {
  deps.stderr(`error: ${message}`);
  return { ok: false };
}

/** `owner/name` of a GitHub remote URL, lower-cased; undefined otherwise. */
function githubRepository(url: string): string | undefined {
  return /^(?:https:\/\/github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/u
    .exec(url.trim())?.[1]
    ?.toLowerCase();
}

/** The checkout's branch and commit, checked against what `origin` holds:
 * the fleet can only continue what was pushed. The branch is left out when
 * `origin` is not `repo`: a branch name means something only in the
 * repository it was pushed to. */
async function pushedHead(
  git: NonNullable<WorkCommandDeps['git']>,
  repo: string | undefined,
): Promise<
  { branch?: string; sha: string; foreign?: true } | { refusal: string }
> {
  let branch: string;
  let sha: string;
  try {
    branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
    sha = await git(['rev-parse', 'HEAD']);
  } catch {
    return {
      refusal:
        'not in a git checkout: run this from the checkout you are handing off, or pass --no-branch',
    };
  }
  if (branch === 'HEAD')
    return {
      refusal:
        'the checkout is not on a branch: switch to the branch you pushed, or pass --no-branch',
    };
  let remote: string | undefined;
  try {
    remote = (await git(['ls-remote', 'origin', `refs/heads/${branch}`]))
      .split(/\s+/u)
      .at(0);
  } catch {
    return { refusal: 'could not read origin: check the remote, then retry' };
  }
  if (remote !== sha)
    return {
      refusal: `origin does not hold ${sha.slice(0, 12)} for ${branch}${remote ? ` (it holds ${remote.slice(0, 12)})` : ''}: push, then run this again`,
    };
  if (repo === undefined) return { branch, sha };
  let origin: string | undefined;
  try {
    origin = githubRepository(await git(['remote', 'get-url', 'origin']));
  } catch {
    origin = undefined;
  }
  return origin === repo.toLowerCase()
    ? { branch, sha }
    : { sha, foreign: true };
}

function handoffLine(handoff: HandoffView): string {
  const where = [
    handoff.branch === undefined ? undefined : `branch ${handoff.branch}`,
    handoff.sha === undefined ? undefined : `at ${handoff.sha.slice(0, 12)}`,
  ]
    .filter((part) => part !== undefined)
    .join(' ');
  return `session ${handoff.sessionId}${handoff.host === undefined ? '' : ` on ${handoff.host}`}${where === '' ? '' : `, ${where}`}`;
}

function runLines(run: Run, origin: string): string[] {
  const result =
    run.result === undefined
      ? ''
      : `  result ${run.result.ok ? 'ok' : 'not ok'}${run.result.summary === undefined ? '' : ` (${run.result.summary})`}`;
  const lines = [
    `  last run ${run.runId}  ${run.state}  ${run.pipeline}${result}`,
  ];
  if (run.result?.ref) lines.push(`  ref      ${run.result.ref}`);
  if (run.delivery)
    lines.push(
      `  delivery ${run.delivery.repo}#${run.delivery.number}  ${run.delivery.state}  head ${run.delivery.head}  base ${run.delivery.baseRef}`,
      `           https://github.com/${run.delivery.repo}/pull/${run.delivery.number}`,
    );
  if (run.result?.message) {
    lines.push('  message');
    for (const line of run.result.message.split('\n'))
      lines.push(`    ${line}`);
    if (run.result.messageOverflow)
      lines.push(`    (continues in the Console: ${origin})`);
  }
  return lines;
}

/** What a session continues from after taking work over. */
async function brief(
  c: Client,
  anchor: HandoffAnchor,
  origin: string,
): Promise<{ data: unknown; lines: string[] }> {
  const sessionLines = (sessions: { sessionId: string }[]) =>
    sessions.map(
      ({ sessionId }) =>
        `  worker   ${origin}/sessions/${encodeURIComponent(sessionId)}`,
    );
  if (anchor.kind === 'work') {
    const item = await c.get({ id: anchor.id }, signal());
    const run = item.runs.at(-1);
    return {
      data: item,
      lines: [
        `  title    ${item.spec.title}`,
        `  state    ${item.state}  ${item.spec.pipeline}  runs ${item.runs.length}`,
        ...(run ? runLines(run, `${origin}/work/${item.id}`) : []),
        `  console  ${origin}/work/${item.id}`,
        ...sessionLines(
          item.sessions.filter(({ runId }) => runId === run?.runId),
        ),
      ],
    };
  }
  const owner = await c.anchorOwner(
    { repo: anchor.repo, issue: anchor.issue },
    signal(),
  );
  const { task, pullRequest } = owner;
  const page = `${origin}/task/${anchor.repo}/${anchor.issue}`;
  return {
    data: owner,
    lines: [
      ...(task?.run?.issue?.title
        ? [`  title    ${task.run.issue.title}`]
        : []),
      ...(task
        ? [`  state    ${task.state}  ${task.pipeline}  runs ${task.runCount}`]
        : []),
      ...(task?.run ? runLines(task.run, page) : []),
      ...(pullRequest
        ? [
            `  pull request  ${pullRequest.state}  head ${pullRequest.head}  review ${pullRequest.reviewDecision ?? 'none'}`,
          ]
        : []),
      `  github   https://github.com/${anchor.repo}/issues/${anchor.issue}`,
      `  console  ${page}`,
      ...sessionLines(task?.runSessions ?? []),
    ],
  };
}

function conflict(error: ORPCError<string, unknown>, anchor: string) {
  const data = handoffConflictSchema.safeParse(error.data);
  switch (data.success ? data.data.reason : undefined) {
    case 'running':
      return `a run is live on ${anchor}: wait for it to park or finish, or cancel it, then take it over`;
    case 'held':
      return `session ${data.data?.sessionId ?? 'another session'} took ${anchor} over and still holds it: pass --replace to take it from that session`;
    case 'changed':
      return `the handoff record for ${anchor} changed while this ran: read it with lcars work owner, then run this again`;
    default:
      return `Console refused the handoff of ${anchor}: ${error.message}`;
  }
}

function refusal(error: unknown, anchor: string, sessionId: string) {
  if (!(error instanceof ORPCError)) return undefined;
  switch (error.code) {
    case 'NOT_FOUND':
      return `Console has not admitted ${anchor}: give it to the fleet first (lcars work dispatch, or lcars work create)`;
    case 'CONFLICT':
      return conflict(error, anchor);
    case 'BAD_REQUEST':
      // Console's own refusal, as opposed to a request it could not read.
      return error.defined
        ? `Console does not see ${sessionId} as a live local session: its telemetry hooks must be reporting`
        : `Console could not read the request: ${error.message}`;
    case 'FORBIDDEN':
    case 'UNAUTHORIZED':
      return `this identity may not hand off ${anchor}: it needs work.operator, and a repository-bound identity cannot hand work off`;
    default:
      return undefined;
  }
}

export async function executeHandoffCommand(
  sub: HandoffSubcommand,
  rest: string[],
  deps: WorkCommandDeps,
  c: Client,
): Promise<{ ok: boolean; usage?: true }> {
  const flags = new Set(rest.filter((arg) => arg.startsWith('--')));
  const positionals = rest.filter((arg) => !arg.startsWith('--'));
  const allowed =
    sub === 'handoff'
      ? ['--no-branch', '--replace']
      : sub === 'takeover'
        ? ['--json', '--replace']
        : ['--force'];
  const anchor =
    positionals.length === 1
      ? parseHandoffAnchor(positionals[0] ?? '')
      : undefined;
  if (
    anchor === undefined ||
    flags.size !== rest.length - positionals.length ||
    [...flags].some((flag) => !allowed.includes(flag))
  )
    return { ok: false, usage: true };
  const name = formatHandoffAnchor(anchor);

  const session = deps.session?.() ?? 'unset';
  const sessionId = typeof session === 'object' ? session.id : undefined;
  if (sub === 'release') {
    // Inside a session it removes that session's record; `--force`, or a
    // shell that speaks for no session, removes whoever's it is. A shell
    // that names a session it cannot use is neither.
    if (session === 'unsafe' && !flags.has('--force'))
      return fail(
        deps,
        `this shell's session id is set but unusable, so lcars cannot tell whose record for ${name} this is: fix it, or pass --force to remove the record whoever holds it`,
      );
    const own = flags.has('--force') ? undefined : sessionId;
    try {
      const { released } = await c.releaseHandoff(
        { anchor, ...(own !== undefined && { sessionId: own }) },
        signal(),
      );
      deps.stdout(
        released ? `released ${name}` : `no handoff record for ${name}`,
      );
      return { ok: true };
    } catch (error) {
      if (!(error instanceof ORPCError) || error.code !== 'CONFLICT')
        throw error;
      const data = handoffConflictSchema.safeParse(error.data);
      return fail(
        deps,
        `the record for ${name} is session ${(data.success && data.data.sessionId) || 'another session'}'s, not this one's: pass --force to remove it anyway`,
      );
    }
  }

  if (sessionId === undefined)
    return fail(
      deps,
      `no session id in the environment: run lcars work ${sub} inside the session it speaks for`,
    );

  let head: { branch?: string; sha?: string } = {};
  if (sub === 'handoff' && !flags.has('--no-branch')) {
    if (deps.git === undefined) return fail(deps, 'git is unavailable');
    const pushed = await pushedHead(
      deps.git,
      anchor.kind === 'github' ? anchor.repo : undefined,
    );
    if ('refusal' in pushed) return fail(deps, pushed.refusal);
    head = {
      sha: pushed.sha,
      ...(pushed.branch !== undefined && { branch: pushed.branch }),
    };
    if (pushed.foreign)
      deps.stderr(
        `note: this checkout's origin is not ${anchor.kind === 'github' ? anchor.repo : name}, so the commit is recorded without its branch`,
      );
  }

  let handoff: HandoffView;
  try {
    ({ handoff } = await c.recordHandoff(
      {
        anchor,
        to: sub === 'handoff' ? 'fleet' : 'session',
        sessionId,
        ...head,
        ...(flags.has('--replace') && { replace: true }),
      },
      signal(),
    ));
  } catch (error) {
    const reason = refusal(error, name, sessionId);
    if (reason === undefined) throw error;
    return fail(deps, reason);
  }

  if (sub === 'handoff') {
    deps.stdout(`handed ${name} to the fleet: ${handoffLine(handoff)}`);
    return { ok: true };
  }
  // The record stands whether or not the brief can be read.
  try {
    const { data, lines } = await brief(c, handoff.anchor, deps.origin);
    if (flags.has('--json'))
      deps.stdout(JSON.stringify({ handoff, work: data }));
    else {
      deps.stdout(`took over ${name}: ${handoffLine(handoff)}`);
      for (const line of lines) deps.stdout(line);
    }
    return { ok: true };
  } catch (error) {
    if (flags.has('--json')) deps.stdout(JSON.stringify({ handoff }));
    else deps.stdout(`took over ${name}: ${handoffLine(handoff)}`);
    deps.stderr(
      `warning: took it over, but could not read its brief: ${error instanceof Error ? error.message : String(error)}`,
    );
    return { ok: false };
  }
}
