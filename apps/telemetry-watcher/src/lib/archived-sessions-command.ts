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
  'usage: lcars session show <id> [--output <directory>]\n       lcars session delete <id>';

/** Well under the 32 MiB at which the Console's host cuts a response off. */
const PART_BYTES = 16 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 5 * 60 * 1000;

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

class CommandError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

async function request(
  deps: ArchivedSessionsDeps,
  route: string,
  method: 'GET' | 'DELETE' = 'GET',
  headers: Record<string, string> = {},
): Promise<Response> {
  const response = await deps.fetchImpl(
    `${deps.origin}/api/work/v1/views/sessions/${route}`,
    {
      method,
      headers: { ...headers, ...(await operatorHeaders(deps)) },
      redirect: 'error',
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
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
  const route = `${encodeURIComponent(sessionId)}/files/${name.split('/').map(encodeURIComponent).join('/')}`;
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
            `${encodeURIComponent(sessionId)}/transcript`,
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
