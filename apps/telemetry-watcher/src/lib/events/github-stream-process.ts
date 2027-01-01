import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

import {
  classifyGhFailure,
  GithubSourceError,
  type GithubSourceFailure,
} from './github-stream-failure';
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

const failure = (error: unknown, stderr = ''): GithubSourceError =>
  new GithubSourceError(
    classifyGhFailure((error as NodeJS.ErrnoException).code, stderr),
  );

/** A restart restores every watch at once. Unbounded, their state reads
 * would together pass the service's memory limit. */
const MAX_READS = 4;

/** Bounded authenticated reads through the host's existing gh identity.
 * No shell, no URLs from event data, and no stderr/API body in diagnostics. */
export function githubReader({
  timeout = 30_000,
  maxBuffer = 16 * 1024 * 1024,
} = {}): GithubPreviewRead & { stop(): void } {
  let running = 0;
  let stopped = false;
  const waiting: (() => void)[] = [];
  const gh = async (...args: string[]): Promise<unknown> => {
    if (running < MAX_READS) running++;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      // A place freed by the agent's stop must not start another read.
      if (stopped) throw new GithubSourceError('read-failed');
      return JSON.parse(await run(args));
    } finally {
      // Hand the place over, or give it back.
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
  const run = (args: string[]): Promise<string> =>
    new Promise((resolve, reject) => {
      try {
        execFile(
          'gh',
          ['api', '--hostname', 'github.com', ...args],
          { timeout, maxBuffer, env: ghEnv() },
          (error, stdout, stderr) => {
            if (!error) resolve(stdout);
            // No code: killed by the timeout, not for too much output.
            else if (error.killed && error.code === null)
              reject(new GithubSourceError('timed-out'));
            else reject(failure(error, stderr));
          },
        );
      } catch (error) {
        // Node throws some spawn errors, ENOMEM among them.
        reject(failure(error));
      }
    });
  return {
    get: (path) => gh(path),
    pages: async (path) =>
      (await gh('--paginate', '--slurp', path)) as unknown[],
    stop: () => {
      stopped = true;
    },
  };
}

export interface PreviewListener {
  /** Resolves only after the first stream attachment. */
  ready: Promise<void>;
  /** Why it ended after attaching; undefined for its planned renewal. */
  closed: Promise<GithubSourceFailure | undefined>;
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

const ATTACH_TIMEOUT_MS = 20_000;

function spawnListener(resource: string) {
  try {
    return spawn(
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
      { stdio: ['ignore', 'pipe', 'pipe'], env: ghEnv() },
    );
  } catch (error) {
    throw failure(error);
  }
}

/** `gh event listen` exits with this status when its --timeout is reached. */
const LISTEN_TIMEOUT_EXIT = 8;

export const openGithubPreviewListener: OpenPreviewListener = (
  resource,
  onAttach,
  onEvent,
  onDetach,
) => {
  const child = spawnListener(resource);
  let attached = false;
  let reattachTimeout: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  // Status lines since the last attachment, kept only to name a failure.
  let said = '';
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
  }, ATTACH_TIMEOUT_MS);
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
    if (timedOut) return;
    const status = classifyPreviewStatus(line);
    said = status === 'attached' ? '' : `${said}${line}\n`.slice(-65_536);
    if (status === 'reconnect' || status === 'error') {
      // gh retries in-process. Bound the whole gap from the first detach,
      // even if it keeps printing failed attach attempts without exiting.
      if (attached && !reattachTimeout) {
        reattachTimeout = setTimeout(() => {
          timedOut = true;
          child.kill('SIGKILL');
        }, ATTACH_TIMEOUT_MS);
      }
      onDetach?.(status);
    }
    if (status !== 'attached') return;
    clearTimeout(reattachTimeout);
    reattachTimeout = undefined;
    attached = true;
    clearTimeout(timeout);
    onAttach();
    resolveReady();
  });
  const closed = new Promise<GithubSourceFailure | undefined>((resolve) => {
    const finish = (code?: string | number | null) => {
      clearTimeout(timeout);
      clearTimeout(reattachTimeout);
      out.close();
      err.close();
      const reason = classifyGhFailure(code, said);
      if (!attached) rejectReady(new GithubSourceError(reason));
      if (timedOut) resolve('timed-out');
      else
        resolve(attached && code === LISTEN_TIMEOUT_EXIT ? undefined : reason);
    };
    child.once('error', (error: NodeJS.ErrnoException) => finish(error.code));
    child.once('close', finish);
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
