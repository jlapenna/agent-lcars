import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import { classifyGhFailure, GithubSourceError } from './github-stream-failure';
import type { GithubPreviewRead } from './github-stream-source';
import { GITHUB_PREVIEW_EVENTS } from './github-stream-source';

/** Each PR holds one gh process, because GitHub streams one PR per request. gh
 * mostly waits, so one Go scheduler thread is enough: by default Go sizes
 * itself to the host's CPUs, and the threads used up the service's task limit. */
const ghEnv = (): NodeJS.ProcessEnv => ({
  ...process.env,
  GH_PROMPT_DISABLED: '1',
  GH_HOST: 'github.com',
  GOMAXPROCS: '1',
});

/** A restart restores every watch at once. Unbounded, their state reads
 * would together pass the service's memory limit. */
const MAX_READS = 4;
let reading = 0;
const waiting: (() => void)[] = [];

/** Bounded authenticated reads through the host's existing gh identity.
 * No shell, no URLs from event data, and no stderr/API body in diagnostics. */
export async function githubCommand(args: readonly string[]): Promise<string> {
  if (reading < MAX_READS) reading++;
  else await new Promise<void>((resolve) => waiting.push(resolve));
  try {
    return await runGh(args);
  } finally {
    // Hand the place over, or give it back.
    const next = waiting.shift();
    if (next) next();
    else reading--;
  }
}

function runGh(args: readonly string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      'gh',
      [...args],
      {
        timeout: 30_000,
        maxBuffer: 16 * 1024 * 1024,
        env: ghEnv(),
      },
      (error, stdout, stderr) => {
        if (error)
          reject(
            new GithubSourceError(
              // null: killed by the timeout, not for too much output
              error.killed && error.code === null
                ? 'timed-out'
                : classifyGhFailure(error.code, stderr),
            ),
          );
        else resolve(stdout);
      },
    );
  });
}

export const githubPreviewApi: GithubPreviewRead = {
  get: async (path) =>
    JSON.parse(await githubCommand(['api', '--hostname', 'github.com', path])),
  pages: async (path) =>
    JSON.parse(
      await githubCommand([
        'api',
        '--hostname',
        'github.com',
        '--paginate',
        '--slurp',
        path,
      ]),
    ),
};

export interface PreviewListener {
  /** Resolves only after the first stream attachment. */
  ready: Promise<void>;
  closed: Promise<void>;
  stop(): Promise<void>;
}
/** `reconnect`: gh's routine stream close, which it reattaches itself;
 * `error`: an attach failure or a lost subscription. */
export type PreviewDetach = 'reconnect' | 'error';
export type OpenPreviewListener = (
  resource: string,
  onAttach: () => void,
  onEvent: (input: unknown) => void,
  onDetach?: (reason: PreviewDetach) => void,
) => PreviewListener;

/** gh reconnects broken streams itself; each attach must resnapshot because
 * disconnected events are not replayed. Use a bounded lifetime so the owner
 * renews the 24-hour subscription. Idempotently reused account subscriptions
 * are never deleted here: other hosts/consumers can share them. */
/** What a `gh event listen` stderr status line means for the stream. Only
 * GitHub's routine close (`Event stream closed, reconnecting.`) is a
 * reconnect; a read failure (`Event stream failed, reconnecting: ...`), a
 * failed attach and a lost subscription are errors, even though gh retries. */
export function classifyPreviewStatus(
  line: string,
): 'attached' | PreviewDetach | undefined {
  const status = line.trim();
  if (
    status === 'Listening for events.' ||
    status === 'Listening for events on a new subscription.'
  )
    return 'attached';
  if (status === 'Event stream closed, reconnecting.') return 'reconnect';
  if (
    status.startsWith('Event stream ') ||
    status.startsWith('Could not attach the event stream,') ||
    status.startsWith('Subscription ')
  )
    return 'error';
  return undefined;
}

export const openGithubPreviewListener: OpenPreviewListener = (
  resource,
  onAttach,
  onEvent,
  onDetach,
) => {
  const child = spawn(
    'gh',
    [
      'event',
      'listen',
      '--resource',
      resource,
      '--event',
      GITHUB_PREVIEW_EVENTS.join(','),
      '--follow',
      '--timeout',
      '23h',
    ],
    {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: ghEnv(),
    },
  );
  let attached = false;
  // Kept only to name a failure before the first attachment.
  let said = '';
  child.stderr.on('data', (chunk: Buffer) => {
    if (!attached) said = (said + chunk.toString()).slice(0, 16_384);
  });
  let resolveReady: () => void;
  let rejectReady: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const timeout = setTimeout(() => {
    const reason = classifyGhFailure(undefined, said);
    rejectReady(
      new GithubSourceError(reason === 'gh-failed' ? 'timed-out' : reason),
    );
    child.kill('SIGTERM');
  }, 30_000);
  const out = createInterface({ input: child.stdout });
  const err = createInterface({ input: child.stderr });
  out.on('line', (line) => {
    if (line.length > 65_536) {
      child.kill('SIGTERM');
      return;
    }
    try {
      onEvent(JSON.parse(line));
    } catch {
      /* A malformed notice cannot cause a read. */
    }
  });
  err.on('line', (line) => {
    const status = classifyPreviewStatus(line);
    if (status === 'reconnect' || status === 'error') onDetach?.(status);
    if (status !== 'attached') return;
    attached = true;
    clearTimeout(timeout);
    onAttach();
    resolveReady();
  });
  const closed = new Promise<void>((resolve) => {
    const finish = (code?: string) => {
      clearTimeout(timeout);
      out.close();
      err.close();
      if (!attached)
        rejectReady(new GithubSourceError(classifyGhFailure(code, said)));
      resolve();
    };
    child.once('error', (error: NodeJS.ErrnoException) => finish(error.code));
    child.once('close', () => finish());
  });
  return {
    ready,
    closed,
    stop: async () => {
      child.kill('SIGTERM');
      const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
      await closed;
      clearTimeout(force);
    },
  };
};
