import { execFile } from 'node:child_process';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  openOvisPanel,
  type OvisPanelDeps,
  ovisPanelNote,
  type OvisPanelRequest,
  resolveOvisTarget,
} from './ovis-panel';

const VIEWER = 'https://outline.example.test/doc/report-abc123';
const SETTINGS_DIR = '/home/op/.config/herdr/plugins/config/devswha.ovis';

function settings(files: Record<string, string>): OvisPanelDeps['readFile'] {
  return (file) => files[file];
}

function answering(status: number, body: unknown = {}) {
  return vi.fn(async (_request: OvisPanelRequest) => ({
    status,
    body: JSON.stringify(body),
  }));
}

function deps(
  env: NodeJS.ProcessEnv,
  post: OvisPanelDeps['post'],
  files: Record<string, string> = {},
): OvisPanelDeps {
  return { env, homeDir: '/home/op', post, readFile: settings(files) };
}

interface Seen {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: http.IncomingHttpHeaders;
  readonly body: string;
}

const servers: http.Server[] = [];

/** A loopback listener that records every request it is sent. */
async function listener(
  answer: (seen: Seen, response: http.ServerResponse) => void,
): Promise<{ readonly origin: string; readonly seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => {
      const record: Seen = {
        method: request.method,
        url: request.url,
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
      };
      seen.push(record);
      answer(record, response);
    });
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, seen };
}

afterEach(async () => {
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => resolve());
        }),
    ),
  );
});

describe('openOvisPanel', () => {
  it("asks the host's own Ovis for the person's browser profile beside this terminal", async () => {
    const post = answering(200, { panel: { id: 'bp_1' } });
    const outcome = await openOvisPanel(
      VIEWER,
      deps({ HC_TERMINAL_ID: 't1ky' }, post, {
        [`${SETTINGS_DIR}/env`]:
          '# Ovis settings\nHOST=0.0.0.0\nPORT=7400\nOVIS_TOKEN="from-env-file"\n',
        [`${SETTINGS_DIR}/.env`]: 'export OVIS_TOKEN=from-dotenv\n',
      }),
    );

    expect(outcome).toBe('opened');
    expect(post).toHaveBeenCalledOnce();
    const request = post.mock.calls[0]![0];
    // Loopback whatever HOST says, the settings' port, and `.env` over `env`.
    expect(request.url).toBe('http://127.0.0.1:7400/api/browser-panels');
    expect(request.headers).toEqual({
      'content-type': 'application/json',
      'x-herdr-machine': '1',
      authorization: 'Bearer from-dotenv',
    });
    expect(JSON.parse(request.body)).toEqual({
      pane_id: 't1ky',
      url: VIEWER,
      profile: 'viewer',
      placement: 'pane',
    });
    expect(request.timeoutMs).toBe(3000);
  });

  it('defaults to the Ovis port with no token when nothing is configured', async () => {
    const post = answering(200);
    await openOvisPanel(VIEWER, deps({ HC_TERMINAL_ID: 't7' }, post));
    const request = post.mock.calls[0]![0];
    expect(request.url).toBe('http://127.0.0.1:7317/api/browser-panels');
    expect(request.headers).not.toHaveProperty('authorization');
  });

  it('prefers a loopback OVIS_URL and OVIS_TOKEN from the environment', () => {
    const files = { [`${SETTINGS_DIR}/env`]: 'PORT=7400\nOVIS_TOKEN=file\n' };
    expect(
      resolveOvisTarget({
        env: { OVIS_URL: 'http://localhost:9000/x', OVIS_TOKEN: 'given' },
        homeDir: '/home/op',
        readFile: settings(files),
      }),
    ).toEqual({ base: 'http://localhost:9000', token: 'given' });
    expect(
      resolveOvisTarget({
        env: { XDG_CONFIG_HOME: '/cfg' },
        homeDir: '/home/op',
        readFile: settings({
          '/cfg/herdr/plugins/config/devswha.ovis/env': 'PORT=nope\n',
        }),
      }),
    ).toEqual({ base: 'http://127.0.0.1:7317' });
  });

  it('opens nothing when OVIS_URL names another computer', async () => {
    for (const url of [
      'https://ovis.example.test',
      'http://192.0.2.10:7317',
      'http://user:pw@127.0.0.1:7317',
      'file:///tmp/x',
      'not a url',
    ]) {
      const post = answering(200);
      expect(
        await openOvisPanel(
          VIEWER,
          deps({ HC_TERMINAL_ID: 't1', OVIS_URL: url }, post),
        ),
      ).toBe('skipped');
      expect(post).not.toHaveBeenCalled();
    }
  });

  it('skips a dispatched run, a missing or odd terminal ID and anything but a plain https viewer', async () => {
    const cases: Array<[NodeJS.ProcessEnv, string]> = [
      [{}, VIEWER],
      [{ HC_TERMINAL_ID: 't1', LCARS_RUN_ID: 'run-1' }, VIEWER],
      [{ HC_TERMINAL_ID: 'laptop/t7' }, VIEWER],
      [{ HC_TERMINAL_ID: 't1' }, 'http://outline.example.test/doc/a'],
      [{ HC_TERMINAL_ID: 't1' }, 'https://user:pw@outline.example.test/doc/a'],
      [{ HC_TERMINAL_ID: 't1' }, 'lcars://artifact/x1c/job-9'],
    ];
    for (const [env, url] of cases) {
      const post = answering(200);
      expect(await openOvisPanel(url, deps(env, post))).toBe('skipped');
      expect(post).not.toHaveBeenCalled();
    }
  });

  it('maps Ovis refusals and never throws', async () => {
    const env = { HC_TERMINAL_ID: 't1' };
    const refused = (code: string) => ({ error: { code, message: 'no' } });
    expect(
      await openOvisPanel(
        VIEWER,
        deps(env, answering(403, refused('browser_profile_not_shared'))),
      ),
    ).toBe('not-framed');
    expect(
      await openOvisPanel(
        VIEWER,
        deps(env, answering(409, refused('browser_panels_full'))),
      ),
    ).toBe('panels-full');
    expect(
      await openOvisPanel(VIEWER, deps(env, answering(401, refused('x')))),
    ).toBe('unavailable');
    expect(
      await openOvisPanel(
        VIEWER,
        deps(env, async () => ({ status: 502, body: '<html>' })),
      ),
    ).toBe('unavailable');
    expect(
      await openOvisPanel(
        VIEWER,
        deps(env, async () => {
          throw new Error('connect ECONNREFUSED');
        }),
      ),
    ).toBe('unavailable');
  });

  it('speaks only for an opened panel or a full panel list', () => {
    expect(ovisPanelNote('opened')).toBe('Shown beside this session in Ovis.');
    expect(ovisPanelNote('panels-full')).toContain('no free browser panel');
    expect(ovisPanelNote('not-framed')).toBeUndefined();
    expect(ovisPanelNote('skipped')).toBeUndefined();
    expect(ovisPanelNote('unavailable')).toBeUndefined();
  });
});

describe('openOvisPanel over a real connection', () => {
  const direct = (origin: string): OvisPanelDeps => ({
    env: { HC_TERMINAL_ID: 't1ky', OVIS_URL: origin, OVIS_TOKEN: 'dummy' },
    homeDir: '/home/op',
    readFile: () => undefined,
  });

  it('reaches the listener it was given and reads its answer', async () => {
    const ovis = await listener((_seen, response) => {
      response.writeHead(201, { 'content-type': 'application/json' });
      response.end('{"panel":{"id":"bp_1"}}');
    });
    expect(await openOvisPanel(VIEWER, direct(ovis.origin))).toBe('opened');
    expect(ovis.seen).toHaveLength(1);
    expect(ovis.seen[0]).toMatchObject({
      method: 'POST',
      url: '/api/browser-panels',
    });
    expect(ovis.seen[0]!.headers.authorization).toBe('Bearer dummy');
    expect(JSON.parse(ovis.seen[0]!.body)).toMatchObject({ pane_id: 't1ky' });

    const refusing = await listener((_seen, response) => {
      response.writeHead(403, { 'content-type': 'application/json' });
      response.end('{"error":{"code":"browser_profile_not_shared"}}');
    });
    expect(await openOvisPanel(VIEWER, direct(refusing.origin))).toBe(
      'not-framed',
    );
  });

  it('never follows a redirect off the address it was given', async () => {
    const elsewhere = await listener((_seen, response) => {
      response.writeHead(200);
      response.end('{}');
    });
    const redirecting = await listener((_seen, response) => {
      response.writeHead(307, {
        location: `${elsewhere.origin}/api/browser-panels`,
      });
      response.end();
    });
    expect(await openOvisPanel(VIEWER, direct(redirecting.origin))).toBe(
      'unavailable',
    );
    expect(redirecting.seen).toHaveLength(1);
    expect(elsewhere.seen).toEqual([]);
  });

  it('stops waiting for an Ovis that does not answer', async () => {
    const silent = await listener(() => undefined);
    expect(
      await openOvisPanel(VIEWER, { ...direct(silent.origin), timeoutMs: 100 }),
    ).toBe('unavailable');
  });

  it('keeps the request out of an environment proxy', async () => {
    const ovis = await listener((_seen, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('{"panel":{"id":"bp_1"}}');
    });
    const proxy = await listener((_seen, response) => {
      response.writeHead(200);
      response.end('{}');
    });
    // A fresh process: Node reads its proxy settings when it starts. The
    // control `fetch` afterwards proves proxying was on in that process.
    const moduleUrl = pathToFileURL(path.join(__dirname, 'ovis-panel.ts')).href;
    const script = `
      const { openOvisPanel } = await import(${JSON.stringify(moduleUrl)});
      const outcome = await openOvisPanel(${JSON.stringify(VIEWER)}, { env: process.env });
      await fetch(process.env.OVIS_URL + '/control').catch(() => undefined);
      process.stdout.write(outcome);
    `;
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--input-type=module', '--eval', script],
      {
        env: {
          PATH: process.env['PATH'],
          HOME: '/nonexistent',
          HC_TERMINAL_ID: 't1ky',
          OVIS_URL: ovis.origin,
          OVIS_TOKEN: 'dummy',
          NODE_USE_ENV_PROXY: '1',
          HTTP_PROXY: proxy.origin,
          http_proxy: proxy.origin,
          NO_PROXY: '',
          no_proxy: '',
          NODE_NO_WARNINGS: '1',
        },
        timeout: 30_000,
      },
    );

    expect(stdout).toBe('opened');
    expect(ovis.seen.map((seen) => seen.url)).toEqual(['/api/browser-panels']);
    expect(ovis.seen[0]!.headers.authorization).toBe('Bearer dummy');
    // The proxy saw the control request and nothing of the panel request.
    expect(proxy.seen).toHaveLength(1);
    expect(proxy.seen[0]!.url).toContain('/control');
    expect(proxy.seen[0]!.headers.authorization).toBeUndefined();
    expect(JSON.stringify(proxy.seen)).not.toContain('dummy');
    expect(JSON.stringify(proxy.seen)).not.toContain('t1ky');
  });
});
