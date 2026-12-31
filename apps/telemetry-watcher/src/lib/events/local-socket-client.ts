import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';

export const EVENTS_SOCKET_DIRECTORY = 'agent-lcars';
export const EVENTS_SOCKET_FILE = 'events.sock';
/** Far more than any request; bounds what a client can make the agent hold.
 * An answer has no such bound: a host's watch list grows with its sessions,
 * and it comes from the user's own agent. */
export const MAX_LOCAL_LINE_BYTES = 64 * 1024;

/**
 * Where the delivery agent listens: `LCARS_EVENTS_SOCKET`, else
 * `agent-lcars/events.sock` under `XDG_RUNTIME_DIR`, else under
 * `/run/user/<uid>` when it exists. `undefined` when the user has no
 * runtime directory, which only a systemd user session provides reliably.
 */
export function eventsSocketPath(
  env: NodeJS.ProcessEnv,
  uid: number | null = process.getuid?.() ?? null,
  isDirectory: (directory: string) => boolean = (directory) => {
    try {
      return fs.statSync(directory).isDirectory();
    } catch {
      return false;
    }
  },
): string | undefined {
  const configured = env['LCARS_EVENTS_SOCKET']?.trim();
  if (configured) return configured;
  const userRuntime = uid === null ? undefined : `/run/user/${uid}`;
  const runtime =
    env['XDG_RUNTIME_DIR']?.trim() ||
    (userRuntime && isDirectory(userRuntime) ? userRuntime : undefined);
  return runtime
    ? path.join(runtime, EVENTS_SOCKET_DIRECTORY, EVENTS_SOCKET_FILE)
    : undefined;
}

export type SocketCallResult<T> =
  | { readonly ok: true; readonly response: T }
  | {
      readonly ok: false;
      /**
       * - `not-running`: nothing listens on the socket.
       * - `unsafe-socket`: the socket is not this user's own.
       * - `timeout`: the agent did not answer in time.
       * - `bad-response`: the answer was not one.
       */
      readonly reason:
        'not-running' | 'unsafe-socket' | 'timeout' | 'bad-response';
    };

/** Sends one request to the delivery agent and reads its answer. */
export function callEventsSocket<T>(
  socketPath: string,
  request: unknown,
  parse: (raw: unknown) => T | undefined,
  options: {
    readonly timeoutMs?: number;
    /** Refuses a longer answer; absent, any length is read. */
    readonly maxResponseBytes?: number;
    readonly uid?: number | null;
    readonly lstat?: (filePath: string) => fs.Stats;
  } = {},
): Promise<SocketCallResult<T>> {
  const uid =
    options.uid === undefined ? (process.getuid?.() ?? null) : options.uid;
  const lstat = options.lstat ?? fs.lstatSync;
  let stat: fs.Stats;
  try {
    stat = lstat(socketPath);
  } catch {
    return Promise.resolve({ ok: false, reason: 'not-running' });
  }
  // Talk only to a socket this user made: a request names a session.
  if (!stat.isSocket() || (uid !== null && stat.uid !== uid)) {
    return Promise.resolve({ ok: false, reason: 'unsafe-socket' });
  }
  return new Promise((resolve) => {
    let settled = false;
    let answer = '';
    const socket = net.connect(socketPath);
    const settle = (result: SocketCallResult<T>) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(
      () => settle({ ok: false, reason: 'timeout' }),
      options.timeoutMs ?? 30_000,
    );
    socket.setEncoding('utf8');
    socket.on('connect', () => {
      socket.write(`${JSON.stringify(request)}\n`);
    });
    socket.on('data', (chunk: string) => {
      answer += chunk;
      const end = answer.indexOf('\n');
      if (
        options.maxResponseBytes !== undefined &&
        Buffer.byteLength(end < 0 ? answer : answer.slice(0, end)) >
          options.maxResponseBytes
      ) {
        settle({ ok: false, reason: 'bad-response' });
        return;
      }
      if (end < 0) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(answer.slice(0, end));
      } catch {
        settle({ ok: false, reason: 'bad-response' });
        return;
      }
      const response = parse(parsed);
      settle(
        response !== undefined
          ? { ok: true, response }
          : { ok: false, reason: 'bad-response' },
      );
    });
    socket.on('error', (error: NodeJS.ErrnoException) => {
      settle({
        ok: false,
        reason:
          error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
            ? 'not-running'
            : 'bad-response',
      });
    });
    socket.on('close', () => settle({ ok: false, reason: 'bad-response' }));
  });
}
