import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';

import { isSafeIdentifier } from '@agent-lcars/telemetry';
import { z } from 'zod';

import type { MarkResult } from './archive/mark-deleted';
import { operatorHeaders, type WorkCommandDeps } from './work-command-deps';

export const ARCHIVED_SESSIONS_USAGE =
  'usage: lcars session list [--days <1-90>] [--host <name>] [--agent <agent>] [--repo <owner/name>] [--limit <1-500>] [--cursor <cursor>] [--json]\n       lcars session search <words> [--days <1-90>] [--host <name>] [--agent <agent>] [--repo <owner/name>] [--kind <user|assistant|call|output|error|injected>] [--tool <name>] [--limit <1-50>] [--json]\n       lcars session show <id> [--output <directory>]\n       lcars session delete <id>';

/** Well under the 32 MiB at which the Console's host cuts a response off. */
const PART_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

const ANSWER_MS = 60 * 1000;
const ANSWER_CHECK_MS = 3 * 1000;

const listing = z.object({
  uploadedAt: z.string().optional(),
  main: z.string(),
  files: z.array(z.object({ name: z.string(), bytes: z.number() })),
});

export interface ArchivedSessionsDeps extends Pick<
  WorkCommandDeps,
  'fetchImpl' | 'origin' | 'token' | 'runId' | 'runToken' | 'now' | 'sleep'
> {
  /** Marks the entry with this host's telemetry key, in the flusher process,
   * which holds the database client. */
  mark(sessionId: string): MarkResult;
  /** Where a transcript is printed. */
  output: Writable;
  err(line: string): void;
}

type RequestDeps = Omit<ArchivedSessionsDeps, 'mark' | 'now' | 'sleep'>;

const sessionRow = z.object({
  sessionId: z.string(),
  lastActivityAt: z.string(),
  agent: z.string(),
  source: z.string(),
  host: z.string().optional(),
  repo: z.object({ owner: z.string(), name: z.string() }).optional(),
  title: z.string(),
});

const sessionsPage = z.object({
  warnings: z.array(z.string()),
  data: z.object({
    total: z.number(),
    next: z.string().optional(),
    sessions: z.array(
      sessionRow.extend({
        transcript: z
          .object({ status: z.string(), expiresAt: z.string().optional() })
          .optional(),
      }),
    ),
  }),
});

const searchPage = z.object({
  warnings: z.array(z.string()),
  data: z.object({
    sessions: z.array(
      sessionRow.extend({
        passages: z.array(
          z.object({
            kind: z.string(),
            tool: z.string().nullable(),
            at: z.string(),
            subagent: z.boolean(),
            excerpt: z.string(),
          }),
        ),
      }),
    ),
  }),
});

/** Recorded text must not break a line or drive the terminal. */
const oneLine = (text: string) => text.replaceAll(/[\p{Cc}\s]+/gu, ' ').trim();

const describe = (session: z.infer<typeof sessionRow>) => [
  session.sessionId,
  session.lastActivityAt,
  session.agent,
  session.source === 'cli' ? (session.host ?? '-') : 'runner',
  session.repo ? `${session.repo.owner}/${session.repo.name}` : '-',
];

class CommandError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

async function request(
  deps: RequestDeps,
  route: string,
  method: 'GET' | 'POST' | 'DELETE' = 'GET',
  headers: Record<string, string> = {},
  signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS),
): Promise<Response> {
  const response = await deps.fetchImpl(
    `${deps.origin}/api/work/v1/views/${route.startsWith('transcript-search?') ? '' : 'sessions'}${route}`,
    {
      method,
      headers: { ...headers, ...(await operatorHeaders(deps, signal)) },
      redirect: 'error',
      signal,
    },
  );
  if (response.ok) return response;
  const { status } = response;
  if (status === 400) {
    const { message } = (await response.json().catch(() => ({}))) as {
      message?: unknown;
    };
    throw new CommandError(
      typeof message === 'string' ? message : 'The Console refused a filter.',
    );
  }
  await response.body?.cancel();
  throw new CommandError(
    status === 404
      ? 'No archived transcript: it was never archived, or it expired.'
      : status === 410
        ? 'The transcript was deleted.'
        : status === 401 || status === 403
          ? `Refused (HTTP ${status}): sign in as a Console admin${method === 'DELETE' ? ' with work.operator' : ''}.`
          : `The Console answered HTTP ${status}.`,
    status,
  );
}

/** A file's bytes, fetched in parts because the Console's host cuts off a large
 * response. Throws unless every byte of one version arrived. */
async function* fileBytes(
  deps: ArchivedSessionsDeps,
  sessionId: string,
  name: string,
): AsyncGenerator<Uint8Array> {
  const route = `/${encodeURIComponent(sessionId)}/files/${name.split('/').map(encodeURIComponent).join('/')}`;
  let received = 0;
  let version: string | null | undefined;
  for (;;) {
    const response = await request(deps, route, 'GET', {
      range: `bytes=${received}-${received + PART_BYTES - 1}`,
    });
    const total = Number(response.headers.get('x-lcars-file-bytes') ?? NaN);
    const etag = response.headers.get('etag');
    if (version !== undefined && version !== etag) {
      await response.body?.cancel();
      throw new CommandError(
        `${name} was replaced during the download. Run the command again.`,
      );
    }
    version = etag;
    const end =
      response.status === 206 ? Math.min(received + PART_BYTES, total) : total;
    for await (const chunk of response.body ?? []) {
      received += chunk.length;
      yield chunk;
    }
    if (received !== end)
      throw new CommandError(
        `Incomplete download of ${name}: ${received} of ${total} bytes.`,
      );
    if (received === total) return;
  }
}

const LIST_FILTERS = [
  'days',
  'host',
  'agent',
  'repo',
  'limit',
  'cursor',
] as const;

/** `lcars session list`. */
export async function executeSessionListCommand(
  args: readonly string[],
  deps: RequestDeps,
): Promise<number> {
  const query = new URLSearchParams();
  let json: boolean | undefined;
  try {
    const { values } = parseArgs({
      args: [...args],
      options: {
        days: { type: 'string' },
        host: { type: 'string' },
        agent: { type: 'string' },
        repo: { type: 'string' },
        limit: { type: 'string' },
        cursor: { type: 'string' },
        json: { type: 'boolean' },
      },
    });
    for (const name of LIST_FILTERS)
      if (values[name] !== undefined) query.set(name, values[name]);
    json = values.json;
  } catch {
    deps.err(ARCHIVED_SESSIONS_USAGE);
    return 2;
  }
  try {
    const body: unknown = await (await request(deps, `?${query}`)).json();
    if (json) {
      deps.output.write(`${JSON.stringify(body)}\n`);
      return 0;
    }
    const { warnings, data } = sessionsPage.parse(body);
    for (const session of data.sessions) {
      const { transcript } = session;
      deps.output.write(
        `${[
          ...describe(session),
          transcript?.expiresAt
            ? `until ${transcript.expiresAt.slice(0, 10)}`
            : (transcript?.status ?? 'not archived'),
          session.title,
        ]
          .map(oneLine)
          .join('\t')}\n`,
      );
    }
    for (const warning of warnings) deps.err(warning);
    deps.err(
      `${data.sessions.length} of ${data.total} session(s)${data.next ? `; next page: --cursor ${data.next}` : ''}`,
    );
    return 0;
  } catch (error) {
    deps.err(error instanceof Error ? error.message : 'The command failed.');
    return 1;
  }
}

const SEARCH_FILTERS = [
  'days',
  'host',
  'agent',
  'repo',
  'kind',
  'tool',
  'limit',
] as const;

/** `lcars session search` (docs/transcript-search.md). */
export async function executeSessionSearchCommand(
  args: readonly string[],
  deps: RequestDeps,
): Promise<number> {
  const query = new URLSearchParams();
  let json: boolean | undefined;
  try {
    const { values, positionals } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: {
        days: { type: 'string' },
        host: { type: 'string' },
        agent: { type: 'string' },
        repo: { type: 'string' },
        kind: { type: 'string' },
        tool: { type: 'string' },
        limit: { type: 'string' },
        json: { type: 'boolean' },
      },
    });
    query.set('q', positionals.join(' '));
    for (const name of SEARCH_FILTERS)
      if (values[name] !== undefined) query.set(name, values[name]);
    json = values.json;
  } catch {
    // Reported below.
  }
  if (!query.get('q')?.trim()) {
    deps.err(ARCHIVED_SESSIONS_USAGE);
    return 2;
  }
  try {
    const body: unknown = await (
      await request(deps, `transcript-search?${query}`)
    ).json();
    if (json) {
      deps.output.write(`${JSON.stringify(body)}\n`);
      return 0;
    }
    const { warnings, data } = searchPage.parse(body);
    for (const session of data.sessions) {
      deps.output.write(
        `${[...describe(session), session.title].map(oneLine).join('\t')}\n`,
      );
      for (const passage of session.passages)
        deps.output.write(
          `  ${oneLine(
            [
              passage.at,
              ...(passage.subagent ? ['subagent'] : []),
              passage.kind,
              ...(passage.tool ? [passage.tool] : []),
            ].join(' '),
          )}: ${oneLine(passage.excerpt)}\n`,
        );
    }
    for (const warning of warnings) deps.err(warning);
    deps.err(
      data.sessions.length > 0
        ? `${data.sessions.length} session(s), best first. Read one with: lcars session show <id>`
        : 'No session matches. Try other words, or more --days.',
    );
    return 0;
  } catch (error) {
    deps.err(error instanceof Error ? error.message : 'The command failed.');
    return 1;
  }
}

const archivedFiles = async (
  deps: ArchivedSessionsDeps,
  sessionId: string,
  signal?: AbortSignal,
) =>
  listing.parse(
    await (
      await request(
        deps,
        `/${encodeURIComponent(sessionId)}/files`,
        'GET',
        {},
        signal,
      )
    ).json(),
  );

/** Asks the session's host for newer activity and waits for it, a minute in
 * all. The copy already archived is still good if this fails. */
async function awaitLatest(
  deps: ArchivedSessionsDeps,
  sessionId: string,
): Promise<void> {
  const until = deps.now().getTime() + ANSWER_MS;
  const left = () => Math.max(0, until - deps.now().getTime());
  const signal = AbortSignal.timeout(ANSWER_MS);
  let asked: { host?: string; uploadedAt?: string };
  try {
    asked = z
      .object({
        host: z.string().optional(),
        uploadedAt: z.string().optional(),
      })
      .parse(
        await (
          await request(
            deps,
            `/${encodeURIComponent(sessionId)}/transcript`,
            'POST',
            {},
            signal,
          )
        ).json(),
      );
  } catch {
    return;
  }
  const { host, uploadedAt } = asked;
  if (!host) return;
  deps.err(`Asked ${host} for the latest transcript…`);
  while (left() > 0) {
    await deps.sleep(Math.min(ANSWER_CHECK_MS, left()));
    if (left() === 0) break;
    try {
      const latest = (await archivedFiles(deps, sessionId, signal)).uploadedAt;
      if (latest && latest !== uploadedAt) return;
    } catch (error) {
      if (signal.aborted) break;
      // Not archived yet.
      if (!(error instanceof CommandError && error.status === 404)) return;
    }
  }
  deps.err(
    `${host} has not sent a newer transcript.${uploadedAt ? ' This copy may be out of date.' : ''}`,
  );
}

async function show(
  deps: ArchivedSessionsDeps,
  sessionId: string,
  output: string | undefined,
): Promise<void> {
  await awaitLatest(deps, sessionId);
  const { main, files } = await archivedFiles(deps, sessionId);
  if (output === undefined)
    return pipeline(fileBytes(deps, sessionId, main), deps.output, {
      end: false,
    });
  const directory = path.resolve(output);
  if (fs.existsSync(directory))
    throw new CommandError(`Already exists: ${directory}`);
  fs.mkdirSync(path.dirname(directory), { recursive: true });
  // Nothing appears under the chosen name until every file is complete.
  const staging = fs.mkdtempSync(`${directory}.partial-`);
  try {
    for (const { name } of files) {
      const target = path.resolve(staging, name);
      // Names come from the host that uploaded the files.
      if (!target.startsWith(staging + path.sep))
        throw new CommandError(
          'The archive names a file outside the directory.',
        );
      fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
      await pipeline(
        fileBytes(deps, sessionId, name),
        fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }),
      );
    }
    fs.renameSync(staging, directory);
  } catch (error) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw error;
  }
  deps.err(`Saved ${files.length} file(s) in ${directory}`);
}

async function remove(
  deps: ArchivedSessionsDeps,
  sessionId: string,
): Promise<void> {
  const deleteFiles = async () =>
    z
      .object({ files: z.number() })
      .parse(
        await (
          await request(
            deps,
            `/${encodeURIComponent(sessionId)}/transcript`,
            'DELETE',
          )
        ).json(),
      ).files;
  let files = 0;
  // The Console refuses an unmarked session with 409, but only after checking
  // the sign-in. Any other refusal leaves the entry alone.
  try {
    // An earlier attempt had already marked it.
    files = await deleteFiles();
  } catch (error) {
    if (!(error instanceof CommandError && error.status === 409)) throw error;
  }
  const { outcome, sharedCopy, children, notArchived } = deps.mark(sessionId);
  if (outcome === 'unknown')
    throw new CommandError('No such session in LCARS; nothing was changed.');
  if (outcome === 'not_archived')
    throw new CommandError(
      'This runner transcript is from before the session archive and cannot be deleted this way; nothing was changed.',
    );
  try {
    files += await deleteFiles();
  } catch (error) {
    throw new CommandError(
      `The session is marked as deleted, but its files are not deleted yet. Run the command again. ${error instanceof CommandError ? error.message : 'The Console could not be reached.'}`,
    );
  }
  deps.err(
    `Deleted ${files} archived file(s). The session's entry stays, with its title, status, working directory and to-do list, and so do the agent's own files.`,
  );
  if (children)
    deps.err(
      `Sessions it started are separate and were kept. Delete each one you do not want: ${children.join(' ')}`,
    );
  if (notArchived)
    deps.err(
      `Subagent transcripts from before the session archive cannot be deleted this way and were kept: ${notArchived.join(' ')}`,
    );
  if (sharedCopy)
    deps.err(
      'A copy shared with LCARS remains for up to seven days. `lcars session share off` stops sharing.',
    );
}

/** `lcars session show` and `delete`. */
export async function executeArchivedSessionsCommand(
  verb: 'show' | 'delete',
  args: readonly string[],
  deps: ArchivedSessionsDeps,
): Promise<number> {
  let sessionId: string | undefined;
  let output: string | undefined;
  try {
    const { positionals, values } = parseArgs({
      args: [...args],
      allowPositionals: true,
      options: verb === 'show' ? { output: { type: 'string' } } : {},
    });
    if (positionals.length === 1) [sessionId] = positionals;
    output = (values as { output?: string }).output;
  } catch {
    // Reported below.
  }
  if (!sessionId || !isSafeIdentifier(sessionId) || output === '') {
    deps.err(ARCHIVED_SESSIONS_USAGE);
    return 2;
  }
  try {
    await (verb === 'show'
      ? show(deps, sessionId, output)
      : remove(deps, sessionId));
    return 0;
  } catch (error) {
    // `show | head` closes the pipe early.
    if ((error as NodeJS.ErrnoException).code === 'EPIPE') return 0;
    deps.err(error instanceof Error ? error.message : 'The command failed.');
    return 1;
  }
}
