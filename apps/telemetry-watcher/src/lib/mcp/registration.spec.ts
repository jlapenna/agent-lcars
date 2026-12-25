import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runInThisContext } from 'node:vm';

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

/** What a plugin or extension body exports by default. */
const load = (body: string) =>
  runInThisContext(body.replace('export default', '0,'));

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

const OLD_LAUNCH = 'exec lcars mcp codex';

describe('codex', () => {
  const BEFORE = `# mine
model = "x"
big = 9223372036854775807

[mcp_servers.other]
command = "true"

`;
  const SERVER = `[mcp_servers.lcars]
command = "sh"
args = ["-c", "${OLD_LAUNCH}"]
env_vars = ["MINE"]
startup_timeout_sec = 20
env = { FOO = "bar" }

[mcp_servers.lcars.tools.watch]
approval_mode = "approve"
`;
  const AFTER = `
# Projects I trust
[projects."/a"]
trust_level = "trusted" # keep
# [profiles.x]
`;

  it('updates its own lines and leaves every other line alone', () => {
    const file = put(at('.codex/config.toml'), BEFORE + SERVER + AFTER, 0o640);
    expect(manage('status', 'codex')).toBe('outdated');
    expect(manage('install', 'codex')).toBe('registered');
    const updated = read(file);
    expect(updated.startsWith(BEFORE)).toBe(true);
    expect(updated.endsWith(AFTER)).toBe(true);
    expect(parseToml(updated, { integersAsBigInt: true })).toMatchObject({
      mcp_servers: {
        lcars: {
          args: ['-c', expect.stringContaining('.local/bin/lcars')],
          startup_timeout_sec: 20n,
          env: { FOO: 'bar' },
          env_vars: expect.arrayContaining(['MINE', 'LCARS_RUN_TOKEN']),
          tools: { watch: { approval_mode: 'approve' } },
        },
      },
    });
    expect(fs.statSync(file).mode & 0o777).toBe(0o640);

    expect(manage('uninstall', 'codex')).toBe('missing');
    expect(read(file)).toBe(BEFORE.trimEnd() + '\n' + AFTER);
  });

  it.each([
    ['an array over several lines', `args = [\n  "-c",\n  "${OLD_LAUNCH}",\n]`],
    ['an inline list of servers', undefined],
  ])('refuses to edit %s', (_name, args) => {
    const config = args
      ? `[mcp_servers.lcars]\ncommand = "sh"\n${args}\n`
      : 'mcp_servers = { other = { command = "o" } }\n';
    const file = put(at('.codex/config.toml'), config);
    expect(() => manage('install', 'codex')).toThrow('edit it by hand');
    expect(read(file)).toBe(config);
  });

  it.each([true, false])(
    'writes through a symlink (target exists: %s)',
    (exists) => {
      if (exists) put(at('real.toml'), '');
      fs.mkdirSync(at('.codex'));
      fs.symlinkSync('../real.toml', at('.codex/config.toml'));
      manage('install', 'codex');
      expect(fs.lstatSync(at('.codex/config.toml')).isSymbolicLink()).toBe(
        true,
      );
      expect(read(at('real.toml'))).toContain('[mcp_servers.lcars]');
    },
  );
});

describe('agy', () => {
  it('keeps other servers and settings added to the entry', () => {
    const other = { command: 'o' };
    const lcars = {
      command: 'sh',
      args: ['-c', 'exec lcars mcp agy'],
      disabledTools: ['watch'],
    };
    const file = put(
      at('.gemini/config/mcp_config.json'),
      JSON.stringify({ mcpServers: { other, lcars } }),
    );
    expect(manage('install', 'agy')).toBe('registered');
    expect(JSON.parse(read(file))).toMatchObject({
      mcpServers: { other, lcars: { disabledTools: ['watch'] } },
    });
    manage('uninstall', 'agy');
    expect(JSON.parse(read(file))).toEqual({ mcpServers: { other } });
  });
});

describe("a person's own lcars server", () => {
  it.each([
    ['claude', '.claude.json', '{"mcpServers":{"lcars":{"command":"mine"}}}'],
    ['codex', '.codex/config.toml', '[mcp_servers.lcars]\ncommand = "mine"\n'],
    [
      'codex',
      '.codex/config.toml',
      'mcp_servers = { lcars = { url = "u" } }\n',
    ],
    ['opencode', '.config/opencode/plugins/lcars-mcp.js', 'mine'],
    [
      'agy',
      '.gemini/config/mcp_config.json',
      '{"mcpServers":{"lcars":{"command":"mine"}}}',
    ],
    ['pi', '.pi/agent/extensions/lcars-mcp.ts', 'mine'],
  ] as const)('is left alone in %s', (runtime, name, body) => {
    const file = put(at(name), body);
    for (const action of ['install', 'uninstall', 'status'] as const)
      expect(manage(action, runtime)).toBe('custom');
    expect(read(file)).toBe(body);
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
      '{"theme":"x","mcpServers":{"lcars":{"command":"sh","args":["-c","exec lcars mcp claude"],"timeout":9}}}',
    );
    expect(manage('status', 'claude')).toBe('outdated');
    expect(manage('install', 'claude')).toBe('registered');
    expect(JSON.parse(read(file))).toMatchObject({
      theme: 'x',
      mcpServers: { lcars: { timeout: 9 } },
    });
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
  it('adds the OpenCode server only when the configuration has none', async () => {
    const plugin = load(OPENCODE_MCP_PLUGIN);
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

  it('registers the Pi server with the session that started', () => {
    const extension = load(PI_MCP_EXTENSION);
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
