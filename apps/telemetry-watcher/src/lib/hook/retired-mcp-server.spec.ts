import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { executeIntegrationCommand } from './integration';
import { removeRetiredMcpServer } from './retired-mcp-server';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-retired-mcp-'));
});
afterEach(() => fs.rmSync(home, { recursive: true }));

const read = (file: string) => fs.readFileSync(path.join(home, file), 'utf8');
function put(name: string, body: string, mode = 0o600): void {
  const file = path.join(home, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode });
}
const remove = (runtime: Parameters<typeof removeRetiredMcpServer>[0]) =>
  removeRetiredMcpServer(runtime, { homeDirectory: home, env: {} });

/** The command the retired releases registered. */
const launch = (runtime: string) =>
  `exec "$(command -v lcars || echo "$HOME/.local/bin/lcars")" mcp ${runtime}`;
const entry = (runtime: string) => ({
  command: 'sh',
  args: ['-c', launch(runtime)],
});
const CLAUDE = `#!${process.execPath}
const fs = require('node:fs'), path = require('node:path');
if (process.argv.slice(2).join(' ') !== 'mcp remove -s user lcars') process.exit(1);
const file = path.join(process.env.HOME, '.claude.json');
const state = JSON.parse(fs.readFileSync(file));
delete state.mcpServers.lcars;
fs.writeFileSync(file, JSON.stringify(state));
`;

const CODEX_BEFORE = `# mine
model = "x"
big = 9223372036854775807

[mcp_servers.other]
command = "true"
`;
const CODEX_AFTER = `
# Projects I trust
[projects."/a"]
trust_level = "trusted" # keep
`;

it('removes the entry from every harness on install, once, and nothing else', () => {
  put('.local/bin/claude', CLAUDE, 0o755);
  const other = { command: 'o' };
  put(
    '.claude.json',
    JSON.stringify({
      theme: 'x',
      mcpServers: { other, lcars: { type: 'stdio', ...entry('claude') } },
    }),
  );
  put(
    '.codex/config.toml',
    `${CODEX_BEFORE}
[mcp_servers.lcars]
command = "sh"
args = ["-c", ${JSON.stringify(launch('codex'))}]
env_vars = ["LCARS_RUN_ID"]

[mcp_servers.lcars.tools.watch]
approval_mode = "approve"
${CODEX_AFTER}`,
    0o640,
  );
  put(
    '.gemini/config/mcp_config.json',
    JSON.stringify({ mcpServers: { other, lcars: entry('agy') } }),
  );
  const owned = [
    '.config/opencode/plugins/lcars-mcp.js',
    '.pi/agent/extensions/lcars-mcp.ts',
  ];
  for (const file of owned) put(file, '// installed by lcars; old\n');

  const install = () => {
    const lines: string[] = [];
    const write = (line: string) => void lines.push(line);
    const code = executeIntegrationCommand(['install', 'all'], {
      homeDirectory: home,
      env: {},
      stdout: write,
      stderr: write,
    });
    expect(code).toBe(0);
    return lines.filter((line) => line.includes('retired')).length;
  };
  expect(install()).toBe(5);
  expect(JSON.parse(read('.claude.json'))).toEqual({
    theme: 'x',
    mcpServers: { other },
  });
  expect(read('.codex/config.toml')).toBe(CODEX_BEFORE + CODEX_AFTER);
  expect(fs.statSync(path.join(home, '.codex/config.toml')).mode & 0o777).toBe(
    0o640,
  );
  expect(JSON.parse(read('.gemini/config/mcp_config.json'))).toEqual({
    mcpServers: { other },
  });
  for (const file of owned)
    expect(fs.existsSync(path.join(home, file))).toBe(false);
  expect(install()).toBe(0);
});

describe("a person's own lcars server", () => {
  it('keeps a Codex launcher configured in Antigravity', () => {
    const file = '.gemini/config/mcp_config.json';
    const body = JSON.stringify({ mcpServers: { lcars: entry('codex') } });
    put(file, body);
    expect(remove('agy')).toBe(false);
    expect(read(file)).toBe(body);
  });

  const MINE = '{"mcpServers":{"lcars":{"command":"mine"}}}';
  const PINNED = `[mcp_servers.lcars]
command = "sh"
args = ["-c", "exec node /opt/lcars/lcars-mcp.cjs mcp codex"]
env = { MINE = "1" }

[mcp_servers.lcars.tools.watch]
approval_mode = "approve"
`;
  it.each([
    ['claude', '.claude.json', MINE],
    ['codex', '.codex/config.toml', '[mcp_servers.lcars]\ncommand = "mine"\n'],
    ['codex', '.codex/config.toml', 'mcp_servers = { lcars = { url = "u" } }'],
    ['codex', '.codex/config.toml', PINNED],
    ['opencode', '.config/opencode/plugins/lcars-mcp.js', 'mine'],
    ['agy', '.gemini/config/mcp_config.json', MINE],
    ['pi', '.pi/agent/extensions/lcars-mcp.ts', 'mine'],
  ] as const)('stays in %s', (runtime, file, body) => {
    put(file, body);
    expect(remove(runtime)).toBe(false);
    expect(read(file)).toBe(body);
  });
});

it('keeps an explicit [mcp_servers] header that only held our entry', () => {
  const header = '[mcp_servers]\n';
  put(
    '.codex/config.toml',
    `${header}\n[mcp_servers.lcars]\ncommand = "sh"\nargs = ["-c", ${JSON.stringify(launch('codex'))}]\n`,
  );
  expect(remove('codex')).toBe(true);
  expect(read('.codex/config.toml')).toBe(header);
  expect(remove('codex')).toBe(false);
  expect(read('.codex/config.toml')).toBe(header);
});

it('writes through a symlink', () => {
  const server = `[mcp_servers.lcars]\ncommand = "sh"\nargs = ["-c", ${JSON.stringify(launch('codex'))}]\n`;
  put('real.toml', server);
  fs.mkdirSync(path.join(home, '.codex'));
  fs.symlinkSync('../real.toml', path.join(home, '.codex/config.toml'));
  expect(remove('codex')).toBe(true);
  expect(
    fs.lstatSync(path.join(home, '.codex/config.toml')).isSymbolicLink(),
  ).toBe(true);
  expect(read('real.toml')).not.toContain('lcars');
});

it('fails, and leaves the file, when an edit would not be clean', () => {
  const body = `mcp_servers = { lcars = { command = "sh", args = ["-c", ${JSON.stringify(launch('codex'))}] } }\n`;
  put('.codex/config.toml', body);
  const stderr = vi.fn();
  expect(
    executeIntegrationCommand(['install', 'codex'], {
      homeDirectory: home,
      env: {},
      stdout: vi.fn(),
      stderr,
    }),
  ).toBe(1);
  expect(stderr).toHaveBeenCalledWith(
    expect.stringContaining('remove it by hand'),
  );
  expect(read('.codex/config.toml')).toBe(body);
});
