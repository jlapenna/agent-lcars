import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import { createServer, type Server } from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type WebSocket, WebSocketServer } from 'ws';

import { codexDaemonSocket, steerThroughDaemon } from './codex-notice';

const THREAD = '01a2ae86-9051-78c1-888e-5efcf6b67bfa';
const clientId = (id: string) =>
  `lcars-event/${createHash('sha256').update(id).digest('hex')}`;

type Handler = (params: Record<string, unknown>, socket: WebSocket) => unknown;

/** The part of Codex's app-server daemon that steering talks to, on a real
 * Unix socket. A handler that throws is a refusal. */
describe('steering through the Codex app-server daemon', () => {
  let dir: string;
  let socketPath: string;
  let http: Server;
  let calls: { method: string; params: Record<string, unknown> }[];
  let history: (string | undefined)[];
  let status: string;
  let turnStatus: string;
  let handlers: Record<string, Handler>;

  beforeEach(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cx-'));
    socketPath = path.join(dir, 's');
    calls = [];
    history = [undefined];
    status = 'active';
    turnStatus = 'inProgress';
    handlers = {
      initialize: () => ({}),
      'thread/read': () => ({ thread: { status: { type: status } } }),
      'thread/turns/list': ({ itemsView }) => ({
        data: [
          {
            id: 'turn-1',
            status: turnStatus,
            items: (itemsView === 'full'
              ? history
              : itemsView === 'summary'
                ? history.slice(0, 1)
                : []
            ).map((id) => ({ type: 'userMessage', clientId: id })),
          },
        ],
      }),
      'turn/steer': ({ clientUserMessageId }) => {
        history.push(String(clientUserMessageId));
        return { turnId: 'turn-1' };
      },
    };
    http = createServer();
    new WebSocketServer({ server: http }).on('connection', (socket) => {
      socket.on('message', (data) => {
        const { id, method, params } = JSON.parse(String(data));
        if (id === undefined) return;
        calls.push({ method, params });
        // The daemon also sends its clients notifications and requests.
        socket.send(JSON.stringify({ method: 'thread/status', params: {} }));
        socket.send(JSON.stringify({ id, method: 'approve', params: {} }));
        try {
          const result = handlers[method](params, socket);
          socket.send(JSON.stringify({ id, result }));
        } catch {
          socket.send(JSON.stringify({ id, error: { code: -32600 } }));
        }
      });
    });
    await new Promise<void>((resolve) => http.listen(socketPath, resolve));
  });

  afterEach(() => {
    http.closeAllConnections();
    http.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const steer = (render = vi.fn(() => 'notice'), ids = ['d1']) =>
    steerThroughDaemon(socketPath, THREAD, ids, Date.now(), render);
  const steers = () => calls.filter(({ method }) => method === 'turn/steer');

  it('adds the notice to the running turn and waits for its receipt', async () => {
    expect(await steer()).toBe('delivered');
    expect(steers()).toEqual([
      {
        method: 'turn/steer',
        params: {
          threadId: THREAD,
          expectedTurnId: 'turn-1',
          clientUserMessageId: clientId('d1'),
          input: [{ type: 'text', text: 'notice' }],
        },
      },
    ]);
  });

  it('sends only what the turn does not already hold', async () => {
    history.push(clientId('d1'));
    const render = vi.fn(() => 'notice');
    expect(await steer(render)).toBe('delivered');
    expect(render).not.toHaveBeenCalled();
    expect(await steer(render, ['d1', 'd2'])).toBe('delivered');
    expect(render).toHaveBeenCalledExactlyOnceWith(['d2']);
    expect(steers()).toHaveLength(1);
  });

  it.each(['notLoaded', 'idle'])(
    'submits nothing to a thread the daemon reports %s',
    async (type) => {
      status = type;
      expect(await steer()).toBe('unavailable');
      expect(steers()).toEqual([]);
    },
  );

  it('submits nothing when a prompt opened during the history lookup', async () => {
    let reads = 0;
    handlers['thread/read'] = () => ({
      thread: {
        status: {
          type: 'active',
          activeFlags: reads++ ? ['waitingOnApproval'] : [],
        },
      },
    });
    expect(await steer()).toBe('unavailable');
    expect(steers()).toEqual([]);
  });

  it('submits nothing once the turn has ended', async () => {
    turnStatus = 'completed';
    expect(await steer()).toBe('unavailable');
    expect(steers()).toEqual([]);
  });

  it('reports a refused steer as not submitted', async () => {
    handlers['turn/steer'] = () => {
      throw new Error('expected turn mismatch');
    };
    expect(await steer()).toBe('unavailable');
  });

  it('cannot tell what became of a steer the daemon never answered', async () => {
    handlers['turn/steer'] = (_params, socket) => socket.terminate();
    expect(await steer()).toBe('unconfirmed');
  });

  it('submits nothing when the notice was canceled meanwhile', async () => {
    expect(
      await steerThroughDaemon(
        socketPath,
        THREAD,
        ['d1'],
        Date.now(),
        () => undefined,
      ),
    ).toBe('declined');
    expect(steers()).toEqual([]);
  });

  it('falls back when no daemon listens', async () => {
    expect(
      await steerThroughDaemon(path.join(dir, 'no'), THREAD, ['d1'], 0, () =>
        String(),
      ),
    ).toBe('unavailable');
  });

  it("finds the daemon under Codex's own home", () => {
    const socket = 'app-server-control/app-server-control.sock';
    expect(codexDaemonSocket({}, '/h')).toBe(`/h/.codex/${socket}`);
    expect(codexDaemonSocket({ CODEX_HOME: '/c' }, '/h')).toBe(`/c/${socket}`);
  });
});
