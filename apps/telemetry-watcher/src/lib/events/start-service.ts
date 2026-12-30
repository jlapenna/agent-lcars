import { execFile } from 'node:child_process';
import * as net from 'node:net';
import * as path from 'node:path';

import { eventsSocketPath } from './local-socket-client';

export const EVENTS_AGENT_SERVICE = 'lcars-events-agent.service';
const START_TIMEOUT_MS = 10_000;
const PROBE_INTERVAL_MS = 200;

export type StartServiceResult =
  | 'started'
  /** Not installed, or this user has no systemd manager. */
  | 'no-service'
  | 'disabled'
  | 'masked'
  /** Started, but nothing answered on the socket in time. */
  | 'no-answer';

export interface StartServiceDeps {
  /** `systemctl --user <args>`: its output, or undefined when it failed. */
  readonly systemctl: (
    args: readonly string[],
    socketPath: string,
  ) => Promise<string | undefined>;
  readonly answers: (socketPath: string) => Promise<boolean>;
  readonly now: () => number;
  readonly sleep: (ms: number) => Promise<void>;
}

export const defaultStartServiceDeps: StartServiceDeps = {
  systemctl: (args, socketPath) =>
    new Promise((resolve) => {
      execFile(
        'systemctl',
        ['--user', ...args],
        {
          // An agent's tool shell can lack the runtime directory that
          // systemctl needs; the socket path was resolved from it.
          env: {
            ...process.env,
            XDG_RUNTIME_DIR: path.dirname(path.dirname(socketPath)),
          },
          timeout: START_TIMEOUT_MS,
        },
        (error, stdout) => resolve(error ? undefined : stdout),
      );
    }),
  answers: (socketPath) =>
    new Promise((resolve) => {
      const socket = net.connect(socketPath);
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    }),
  now: Date.now,
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/** Starts this host's installed and enabled events agent service, then waits
 * until its socket answers. */
export async function startEventsService(
  socketPath: string,
  deps: StartServiceDeps = defaultStartServiceDeps,
): Promise<StartServiceResult> {
  const shown = await deps.systemctl(
    ['show', EVENTS_AGENT_SERVICE, '-p', 'LoadState', '-p', 'UnitFileState'],
    socketPath,
  );
  const state = new Map(
    (shown ?? '').split('\n').map((line) => {
      const [key = '', value = ''] = line.split('=');
      return [key, value] as const;
    }),
  );
  if (state.get('LoadState') === 'masked') return 'masked';
  if (state.get('LoadState') !== 'loaded') return 'no-service';
  if (!/^enabled(?:-runtime)?$/u.test(state.get('UnitFileState') ?? ''))
    return 'disabled';
  const deadline = deps.now() + START_TIMEOUT_MS;
  if (
    (await deps.systemctl(['start', EVENTS_AGENT_SERVICE], socketPath)) ===
    undefined
  )
    return 'no-answer';
  while (!(await deps.answers(socketPath))) {
    if (deps.now() >= deadline) return 'no-answer';
    await deps.sleep(PROBE_INTERVAL_MS);
  }
  return 'started';
}

/** Why the agent could not be started, and what to do. */
export function startServiceFailure(
  result: Exclude<StartServiceResult, 'started'>,
  socketPath: string,
): string {
  switch (result) {
    case 'no-service':
      return `the LCARS events agent is not running on this host (nothing listens on ${socketPath}) and its user service ${EVENTS_AGENT_SERVICE} is not installed`;
    case 'disabled':
      return `the LCARS events agent is turned off on this host (disabled); turn it on with: systemctl --user enable --now ${EVENTS_AGENT_SERVICE}`;
    case 'masked':
      return `the LCARS events agent is turned off on this host (masked); turn it on with: systemctl --user unmask ${EVENTS_AGENT_SERVICE} && systemctl --user enable --now ${EVENTS_AGENT_SERVICE}`;
    case 'no-answer':
      return `the LCARS events agent did not start; see: journalctl --user -u ${EVENTS_AGENT_SERVICE} -n 50`;
  }
}

/** `lcars events ensure`. */
export async function executeEventsEnsureCommand(
  proc: {
    readonly env: NodeJS.ProcessEnv;
    readonly stdout: (line: string) => void;
    readonly stderr: (line: string) => void;
  },
  deps: StartServiceDeps = defaultStartServiceDeps,
): Promise<number> {
  const fail = (message: string) => {
    proc.stderr(`lcars events ensure: ${message}`);
    return 1;
  };
  if (proc.env['LCARS_RUN_ID'])
    return fail('a dispatched run has no events agent');
  const socketPath = eventsSocketPath(proc.env);
  if (!socketPath) return fail('no runtime directory (XDG_RUNTIME_DIR)');
  if (await deps.answers(socketPath)) {
    proc.stdout('The LCARS events agent is running.');
    return 0;
  }
  if (proc.env['LCARS_EVENTS_SOCKET']?.trim())
    return fail(`nothing listens on ${socketPath}, set by LCARS_EVENTS_SOCKET`);
  const result = await startEventsService(socketPath, deps);
  if (result !== 'started')
    return fail(startServiceFailure(result, socketPath));
  proc.stdout('Started the LCARS events agent on this host.');
  return 0;
}
