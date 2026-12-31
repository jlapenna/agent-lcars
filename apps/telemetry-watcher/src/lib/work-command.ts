import { execFile } from 'node:child_process';
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
} from 'node:fs';
import { parseArgs, promisify } from 'node:util';

import {
  type AgentPipeline,
  QUEUE_PRIORITIES,
  type QueuePriority,
  WORK_PARAM_TEXT_MAX_BYTES,
} from '@agent-lcars/dispatch-contracts';
import {
  type AnchorOwner,
  dispatchesContract,
  expandWorkflow,
  fallbackPipelinesSchema,
  formSchema,
  githubDispatchAnchorSchema,
  issueLookupSchema,
  type ItemsContract,
  itemsContract,
  itemStateSchema,
  REPOSITORY_JOB_REQUEST_MAX_BYTES,
  sayUpdateSchema,
  screenQuestionSchema,
  startAtSchema,
  workflowsContract,
  workIdSchema,
  workReplyRequestIdSchema,
  workReplyTextSchema,
  workRepository,
  workSpecSchema,
} from '@agent-lcars/work';
import { createORPCClient, ORPCError } from '@orpc/client';
import type { RouterContractClient } from '@orpc/contract';
import { OpenAPILink } from '@orpc/openapi/fetch';
import { ulid } from 'ulid';

import { executeJobSecretsCommand } from './job-secrets-command';
import { resolveSessionId } from './session-id';
import { operatorHeaders, type WorkCommandDeps } from './work-command-deps';
import { executeHandoffCommand } from './work-handoff-command';

export type { WorkCommandDeps } from './work-command-deps';

export const WORK_CLI_USAGE =
  'usage: work create --repo <owner/name> --pipeline <claude|codex|opencode|agy|pi> [--priority <urgent|normal|background>] --title "<text>" (--description "<text>" | --description-file <path>) [--fallback-pipelines <ordered,csv|none>] [--deliverable report|draft-pull-request] [--start-at <ISO time with Z or offset>]\n' +
  '       work status <id> [--watch] | work list [--state <running|done|parked|failed|canceled>] [--repo <owner/name>] | work cancel <id> | work redispatch <id> [--fallback-pipelines <ordered,csv|none>]\n' +
  '       work redispatch <owner/repo>#<n> --mode <implement|review> --request-id <key> [--fallback-pipelines <ordered,csv|none>] (another run of an admitted GitHub issue or PR)\n' +
  '       work cancel <owner/repo>#<n> [--run <run-id>] (cancel its active run only while no executor has claimed it; the anchor stays open)\n' +
  '       work release-draft <id> --head <full SHA> (observe an already ready/armed PR; no GitHub mutation)\n' +
  '       work reply <id> (--text "<text>" | --text-file <path>) [--pipeline <claude|codex|opencode|agy|pi>] [--request-id <key>] [--fresh]\n' +
  '       work workflow create <id> <plan.json> | work workflow list | work workflow get <id> | work workflow cancel <id>\n' +
  '       work job invoke --repo <owner/name> --name <recipe> --request-id <key> [--parameters <JSON>] [--profile <name>] | work job get <occurrence-id>\n' +
  '       work secrets <secrets|sets|grants|register|publish|grant|upload NAME|promote NAME --version N|disable NAME|enable NAME> (writes read protected stdin)\n' +
  '       work metrics [--json] (read-only lifecycle snapshot; rolling gauges, not counters)\n' +
  '       work outbox [--json] | work outbox retire <entry-id> --reason "<text>" (operator: list outstanding deliveries; retire one that can never deliver)\n' +
  '       work owner <owner/repo>#<n> [--json] (read-only: who Console says is working a GitHub issue or PR)\n' +
  '       work owner linear:<identifier> [--json] | work issue <owner/repo#n|linear:identifier>\n' +
  '       work handoff <owner/repo#n|id> [--no-branch] [--replace] (inside a local session: record that the fleet now holds what this checkout pushed)\n' +
  '       work takeover <owner/repo#n|id> [--json] [--replace] (inside a local session: hold the work here and print the brief to continue from; refused while a run is live, and while another session holds it unless --replace)\n' +
  "       work release <owner/repo#n|id> [--force] (remove this session's handoff record; --force removes another session's)\n" +
  '       work issues [refresh] --tracker <github|linear> [--repo <owner/name>] [--team <uuid>] [--cursor <cursor>]\n' +
  '       work dispatch <owner/repo#n|linear:identifier> --pipeline <claude|codex|opencode|agy|pi> --request-id <key> [--repo <owner/name>]\n' +
  '       work ask --file <question.json> | work say --file <update.json> | work inbox [--ack <questionId>] (from a coding run)\n' +
  '       work source [--cursor <cursor>] (inside an LCARS run: read its issue and comments without tracker credentials)\n' +
  '       work review submit --commit <sha> --event <APPROVE|REQUEST_CHANGES> --body-file <path> [--comments-file <path>]\n' +
  '       work review park --body-file <path> | work review resolve-threads <thread-id>... (inside an LCARS review run: publish through Console)\n' +
  '       --watch polls every 15 seconds until done, parked, failed, or canceled.\n' +
  '       status exits 1 for failed work (with or without --watch); other states exit 0.\n' +
  '       owner exits 0 with any verdict (fleet-run, interactive-session, none); 1 when session telemetry was unavailable.\n' +
  '       Inside a dispatched run only ask, say, inbox, source and review work; the rest need an administrative job, and a run already owns its own work.';

const execFileAsync = promisify(execFile);

export function defaultWorkCommandDeps(
  env: NodeJS.ProcessEnv,
): WorkCommandDeps {
  return {
    runId: env['LCARS_RUN_ID'],
    runToken: env['LCARS_RUN_TOKEN'],
    fetchImpl: globalThis.fetch,
    origin:
      env['LCARS_CONSOLE_URL'] ??
      env['LCARS_URL'] ??
      'https://lcars.jlapenna.net',
    now: () => new Date(),
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    session: () => {
      const resolved = resolveSessionId(env);
      return resolved.ok ? { id: resolved.sessionId } : resolved.reason;
    },
    git: async (args) =>
      (await execFileAsync('git', args, { timeout: 30_000 })).stdout.trim(),
    token: async (signal) => {
      if (env['LCARS_TOKEN']) return env['LCARS_TOKEN'];
      const sa = env['LCARS_SERVICE_ACCOUNT'];
      if (!sa) {
        // The Work API decides: only an administrative job's run is admitted.
        if (env['LCARS_RUN_ID'] && env['LCARS_RUN_TOKEN'])
          return env['LCARS_RUN_TOKEN'];
        throw new Error(
          'set LCARS_TOKEN, or LCARS_SERVICE_ACCOUNT for gcloud impersonation',
        );
      }
      const { stdout } = await execFileAsync(
        'gcloud',
        [
          'auth',
          'print-identity-token',
          `--impersonate-service-account=${sa}`,
          `--audiences=${env['LCARS_AUDIENCE'] ?? 'agent-lcars-work'}`,
          '--include-email',
        ],
        { signal },
      );
      return stdout.trim();
    },
  };
}

function client(deps: WorkCommandDeps): RouterContractClient<ItemsContract> {
  const link = new OpenAPILink(itemsContract, {
    origin: deps.origin,
    url: '/api/work/v1',
    headers: () => operatorHeaders(deps),
    fetch: deps.fetchImpl,
  });
  return createORPCClient(link);
}

/** The GitHub-anchor dispatch routes live beside items under the same base. */
function dispatchesClient(
  deps: WorkCommandDeps,
): RouterContractClient<typeof dispatchesContract> {
  const link = new OpenAPILink(dispatchesContract, {
    origin: deps.origin,
    url: '/api/work/v1',
    headers: () => operatorHeaders(deps),
    fetch: deps.fetchImpl,
  });
  return createORPCClient(link);
}

/** Commands any run may use with its own token, whatever its job profile. */
const RUN_COMMANDS = new Set(['ask', 'say', 'inbox', 'source', 'review']);

/** The API did not accept the caller at all. An administrative job's own
 * refusals are 403s, which keep their message. */
function unauthenticated(error: unknown): boolean {
  return error instanceof ORPCError
    ? error.code === 'UNAUTHORIZED'
    : error instanceof Error && /\bHTTP 401\b/u.test(error.message);
}

function flag(argv: string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  if (i === -1) return undefined;
  const value = argv[i + 1];
  // A missing value, or one that looks like the next flag, is not a value
  // this flag owns -- treat it as absent rather than swallowing the next
  // flag's own name as this one's argument.
  return value === undefined || value.startsWith('--') ? undefined : value;
}

const SETTLED = new Set(['done', 'parked', 'failed', 'canceled']);

interface ItemSummary {
  id: string;
  state: string;
  delivery?: {
    state: string;
    hold?: { kind: 'draft'; releasePrincipal: string };
  };
  runs?: { startAt?: string; delivery?: { state: string } }[];
  spec: {
    title: string;
    pipeline: string;
    priority?: QueuePriority;
    target?: { repo: string };
  };
}

/** In this machine's time zone, named so the reader need not know it. */
function formatStart(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

function line(item: ItemSummary, now: Date): string {
  const run = item.runs?.at(-1);
  const startAt =
    item.state === 'running' &&
    run?.startAt !== undefined &&
    Date.parse(run.startAt) > now.getTime()
      ? run.startAt
      : undefined;
  const state =
    item.state === 'parked' && item.delivery?.hold
      ? 'draft:held'
      : item.state === 'running' && run?.delivery?.state === 'waiting'
        ? 'delivery:waiting'
        : startAt === undefined
          ? item.state
          : 'scheduled';
  return `${item.id}  ${state.padEnd(8)}  ${item.spec.pipeline.padEnd(8)}  ${workRepository(item.spec)}  ${item.spec.title}${startAt === undefined ? '' : `  (starts ${formatStart(startAt)})`}${item.delivery?.hold ? `  (unlanded; release owner ${item.delivery.hold.releasePrincipal})` : ''}`;
}

function readDescription(rest: string[]): string | undefined {
  const inline = flag(rest, '--description');
  if (inline !== undefined) return inline;
  const file = flag(rest, '--description-file');
  return file === undefined ? undefined : readFileSync(file, 'utf8');
}

/** Bound raw bytes before decoding, then the serialized budget through the
 * shared contract. A file over `WORK_PARAM_TEXT_MAX_BYTES` raw bytes cannot
 * fit that budget. Nonblocking open plus a regular-file check also rejects
 * FIFO input. */
/** Names what is wrong with a question before sending it, because the API
 * answers a malformed one with a bare 400. */
function checkQuestion(document: unknown) {
  const screen =
    typeof document === 'object' && document !== null && 'surface' in document;
  const checked = (screen ? screenQuestionSchema : formSchema).safeParse(
    document,
  );
  if (checked.success) return;
  const reasons = checked.error.issues.map(({ path, message }) =>
    path.length ? `${path.join('.')}: ${message}` : message,
  );
  throw new Error('Invalid question. ' + reasons.slice(0, 5).join(' '));
}

function checkUpdate(document: unknown) {
  const checked = sayUpdateSchema.safeParse(document);
  if (checked.success) return;
  const reasons = checked.error.issues.map(({ path, message }) =>
    path.length ? `${path.join('.')}: ${message}` : message,
  );
  throw new Error('Invalid update. ' + reasons.slice(0, 5).join(' '));
}

function readReplyFile(file: string): string {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const maxBytes = WORK_PARAM_TEXT_MAX_BYTES;
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('--text-file must be a regular file');
    if (stat.size > maxBytes)
      throw new Error('reply file exceeds the size limit');
    const bytes = Buffer.alloc(maxBytes + 1);
    let used = 0;
    while (used < bytes.length) {
      const n = readSync(fd, bytes, used, bytes.length - used, null);
      if (n === 0) break;
      used += n;
    }
    if (used > maxBytes) throw new Error('reply file exceeds the size limit');
    return new TextDecoder('utf-8', { fatal: true }).decode(
      bytes.subarray(0, used),
    );
  } finally {
    closeSync(fd);
  }
}

/** `owner/repo#123` -> the Work API's GitHub anchor shape, or undefined. */
function parseAnchorRef(
  ref: string,
): { repo: string; issue: number } | undefined {
  const match = /^([^#\s]+)#(\d+)$/u.exec(ref);
  if (!match) return undefined;
  const parsed = githubDispatchAnchorSchema.safeParse({
    repo: match[1],
    issue: Number(match[2]),
  });
  return parsed.success ? parsed.data : undefined;
}

const GITHUB_REDISPATCH_MODES = ['implement', 'review'] as const;

/** `work redispatch owner/repo#n`: another run of an admitted GitHub issue or
 *  pull request through `POST /dispatches/github/redispatch`, reusing its
 *  stored Work spec. The anchor is the id `work owner` reports for it. */
async function redispatchGithubAnchor(
  deps: WorkCommandDeps,
  anchor: { repo: string; issue: number },
  args: string[],
): Promise<{ ok: boolean; usage?: string }> {
  const parsed = parseArgs({
    args,
    allowPositionals: false,
    strict: true,
    options: {
      mode: { type: 'string' },
      'request-id': { type: 'string' },
      'fallback-pipelines': { type: 'string' },
    },
  });
  const mode = GITHUB_REDISPATCH_MODES.find(
    (candidate) => candidate === parsed.values.mode,
  );
  const requestId = parsed.values['request-id'];
  if (mode === undefined || !requestId) return usageFailure(deps);
  const fallback = parsed.values['fallback-pipelines'];
  const result = await dispatchesClient(deps).githubRedispatch(
    {
      anchor,
      mode,
      requestId,
      ...(fallback === undefined
        ? {}
        : {
            fallbackPipelines: fallbackPipelinesSchema.parse(
              fallback === 'none' ? [] : fallback.split(','),
            ),
          }),
    },
    { signal: AbortSignal.timeout(30_000) },
  );
  deps.stdout(JSON.stringify(result));
  return { ok: true };
}

/** `work cancel owner/repo#n`: settle the anchor's unclaimed active attempt
 *  through `POST /dispatches/github/cancel` (#3710). `--run` fences the
 *  attempt `work owner` reported, so a newer attempt is never canceled. */
async function cancelGithubAnchorAttempt(
  deps: WorkCommandDeps,
  anchor: { repo: string; issue: number },
  args: string[],
): Promise<{ ok: boolean; usage?: string }> {
  const parsed = parseArgs({
    args,
    allowPositionals: false,
    strict: true,
    options: { run: { type: 'string' } },
  });
  const runId = parsed.values.run;
  if (runId === '') return usageFailure(deps);
  const result = await dispatchesClient(deps).githubCancel(
    { anchor, ...(runId === undefined ? {} : { runId }) },
    { signal: AbortSignal.timeout(30_000) },
  );
  deps.stdout(JSON.stringify(result));
  return { ok: true };
}

/** Human rendering of an anchor-owner answer: the verdict first, then the
 *  evidence it rests on, one fact per line. */
function ownerLines(owner: AnchorOwner): string[] {
  const reference =
    'tracker' in owner.anchor && owner.anchor.tracker === 'linear'
      ? (owner.identifier ?? `linear:${owner.anchor.issueId}`)
      : `${'repo' in owner.anchor ? owner.anchor.repo : ''}#${'issue' in owner.anchor ? owner.anchor.issue : ''}`;
  const lines = [
    `${reference}  ${owner.verdict}${owner.complete ? '' : '  (incomplete)'}`,
  ];
  const { task } = owner;
  if (task === undefined) {
    lines.push('  task     none (Console has never dispatched this anchor)');
  } else {
    lines.push(
      `  task     ${task.state}  ${task.pipeline}  runs ${task.runCount}  updated ${task.updatedAt}`,
    );
    const { run } = task;
    if (run !== undefined) {
      const live = run.runId === task.activeRunId ? 'live' : 'last';
      const claimed =
        run.queue?.claimedBy === undefined
          ? ''
          : `  claimed by ${run.queue.claimedBy}`;
      const result =
        run.result === undefined
          ? ''
          : `  result ${run.result.ok ? 'ok' : 'not ok'}${run.result.summary === undefined ? '' : ` (${run.result.summary})`}`;
      lines.push(
        `  ${live} run ${run.runId}  ${run.state}  ${run.pipeline}${claimed}${result}${run.delivery === undefined ? '' : `  delivery ${run.delivery.state}`}  updated ${run.updatedAt}`,
      );
    }
    for (const session of task.runSessions) {
      lines.push(
        `  worker   ${session.sessionId}  last activity ${session.lastActivityAt}`,
      );
    }
  }
  for (const session of owner.cliSessions) {
    const where = [
      session.host,
      session.branch === undefined ? undefined : `branch ${session.branch}`,
      session.pr === undefined ? undefined : `PR #${session.pr.number}`,
    ]
      .filter((part) => part !== undefined)
      .join('  ');
    lines.push(
      `  session  ${session.sessionId}  ${session.liveness}  ${session.agent}${where === '' ? '' : `  ${where}`}  last activity ${session.lastActivityAt}`,
    );
  }
  if (owner.cliSessions.length === 0) {
    lines.push('  session  none referencing this anchor');
  }
  const { handoff } = owner;
  if (handoff !== undefined) {
    const direction =
      handoff.to === 'fleet' ? 'handed to the fleet by' : 'taken over by';
    lines.push(
      `  handoff  ${direction} ${handoff.sessionId}${handoff.host === undefined ? '' : ` on ${handoff.host}`}  ${handoff.at}${handoff.standing ? '' : '  (no longer stands: the session is not live)'}`,
    );
  }
  const pr = owner.pullRequest;
  if (pr !== undefined) {
    const verdict =
      pr.lcarsVerdict === 'none'
        ? 'no LCARS review on this head'
        : `LCARS ${pr.lcarsVerdict}`;
    const approved =
      pr.approvedBy.length === 0
        ? ''
        : `  approved by ${pr.approvedBy.join(', ')}`;
    lines.push(
      `  review   head ${pr.head.slice(0, 12)}  ${pr.state}  ${pr.reviewDecision ?? 'no review decision'}  ${verdict}${approved}${pr.complete ? '' : '  (older reviews not read)'}`,
    );
  }
  // A stopped GitHub task is redispatched by its anchor, the same id this
  // answer names; there is no separate work id for it. A merged or closed PR
  // gets no suggestion, and a failed review read leaves the mode to the
  // operator: without it an issue and a PR look the same here.
  const reviewReadFailed = owner.warnings.some((warning) =>
    warning.startsWith('pull request review state unavailable'),
  );
  if (
    owner.task !== undefined &&
    (owner.task.state === 'failed' || owner.task.state === 'parked') &&
    (pr === undefined || pr.state === 'OPEN') &&
    'repo' in owner.anchor &&
    'issue' in owner.anchor
  ) {
    const mode =
      pr !== undefined
        ? 'review'
        : reviewReadFailed
          ? '<implement|review>'
          : 'implement';
    lines.push(
      `  next     lcars work redispatch ${owner.anchor.repo}#${owner.anchor.issue} --mode ${mode} --request-id <new key>`,
    );
  }
  return lines;
}

/** Every "bad invocation" exit shares this shape: print usage to stderr --
 *  where CLI errors belong, not stdout -- and report it back in the result
 *  too, for a caller that wants to act on it without re-parsing output. */
function usageFailure(deps: WorkCommandDeps): { ok: false; usage: string } {
  deps.stderr(WORK_CLI_USAGE);
  return { ok: false, usage: WORK_CLI_USAGE };
}

export async function executeWorkCommand(
  argv: string[],
  deps: WorkCommandDeps,
): Promise<{ ok: boolean; usage?: string }> {
  const [sub, ...rest] = argv;
  if (sub === 'secrets') return executeJobSecretsCommand(rest, deps);
  const c = client(deps);
  try {
    switch (sub) {
      case 'ask':
      case 'say':
      case 'inbox': {
        if (!deps.runId || !deps.runToken)
          throw new Error('This operation requires an active coding run.');
        const { values } = parseArgs({
          args: rest,
          strict: true,
          options: { file: { type: 'string' }, ack: { type: 'string' } },
        });
        if (sub !== 'inbox' && values.ack !== undefined)
          return usageFailure(deps);
        if ((sub === 'inbox') !== (values.file === undefined))
          return usageFailure(deps);
        const document =
          values.file === undefined
            ? {}
            : JSON.parse(readReplyFile(values.file));
        if (sub === 'ask') checkQuestion(document);
        if (sub === 'say') checkUpdate(document);
        const response = await deps.fetchImpl(
          deps.origin + '/api/work/v1/interactions',
          {
            method: 'POST',
            redirect: 'error',
            signal: AbortSignal.timeout(15000),
            headers: {
              authorization: 'Bearer ' + deps.runToken,
              'content-type': 'application/json',
            },
            body: JSON.stringify({
              ...(sub === 'ask' ? { form: document } : document),
              ...(values.ack !== undefined ? { ack: values.ack } : {}),
              op: sub,
              runId: deps.runId,
            }),
          },
        );
        if (!response.ok)
          throw new Error(
            'Work interaction refused (HTTP ' + response.status + ').',
          );
        deps.stdout(JSON.stringify(await response.json()));
        return { ok: true };
      }
      case 'workflow': {
        const [command, rawId, file] = rest;
        const workflows: RouterContractClient<typeof workflowsContract> =
          createORPCClient(
            new OpenAPILink(workflowsContract, {
              origin: deps.origin,
              url: '/api/work/v1',
              headers: () => operatorHeaders(deps),
              fetch: deps.fetchImpl,
            }),
          );
        if (command === 'list' && rest.length === 1) {
          deps.stdout(JSON.stringify(await workflows.list({})));
        } else if (rawId && file && command === 'create' && rest.length === 3) {
          const id = workIdSchema.parse(rawId);
          const plan = expandWorkflow(JSON.parse(readFileSync(file, 'utf8')));
          deps.stdout(JSON.stringify(await workflows.create({ id, plan })));
        } else if (
          rawId &&
          rest.length === 2 &&
          (command === 'get' || command === 'cancel')
        ) {
          deps.stdout(
            JSON.stringify(
              await workflows[command]({ id: workIdSchema.parse(rawId) }),
            ),
          );
        } else return usageFailure(deps);
        return { ok: true };
      }
      case 'source': {
        const parsed = parseArgs({
          args: rest,
          strict: true,
          options: { cursor: { type: 'string' } },
        });
        if (!deps.runId || !deps.runToken)
          throw new Error(
            'work source requires an LCARS run; use work issue for operator reads',
          );
        const query = parsed.values.cursor
          ? `?${new URLSearchParams({ cursor: parsed.values.cursor })}`
          : '';
        const response = await deps.fetchImpl(
          `${deps.origin}/api/work/v1/runs/${encodeURIComponent(deps.runId)}/issue-source${query}`,
          {
            headers: { authorization: `Bearer ${deps.runToken}` },
            redirect: 'error',
            signal: AbortSignal.timeout(15_000),
          },
        );
        if (!response.ok)
          throw new Error(`Run issue source HTTP ${response.status}`);
        deps.stdout(JSON.stringify(await response.json()));
        return { ok: true };
      }
      case 'review': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          strict: true,
          options: {
            commit: { type: 'string' },
            event: { type: 'string' },
            'body-file': { type: 'string' },
            'comments-file': { type: 'string' },
          },
        });
        if (!deps.runId || !deps.runToken)
          throw new Error('work review requires an LCARS review run');
        const [action, ...ids] = positionals;
        const readText = (path: string | undefined) => {
          if (path === undefined) return undefined;
          if (!statSync(path).isFile())
            throw new Error(`${path} must be a regular file`);
          return readFileSync(path, 'utf8');
        };
        let route: string;
        let payload: Record<string, unknown>;
        if (
          action === 'submit' &&
          ids.length === 0 &&
          values.commit !== undefined &&
          (values.event === 'APPROVE' || values.event === 'REQUEST_CHANGES') &&
          values['body-file'] !== undefined
        ) {
          const comments = readText(values['comments-file']);
          route = 'review';
          payload = {
            commit_id: values.commit,
            event: values.event,
            body: readText(values['body-file']),
            comments: comments === undefined ? [] : JSON.parse(comments),
          };
        } else if (
          action === 'park' &&
          ids.length === 0 &&
          values['body-file'] !== undefined
        ) {
          route = 'review-park';
          payload = { body: readText(values['body-file']) };
        } else if (action === 'resolve-threads' && ids.length > 0) {
          route = 'review-threads/resolve';
          payload = { threadIds: ids };
        } else {
          return usageFailure(deps);
        }
        const response = await deps.fetchImpl(
          `${deps.origin}/api/work/v1/runs/${encodeURIComponent(deps.runId)}/${route}`,
          {
            method: 'POST',
            headers: {
              authorization: `Bearer ${deps.runToken}`,
              'content-type': 'application/json',
            },
            body: JSON.stringify(payload),
            redirect: 'error',
            signal: AbortSignal.timeout(30_000),
          },
        );
        const text = await response.text();
        if (!response.ok)
          throw new Error(
            `Review ${action} HTTP ${response.status}: ${text.slice(0, 500)}`,
          );
        deps.stdout(text);
        return { ok: true };
      }
      case 'job': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          options: {
            repo: { type: 'string' },
            name: { type: 'string' },
            'request-id': { type: 'string' },
            parameters: { type: 'string' },
            profile: { type: 'string' },
          },
        });
        if (
          values.profile !== undefined &&
          !/^[a-z][a-z0-9-]{0,63}$/u.test(values.profile)
        )
          return usageFailure(deps);
        let path: string;
        let body: string | undefined;
        if (
          positionals[0] === 'invoke' &&
          positionals.length === 1 &&
          values.repo &&
          values.name &&
          values['request-id']
        ) {
          body = JSON.stringify({
            repository: values.repo,
            name: values.name,
            requestId: values['request-id'],
            parameters: JSON.parse(values.parameters ?? '{}'),
            ...(values.profile === undefined
              ? {}
              : { profile: values.profile }),
          });
          if (Buffer.byteLength(body) > REPOSITORY_JOB_REQUEST_MAX_BYTES)
            throw new Error(
              `Job request exceeds ${REPOSITORY_JOB_REQUEST_MAX_BYTES / 1024} KiB`,
            );
          path = '/invoke';
        } else if (
          positionals[0] === 'get' &&
          positionals.length === 2 &&
          /^[a-f0-9]{64}$/u.test(positionals[1] ?? '') &&
          !Object.keys(values).length
        ) {
          path = `/occurrences/${positionals[1]}`;
        } else return usageFailure(deps);
        const response = await deps.fetchImpl(
          `${deps.origin}/api/work/v1/jobs${path}`,
          {
            method: body === undefined ? 'GET' : 'POST',
            headers: {
              ...(await operatorHeaders(deps)),
              ...(body === undefined
                ? {}
                : { 'Content-Type': 'application/json' }),
            },
            ...(body === undefined ? {} : { body }),
            redirect: 'error',
            signal: AbortSignal.timeout(30000),
          },
        );
        if (!response.ok)
          throw new Error(`Recipe Work API HTTP ${response.status}`);
        const text = await response.text();
        if (Buffer.byteLength(text) > 524288)
          throw new Error('Job receipt exceeds 512 KiB');
        deps.stdout(JSON.stringify(JSON.parse(text)));
        return { ok: true };
      }
      case 'outbox': {
        const { values, positionals } = parseArgs({
          args: rest,
          allowPositionals: true,
          strict: true,
          options: {
            json: { type: 'boolean' },
            reason: { type: 'string' },
          },
        });
        if (positionals.length === 0) {
          const listed = await c.outboxList(
            {},
            { signal: AbortSignal.timeout(15_000) },
          );
          if (values.json) {
            deps.stdout(JSON.stringify(listed));
          } else {
            for (const entry of listed.entries)
              deps.stdout(
                [
                  entry.entryId,
                  entry.kind,
                  entry.state,
                  `attempts=${entry.attempts}`,
                  `failures=${entry.deliveryFailures}`,
                  `created=${entry.createdAt}`,
                  ...(entry.firstFailedAt === undefined
                    ? []
                    : [`firstFailed=${entry.firstFailedAt}`]),
                ].join('\t'),
              );
            if (listed.entries.length === 0)
              deps.stdout('No outstanding outbox entries.');
          }
          if (listed.truncated) deps.stderr('Outbox listing truncated.');
          return { ok: true };
        }
        const [action, entryId, ...extra] = positionals;
        if (
          action !== 'retire' ||
          entryId === undefined ||
          extra.length > 0 ||
          values.reason === undefined ||
          values.reason.trim() === ''
        )
          return usageFailure(deps);
        const retired = await c.outboxRetire(
          { entryId, reason: values.reason },
          { signal: AbortSignal.timeout(15_000) },
        );
        deps.stdout(`${retired.entryId} ${retired.state}`);
        return { ok: true };
      }
      case 'metrics': {
        if (rest.some((arg) => arg !== '--json') || rest.length > 1)
          return usageFailure(deps);
        const snapshot = await c.lifecycleMetrics(
          {},
          { signal: AbortSignal.timeout(15_000) },
        );
        deps.stdout(
          rest.includes('--json')
            ? JSON.stringify(snapshot)
            : snapshot.prometheus.trimEnd(),
        );
        if (!snapshot.complete)
          deps.stderr(
            'Lifecycle snapshot truncated; health/latency series suppressed.',
          );
        return { ok: snapshot.complete };
      }
      case 'handoff':
      case 'takeover':
      case 'release': {
        const result = await executeHandoffCommand(sub, rest, deps, c);
        return result.usage ? usageFailure(deps) : { ok: result.ok };
      }
      case 'owner': {
        const json = rest.includes('--json');
        const positionals = rest.filter((arg) => arg !== '--json');
        const anchor =
          positionals.length === 1 && rest.length - positionals.length <= 1
            ? parseAnchorRef(positionals[0] ?? '')
            : undefined;
        const lookup =
          positionals[0]?.startsWith('linear:') &&
          positionals.length === 1 &&
          rest.length - positionals.length <= 1
            ? issueLookupSchema.parse({
                tracker: 'linear',
                issue: positionals[0].slice(7),
              })
            : undefined;
        if (anchor === undefined && lookup === undefined)
          return usageFailure(deps);
        const owner = lookup
          ? await c.issueOwner(lookup, { signal: AbortSignal.timeout(15_000) })
          : await c.anchorOwner(anchor as NonNullable<typeof anchor>, {
              signal: AbortSignal.timeout(15_000),
            });
        if (json) deps.stdout(JSON.stringify(owner));
        else for (const ownerLine of ownerLines(owner)) deps.stdout(ownerLine);
        for (const warning of owner.warnings)
          deps.stderr(`warning: ${warning}`);
        return { ok: owner.complete };
      }
      case 'issue':
      case 'dispatch': {
        const parsed = parseArgs({
          args: rest,
          allowPositionals: true,
          strict: true,
          options: {
            repo: { type: 'string' },
            pipeline: { type: 'string' },
            'request-id': { type: 'string' },
          },
        });
        if (parsed.positionals.length !== 1) return usageFailure(deps);
        const ref = parsed.positionals[0] as string;
        const github = parseAnchorRef(ref);
        const lookup = issueLookupSchema.parse(
          ref.startsWith('linear:')
            ? { tracker: 'linear', issue: ref.slice(7) }
            : {
                tracker: 'github',
                issue: String(github?.issue ?? ''),
                repo: github?.repo,
              },
        );
        const source = await c.issueGet(lookup, {
          signal: AbortSignal.timeout(15_000),
        });
        if (sub === 'issue') {
          deps.stdout(JSON.stringify(source));
          return { ok: true };
        }
        if (!parsed.values.pipeline || !parsed.values['request-id'])
          return usageFailure(deps);
        const result = await c.issueDispatch(
          {
            issue: source.issue.reference,
            repo: parsed.values.repo ?? source.repo,
            pipeline: workSpecSchema.shape.pipeline.parse(
              parsed.values.pipeline,
            ),
            requestId: parsed.values['request-id'],
          },
          { signal: AbortSignal.timeout(30_000) },
        );
        deps.stdout(JSON.stringify(result));
        return { ok: true };
      }
      case 'issues': {
        const parsed = parseArgs({
          args: rest,
          allowPositionals: true,
          strict: true,
          options: {
            tracker: { type: 'string' },
            repo: { type: 'string' },
            team: { type: 'string' },
            cursor: { type: 'string' },
          },
        });
        const tracker = parsed.values.tracker;
        if (
          !['github', 'linear'].includes(tracker ?? '') ||
          parsed.positionals.length > 1 ||
          (parsed.positionals[0] && parsed.positionals[0] !== 'refresh')
        )
          return usageFailure(deps);
        const result =
          parsed.positionals[0] === 'refresh'
            ? await c.issueRefresh(
                {
                  tracker: tracker as 'github' | 'linear',
                  teamId: parsed.values.team,
                  cursor: parsed.values.cursor,
                },
                { signal: AbortSignal.timeout(60_000) },
              )
            : await c.issueList(
                {
                  tracker: tracker as 'github' | 'linear',
                  repo: parsed.values.repo,
                  cursor: parsed.values.cursor,
                  limit: 50,
                },
                { signal: AbortSignal.timeout(15_000) },
              );
        deps.stdout(JSON.stringify(result));
        return { ok: true };
      }
      case 'reply': {
        const parsed = parseArgs({
          args: rest,
          allowPositionals: true,
          strict: true,
          tokens: true,
          options: {
            text: { type: 'string' },
            'text-file': { type: 'string' },
            pipeline: { type: 'string' },
            'request-id': { type: 'string' },
            fresh: { type: 'boolean' },
          },
        });
        const names = parsed.tokens
          .filter((t) => t.kind === 'option')
          .map((t) => t.name);
        const { values, positionals } = parsed;
        if (
          positionals.length !== 1 ||
          new Set(names).size !== names.length ||
          (values.text === undefined) === (values['text-file'] === undefined)
        ) {
          return usageFailure(deps);
        }
        const id = workIdSchema.parse(positionals[0]);
        const text = workReplyTextSchema.parse(
          values['text-file'] === undefined
            ? values.text
            : readReplyFile(values['text-file']),
        );
        const pipeline =
          values.pipeline === undefined
            ? undefined
            : workSpecSchema.shape.pipeline.parse(values.pipeline);
        const requestId = workReplyRequestIdSchema.parse(
          values['request-id'] ?? ulid(deps.now().getTime()),
        );
        // Print before sending: even a lost response leaves a usable retry key.
        deps.stderr(
          `reply request ${JSON.stringify(requestId)}; reuse --request-id with the same input to retry`,
        );
        const admitted = await c.reply({
          id,
          text,
          requestId,
          ...(pipeline === undefined ? {} : { pipeline }),
          ...(values.fresh ? { resume: false } : {}),
        });
        deps.stdout(
          admitted.steered
            ? `queued for the working run ${admitted.admittedRunId}  request ${JSON.stringify(requestId)}`
            : `admitted ${admitted.admittedRunId}  ${admitted.resumed ? 'resume requested' : 'fresh session requested'}  request ${JSON.stringify(requestId)}`,
        );
        return { ok: true };
      }
      case 'release-draft': {
        const id = rest[0];
        const head = flag(rest, '--head');
        if (
          !id ||
          !workIdSchema.safeParse(id).success ||
          !head ||
          !/^[a-f0-9]{40}$/u.test(head)
        )
          return usageFailure(deps);
        const item = await c.releaseDraft({ id, head });
        deps.stdout(line(item, deps.now()));
        return { ok: true };
      }
      case 'create': {
        const repo = flag(rest, '--repo');
        const pipeline = flag(rest, '--pipeline');
        const title = flag(rest, '--title');
        const priority = flag(rest, '--priority');
        if (
          rest.includes('--priority') &&
          !(QUEUE_PRIORITIES as readonly string[]).includes(priority ?? '')
        ) {
          return usageFailure(deps);
        }
        const deliverableFlag = flag(rest, '--deliverable');
        const parsedDeliverable =
          workSpecSchema.shape.deliverable.safeParse(deliverableFlag);
        if (
          !parsedDeliverable.success ||
          (rest.includes('--deliverable') && deliverableFlag === undefined) ||
          rest.some((arg) => arg.startsWith('--deliverable='))
        )
          return usageFailure(deps);
        const deliverable = parsedDeliverable.data;
        const startAt = flag(rest, '--start-at');
        if (
          // Ignoring `--start-at=<time>` would start the work now.
          rest.some((arg) => arg.startsWith('--start-at=')) ||
          (rest.includes('--start-at') &&
            !startAtSchema.safeParse(startAt).success)
        )
          return usageFailure(deps);
        const description = readDescription(rest);
        const fallback = flag(rest, '--fallback-pipelines');
        if (rest.includes('--fallback-pipelines') && fallback === undefined)
          return usageFailure(deps);
        const fallbackPipelines =
          fallback === undefined
            ? undefined
            : fallbackPipelinesSchema.parse(
                fallback === 'none' ? [] : fallback.split(','),
              );
        if (!repo || !pipeline || !title || !description) {
          return usageFailure(deps);
        }
        const id = ulid(deps.now().getTime());
        const created = await c.create({
          id,
          ...(startAt === undefined ? {} : { startAt }),
          spec: {
            title,
            description,
            pipeline: pipeline as AgentPipeline,
            priority: (priority ?? 'normal') as QueuePriority,
            ...(fallbackPipelines === undefined ? {} : { fallbackPipelines }),
            ...(deliverable === undefined ? {} : { deliverable }),
            target: { repo },
          },
        });
        deps.stdout(line(created, deps.now()));
        if (deliverable === 'draft-pull-request')
          deps.stdout(`Draft release owner: ${created.origin.principal}`);
        return { ok: true };
      }
      case 'status': {
        const id = rest[0];
        if (!id) return usageFailure(deps);
        let current = await c.get({ id });
        deps.stdout(line(current, deps.now()));
        if (rest.includes('--watch')) {
          while (!SETTLED.has(current.state)) {
            await deps.sleep(15_000);
            current = await c.get({ id });
            deps.stdout(line(current, deps.now()));
          }
        }
        return { ok: current.state !== 'failed' };
      }
      case 'list': {
        const rawState = flag(rest, '--state');
        const parsedState = itemStateSchema.safeParse(rawState);
        if (rest.includes('--state') && !parsedState.success) {
          return usageFailure(deps);
        }
        const state = parsedState.success ? parsedState.data : undefined;
        const repo = flag(rest, '--repo');
        const { items } = await c.list({
          ...(state ? { state } : {}),
          ...(repo ? { repo } : {}),
          limit: 50,
        });
        for (const found of items) deps.stdout(line(found, deps.now()));
        if (items.length === 0) deps.stdout('(no work items)');
        return { ok: true };
      }
      case 'cancel':
      case 'redispatch': {
        const id = rest[0];
        if (!id) return usageFailure(deps);
        const anchor = parseAnchorRef(id);
        if (sub === 'redispatch' && anchor !== undefined) {
          return await redispatchGithubAnchor(deps, anchor, rest.slice(1));
        }
        if (sub === 'cancel' && anchor !== undefined) {
          return await cancelGithubAnchorAttempt(deps, anchor, rest.slice(1));
        }
        const fallback = flag(rest, '--fallback-pipelines');
        if (rest.includes('--fallback-pipelines') && fallback === undefined)
          return usageFailure(deps);
        const fallbackPipelines =
          fallback === undefined
            ? undefined
            : fallbackPipelinesSchema.parse(
                fallback === 'none' ? [] : fallback.split(','),
              );
        const updated =
          sub === 'cancel'
            ? await c.cancel({ id })
            : await c.redispatch({
                id,
                ...(fallbackPipelines === undefined
                  ? {}
                  : { fallbackPipelines }),
              });
        deps.stdout(line(updated, deps.now()));
        return { ok: true };
      }
      default:
        return usageFailure(deps);
    }
  } catch (error) {
    deps.stderr(
      `error: ${error instanceof Error ? error.message : String(error)}`,
    );
    if (deps.runId && !RUN_COMMANDS.has(sub ?? '') && unauthenticated(error)) {
      deps.stderr(
        'only an administrative job may use this command inside a run; the run already owns the work it was dispatched for',
      );
    } else if (sub === 'reply' && error instanceof ORPCError) {
      if (error.code === 'UNAUTHORIZED' || error.code === 'FORBIDDEN') {
        deps.stderr(
          'check the bearer identity and its Work operator, repository and pipeline grants',
        );
      } else if (error.code === 'CONFLICT') {
        deps.stderr(
          'check work status; reuse the request key only for the same turn, and use a new key for changed input',
        );
      }
    }
    return { ok: false };
  }
}
