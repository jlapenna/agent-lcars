import { execFile } from 'node:child_process';
import { setTimeout } from 'node:timers/promises';
import { parseArgs } from 'node:util';

import {
  AGENT_EVENT_SOURCES,
  type AgentEventDeliveryMode,
  agentEventsContract,
  type AgentEventSource,
  agentEventSubscriptionIdSchema,
  type AgentEventSubscriptionView,
  ATTENTION_PRESET,
  GITHUB_STREAM_KINDS,
  parseAgentEventKey,
  parseSubscriptionAddress,
  renderAgentEventNotice,
  validateSubscriptionRequest,
} from '@agent-lcars/work';
import { createORPCClient, ORPCError } from '@orpc/client';
import type { RouterContractClient } from '@orpc/contract';
import { OpenAPILink } from '@orpc/openapi/fetch';

import {
  callEventsAgent,
  eventsSocketPath,
  type LocalCallResult,
  type LocalRequest,
  type LocalResponse,
} from './events/local-protocol';
import {
  startEventsService,
  startServiceFailure,
  type StartServiceResult,
} from './events/start-service';
import { resolveSessionId } from './session-id';

/**
 * `lcars watch|watches|unwatch` (#3538, #3847): a session
 * asks this host's delivery agent to route events to it. The agent forwards
 * the request to LCARS as the host's own identity, and LCARS accepts it only
 * for a session its telemetry reports live on that host.
 *
 * Inside a dispatched run (`LCARS_RUN_ID` and `LCARS_RUN_TOKEN` set, #3570)
 * there is no delivery agent: the command calls LCARS directly with the run
 * token, and the subscription belongs to the run's Work. A matching event
 * starts a new run of that Work with the notice as its input.
 */
/** The top-level commands: a watch is on any event source, not only on
 * sessions. */
export const WATCH_COMMANDS = ['watch', 'watches', 'unwatch'] as const;

/** The retired `lcars session` forms (#4081) and the command that replaces
 * each: `session subscribe` took every kind where `watch` takes the
 * attention preset. */
const RETIRED_SESSION_FORMS: Readonly<Record<string, string>> = {
  subscribe: 'lcars watch <key> --kinds all',
  watch: 'lcars watch',
  subscriptions: 'lcars watches',
  unsubscribe: 'lcars unwatch',
};

/** The usage error for a retired `lcars session <subcommand>`, or undefined
 * when the subcommand is not one of them. */
export function retiredSessionForm(subcommand: string): string | undefined {
  if (!Object.hasOwn(RETIRED_SESSION_FORMS, subcommand)) return undefined;
  return `lcars session ${subcommand} was retired; use ${RETIRED_SESSION_FORMS[subcommand]} (see lcars watch --help)`;
}

function sourceLines(): string[] {
  return (Object.keys(AGENT_EVENT_SOURCES) as AgentEventSource[]).flatMap(
    (source) => {
      const definition: (typeof AGENT_EVENT_SOURCES)[AgentEventSource] =
        AGENT_EVENT_SOURCES[source];
      // A registered webhook source names its own kinds (#3849).
      if (source === 'hook')
        return [
          `  hook:${definition.idForm}`,
          '      kinds      whatever the registered source publishes, such as',
          '                 print-finished (lowercase words joined by hyphens)',
          '      attention  every kind',
        ];
      const ending =
        definition.terminal.length > 0
          ? `; ends on ${definition.terminal.join(', ')}`
          : '';
      const outcomes = Object.entries(
        definition.outcomes as Record<string, readonly string[]>,
      ).map(([kind, values]) => `${kind}:${values.join('|')}`);
      return [
        `  ${source}:${definition.idForm}`,
        `      kinds      ${definition.kinds.join(', ')}${ending}`,
        ...(outcomes.length > 0
          ? [`      outcomes   ${outcomes.join('  ')}`]
          : []),
        `      attention  ${definition.attention.join(', ')}`,
      ];
    },
  );
}

function exampleNotice(): string {
  return renderAgentEventNotice(
    {
      id: 'example',
      key: 'github:pr:jlapenna/homelab#3827',
      kind: 'review',
      occurredAt: '2026-11-25T12:00:00.000Z',
      actor: 'jlapenna',
      link: 'https://github.com/jlapenna/homelab/pull/3827',
    },
    { id: '5f0c2a9e7b1d4c3a8e6f0b2d4c6a8e0f' },
    false,
  )
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');
}

export function sessionEventsUsage(): string {
  return `Usage:
  lcars watch <key|url> [--kinds <selector,...>] [--until <selector>]
              [--exclude-self] [--exclude-actors <login|me,...>] [--deliver running|idle] [--json]
  lcars watches [--all] [--json]
  lcars unwatch <id> [--json]

Routes events about <key> to this session. Notices are typed into this
herdr-core terminal by this host's LCARS events agent. With --deliver running
(the default), Claude Code and Codex can also receive notices during a turn.
Running notices arrive through the LCARS PostToolUse hook at a tool boundary.
Other harnesses and --deliver idle wait for the prompt. Delivery waits while
a dialog is blocked. When all that remains is waiting, end your turn.

lcars watch is the way to wait on something: it subscribes to the events
you have to act on (the source's attention preset below) and ends when the
object is finished (merged or closed for a pull request or issue). For
example:
  lcars watch https://github.com/jlapenna/homelab/pull/3827
delivers a change request, a commenting review, a comment, a reopened
thread, failed checks, a conflict, ready-to-merge (clean with no auto-merge
armed), and the merge or close; it skips approvals, passing checks, pushes,
resolved threads and auto-merge toggles.
--kinds all delivers every kind.

<key> accepts the keys below, a GitHub URL, or a subscription URI:
  lcars watch 'lcars://github/pr/jlapenna/homelab%233827?kinds=review:changes_requested,merged&until=merged'
Use lcars://<source>/<object>/<id> for any registered source. Encode # as %23.
Query options are kinds, until, exclude-self (true/false), exclude-actors and deliver. Quote the URI
in a shell. Each option can appear once, in the URI or as a flag.

Keys, kinds, outcomes and the attention preset:
${sourceLines().join('\n')}

A hook source is a service registered to post signed events to LCARS;
hook:<name> is every event of it, hook:<name>:<object> those about one
object. A source this session may not watch is refused. For example:
  lcars watch hook:bambu --until print-finished

App repositories use webhooks. Other PRs use this host's GitHub preview
stream (requires gh preview access); its kinds are ${GITHUB_STREAM_KINDS.join(', ')}.
Explicit unsupported kinds are refused. Issues/runs and native Work still
require an App source.

  --kinds a,b     only these selectors: a kind (review), a kind narrowed to
                  one outcome (review:changes_requested,
                  checks-finished:failed), the attention preset, or all.
                  Default: attention.
  --until <sel>   end the subscription after the first event matching this
                  kind or kind:outcome (--until checks-finished:passed); it
                  must be covered by --kinds when both are given. A
                  subscription also ends with this session, and after a kind
                  that ends its source (above).
  --exclude-self  skip actions the source attributes to this exact session or Work.
                  Unattributed actions and events that end the watch still arrive.
  --exclude-actors a,b
                  skip events these logins caused, such as your own pushes,
                  thread resolutions and comments (a session acting through
                  gh acts as that account); me is the login gh is signed in
                  as. An event that ends the subscription is delivered
                  whoever caused it. Skips the person's own actions under
                  that login too.
  --all           watches lists every session's on this host, not only
                  this session's
  --json          print the result as JSON

A notice looks like:
${exampleNotice()}

Watching again with the same key, kinds, --until, delivery mode and --exclude-actors
returns the same subscription. The session is the one named by LCARS_SESSION_ID,
CLAUDE_CODE_SESSION_ID, CODEX_THREAD_ID, ANTIGRAVITY_CONVERSATION_ID,
OPENCODE_SESSION_ID, PI_SESSION_ID or OPENCLAW_SESSION_ID, in that order.

Inside a dispatched LCARS run (LCARS_RUN_ID and LCARS_RUN_TOKEN set), the
subscription belongs to the run's native Work instead: the run ends its turn
with a waiting deliverable (agent-protocol "Waiting on an event"), and a
matching event starts a new run of the Work with the notice as its input.
watches and unwatch then see that Work's subscriptions. A run of a GitHub
issue or pull request cannot watch: LCARS already resumes it on reviews and CI.`;
}

export interface SessionEventsCommandDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly call: (
    socketPath: string,
    request: LocalRequest,
  ) => Promise<LocalCallResult>;
  /** Starts the host's events agent service when nothing answers. */
  readonly startService?: (socketPath: string) => Promise<StartServiceResult>;
  /** Waits between two tries; a timer by default. */
  readonly wait?: (ms: number) => Promise<unknown>;
  /** The Work API's fetch, for a dispatched run calling LCARS directly. */
  readonly fetch?: typeof fetch;
  /** The login gh is signed in as, for `--exclude-actors me`. */
  readonly selfLogin?: () => Promise<string | undefined>;
}

function ghLogin(env: NodeJS.ProcessEnv): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      'gh',
      ['api', 'user', '--jq', '.login'],
      { env, timeout: 15_000 },
      (error, stdout) => {
        const login = stdout.trim();
        resolve(error || login.length === 0 ? undefined : login);
      },
    );
  });
}

export function defaultSessionEventsCommandDeps(
  env: NodeJS.ProcessEnv,
): SessionEventsCommandDeps {
  return {
    env,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    // A pull request watch answers only once its stream is attached and its
    // state read, behind the reads of a restart that may be under way.
    call: (socketPath, request) =>
      callEventsAgent(
        socketPath,
        request,
        request.op === 'subscribe' ? { timeoutMs: 120_000 } : undefined,
      ),
    startService: startEventsService,
    fetch: globalThis.fetch,
    selfLogin: () => ghLogin(env),
  };
}

/** A session's first command can run before LCARS has its first report,
 * which hooks send in the background. One second apart. */
const SESSION_REPORT_TRIES = 10;

const DEFAULT_CONSOLE_ORIGIN = 'https://lcars.jlapenna.net';
/** A Work API call from a run must not hold the agent's turn for long. */
const RUN_CALL_TIMEOUT_MS = 30_000;

type AgentEventsClient = RouterContractClient<typeof agentEventsContract>;

/** The run a command acts for, when it runs inside a dispatched run. */
export function dispatchedRun(
  env: NodeJS.ProcessEnv,
): { runId: string; token: string } | undefined {
  const runId = env['LCARS_RUN_ID'];
  const token = env['LCARS_RUN_TOKEN'];
  return runId && token ? { runId, token } : undefined;
}

const USAGE_EXIT = 2;

type Parsed =
  | {
      readonly command: 'watch';
      readonly excludeSelf?: boolean;
      readonly deliver?: AgentEventDeliveryMode;
      readonly key: string;
      readonly kinds?: string[];
      readonly until?: string;
      readonly excludeActors?: string[];
      readonly json: boolean;
    }
  | {
      readonly command: 'watches';
      readonly all: boolean;
      readonly json: boolean;
    }
  | {
      readonly command: 'unwatch';
      readonly id: string;
      readonly json: boolean;
    }
  | { readonly command: 'help' };

function parse(argv: readonly string[]): Parsed | { error: string } {
  const [command, ...rest] = argv;
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    ({ values, positionals } = parseArgs({
      args: [...rest],
      options: {
        deliver: { type: 'string' },
        kinds: { type: 'string' },
        until: { type: 'string' },
        'exclude-actors': { type: 'string' },
        'exclude-self': { type: 'boolean' },
        all: { type: 'boolean' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: true,
      strict: true,
    }));
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
  if (values['help']) return { command: 'help' };
  const json = values['json'] === true;
  const only = (allowed: readonly string[]) =>
    Object.keys(values).find((name) => !allowed.includes(name));
  switch (command) {
    case 'watch': {
      const extra = only([
        'kinds',
        'until',
        'exclude-actors',
        'exclude-self',
        'deliver',
        'json',
      ]);
      if (extra) return { error: `${command} takes no --${extra}` };
      if (positionals.length !== 1) {
        return { error: `${command} takes exactly one <key>` };
      }
      const deliver = values['deliver'];
      if (deliver !== undefined && deliver !== 'idle' && deliver !== 'running')
        return { error: '--deliver must be running or idle' };
      const rawKinds = values['kinds'];
      const kinds =
        typeof rawKinds === 'string'
          ? rawKinds
              .split(',')
              .map((kind) => kind.trim())
              .filter((kind) => kind.length > 0)
          : undefined;
      if (kinds !== undefined && kinds.length === 0) {
        return { error: '--kinds needs at least one kind' };
      }
      const until = values['until'];
      const rawExcluded = values['exclude-actors'];
      const excludeActors =
        typeof rawExcluded === 'string'
          ? rawExcluded
              .split(',')
              .map((login) => login.trim())
              .filter((login) => login.length > 0)
          : undefined;
      if (excludeActors !== undefined && excludeActors.length === 0) {
        return { error: '--exclude-actors needs at least one login' };
      }
      const address = parseSubscriptionAddress({
        ...(deliver && { deliver }),
        key: positionals[0],
        ...(values['exclude-self'] === true && { excludeSelf: true }),
        ...(kinds && { kinds }),
        ...(typeof until === 'string' && { until }),
        ...(excludeActors && { excludeActors }),
      });
      if (!address.ok) return { error: address.error };
      return {
        command,
        ...address.value,
        json,
      };
    }
    case 'watches': {
      const extra = only(['all', 'json']);
      if (extra) return { error: `watches takes no --${extra}` };
      if (positionals.length > 0) {
        return { error: 'watches takes no arguments' };
      }
      return { command, all: values['all'] === true, json };
    }
    case 'unwatch': {
      const extra = only(['json']);
      if (extra) return { error: `unwatch takes no --${extra}` };
      if (positionals.length !== 1) {
        return { error: 'unwatch takes exactly one subscription <id>' };
      }
      return { command, id: positionals[0], json };
    }
    default:
      return { error: `unknown command ${command ?? ''}`.trim() };
  }
}

function subscriptionLine(subscription: AgentEventSubscriptionView): string {
  const parts = [subscription.id, subscription.key];
  parts.push(
    subscription.kinds ? `kinds=${subscription.kinds.join(',')}` : 'kinds=all',
  );
  if (subscription.until) parts.push(`until=${subscription.until}`);
  if (subscription.deliver) parts.push(`deliver=${subscription.deliver}`);
  if (subscription.excludeSelf) parts.push('exclude-self=true');
  if (subscription.excludeActors) {
    parts.push(`exclude=${subscription.excludeActors.join(',')}`);
  }
  if (subscription.target.type === 'session') {
    parts.push(`session=${subscription.target.sessionId}`);
  } else {
    parts.push(`work=${subscription.target.workId}`);
  }
  parts.push(`since ${subscription.createdAt}`);
  return parts.join('  ');
}

function unreachable(
  result: Extract<LocalCallResult, { ok: false }>,
  socketPath: string,
): string {
  switch (result.reason) {
    case 'not-running':
      return `the LCARS events agent is not running on this host (nothing listens on ${socketPath}); it runs as the user service \`lcars events agent\``;
    case 'unsafe-socket':
      return `${socketPath} is not a socket owned by this user; refusing to send it a request`;
    case 'timeout':
      return 'the LCARS events agent did not answer in time; try again';
    case 'bad-response':
      return 'the LCARS events agent gave an answer this command does not understand; are the lcars CLI and the agent the same version?';
  }
}

function refused(response: Extract<LocalResponse, { ok: false }>): string {
  switch (response.error) {
    case 'not-configured':
      return 'the LCARS events agent on this host is not configured: it has no agent-events key (LCARS_EVENTS_CREDENTIALS_FILE, default ~/.config/agent-lcars/events-key.json)';
    case 'forbidden':
      return `${response.message}. LCARS routes events only to a session whose telemetry it has from this host; check that the lcars hook is installed for this runtime and the session has started a turn.`;
    default:
      return response.message;
  }
}

/** `--kinds all`: every kind of the source. */
const ALL_KINDS = 'all';

/** The subscription a `watch` asks for: it defaults to the attention preset
 * and to ending when the object is finished, and
 * `--exclude-actors me` becomes the login gh is signed in as. */
async function subscriptionRequest(
  parsed: Extract<Parsed, { command: 'watch' }>,
  deps: SessionEventsCommandDeps,
): Promise<
  { ok: true; value: ValidatedRequest } | { ok: false; error: string }
> {
  let { kinds, until } = parsed;
  if (kinds?.length === 1 && kinds[0] === ALL_KINDS) kinds = undefined;
  else if (kinds === undefined) kinds = [ATTENTION_PRESET];
  if (until === undefined) {
    // A watch ends when its object is finished whenever the chosen filter
    // delivers that event; `--kinds merged` keeps only its own lifetime.
    const key = parseAgentEventKey(parsed.key);
    const source = key.ok
      ? (AGENT_EVENT_SOURCES[key.value.source] as {
          watchUntil?: string;
          attention?: readonly string[];
        })
      : undefined;
    const watchUntil = source?.watchUntil;
    const covered = (entry: string) =>
      entry === watchUntil ||
      (entry === ATTENTION_PRESET &&
        source?.attention?.includes(watchUntil ?? '') === true);
    if (watchUntil && (kinds === undefined || kinds.some(covered)))
      until = watchUntil;
  }
  let excludeActors = parsed.excludeActors;
  if (excludeActors?.some((login) => login.toLowerCase() === 'me')) {
    const self = await deps.selfLogin?.();
    if (self === undefined) {
      return {
        ok: false,
        error:
          '--exclude-actors me needs gh signed in (gh api user); name the login instead',
      };
    }
    excludeActors = excludeActors.map((login) =>
      login.toLowerCase() === 'me' ? self : login,
    );
  }
  const validated = validateSubscriptionRequest({
    key: parsed.key,
    ...(parsed.excludeSelf && { excludeSelf: true }),
    ...(kinds && { kinds }),
    ...(until !== undefined && { until }),
    ...(excludeActors && { excludeActors }),
  });
  if (!validated.ok) return validated;
  return {
    ok: true,
    value: {
      key: validated.value.key,
      ...(validated.value.excludeSelf && { excludeSelf: true }),
      // Sent unexpanded, so the router can fit the preset to the source
      // that delivers (a preview stream covers fewer kinds).
      ...(kinds && { kinds }),
      ...(until !== undefined && { until }),
      ...(validated.value.excludeActors && {
        excludeActors: [...validated.value.excludeActors],
      }),
    },
  };
}

interface ValidatedRequest {
  readonly excludeSelf?: boolean;
  readonly key: string;
  readonly kinds?: string[];
  readonly until?: string;
  readonly excludeActors?: string[];
}

/** Runs one `watch|watches|unwatch`; resolves the
 * exit code: 0 done, 1 refused or unreachable, 2 usage. */
export async function executeSessionEventsCommand(
  argv: readonly string[],
  deps: SessionEventsCommandDeps,
): Promise<number> {
  const parsed = parse(argv);
  if ('error' in parsed) {
    deps.stderr(`lcars: ${parsed.error}`);
    deps.stderr(sessionEventsUsage());
    return USAGE_EXIT;
  }
  if (parsed.command === 'help') {
    deps.stdout(sessionEventsUsage());
    return 0;
  }
  const fail = (message: string, code = 1) => {
    deps.stderr(`lcars ${parsed.command}: ${message}`);
    return code;
  };

  const run = dispatchedRun(deps.env);
  if (run !== undefined) return executeForRun(parsed, run, deps, fail);

  let request: LocalRequest;
  if (parsed.command === 'unwatch') {
    request = { version: 1, op: 'unsubscribe', id: parsed.id };
  } else if (parsed.command === 'watches' && parsed.all) {
    request = { version: 1, op: 'list' };
  } else {
    const session = resolveSessionId(deps.env);
    if (!session.ok) {
      return fail(
        session.reason === 'unset'
          ? 'no session id: run this from inside a Claude Code, Codex, OpenCode, Pi, Antigravity or OpenClaw session, or set LCARS_SESSION_ID'
          : `${session.source} is not a valid session id`,
      );
    }
    if (parsed.command === 'watches') {
      request = { version: 1, op: 'list', sessionId: session.sessionId };
    } else {
      const validated = await subscriptionRequest(parsed, deps);
      if (!validated.ok) return fail(validated.error, USAGE_EXIT);
      request = {
        version: 1,
        op: 'subscribe',
        sessionId: session.sessionId,
        ...(parsed.deliver === 'idle' && { deliver: parsed.deliver }),
        ...validated.value,
      };
    }
  }
  if (
    request.op === 'unsubscribe' &&
    !agentEventSubscriptionIdSchema.safeParse(request.id).success
  ) {
    return fail(`${request.id} is not a subscription id`, USAGE_EXIT);
  }

  const socketPath = eventsSocketPath(deps.env);
  if (!socketPath) {
    return fail(
      'no runtime directory (XDG_RUNTIME_DIR) to find the LCARS events agent in; set LCARS_EVENTS_SOCKET',
    );
  }
  const call = async () => {
    for (let attempt = 1; ; attempt++) {
      const answer = await deps.call(socketPath, request);
      if (
        request.op !== 'subscribe' ||
        attempt === SESSION_REPORT_TRIES ||
        !answer.ok ||
        answer.response.ok ||
        !answer.response.message.includes('not a live session')
      )
        return answer;
      await (deps.wait ?? setTimeout)(1000);
    }
  };
  let result = await call();
  if (
    !result.ok &&
    result.reason === 'not-running' &&
    deps.startService &&
    !deps.env['LCARS_EVENTS_SOCKET']?.trim()
  ) {
    const started = await deps.startService(socketPath);
    if (started !== 'started')
      return fail(startServiceFailure(started, socketPath));
    deps.stderr('Started the LCARS events agent on this host.');
    result = await call();
  }
  if (!result.ok) return fail(unreachable(result, socketPath));
  const { response } = result;
  if (!response.ok) return fail(refused(response));

  if ('recorded' in response)
    return fail('unexpected comment receipt response');
  if ('hookNotice' in response) return fail('unexpected hook response');
  if ('subscription' in response) {
    const { subscription } = response;
    if (parsed.command === 'watch' && parsed.json) {
      deps.stdout(JSON.stringify(subscription));
    } else {
      deps.stdout(`Subscribed ${subscription.id} to ${subscription.key}`);
      deps.stdout(
        `  kinds ${subscription.kinds?.join(', ') ?? 'all'}${subscription.until ? `; ends after ${subscription.until}` : ''}${subscription.excludeActors ? `; skips events by ${subscription.excludeActors.join(', ')}` : ''}`,
      );
      deps.stdout(
        subscription.deliver === 'idle'
          ? '  Notices arrive when this session is idle; end your turn to wait.'
          : '  Notices arrive in this terminal during Claude Code and Codex turns or at the idle prompt. End your turn to wait.',
      );
      deps.stdout(`  Stop with: lcars unwatch ${subscription.id}`);
    }
    return 0;
  }
  if ('subscriptions' in response) {
    const { subscriptions } = response;
    if (parsed.command === 'watches' && parsed.json) {
      deps.stdout(JSON.stringify({ subscriptions }));
    } else if (subscriptions.length === 0) {
      deps.stdout('No subscriptions.');
    } else {
      for (const subscription of subscriptions) {
        deps.stdout(subscriptionLine(subscription));
      }
    }
    return 0;
  }
  if (!('deleted' in response)) {
    deps.stderr('Unexpected response from events agent');
    return 1;
  }
  if (parsed.command === 'unwatch' && parsed.json) {
    deps.stdout(
      JSON.stringify({
        id: response.deleted,
        deleted: true,
        ...(response.alreadyEnded
          ? { alreadyEnded: response.alreadyEnded }
          : {}),
      }),
    );
  } else if (response.alreadyEnded) {
    deps.stdout(
      `Subscription ${response.deleted} already ended (${response.alreadyEnded.kind} on ${response.alreadyEnded.key} at ${response.alreadyEnded.occurredAt}).`,
    );
  } else {
    deps.stdout(`Unsubscribed ${response.deleted}`);
  }
  return 0;
}

export function runEventsClient(
  env: NodeJS.ProcessEnv,
  token: string,
  fetchImpl: typeof fetch,
): AgentEventsClient {
  return createORPCClient(
    new OpenAPILink(agentEventsContract, {
      origin:
        env['LCARS_CONSOLE_URL'] ?? env['LCARS_URL'] ?? DEFAULT_CONSOLE_ORIGIN,
      url: '/api/work/v1',
      headers: () => ({ authorization: `Bearer ${token}` }),
      fetch: fetchImpl,
    }),
  );
}

/** The run-token path (#3570): the Work API directly, no delivery agent. */
async function executeForRun(
  parsed: Exclude<Parsed, { command: 'help' }>,
  run: { runId: string; token: string },
  deps: SessionEventsCommandDeps,
  fail: (message: string, code?: number) => number,
): Promise<number> {
  const client = runEventsClient(
    deps.env,
    run.token,
    deps.fetch ?? globalThis.fetch,
  );
  const options = { signal: AbortSignal.timeout(RUN_CALL_TIMEOUT_MS) };
  try {
    switch (parsed.command) {
      case 'watch': {
        if (parsed.deliver !== undefined)
          return fail(
            '--deliver applies only to terminal sessions',
            USAGE_EXIT,
          );
        const validated = await subscriptionRequest(parsed, deps);
        if (!validated.ok) return fail(validated.error, USAGE_EXIT);
        const subscription = await client.subscribe(
          { runId: run.runId, ...validated.value },
          options,
        );
        if (parsed.json) {
          deps.stdout(JSON.stringify(subscription));
          return 0;
        }
        const workId =
          subscription.target.type === 'work' ? subscription.target.workId : '';
        deps.stdout(
          `Subscribed ${subscription.id} to ${subscription.key} for Work ${workId}`,
        );
        deps.stdout(
          `  kinds ${subscription.kinds?.join(', ') ?? 'all'}${subscription.until ? `; ends after ${subscription.until}` : ''}${subscription.excludeActors ? `; skips events by ${subscription.excludeActors.join(', ')}` : ''}`,
        );
        deps.stdout(
          '  A matching event starts a new run of this Work with the notice as its input. Do not wait for it: end your turn with the waiting deliverable the agent protocol describes.',
        );
        deps.stdout(`  Stop with: lcars unwatch ${subscription.id}`);
        return 0;
      }
      case 'watches': {
        if (parsed.all)
          return fail(
            '--all lists a host’s sessions; a dispatched run lists its own Work’s subscriptions',
            USAGE_EXIT,
          );
        const { subscriptions } = await client.list(
          { runId: run.runId },
          options,
        );
        if (parsed.json) deps.stdout(JSON.stringify({ subscriptions }));
        else if (subscriptions.length === 0) deps.stdout('No subscriptions.');
        else for (const s of subscriptions) deps.stdout(subscriptionLine(s));
        return 0;
      }
      case 'unwatch': {
        if (!agentEventSubscriptionIdSchema.safeParse(parsed.id).success)
          return fail(`${parsed.id} is not a subscription id`, USAGE_EXIT);
        const removed = await client.unsubscribe(
          { id: parsed.id, runId: run.runId },
          options,
        );
        if (parsed.json) deps.stdout(JSON.stringify(removed));
        else deps.stdout(`Unsubscribed ${removed.id}`);
        return 0;
      }
    }
  } catch (error) {
    if (error instanceof ORPCError)
      return fail(
        error.code === 'UNAUTHORIZED'
          ? `LCARS refused this run's token (${error.message}); the run may have ended or its lease expired`
          : error.message,
      );
    return fail(
      `could not reach LCARS: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
