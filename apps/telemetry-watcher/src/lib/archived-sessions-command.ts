import * as fs from 'node:fs';
import * as path from 'node:path';
import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';

import { isSafeIdentifier } from '@agent-lcars/telemetry';
import { z } from 'zod';

import type { MarkResult } from './archive/mark-deleted';
import { operatorHeaders, type WorkCommandDeps } from './work-command-deps';

export const ARCHIVED_SESSIONS_USAGE =
  'usage: lcars session show <id> [--output <directory>]\n       lcars session delete <id>';

const DOWNLOAD_TIMEOUT_MS = 30 * 60 * 1000;

const listing = z.object({
  main: z.string(),
  files: z.array(z.object({ name: z.string(), bytes: z.number() })),
});

export interface ArchivedSessionsDeps extends Pick<
  WorkCommandDeps,
  'fetchImpl' | 'origin' | 'token' | 'runId' | 'runToken'
> {
  /** Marks the entry with this host's telemetry key, in the flusher process,
   * which holds the database client. */
  mark(sessionId: string): MarkResult;
  /** Where a transcript is printed. */
  output: Writable;
  err(line: string): void;
}

class CommandError extends Error {}

async function request(
  deps: ArchivedSessionsDeps,
  route: string,
  method: 'GET' | 'DELETE' = 'GET',
): Promise<Response> {
  const response = await deps.fetchImpl(
    `${deps.origin}/api/work/v1/views/sessions/${route}`,
    {
      method,
      headers: await operatorHeaders(deps),
      redirect: 'error',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    },
  );
  if (response.ok) return response;
  await response.body?.cancel();
  const { status } = response;
  throw new CommandError(
    status === 404
      ? 'No archived transcript: it was never archived, or it expired.'
      : status === 410
        ? 'The transcript was deleted.'
        : status === 401 || status === 403
          ? `Refused (HTTP ${status}): sign in as a Console admin${method === 'DELETE' ? ' with work.operator' : ''}.`
          : `The Console answered HTTP ${status}.`,
  );
}

async function download(
  deps: ArchivedSessionsDeps,
  sessionId: string,
  name: string,
  to: Writable,
  end: boolean,
): Promise<void> {
  const route = name.split('/').map(encodeURIComponent).join('/');
  const response = await request(
    deps,
    `${encodeURIComponent(sessionId)}/files/${route}`,
  );
  const expected = Number(response.headers.get('x-lcars-file-bytes') ?? NaN);
  let received = 0;
  await pipeline(
    Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]),
    async function* (chunks: AsyncIterable<Uint8Array>) {
      for await (const chunk of chunks) {
        received += chunk.length;
        yield chunk;
      }
    },
    to,
    { end },
  );
  if (received !== expected)
    throw new CommandError(
      `Incomplete download of ${name}: ${received} of ${expected} bytes.`,
    );
}

async function show(
  deps: ArchivedSessionsDeps,
  sessionId: string,
  output: string | undefined,
): Promise<void> {
  const { main, files } = listing.parse(
    await (
      await request(deps, `${encodeURIComponent(sessionId)}/files`)
    ).json(),
  );
  if (output === undefined)
    return download(deps, sessionId, main, deps.output, false);
  const directory = path.resolve(output);
  const targets = files.map(({ name }) => {
    const target = path.resolve(directory, name);
    // Names come from the host that uploaded the files.
    if (!target.startsWith(directory + path.sep))
      throw new CommandError('The archive names a file outside the directory.');
    if (fs.existsSync(target))
      throw new CommandError(`Already exists: ${target}`);
    return { name, target };
  });
  for (const { name, target } of targets) {
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    await download(
      deps,
      sessionId,
      name,
      fs.createWriteStream(target, { flags: 'wx', mode: 0o600 }),
      true,
    );
  }
  deps.err(`Saved ${targets.length} file(s) in ${directory}`);
}

async function remove(
  deps: ArchivedSessionsDeps,
  sessionId: string,
): Promise<void> {
  // Before anything changes, so a missing sign-in leaves the entry alone.
  await deps.token();
  const { outcome, sharedCopy, children } = deps.mark(sessionId);
  if (outcome === 'unknown')
    throw new CommandError('No such session in LCARS; nothing was changed.');
  if (outcome === 'not_archived')
    throw new CommandError(
      'This runner transcript is from before the session archive and cannot be deleted this way; nothing was changed.',
    );
  let files: number;
  try {
    const response = await request(
      deps,
      `${encodeURIComponent(sessionId)}/transcript`,
      'DELETE',
    );
    ({ files } = z.object({ files: z.number() }).parse(await response.json()));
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
