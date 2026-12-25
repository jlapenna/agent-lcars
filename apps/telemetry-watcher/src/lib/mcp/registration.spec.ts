import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { parse as parseToml } from 'smol-toml';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { executeIntegrationCommand } from '../hook/integration';
import {
  manageMcpRegistration,
  OPENCODE_MCP_PLUGIN,
  PI_MCP_EXTENSION,
} from './registration';

let home: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-mcp-registration-'));
  env = {};
});
afterEach(() => fs.rmSync(home, { recursive: true }));

const at = (...parts: string[]) => path.join(home, ...parts);
const read = (file: string) => fs.readFileSync(file, 'utf8');
function put(file: string, body: string, mode = 0o600): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode });
  return file;
}
const manage = (
  action: 'install' | 'uninstall' | 'status',
  runtime: Parameters<typeof manageMcpRegistration>[1],
) => manageMcpRegistration(action, runtime, { homeDirectory: home, env });

/** A plugin or extension body, loaded the way the harness loads it. */
async function load(body: string) {
  return (
    await import(
      /* @vite-ignore */ `data:text/javascript,${encodeURIComponent(body)}`
    )
  ).default;
}

describe('every harness that keeps its registration in a file', () => {
  it.each([
    ['codex', '.codex/config.toml'],
    ['opencode', '.config/opencode/plugins/lcars-mcp.js'],
    ['agy', '.gemini/config/mcp_config.json'],
    ['pi', '.pi/agent/extensions/lcars-mcp.ts'],
  ] as const)('installs %s once and removes it', (runtime, file) => {
    expect(manage('status', runtime)).toBe('missing');
    expect(manage('install', runtime)).toBe('registered');
    const written = fs.statSync(at(file));
    expect(manage('install', runtime)).toBe('registered');
    expect(fs.statSync(at(file)).ino).toBe(written.ino);
    expect(manage('uninstall', runtime)).toBe('missing');
    expect(manage('uninstall', runtime)).toBe('missing');
  });
});

describe('codex', () => {
  const CONFIG = `# mine
model = "x"

[mcp_servers.other]
command = "true"

[mcp_servers.lcars]
command = "old"
startup_timeout_sec = 20
env_vars = [
  "A",
]

[mcp_servers.lcars.tools.watch]
approval_mode = "approve"

[projects."/a"]
trust_level = "trusted" # keep
`;

  it('refreshes its own table and leaves the rest of the file alone', () => {
    const file = put(at('.codex/config.toml'), CONFIG, 0o640);
    expect(manage('status', 'codex')).toBe('outdated');
    expect(manage('install', 'codex')).toBe('registered');
    const updated = read(file);
    const [before, after] = CONFIG.split(
      /\[mcp_servers\.lcars\][\s\S]*?(?=\[mcp_servers\.lcars\.tools)/u,
    );
    expect(updated.startsWith(before as string)).toBe(true);
    expect(updated.endsWith(after as string)).toBe(true);
    expect(parseToml(updated)).toMatchObject({
      mcp_servers: {
        lcars: {
          command: 'sh',
          startup_timeout_sec: 20,
          env_vars: expect.arrayContaining(['LCARS_RUN_TOKEN']),
          tools: { watch: { approval_mode: 'approve' } },
        },
      },
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);

    manage('uninstall', 'codex');
    expect(read(file)).not.toContain('lcars');
    expect(read(file)).toContain('trust_level = "trusted" # keep');
  });

  it.each([
    ['an inline table', 'mcp_servers = { lcars = { command = "old" } }\n'],
    ['a dotted key', '[mcp_servers]\nlcars.command = "old"\n'],
    [
      'text that only looks like the table',
      'a = """\n[mcp_servers.lcars]\n"""\n',
    ],
  ])('refuses to edit %s', (_name, config) => {
    const file = put(at('.codex/config.toml'), config);
    expect(() => manage('install', 'codex')).toThrow('edit it by hand');
    expect(read(file)).toBe(config);
  });

  it('writes through a symlink', () => {
    const real = put(at('real.toml'), '');
    fs.mkdirSync(at('.codex'));
    fs.symlinkSync(real, at('.codex/config.toml'));
    manage('install', 'codex');
    expect(fs.lstatSync(at('.codex/config.toml')).isSymbolicLink()).toBe(true);
    expect(read(real)).toContain('[mcp_servers.lcars]');
  });
});

describe('agy', () => {
  it('keeps other servers and settings added to the entry', () => {
    const file = put(
      at('.gemini/config/mcp_config.json'),
      '{"mcpServers":{"other":{"command":"o"},"lcars":{"command":"old","disabledTools":["watch"]}}}',
    );
    manage('install', 'agy');
    expect(JSON.parse(read(file))).toMatchObject({
      mcpServers: {
        other: { command: 'o' },
        lcars: { command: 'sh', disabledTools: ['watch'] },
      },
    });
    manage('uninstall', 'agy');
    expect(JSON.parse(read(file))).toEqual({
      mcpServers: { other: { command: 'o' } },
    });
  });
});

describe('claude', () => {
  // Stands in for `claude mcp`, which refuses to add over an entry.
  const FAKE = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
const file = path.join(process.env.CLAUDE_CONFIG_DIR || process.env.HOME, '.claude.json');
const state = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file)) : {};
const [, verb, , , name, json] = process.argv.slice(2);
state.mcpServers ??= {};
if (verb === 'add-json') {
  if (state.mcpServers[name]) { console.error('already exists'); process.exit(1); }
  state.mcpServers[name] = JSON.parse(json);
} else delete state.mcpServers[name];
fs.writeFileSync(file, JSON.stringify(state));
`;

  it('is skipped, not failed, without the claude CLI', () => {
    expect(manage('install', 'claude')).toBe('unavailable');
    expect(fs.existsSync(at('.claude.json'))).toBe(false);
    const stdout = vi.fn();
    expect(
      executeIntegrationCommand(['install', 'claude', '--only', 'mcp'], {
        homeDirectory: home,
        env,
        stdout,
      }),
    ).toBe(0);
    expect(stdout.mock.calls).toEqual([
      [expect.stringContaining('claude MCP server: skipped')],
    ]);
  });

  it('replaces an outdated entry through the CLI and removes it', () => {
    put(at('.local/bin/claude'), FAKE, 0o755);
    const file = put(
      at('.claude.json'),
      '{"theme":"x","mcpServers":{"lcars":{"command":"old"}}}',
    );
    expect(manage('status', 'claude')).toBe('outdated');
    expect(manage('install', 'claude')).toBe('registered');
    expect(JSON.parse(read(file))).toMatchObject({ theme: 'x' });
    expect(manage('uninstall', 'claude')).toBe('missing');
  });

  it('reports what the CLI said when it fails', () => {
    put(
      at('.local/bin/claude'),
      '#!/bin/sh\necho "managed policy" >&2\nexit 1\n',
      0o755,
    );
    expect(() => manage('install', 'claude')).toThrow('managed policy');
  });
});

describe('files a harness loads', () => {
  it('never replaces or removes a file lcars did not write', () => {
    const file = put(at('.pi/agent/extensions/lcars-mcp.ts'), 'mine');
    expect(() => manage('install', 'pi')).toThrow('not installed by lcars');
    expect(() => manage('uninstall', 'pi')).toThrow('not installed by lcars');
    expect(read(file)).toBe('mine');
  });

  it('adds the OpenCode server only when the configuration has none', async () => {
    const plugin = await load(OPENCODE_MCP_PLUGIN);
    const setup = async (existing?: object) => {
      const set = vi.fn();
      await plugin.setup({
        mcp: {
          transform: async (edit: (editor: object) => void) =>
            edit({ get: () => existing, set }),
        },
      });
      return set;
    };
    expect(await setup()).toHaveBeenCalledWith('lcars', {
      type: 'local',
      command: ['sh', '-c', expect.stringContaining('mcp opencode')],
    });
    expect(await setup({ type: 'local' })).not.toHaveBeenCalled();
  });

  it('registers the Pi server with the session that started', async () => {
    const extension = await load(PI_MCP_EXTENSION);
    const handlers: Record<string, (event: object, ctx: object) => void> = {};
    const registerMcpServer = vi.fn();
    extension({
      on: (name: string, run: (typeof handlers)[string]) =>
        (handlers[name] = run),
      registerMcpServer,
    });
    handlers['session_start']?.(
      {},
      { sessionManager: { getSessionId: () => 'session-1' } },
    );
    expect(registerMcpServer).toHaveBeenCalledWith(
      'lcars',
      expect.objectContaining({ env: { PI_SESSION_ID: 'session-1' } }),
    );
  });
});

it.each([
  ['--only'],
  ['--only', 'other'],
  ['--bogus', 'mcp'],
  ['--only', 'mcp', 'extra'],
])('refuses %s %s', (...flags) => {
  const stderr = vi.fn();
  expect(
    executeIntegrationCommand(['install', 'pi', ...flags.filter(Boolean)], {
      homeDirectory: home,
      env,
      stderr,
    }),
  ).toBe(1);
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining('usage:'));
  expect(fs.readdirSync(home)).toEqual([]);
});
