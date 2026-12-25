import { describe, expect, it, vi } from 'vitest';

import {
  openOvisPanel,
  type OvisPanelDeps,
  ovisPanelNote,
  resolveOvisTarget,
} from './ovis-panel';

const VIEWER = 'https://outline.example.test/doc/report-abc123';
const SETTINGS_DIR = '/home/op/.config/herdr/plugins/config/devswha.ovis';

function settings(files: Record<string, string>): OvisPanelDeps['readFile'] {
  return (file) => files[file];
}

function answering(status: number, body: unknown = {}) {
  return vi.fn(
    async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { status }),
  );
}

function deps(
  env: NodeJS.ProcessEnv,
  fetchMock: ReturnType<typeof answering>,
  files: Record<string, string> = {},
): OvisPanelDeps {
  return {
    env,
    homeDir: '/home/op',
    fetchImpl: fetchMock as unknown as typeof fetch,
    readFile: settings(files),
  };
}

describe('openOvisPanel', () => {
  it("asks the host's own Ovis for the person's browser profile beside this terminal", async () => {
    const fetchMock = answering(200, { panel: { id: 'bp_1' } });
    const outcome = await openOvisPanel(
      VIEWER,
      deps({ HC_TERMINAL_ID: 't1ky' }, fetchMock, {
        [`${SETTINGS_DIR}/env`]:
          '# Ovis settings\nHOST=0.0.0.0\nPORT=7400\nOVIS_TOKEN="from-env-file"\n',
        [`${SETTINGS_DIR}/.env`]: 'export OVIS_TOKEN=from-dotenv\n',
      }),
    );

    expect(outcome).toBe('opened');
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0]!;
    // Loopback whatever HOST says, the settings' port, and `.env` over `env`.
    expect(url).toBe('http://127.0.0.1:7400/api/browser-panels');
    expect(init?.method).toBe('POST');
    // Never followed: a redirect would repeat the request off this host.
    expect(init?.redirect).toBe('error');
    expect(init?.headers).toEqual({
      'content-type': 'application/json',
      'x-herdr-machine': '1',
      authorization: 'Bearer from-dotenv',
    });
    expect(JSON.parse(String(init?.body))).toEqual({
      pane_id: 't1ky',
      url: VIEWER,
      profile: 'viewer',
      placement: 'pane',
    });
  });

  it('defaults to the Ovis port with no token when nothing is configured', async () => {
    const fetchMock = answering(200);
    await openOvisPanel(VIEWER, deps({ HC_TERMINAL_ID: 't7' }, fetchMock));
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe('http://127.0.0.1:7317/api/browser-panels');
    expect(init?.headers).not.toHaveProperty('authorization');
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
      const fetchMock = answering(200);
      expect(
        await openOvisPanel(
          VIEWER,
          deps({ HC_TERMINAL_ID: 't1', OVIS_URL: url }, fetchMock),
        ),
      ).toBe('skipped');
      expect(fetchMock).not.toHaveBeenCalled();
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
      const fetchMock = answering(200);
      expect(await openOvisPanel(url, deps(env, fetchMock))).toBe('skipped');
      expect(fetchMock).not.toHaveBeenCalled();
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
    const notJson = vi.fn(async () => new Response('<html>', { status: 502 }));
    expect(
      await openOvisPanel(VIEWER, {
        env,
        homeDir: '/home/op',
        readFile: () => undefined,
        fetchImpl: notJson as unknown as typeof fetch,
      }),
    ).toBe('unavailable');
    const down = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    expect(
      await openOvisPanel(VIEWER, {
        env,
        homeDir: '/home/op',
        readFile: () => undefined,
        fetchImpl: down as unknown as typeof fetch,
      }),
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
