import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { HARNESS_INTEGRATION } from '@agent-lcars/telemetry';
import { parse as parseToml } from 'smol-toml';

import { writeFileAtomic } from '../atomic-file';
import type { HookRuntime } from './hook-payload';

/**
 * Removes the `lcars` MCP server that CLI releases of 2026-12-25 and
 * 2026-12-26 registered in every harness. This CLI no longer ships the server,
 * so the entry would start nothing. Delete this file once every host that
 * installs the CLI has run it.
 */
const SERVER = 'lcars';

export interface RetiredMcpServerDeps {
  readonly homeDirectory: string;
  readonly env: NodeJS.ProcessEnv;
}

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readOptional(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function readJson(file: string): JsonRecord {
  const raw = readOptional(file);
  if (raw === undefined || raw.trim() === '') return {};
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) throw new Error(`${file} is not a JSON object`);
  return parsed;
}

/** Writes through a symlink, and keeps the file's mode. */
function rewrite(file: string, body: string): void {
  const target = fs.realpathSync(file);
  writeFileAtomic(target, body, fs.statSync(target).mode & 0o777);
}

function configFile(
  runtime: HookRuntime,
  deps: RetiredMcpServerDeps,
  name: string,
): string {
  const { configDirEnv, defaultConfigDir } = HARNESS_INTEGRATION[runtime];
  return path.join(
    deps.env[configDirEnv]?.trim() ||
      path.join(deps.homeDirectory, defaultConfigDir),
    name,
  );
}

/** Whether the entry runs the one command LCARS ever registered. Any other
 *  server of that name is a person's own and stays. */
function isOurs(servers: unknown, runtime: HookRuntime): boolean {
  const entry = isRecord(servers) ? servers[SERVER] : undefined;
  return (
    isRecord(entry) &&
    entry['command'] === 'sh' &&
    isDeepStrictEqual(entry['args'], [
      '-c',
      `exec "$(command -v lcars || echo "$HOME/.local/bin/lcars")" mcp ${runtime}`,
    ])
  );
}

/** Claude Code rewrites its state file while sessions run, so only its own
 *  CLI changes it. */
function removeFromClaude(deps: RetiredMcpServerDeps): boolean {
  const state = path.join(
    deps.env['CLAUDE_CONFIG_DIR']?.trim() || deps.homeDirectory,
    '.claude.json',
  );
  if (!isOurs(readJson(state)['mcpServers'], 'claude')) return false;
  const result = spawnSync('claude', ['mcp', 'remove', '-s', 'user', SERVER], {
    cwd: deps.homeDirectory,
    encoding: 'utf8',
    env: {
      ...deps.env,
      HOME: deps.homeDirectory,
      PATH: [deps.env['PATH'], path.join(deps.homeDirectory, '.local', 'bin')]
        .filter(Boolean)
        .join(path.delimiter),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  if (result.status !== 0) {
    const reason =
      result.stderr?.trim() || result.error?.message || 'no message';
    throw new Error(`claude mcp remove failed: ${reason}`);
  }
  return true;
}

const TABLE_HEADER = /^\s*\[/u;
const SERVER_TABLE = /^\s*\[mcp_servers\.(?:lcars|"lcars")[\].]/u;
const COMMENT_OR_BLANK = /^\s*(?:#.*)?$/u;

function withoutCodexServer(source: string): string {
  const lines = source.split('\n');
  const output: string[] = [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index] as string;
    if (!SERVER_TABLE.test(line)) {
      output.push(line);
      index++;
      continue;
    }
    let end = index + 1;
    while (end < lines.length && !TABLE_HEADER.test(lines[end] as string))
      end++;
    // Comments after the table belong to what follows it.
    let last = end;
    while (last > index + 1 && COMMENT_OR_BLANK.test(lines[last - 1] as string))
      last--;
    // The blank line before the table already separates what follows it.
    while (
      last < end &&
      !(lines[last] as string).trim() &&
      !output.at(-1)?.trim()
    )
      last++;
    index = end;
    output.push(...lines.slice(last, end));
  }
  return `${output.join('\n').trimEnd()}\n`;
}

function parseConfig(source: string): JsonRecord {
  return parseToml(source, { integersAsBigInt: true });
}

/** smol-toml's tables have no prototype, and object literals do. */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);
  if (!isRecord(value) || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, plain(item)]),
  );
}

/** Removes the table and its subtables, which hold Codex's saved per-tool
 *  approvals, only after proving that nothing else changes. */
function removeFromCodex(deps: RetiredMcpServerDeps): boolean {
  const file = configFile('codex', deps, 'config.toml');
  const source = readOptional(file) ?? '';
  const expected = parseConfig(source);
  const servers = expected['mcp_servers'];
  if (!isOurs(servers, 'codex')) return false;
  delete (servers as JsonRecord)[SERVER];
  const edited = withoutCodexServer(source);
  const actual = parseConfig(edited);
  // An explicit [mcp_servers] header stays in the file; an implied one goes.
  for (const config of [expected, actual])
    if (isDeepStrictEqual(plain(config['mcp_servers']), {}))
      delete config['mcp_servers'];
  if (!isDeepStrictEqual(plain(actual), plain(expected)))
    throw new Error(
      `cannot safely remove [mcp_servers.${SERVER}] from ${file}; remove it by hand`,
    );
  rewrite(file, edited);
  return true;
}

function removeFromAntigravity(deps: RetiredMcpServerDeps): boolean {
  const file = configFile('agy', deps, 'mcp_config.json');
  const config = readJson(file);
  if (!isOurs(config['mcpServers'], 'agy')) return false;
  delete (config['mcpServers'] as JsonRecord)[SERVER];
  rewrite(file, `${JSON.stringify(config, null, 2)}\n`);
  return true;
}

/** OpenCode and Pi loaded the server from one file LCARS owned. */
function removeOwnedFile(file: string): boolean {
  if (!readOptional(file)?.startsWith('// installed by lcars')) return false;
  fs.unlinkSync(file);
  return true;
}

/** Returns whether there was an entry to remove. */
export function removeRetiredMcpServer(
  runtime: HookRuntime,
  deps: RetiredMcpServerDeps,
): boolean {
  switch (runtime) {
    case 'claude':
      return removeFromClaude(deps);
    case 'codex':
      return removeFromCodex(deps);
    case 'agy':
      return removeFromAntigravity(deps);
    case 'opencode':
      return removeOwnedFile(
        configFile(runtime, deps, 'opencode/plugins/lcars-mcp.js'),
      );
    case 'pi':
      return removeOwnedFile(
        configFile(runtime, deps, 'extensions/lcars-mcp.ts'),
      );
  }
}
