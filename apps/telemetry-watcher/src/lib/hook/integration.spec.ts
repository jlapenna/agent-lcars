import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  executeIntegrationCommand,
  HOOK_INFLIGHT_DIRECTORY,
  installIntegration,
  INTEGRATION_VERSION,
  integrationStatus,
  managedHooksFile,
  managedHooksState,
  opencodePluginDir,
  opencodePluginPath,
  stubCommand,
  uninstallIntegration,
} from './integration';
import {
  OPENCODE_NOTICES_MODULE,
  OPENCODE_TELEMETRY_PLUGIN,
  OPENCODE_TELEMETRY_PLUGIN_PACKAGE_JSON,
} from './opencode-plugin-source';

const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0))
    fs.rmSync(home, { recursive: true, force: true });
});
function tempHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-integration-'));
  homes.push(home);
  return home;
}
const readJson = (file: string) =>
  JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;

describe('lcars integration', () => {
  it('installs and removes the Pi extension only in the configured agent directory', () => {
    const home = tempHome();
    const env = { PI_CODING_AGENT_DIR: path.join(home, 'custom') };
    const file = path.join(
      env.PI_CODING_AGENT_DIR,
      'extensions/lcars-telemetry.ts',
    );
    expect(installIntegration('pi', home, env).installed).toBe(true);
    expect(installIntegration('pi', home, env).installed).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toContain("pi.on('agent_settled'");
    expect(integrationStatus('pi', home, {}).installed).toBe(false);
    expect(uninstallIntegration('pi', home, env).installed).toBe(false);
    fs.writeFileSync(file, 'foreign');
    expect(() => installIntegration('pi', home, env)).toThrow(/Unmanaged/);
    expect(() => uninstallIntegration('pi', home, env)).toThrow(/Unmanaged/);
    expect(fs.readFileSync(file, 'utf8')).toBe('foreign');
  });

  it('installs the OpenClaw plugin, and with `all` only where OpenClaw is', () => {
    const home = tempHome();
    const dir = path.join(home, '.openclaw/extensions/lcars-telemetry');
    const run = (...argv: string[]) =>
      executeIntegrationCommand(argv, {
        homeDirectory: home,
        env: {},
        stdout: () => undefined,
        stderr: () => undefined,
      });
    run('install', 'all');
    expect(fs.existsSync(path.join(home, '.openclaw'))).toBe(false);
    fs.mkdirSync(path.join(home, '.openclaw'));
    run('install', 'all');
    expect(fs.readdirSync(dir).sort()).toEqual([
      'index.js',
      'openclaw.plugin.json',
      'package.json',
    ]);
    expect(run('status', 'openclaw')).toBe(0);
    fs.appendFileSync(path.join(dir, 'index.js'), '// edited');
    expect(run('status', 'openclaw')).toBe(1);
    expect(uninstallIntegration('openclaw', home, {}).installed).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });

  it('installs a versioned stub and constant hook entries without disturbing other settings', () => {
    const home = tempHome();
    const settingsPath = path.join(home, '.claude/settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    const existing = {
      permissions: { defaultMode: 'bypassPermissions' },
      model: 'opus',
      hooks: {
        SessionStart: [
          {
            matcher: '^startup$',
            hooks: [
              { type: 'command', command: 'herdr-agent-state.sh session' },
            ],
          },
        ],
      },
      statusLine: { type: 'command', command: 'x' },
    };
    fs.writeFileSync(settingsPath, JSON.stringify(existing), { mode: 0o600 });

    const status = installIntegration('claude', home);
    expect(status).toMatchObject({
      installed: true,
      stubVersion: INTEGRATION_VERSION,
      entriesPresent: 11,
    });

    const stub = fs.readFileSync(
      path.join(home, '.claude/hooks/lcars-hook.sh'),
      'utf8',
    );
    expect(stub).toContain(
      `# LCARS_INTEGRATION_VERSION=${INTEGRATION_VERSION}`,
    );
    expect(stub).toContain('hook "$runtime"');
    expect(
      fs.statSync(path.join(home, '.claude/hooks/lcars-hook.sh')).mode & 0o777,
    ).toBe(0o700);
    expect(fs.statSync(settingsPath).mode & 0o077).toBe(0);

    const written = readJson(settingsPath);
    expect(Object.keys(written)).toEqual([
      'permissions',
      'model',
      'hooks',
      'statusLine',
    ]);
    const hooks = written['hooks'] as Record<
      string,
      Array<{ hooks: Array<Record<string, unknown>> }>
    >;
    expect(hooks['SessionStart']).toHaveLength(2);
    expect(hooks['SessionStart'][0].hooks[0]['command']).toBe(
      'herdr-agent-state.sh session',
    );
    expect(hooks['SessionStart'][1].hooks[0]).toEqual({
      type: 'command',
      command: stubCommand('claude', 'Stop'),
      timeout: 10,
    });
    expect(hooks['PostToolUse'][0].hooks[0]).toEqual({
      type: 'command',
      command: stubCommand('claude', 'Stop'),
      async: true,
    });
    expect(hooks['PostToolUse'][0].hooks[1]).toEqual({
      type: 'command',
      command: stubCommand('claude', 'notice'),
      timeout: 5,
    });
    expect(hooks['SubagentStop'][0].hooks[0]).toEqual({
      type: 'command',
      command: stubCommand('claude', 'SubagentStop'),
      async: true,
    });
    expect(hooks['SessionEnd'][0].hooks[0]).toMatchObject({ timeout: 5 });
  });

  it('detects a prior Codex installation after execution policy changes and refreshes it without disturbing foreign settings', () => {
    const home = tempHome();
    const env = {};
    installIntegration('codex', home, env);
    const settingsPath = path.join(home, '.codex/hooks.json');
    const settings = readJson(settingsPath);
    type Groups = Record<
      string,
      Array<{ matcher?: string; hooks: Array<Record<string, unknown>> }>
    >;
    const hooks = settings['hooks'] as Groups;
    const foreign = {
      type: 'command',
      command: 'foreign-stop',
      async: true,
      timeout: 77,
    };
    hooks['Stop'][0].hooks[0]['async'] = true;
    delete hooks['Stop'][0].hooks[0]['timeout'];
    hooks['Stop'][0].matcher = '*';
    hooks['Stop'][0].hooks.push(foreign);
    hooks['Stop'].unshift({
      hooks: [{ type: 'command', command: 'before-stop' }],
    });
    hooks['Notification'] = [
      { hooks: [{ type: 'command', command: 'foreign-notification' }] },
    ];
    settings['model'] = 'preserved-model';
    fs.writeFileSync(settingsPath, JSON.stringify(settings), { mode: 0o640 });
    fs.chmodSync(settingsPath, 0o640);
    const stub = fs.readFileSync(
      path.join(home, '.codex/lcars-hook.sh'),
      'utf8',
    );
    // The persisted legacy Stop must be refreshed to the canonical synchronous
    // definition without changing unrelated settings, hooks or the stub.
    expect(integrationStatus('codex', home, env)).toMatchObject({
      stubCurrent: true,
      stubVersion: INTEGRATION_VERSION,
      entriesPresent: 7,
      installed: false,
    });
    const stdout = vi.fn();
    expect(
      executeIntegrationCommand(['status', 'codex'], {
        homeDirectory: home,
        env,
        stdout,
      }),
    ).toBe(1);
    expect(stdout).toHaveBeenCalledWith(
      expect.stringContaining('codex: not installed'),
    );
    expect(installIntegration('codex', home, env).installed).toBe(true);
    expect(
      executeIntegrationCommand(['status', 'codex'], {
        homeDirectory: home,
        env,
        stdout,
      }),
    ).toBe(0);
    const refreshed = readJson(settingsPath);
    const refreshedHooks = refreshed['hooks'] as Groups;
    expect(refreshed['model']).toBe('preserved-model');
    expect(refreshedHooks['Notification']).toEqual(hooks['Notification']);
    expect(refreshedHooks['Stop'][0]).toEqual(hooks['Stop'][0]);
    expect(refreshedHooks['Stop'][1].matcher).toBe('*');
    expect(refreshedHooks['Stop'][1].hooks).toEqual([
      { type: 'command', command: stubCommand('codex', 'Stop'), timeout: 5 },
      foreign,
    ]);
    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o640);
    expect(
      fs.readFileSync(path.join(home, '.codex/lcars-hook.sh'), 'utf8'),
    ).toBe(stub);
  });

  it.each(['claude', 'codex'] as const)(
    'refreshes the first managed %s hook, drops later copies and preserves foreign ordering',
    (runtime) => {
      const home = tempHome();
      const env = {};
      expect(installIntegration(runtime, home, env).installed).toBe(true);
      const settingsPath = path.join(
        home,
        runtime === 'claude' ? '.claude/settings.json' : '.codex/hooks.json',
      );
      const settings = readJson(settingsPath);
      type Group = { matcher?: string; hooks: Array<Record<string, unknown>> };
      const hooks = settings['hooks'] as Record<string, Group[]>;
      const current = hooks['Stop'][0].hooks[0];
      const before = {
        matcher: 'before-*',
        hooks: [{ type: 'command', command: 'before-stop' }],
      };
      const firstForeign = {
        type: 'command',
        command: 'first-foreign',
        async: true,
        timeout: 77,
      };
      const between = { hooks: [{ type: 'command', command: 'between-stop' }] };
      const laterBefore = { type: 'command', command: 'later-before' };
      const laterAfter = {
        type: 'command',
        command: 'later-after',
        timeout: 19,
      };
      const after = {
        matcher: 'after-*',
        hooks: [{ type: 'command', command: 'after-stop' }],
      };
      hooks['Stop'] = [
        before,
        { matcher: 'first-*', hooks: [current, firstForeign] },
        between,
        {
          matcher: 'later-*',
          hooks: [
            laterBefore,
            { ...current, async: true, timeout: 99 },
            { ...current, timeout: 0 },
            laterAfter,
          ],
        },
        after,
      ];
      settings['model'] = 'preserved-model';
      fs.writeFileSync(settingsPath, JSON.stringify(settings));
      fs.chmodSync(settingsPath, 0o640);
      expect(integrationStatus(runtime, home, env).installed).toBe(false);
      expect(installIntegration(runtime, home, env).installed).toBe(true);
      const refreshed = readJson(settingsPath);
      expect(refreshed['model']).toBe('preserved-model');
      expect((refreshed['hooks'] as Record<string, Group[]>)['Stop']).toEqual([
        before,
        { matcher: 'first-*', hooks: [current, firstForeign] },
        between,
        { matcher: 'later-*', hooks: [laterBefore, laterAfter] },
        after,
      ]);
      expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o640);
      const once = fs.readFileSync(settingsPath, 'utf8');
      expect(installIntegration(runtime, home, env).installed).toBe(true);
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(once);
      const stdout = vi.fn();
      expect(
        executeIntegrationCommand(['status', runtime], {
          homeDirectory: home,
          env,
          stdout,
        }),
      ).toBe(0);
    },
  );

  // #3168: a writer that kept appending its own copy left 3-5 managed groups
  // per event, each current, so every hook ran 3-5 times while status still
  // reported every entry present.
  it.each(['claude', 'codex'] as const)(
    'collapses duplicate managed %s groups to one and reports them until then',
    (runtime) => {
      const home = tempHome();
      const env = {};
      expect(installIntegration(runtime, home, env).installed).toBe(true);
      const settingsPath = path.join(
        home,
        runtime === 'claude' ? '.claude/settings.json' : '.codex/hooks.json',
      );
      const settings = readJson(settingsPath);
      type Group = { matcher?: string; hooks: Array<Record<string, unknown>> };
      const hooks = settings['hooks'] as Record<string, Group[]>;
      const clean = structuredClone(hooks);
      const ourStop = hooks['Stop'][0];
      const ourStart = hooks['SessionStart'][0];
      const shared = { type: 'command', command: 'shared-foreign' };
      const foreignGroup = {
        hooks: [{ type: 'command', command: 'foreign-stop' }],
      };
      hooks['Stop'] = [
        ourStop,
        structuredClone(ourStop),
        foreignGroup,
        { matcher: '*', hooks: [shared, structuredClone(ourStop.hooks[0])] },
        structuredClone(ourStop),
      ];
      hooks['SessionStart'] = [
        ourStart,
        structuredClone(ourStart),
        structuredClone(ourStart),
      ];
      // The legacy event-less Codex command, appended in its own group by a
      // writer from before per-event commands, is also a managed copy.
      if (runtime === 'codex') {
        hooks['Stop'].push({
          hooks: [
            {
              type: 'command',
              command:
                '[ -x "$HOME/.codex/lcars-hook.sh" ] && sh "$HOME/.codex/lcars-hook.sh" codex || true',
              timeout: 5,
            },
          ],
        });
      }
      fs.writeFileSync(settingsPath, JSON.stringify(settings));
      const stopDuplicates = runtime === 'codex' ? 4 : 3;
      const entriesExpected = runtime === 'codex' ? 7 : 11;
      expect(integrationStatus(runtime, home, env)).toMatchObject({
        stubCurrent: true,
        entriesPresent: entriesExpected,
        duplicateEntries: stopDuplicates + 2,
        installed: false,
      });
      const stdout = vi.fn();
      expect(
        executeIntegrationCommand(['status', runtime], {
          homeDirectory: home,
          env,
          stdout,
        }),
      ).toBe(1);
      expect(stdout).toHaveBeenCalledWith(
        // Codex adds the state of this host's managed hooks file.
        expect.stringContaining(
          `${runtime}: not installed (stub v${INTEGRATION_VERSION}, ${entriesExpected}/${entriesExpected} hook entries, ${stopDuplicates + 2} duplicates`,
        ),
      );

      expect(installIntegration(runtime, home, env)).toMatchObject({
        installed: true,
        duplicateEntries: 0,
      });
      const refreshed = readJson(settingsPath)['hooks'] as Record<
        string,
        Group[]
      >;
      expect(refreshed['Stop']).toEqual([
        ourStop,
        foreignGroup,
        { matcher: '*', hooks: [shared] },
      ]);
      expect(refreshed['SessionStart']).toEqual([ourStart]);
      expect({ ...refreshed, Stop: clean['Stop'] }).toEqual(clean);
      const once = fs.readFileSync(settingsPath, 'utf8');
      expect(installIntegration(runtime, home, env).installed).toBe(true);
      expect(fs.readFileSync(settingsPath, 'utf8')).toBe(once);
      stdout.mockClear();
      expect(
        executeIntegrationCommand(['status', runtime], {
          homeDirectory: home,
          env,
          stdout,
        }),
      ).toBe(0);
      expect(stdout).toHaveBeenCalledWith(
        expect.stringContaining(
          `${runtime}: installed (stub v${INTEGRATION_VERSION}, ${entriesExpected}/${entriesExpected} hook entries`,
        ),
      );
    },
  );

  it.each([
    ['async', false],
    ['async', 'true'],
    ['timeout', 5],
    ['timeout', null],
    ['type', 'prompt'],
    ['command', stubCommand('claude', 'Stop')],
    [
      'command',
      '[ -x "$HOME/.codex/lcars-hook.sh" ] && sh "$HOME/.codex/lcars-hook.sh" codex || true',
    ],
    [
      'command',
      stubCommand('codex', 'Stop', '$HOME/.codex/previous/lcars-hook.sh'),
    ],
  ] as const)(
    'rejects stale managed Codex %s=%s options and refreshes through the existing installer',
    (field, value) => {
      const home = tempHome();
      const env = {};
      expect(installIntegration('codex', home, env).installed).toBe(true);
      const settingsPath = path.join(home, '.codex/hooks.json');
      const settings = readJson(settingsPath);
      const hooks = settings['hooks'] as Record<
        string,
        Array<{ hooks: Array<Record<string, unknown>> }>
      >;
      hooks['PostToolUse'][0].hooks[0][field] = value;
      fs.writeFileSync(settingsPath, JSON.stringify(settings));
      expect(integrationStatus('codex', home, env)).toMatchObject({
        stubCurrent: true,
        entriesPresent: 7,
        installed: false,
      });
      expect(installIntegration('codex', home, env).installed).toBe(true);
      expect(integrationStatus('codex', home, env).installed).toBe(true);
    },
  );

  it('accepts explicit false on a synchronous managed entry and ignores foreign hook options', () => {
    const home = tempHome();
    const env = {};
    installIntegration('codex', home, env);
    const settingsPath = path.join(home, '.codex/hooks.json');
    const settings = readJson(settingsPath);
    const hooks = settings['hooks'] as Record<
      string,
      Array<{ hooks: Array<Record<string, unknown>> }>
    >;
    hooks['SessionStart'][0].hooks[0]['async'] = false;
    hooks['SessionStart'][0].hooks.push({
      type: 'command',
      command: 'foreign',
      async: false,
      timeout: 999,
    });
    fs.writeFileSync(settingsPath, JSON.stringify(settings));
    expect(integrationStatus('codex', home, env).installed).toBe(true);
  });

  it('keeps an existing settings mode regardless of the process umask', () => {
    const home = tempHome();
    const settingsPath = path.join(home, '.claude/settings.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(settingsPath, '{}');
    fs.chmodSync(settingsPath, 0o664);
    const previous = process.umask(0o077);
    try {
      installIntegration('claude', home);
    } finally {
      process.umask(previous);
    }
    expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o664);
  });

  it('is idempotent and uninstall removes exactly what install added', () => {
    const home = tempHome();
    installIntegration('codex', home);
    installIntegration('codex', home);
    const hooksPath = path.join(home, '.codex/hooks.json');
    const hooks = readJson(hooksPath)['hooks'] as Record<string, unknown[]>;
    expect(hooks['PostToolUse']).toHaveLength(1);
    expect(Object.keys(hooks).sort()).toEqual([
      'Interrupt',
      'PostToolUse',
      'SessionEnd',
      'SessionStart',
      'Stop',
      'SubagentStop',
      'UserPromptSubmit',
    ]);

    const after = uninstallIntegration('codex', home);
    expect(after.installed).toBe(false);
    expect(fs.existsSync(path.join(home, '.codex/lcars-hook.sh'))).toBe(false);
    expect(readJson(hooksPath)).toEqual({});
  });

  it('leaves managed Codex events to the host file and removes an earlier copy', () => {
    const home = tempHome();
    const hooksPath = path.join(home, '.codex/hooks.json');
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    const foreign = { type: 'command', command: 'other-tool' };
    const ours = {
      type: 'command',
      command: stubCommand('codex', 'PermissionRequest'),
      async: true,
    };
    // Codex records trust by position, so other groups must not move.
    const stop = [{ hooks: [foreign] }, { hooks: [foreign] }];
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({
        hooks: {
          Stop: stop,
          PermissionRequest: [
            { hooks: [ours] },
            { hooks: [foreign, ours] },
            { hooks: [ours] },
          ],
        },
      }),
    );
    const report = vi.fn();
    // The second install finds the empty group the first one left.
    for (let run = 0; run < 2; run++)
      expect(installIntegration('codex', home, {}, report)).toMatchObject({
        installed: true,
        duplicateEntries: 0,
      });
    expect(report).not.toHaveBeenCalled();
    const hooks = readJson(hooksPath)['hooks'] as Record<string, unknown[]>;
    expect(hooks['PermissionRequest']).toEqual([
      { hooks: [] },
      { hooks: [foreign] },
    ]);
    expect(hooks['Stop'].slice(0, 2)).toEqual(stop);
    // A complete installation is stale while an earlier CLI's copy remains.
    hooks['PermissionRequest'].push({ hooks: [ours] });
    fs.writeFileSync(hooksPath, JSON.stringify({ hooks }));
    expect(integrationStatus('codex', home, {})).toMatchObject({
      installed: false,
      duplicateEntries: 1,
    });
    hooks['PermissionRequest'].pop();

    const managed = JSON.parse(managedHooksFile('codex') ?? '') as {
      hooks: Record<string, unknown>;
    };
    const command =
      '[ -x "${CODEX_HOME:-$HOME/.codex}/lcars-hook.sh" ] && sh "${CODEX_HOME:-$HOME/.codex}/lcars-hook.sh" codex PermissionRequest || true';
    expect(managed).toEqual({
      hooks: { PermissionRequest: [{ hooks: [{ ...ours, command }] }] },
    });
    for (const event of Object.keys(managed.hooks)) {
      expect(JSON.stringify(hooks[event])).not.toContain('lcars-hook.sh');
    }
  });

  it("says so when removing a managed entry has to move another tool's hook", () => {
    const home = tempHome();
    const hooksPath = path.join(home, '.codex/hooks.json');
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    const foreign = { type: 'command', command: 'other-tool' };
    const ours = {
      type: 'command',
      command: stubCommand('codex', 'PermissionRequest'),
    };
    fs.writeFileSync(
      hooksPath,
      JSON.stringify({
        hooks: { PermissionRequest: [{ hooks: [ours, foreign] }] },
      }),
    );
    const stderr = vi.fn();
    executeIntegrationCommand(['install', 'codex'], {
      homeDirectory: home,
      env: {},
      stdout: vi.fn(),
      stderr,
    });
    expect(stderr).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('PermissionRequest'),
    );
    expect(readJson(hooksPath)['hooks']).toMatchObject({
      PermissionRequest: [{ hooks: [foreign] }],
    });
  });

  it('prints the managed Codex file and compares the installed one with it', () => {
    const file = path.join(tempHome(), 'hooks.json');
    expect(managedHooksState('codex', file)).toBe('missing');
    const stdout = vi.fn();
    expect(executeIntegrationCommand(['managed', 'codex'], { stdout })).toBe(0);
    fs.writeFileSync(file, `${stdout.mock.calls[0]?.[0]}\n`);
    expect(managedHooksState('codex', file)).toBe('current');
    fs.appendFileSync(file, ' ');
    expect(managedHooksState('codex', file)).toBe('different');

    expect(managedHooksState('claude')).toBeUndefined();
    const stderr = vi.fn();
    expect(executeIntegrationCommand(['managed', 'claude'], { stderr })).toBe(
      1,
    );
    expect(stderr).toHaveBeenCalled();
  });

  it('keeps a foreign hook that shares a group with ours, on install and uninstall', () => {
    const home = tempHome();
    const settingsPath = path.join(home, '.codex/hooks.json');
    fs.mkdirSync(path.dirname(settingsPath), { recursive: true });
    fs.writeFileSync(
      settingsPath,
      JSON.stringify({
        hooks: {
          Stop: [
            {
              hooks: [
                { type: 'command', command: 'theirs' },
                {
                  type: 'command',
                  command:
                    '[ -x "$HOME/.codex/lcars-hook.sh" ] && sh "$HOME/.codex/lcars-hook.sh" codex || true',
                },
              ],
            },
          ],
          Notification: [
            { hooks: [{ type: 'command', command: 'tmux-bell' }] },
          ],
          PreCompact: [
            {
              hooks: [
                { type: 'command', command: 'cat ~/.codex/lcars-hook.sh' },
              ],
            },
          ],
        },
      }),
    );
    installIntegration('codex', home);
    type Hooks = Record<
      string,
      Array<{ hooks: Array<Record<string, unknown>> }>
    >;
    let hooks = readJson(settingsPath)['hooks'] as Hooks;
    expect(hooks['Stop']).toHaveLength(1);
    expect(hooks['Stop'][0].hooks.map((h) => h['command'])).toEqual([
      'theirs',
      stubCommand('codex', 'Stop'),
    ]);
    expect(hooks['Notification']).toHaveLength(1);
    uninstallIntegration('codex', home);
    hooks = readJson(settingsPath)['hooks'] as Hooks;
    expect(hooks['Stop'][0].hooks.map((h) => h['command'])).toEqual(['theirs']);
    expect(hooks['Notification']).toHaveLength(1);
    expect(hooks['PostToolUse']).toBeUndefined();
    // A foreign command that merely mentions the stub path is not ours.
    expect(hooks['PreCompact']).toHaveLength(1);
  });

  it('follows CODEX_HOME and CLAUDE_CONFIG_DIR with an absolute stub path', () => {
    const home = tempHome();
    const codexHome = path.join(home, 'volatile', 'codex-home');
    const claudeDir = path.join(home, 'claude-config');
    const env = { CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir };
    expect(installIntegration('codex', home, env).installed).toBe(true);
    expect(installIntegration('claude', home, env).installed).toBe(true);
    const codexHooks = readJson(path.join(codexHome, 'hooks.json'))[
      'hooks'
    ] as Record<string, Array<{ hooks: Array<Record<string, unknown>> }>>;
    const stub = path.join(codexHome, 'lcars-hook.sh');
    expect(codexHooks['Stop'][0].hooks[0]['command']).toBe(
      stubCommand('codex', 'Stop', stub),
    );
    expect(fs.existsSync(stub)).toBe(true);
    expect(fs.existsSync(path.join(claudeDir, 'hooks', 'lcars-hook.sh'))).toBe(
      true,
    );
    expect(fs.existsSync(path.join(home, '.codex'))).toBe(false);
    expect(uninstallIntegration('codex', home, env).installed).toBe(false);
    expect(fs.existsSync(stub)).toBe(false);
  });

  it('refuses a relocated config dir that cannot be quoted safely', () => {
    const home = tempHome();
    expect(() =>
      installIntegration('codex', home, { CODEX_HOME: `${home}/a"b` }),
    ).toThrow(/shell-unsafe/);
  });

  it('reports an outdated stub as not installed', () => {
    const home = tempHome();
    installIntegration('claude', home);
    fs.writeFileSync(
      path.join(home, '.claude/hooks/lcars-hook.sh'),
      '#!/bin/sh\n# LCARS_INTEGRATION_VERSION=0\n',
    );
    expect(integrationStatus('claude', home)).toMatchObject({
      stubInstalled: true,
      stubVersion: 0,
      stubCurrent: false,
      installed: false,
    });
  });

  // Codex kills a SessionEnd hook at 3 s whatever its timeout (#2827). The
  // stub must return before the client finishes, and the payload must stay
  // in hook-inflight/ until the client is done, for the runner drain.
  it('hands a Codex SessionEnd to a detached client and runs other events in place', async () => {
    const home = tempHome();
    expect(installIntegration('codex', home, {}).installed).toBe(true);
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    const release = path.join(home, 'release');
    const received = path.join(home, 'received');
    // The fake client blocks until the test releases it, so "returned before
    // the client finished" is ordering, not timing. It gives up after 10 s so
    // a failed run cannot orphan it.
    fs.writeFileSync(
      path.join(bin, 'lcars'),
      `#!/bin/sh\nn=0\nwhile [ ! -e "${release}" ]; do\n  n=$((n + 1)); [ "$n" -le 200 ] || exit 1\n  sleep 0.05\ndone\ncat >>"${received}"\n`,
      { mode: 0o755 },
    );
    const inflight = path.join(
      home,
      '.local/state/agent-lcars',
      HOOK_INFLIGHT_DIRECTORY,
    );
    const runStub = (payload: { hook_event_name: string }) =>
      spawnSync(
        'sh',
        [
          path.join(home, '.codex/lcars-hook.sh'),
          'codex',
          ...(payload.hook_event_name === 'SessionEnd'
            ? []
            : [payload.hook_event_name]),
        ],
        {
          input: JSON.stringify(payload),
          env: { PATH: `${bin}:${process.env['PATH']}`, HOME: home },
          timeout: 10_000,
        },
      );
    // The client removes its payload when it exits, release or deadline.
    const clientDone = () =>
      vi.waitFor(
        () => {
          expect(fs.readdirSync(inflight)).toEqual([]);
        },
        { timeout: 15_000, interval: 50 },
      );

    const end = { hook_event_name: 'SessionEnd', session_id: 's1' };
    try {
      expect(runStub(end).status).toBe(0);
      expect(fs.existsSync(received)).toBe(false);
      expect(fs.readdirSync(inflight)).toHaveLength(1);
    } finally {
      // Release and reap the detached client before afterEach removes home.
      fs.writeFileSync(release, '');
      if (fs.existsSync(inflight)) await clientDone();
    }
    expect(JSON.parse(fs.readFileSync(received, 'utf8'))).toEqual(end);

    // Model text quoting the key is escaped JSON and stays synchronous.
    fs.rmSync(received);
    const stop = {
      hook_event_name: 'Stop',
      last_assistant_message: '"hook_event_name": "SessionEnd"',
    };
    expect(runStub(stop).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(received, 'utf8'))).toEqual(stop);
    const endCommand =
      '[ -x "$HOME/.codex/lcars-hook.sh" ] && sh "$HOME/.codex/lcars-hook.sh" codex || true';
    expect(stubCommand('codex', 'SessionEnd')).toBe(endCommand);
    // A running client may still hold the old command after settings migration.
    fs.rmSync(received);
    const cached = spawnSync('sh', ['-c', endCommand], {
      input: JSON.stringify(stop),
      env: { PATH: `${bin}:${process.env['PATH']}`, HOME: home },
      timeout: 10_000,
    });
    expect(cached.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(received, 'utf8'))).toEqual(stop);
    expect(fs.readdirSync(inflight)).toEqual([]);
  });

  // `claude -p` exits without waiting for StopFailure hooks and kills them.
  it('hands a Claude StopFailure to a detached client', async () => {
    const home = tempHome();
    installIntegration('claude', home, {});
    const bin = path.join(home, 'bin');
    fs.mkdirSync(bin);
    const release = path.join(home, 'release');
    const received = path.join(home, 'received');
    fs.writeFileSync(
      path.join(bin, 'lcars'),
      `#!/bin/sh\nn=0\nwhile [ ! -e "${release}" ]; do\n  n=$((n + 1)); [ "$n" -le 200 ] || exit 1\n  sleep 0.05\ndone\ncat >"${received}"\n`,
      { mode: 0o755 },
    );
    const inflight = path.join(
      home,
      '.local/state/agent-lcars',
      HOOK_INFLIGHT_DIRECTORY,
    );
    const clientDone = () =>
      vi.waitFor(() => expect(fs.readdirSync(inflight)).toEqual([]), {
        timeout: 15_000,
        interval: 50,
      });
    const failure = JSON.stringify({ hook_event_name: 'StopFailure' });
    try {
      const { status } = spawnSync(
        'sh',
        ['-c', stubCommand('claude', 'StopFailure')],
        {
          input: failure,
          env: { PATH: `${bin}:${process.env['PATH']}`, HOME: home },
          timeout: 10_000,
        },
      );
      expect(status).toBe(0);
      expect(fs.existsSync(received)).toBe(false);
      expect(fs.readdirSync(inflight)).toHaveLength(1);
    } finally {
      fs.writeFileSync(release, '');
      if (fs.existsSync(inflight)) await clientDone();
    }
    expect(fs.readFileSync(received, 'utf8')).toBe(failure);
  });

  it.each(['claude', 'codex'] as const)(
    'replaces the %s stub process and leaves failures to the settings boundary',
    (runtime) => {
      const home = tempHome();
      installIntegration(runtime, home, {});
      const bin = path.join(home, 'bin');
      const scratch = path.join(home, 'scratch');
      fs.mkdirSync(bin);
      fs.mkdirSync(scratch);
      const received = path.join(home, 'received');
      const pid = path.join(home, 'pid');
      fs.writeFileSync(
        path.join(bin, 'lcars'),
        `#!/bin/sh\nprintf '%s' "$$" >"${pid}"\ncat >"${received}"\nprintf 'must stay silent'\nprintf 'must stay silent' >&2\nexit 17\n`,
        { mode: 0o755 },
      );
      const payload = '{"hook_event_name":"Stop","text":"exact stdin"}\n';
      const env = {
        PATH: `${bin}:${process.env['PATH']}`,
        HOME: home,
        // Ordinary hooks must not need a temporary-file relay at all.
        TMPDIR: path.join(home, 'absent'),
      };
      const stub = path.join(
        home,
        runtime === 'claude'
          ? '.claude/hooks/lcars-hook.sh'
          : '.codex/lcars-hook.sh',
      );
      const direct = spawnSync('sh', [stub, runtime, 'Stop'], {
        input: payload,
        env,
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(direct.error).toBeUndefined();
      expect(direct.status).toBe(17);
      expect(fs.readFileSync(pid, 'utf8')).toBe(String(direct.pid));
      expect(fs.readFileSync(received, 'utf8')).toBe(payload);
      expect(direct.stdout).toBe('');
      expect(direct.stderr).toBe('');
      expect(fs.readdirSync(scratch)).toEqual([]);
      const registered = spawnSync('sh', ['-c', stubCommand(runtime, 'Stop')], {
        input: payload,
        env,
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(registered.error).toBeUndefined();
      expect(registered.status).toBe(0);
      expect(registered.stdout).toBe('');
      expect(registered.stderr).toBe('');
      expect(fs.readFileSync(received, 'utf8')).toBe(payload);
      expect(fs.readdirSync(scratch)).toEqual([]);
    },
  );

  it('keeps a captured old command usable after normal settings migration', () => {
    const home = tempHome();
    const settings = path.join(home, '.codex/hooks.json');
    const bin = path.join(home, '.local/bin');
    fs.mkdirSync(bin, { recursive: true });
    const received = path.join(home, 'received');
    fs.writeFileSync(
      path.join(bin, 'lcars'),
      `#!/bin/sh\ncat >"${received}"\n`,
      { mode: 0o755 },
    );
    installIntegration('codex', home, {});
    const previous = readJson(settings);
    const hooks = previous['hooks'] as Record<
      string,
      Array<{ hooks: Array<{ command: string }> }>
    >;
    const cached =
      '[ -x "$HOME/.codex/lcars-hook.sh" ] && sh "$HOME/.codex/lcars-hook.sh" codex || true';
    hooks['Stop'][0].hooks[0].command = cached;
    fs.writeFileSync(settings, JSON.stringify(previous));
    const captured = hooks['Stop'][0].hooks[0].command;
    expect(integrationStatus('codex', home, {}).installed).toBe(false);
    expect(installIntegration('codex', home, {}).installed).toBe(true);
    const current = readJson(settings)['hooks'] as typeof hooks;
    expect(current['Stop'][0].hooks[0].command).toBe(
      stubCommand('codex', 'Stop'),
    );
    // A running client can still invoke its captured command after reinstall.
    const result = spawnSync('sh', ['-c', captured], {
      input: '{"hook_event_name":"Stop"}',
      env: { HOME: home, PATH: '/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 10_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    expect(fs.readFileSync(received, 'utf8')).toBe(
      '{"hook_event_name":"Stop"}',
    );
    expect(integrationStatus('codex', home, {}).installed).toBe(true);
  });

  it('exposes install/status/uninstall through the CLI with exit codes', () => {
    const home = tempHome();
    const stdout = vi.fn();
    const stderr = vi.fn();
    expect(
      executeIntegrationCommand(['status', 'claude'], {
        homeDirectory: home,
        env: {},
        stdout,
        stderr,
      }),
    ).toBe(1);
    expect(
      executeIntegrationCommand(['install', 'all'], {
        homeDirectory: home,
        env: {},
        stdout,
        stderr,
      }),
    ).toBe(0);
    expect(
      executeIntegrationCommand(['status', 'all'], {
        homeDirectory: home,
        env: {},
        stdout,
        stderr,
      }),
    ).toBe(0);
    expect(stdout).toHaveBeenCalledWith(
      expect.stringContaining('codex: installed'),
    );
    expect(stdout).toHaveBeenCalledWith('opencode: installed (plugin v11)');
    expect(stdout).toHaveBeenCalledWith('pi: installed (plugin v5)');
    expect(stdout).toHaveBeenCalledWith(
      `agy: installed (stub v${INTEGRATION_VERSION}, 4/4 hook entries)`,
    );
    expect(
      executeIntegrationCommand(['bogus', 'claude'], {
        homeDirectory: home,
        env: {},
        stdout,
        stderr,
      }),
    ).toBe(1);
    expect(stderr).toHaveBeenCalledWith(expect.stringContaining('usage:'));
  });

  it('installs the OpenCode folder plugin under XDG_CONFIG_HOME and uninstalls cleanly', () => {
    const home = tempHome();
    const env = { XDG_CONFIG_HOME: path.join(home, 'xdg') };
    const pluginDir = opencodePluginDir(home, env);
    const pluginPath = opencodePluginPath(home, env);
    expect(pluginDir).toBe(
      path.join(home, 'xdg/opencode/plugins/lcars-telemetry'),
    );
    expect(pluginPath).toBe(
      path.join(home, 'xdg/opencode/plugins/lcars-telemetry/index.js'),
    );
    expect(integrationStatus('opencode', home, env)).toMatchObject({
      stubInstalled: false,
      installed: false,
    });

    expect(installIntegration('opencode', home, env)).toMatchObject({
      runtime: 'opencode',
      stubInstalled: true,
      stubVersion: 11,
      installed: true,
    });
    expect(fs.readFileSync(pluginPath, 'utf8')).toBe(OPENCODE_TELEMETRY_PLUGIN);
    expect(fs.readFileSync(path.join(pluginDir, 'package.json'), 'utf8')).toBe(
      OPENCODE_TELEMETRY_PLUGIN_PACKAGE_JSON,
    );
    expect(fs.statSync(pluginPath).mode & 0o777).toBe(0o600);

    fs.writeFileSync(pluginPath, '// LCARS_INTEGRATION_VERSION=0\n');
    expect(integrationStatus('opencode', home, env)).toMatchObject({
      stubVersion: 0,
      stubCurrent: false,
      installed: false,
    });

    expect(uninstallIntegration('opencode', home, env).stubInstalled).toBe(
      false,
    );
    expect(fs.existsSync(pluginDir)).toBe(false);
    // Uninstalling twice is a no-op.
    expect(uninstallIntegration('opencode', home, env).installed).toBe(false);
  });

  it('removes the OpenCode 1 entry points earlier installs wrote, but no foreign file', () => {
    const home = tempHome();
    const env = { XDG_CONFIG_HOME: path.join(home, 'xdg') };
    const pluginDir = opencodePluginDir(home, env);
    const flatDir = path.join(home, 'xdg/opencode/plugin');
    const flat = path.join(flatDir, 'lcars-telemetry.js');
    fs.mkdirSync(pluginDir, { recursive: true });
    fs.mkdirSync(flatDir, { recursive: true });
    fs.writeFileSync(path.join(pluginDir, 'v1.js'), '// v1\n');
    fs.writeFileSync(
      flat,
      'export { default } from "../plugins/lcars-telemetry/v1.js";\n',
    );

    expect(installIntegration('opencode', home, env).installed).toBe(true);
    expect(fs.existsSync(path.join(pluginDir, 'v1.js'))).toBe(false);
    expect(fs.existsSync(flat)).toBe(false);

    fs.writeFileSync(flat, "// someone else's plugin\n");
    installIntegration('opencode', home, env);
    uninstallIntegration('opencode', home, env);
    expect(fs.readFileSync(flat, 'utf8')).toBe("// someone else's plugin\n");
  });

  it.skipIf(process.getuid?.() === 0)(
    'uninstall removes the active plugin even when a retired shim cannot be removed',
    () => {
      const home = tempHome();
      const env = { XDG_CONFIG_HOME: path.join(home, 'xdg') };
      const pluginDir = opencodePluginDir(home, env);
      const flatDir = path.join(home, 'xdg/opencode/plugin');
      installIntegration('opencode', home, env);
      fs.mkdirSync(flatDir, { recursive: true });
      fs.writeFileSync(
        path.join(flatDir, 'lcars-telemetry.js'),
        'export { default } from "../plugins/lcars-telemetry/v1.js";\n',
      );
      fs.chmodSync(flatDir, 0o500);
      try {
        expect(() => uninstallIntegration('opencode', home, env)).toThrow();
        expect(fs.existsSync(path.join(pluginDir, 'index.js'))).toBe(false);
        expect(fs.existsSync(path.join(pluginDir, 'package.json'))).toBe(false);
      } finally {
        fs.chmodSync(flatDir, 0o700);
      }
    },
  );

  it('defaults the OpenCode plugin directory to ~/.config', () => {
    const home = tempHome();
    expect(opencodePluginPath(home, {})).toBe(
      path.join(home, '.config/opencode/plugins/lcars-telemetry/index.js'),
    );
  });

  it('installs the Claude Code notices mod beside the hooks', () => {
    const home = tempHome();
    const mod = path.join(home, '.claude/skills/lcars-notices');
    expect(installIntegration('claude', home, {}).installed).toBe(true);
    const repository = path.resolve(
      __dirname,
      '../../../../../agents/claude/lcars-notices',
    );
    for (const file of [
      '.claude-plugin/plugin.json',
      'hooks/hooks.json',
      'hooks/register.ts',
    ])
      expect(fs.readFileSync(path.join(mod, file), 'utf8')).toBe(
        fs.readFileSync(path.join(repository, file), 'utf8'),
      );
    fs.writeFileSync(path.join(mod, 'hooks/register.ts'), '// old');
    expect(integrationStatus('claude', home, {})).toMatchObject({
      stubCurrent: true,
      noticesCurrent: false,
      installed: false,
    });
    uninstallIntegration('claude', home, {});
    expect(fs.existsSync(mod)).toBe(false);
  });

  it('leaves files it did not install when it removes the notices mod', () => {
    const home = tempHome();
    const mod = path.join(home, '.claude/skills/lcars-notices');
    installIntegration('claude', home, {});
    fs.writeFileSync(path.join(mod, 'SKILL.md'), 'mine');
    fs.writeFileSync(path.join(mod, 'hooks/helper.ts'), 'mine');
    uninstallIntegration('claude', home, {});
    expect(fs.readdirSync(mod).sort()).toEqual(['SKILL.md', 'hooks']);
    expect(fs.readdirSync(path.join(mod, 'hooks'))).toEqual(['helper.ts']);
  });

  it('embeds the repository OpenCode plugin folder byte for byte', () => {
    const dir = path.resolve(
      __dirname,
      '../../../../../agents/opencode/lcars-telemetry',
    );
    expect(OPENCODE_TELEMETRY_PLUGIN).toBe(
      fs.readFileSync(path.join(dir, 'index.js'), 'utf8'),
    );
    expect(OPENCODE_NOTICES_MODULE).toBe(
      fs.readFileSync(path.join(dir, 'notices.js'), 'utf8'),
    );
    expect(OPENCODE_TELEMETRY_PLUGIN_PACKAGE_JSON).toBe(
      fs.readFileSync(path.join(dir, 'package.json'), 'utf8'),
    );
  });

  it('installs and uninstalls Antigravity hooks in ~/.gemini/config/hooks.json without disturbing foreign hook sets', () => {
    const home = tempHome();
    const hooksPath = path.join(home, '.gemini/config/hooks.json');
    fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
    fs.writeFileSync(
      hooksPath,
      JSON.stringify(
        {
          herdr: {
            PreInvocation: [
              { type: 'command', command: 'echo "{}"', timeout: 10 },
            ],
          },
        },
        null,
        2,
      ),
    );

    expect(installIntegration('agy', home, {})).toMatchObject({
      runtime: 'agy',
      stubInstalled: true,
      stubVersion: INTEGRATION_VERSION,
      entriesPresent: 4,
      entriesExpected: 4,
      installed: true,
    });

    const parsed = JSON.parse(fs.readFileSync(hooksPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(parsed['herdr']).toBeDefined();
    expect(parsed['lcars']).toMatchObject({
      SessionStart: [expect.objectContaining({ type: 'command', timeout: 10 })],
      PreInvocation: [
        expect.objectContaining({ type: 'command', timeout: 10 }),
      ],
      PostToolUse: [
        {
          matcher: '*',
          hooks: [expect.objectContaining({ type: 'command', timeout: 10 })],
        },
      ],
      Stop: [expect.objectContaining({ type: 'command', timeout: 10 })],
    });

    expect(uninstallIntegration('agy', home, {})).toMatchObject({
      runtime: 'agy',
      stubInstalled: false,
      entriesPresent: 0,
      installed: false,
    });
    const after = JSON.parse(fs.readFileSync(hooksPath, 'utf8')) as Record<
      string,
      unknown
    >;
    expect(after['herdr']).toBeDefined();
    expect(after['lcars']).toBeUndefined();
  });
});
