import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

import { HARNESS_INTEGRATION, HARNESS_MCP } from '@agent-lcars/telemetry';
import { parse as parseToml, stringify as stringifyToml } from 'smol-toml';

import { writeFileAtomic } from '../atomic-file';
import type { HookRuntime } from '../hook/hook-payload';

/**
 * How each harness learns to start the LCARS MCP server
 * (docs/mcp-server.md §3). The command is a constant, so a CLI update never
 * rewrites a harness's configuration.
 */
const SERVER = 'lcars';

function launchCommand(runtime: HookRuntime): [string, string, string] {
  return [
    'sh',
    '-c',
    `exec "$(command -v lcars || echo "$HOME/.local/bin/lcars")" mcp ${runtime}`,
  ];
}

export type McpRegistrationState =
  | 'registered'
  | 'missing'
  /** Installed by an earlier version. */
  | 'outdated'
  /** The person's own server of that name, which LCARS leaves alone. */
  | 'custom'
  /** The harness's own CLI, which must make the change, is not installed. */
  | 'unavailable';

export interface McpRegistrationDeps {
  readonly homeDirectory: string;
  readonly env: NodeJS.ProcessEnv;
}

interface Registration {
  readonly status: (deps: McpRegistrationDeps) => McpRegistrationState;
  readonly install: (deps: McpRegistrationDeps) => void;
  readonly uninstall: (deps: McpRegistrationDeps) => void;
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

/** Writes through a symlink, and keeps an existing file's mode. */
function write(file: string, body: string): void {
  const link = fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();
  const target = link
    ? path.resolve(path.dirname(file), fs.readlinkSync(file))
    : file;
  if (link && fs.lstatSync(target, { throwIfNoEntry: false })?.isSymbolicLink())
    return write(target, body);
  const mode = fs.statSync(target, { throwIfNoEntry: false })?.mode;
  writeFileAtomic(target, body, mode === undefined ? 0o600 : mode & 0o777);
}

/** The file in the harness's configuration that registers the server. */
function registrationFile(
  runtime: HookRuntime,
  deps: McpRegistrationDeps,
): string {
  const { configDirEnv, defaultConfigDir } = HARNESS_INTEGRATION[runtime];
  return path.join(
    deps.env[configDirEnv]?.trim() ||
      path.join(deps.homeDirectory, defaultConfigDir),
    HARNESS_MCP[runtime].registeredIn,
  );
}

/** The command `install` writes, in this or an earlier version. */
const LAUNCH_SCRIPT = /^exec .*\blcars\b.* mcp [a-z]+$/u;

function stateOf(
  entry: unknown,
  expected: JsonRecord,
): 'registered' | 'missing' | 'outdated' | 'custom' {
  if (entry === undefined) return 'missing';
  if (!isRecord(entry)) return 'custom';
  const args = entry['args'];
  if (
    entry['command'] !== 'sh' ||
    !Array.isArray(args) ||
    args.length !== 2 ||
    !LAUNCH_SCRIPT.test(String(args[1]))
  )
    return 'custom';
  // A person may add settings, or names to a list, without it being outdated.
  return Object.entries(expected).every(([key, value]) =>
    key === 'env_vars'
      ? (value as string[]).every((name) => strings(entry[key]).includes(name))
      : isDeepStrictEqual(entry[key], value),
  )
    ? 'registered'
    : 'outdated';
}

function strings(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

// --- Claude Code: its own CLI edits the state file that sessions rewrite.

const [shell, ...shellArgs] = launchCommand('claude');
const CLAUDE_ENTRY = { type: 'stdio', command: shell, args: shellArgs };

function claudeStateFile(deps: McpRegistrationDeps): string {
  return path.join(
    deps.env['CLAUDE_CONFIG_DIR']?.trim() || deps.homeDirectory,
    '.claude.json',
  );
}

function claudeProgram(deps: McpRegistrationDeps): string | undefined {
  return [
    ...(deps.env['PATH'] ?? '').split(path.delimiter).filter(Boolean),
    path.join(deps.homeDirectory, '.local', 'bin'),
  ]
    .map((directory) => path.join(directory, 'claude'))
    .find((file) => {
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return fs.statSync(file).isFile();
      } catch {
        return false;
      }
    });
}

function claudeEntry(deps: McpRegistrationDeps): unknown {
  const servers = readJson(claudeStateFile(deps))['mcpServers'];
  return isRecord(servers) ? servers[SERVER] : undefined;
}

function claudeState(deps: McpRegistrationDeps): McpRegistrationState {
  const state = stateOf(claudeEntry(deps), CLAUDE_ENTRY);
  return state === 'registered' || state === 'custom' || claudeProgram(deps)
    ? state
    : 'unavailable';
}

function runClaude(deps: McpRegistrationDeps, args: readonly string[]): void {
  const result = spawnSync(claudeProgram(deps) ?? 'claude', ['mcp', ...args], {
    cwd: deps.homeDirectory,
    encoding: 'utf8',
    env: { ...deps.env, HOME: deps.homeDirectory },
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
  if (result.status !== 0) {
    const reason =
      result.stderr?.trim() || result.error?.message || 'no message';
    throw new Error(`claude mcp ${args[0]} failed: ${reason}`);
  }
}

function addToClaude(deps: McpRegistrationDeps, entry: unknown): void {
  runClaude(deps, [
    ...['add-json', '-s', 'user', SERVER],
    JSON.stringify(entry),
  ]);
}

const claude: Registration = {
  status: claudeState,
  install(deps) {
    const state = claudeState(deps);
    if (state === 'missing') return addToClaude(deps, CLAUDE_ENTRY);
    if (state !== 'outdated') return;
    // `add-json` refuses to replace an entry.
    const existing = claudeEntry(deps) as JsonRecord;
    runClaude(deps, ['remove', '-s', 'user', SERVER]);
    try {
      addToClaude(deps, { ...existing, ...CLAUDE_ENTRY });
    } catch (error) {
      addToClaude(deps, existing);
      throw error;
    }
  },
  uninstall(deps) {
    const state = claudeState(deps);
    if (state === 'registered' && !claudeProgram(deps))
      throw new Error('claude, which must remove the server, is not installed');
    if (state === 'registered' || state === 'outdated')
      runClaude(deps, ['remove', '-s', 'user', SERVER]);
  },
};

// --- Codex: one table in config.toml, the rest of the file left as it is.

/** Codex starts a server with little more than HOME and PATH. These are the
 *  variables the commands behind the tools read. Names only. */
export const CODEX_SERVER_ENV_VARS: readonly string[] = [
  'LCARS_RUN_ID',
  'LCARS_RUN_TOKEN',
  'LCARS_API_URL',
  'LCARS_API_TOKEN',
  'LCARS_CONSOLE_URL',
  'LCARS_URL',
  'LCARS_TOKEN',
  'LCARS_SERVICE_ACCOUNT',
  'LCARS_AUDIENCE',
  'LCARS_EVENTS_SOCKET',
  'LCARS_JOB_SECRET_FILES_DIR',
  'XDG_CONFIG_HOME',
  'XDG_RUNTIME_DIR',
  'HC_TERMINAL_ID',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'OUTLINE_AGENT_API_KEY',
  'OUTLINE_SHARE_VIEWER_URL',
  'OUTLINE_URL',
  'OVIS_TOKEN',
  'OVIS_URL',
];

function codexEntry(): JsonRecord {
  const [command, ...args] = launchCommand('codex');
  return { command, args, env_vars: [...CODEX_SERVER_ENV_VARS] };
}

function parseConfig(source: string): JsonRecord {
  return parseToml(source, { integersAsBigInt: true });
}

function codexServer(source: string): unknown {
  const servers = parseConfig(source)['mcp_servers'];
  return isRecord(servers) ? servers[SERVER] : undefined;
}

/** The configuration without what LCARS manages in it, for proving that an
 *  edit changed nothing else. */
function codexRemainder(source: string): JsonRecord {
  const config = parseConfig(source);
  const servers = config['mcp_servers'];
  if (!isRecord(servers)) return config;
  const server = servers[SERVER];
  if (isRecord(server)) for (const key of MANAGED_KEYS) delete server[key];
  return config;
}

const MANAGED_KEYS = ['command', 'args', 'env_vars'] as const;
const MANAGED_LINE = /^\s*(?:command|args|env_vars)\s*=/u;
const TABLE_HEADER = /^\s*\[/u;
const SERVER_TABLE = /^\s*\[mcp_servers\.(?:lcars|"lcars")\]\s*(?:#.*)?$/u;
const SERVER_SUBTABLE = /^\s*\[mcp_servers\.(?:lcars|"lcars")\./u;
const COMMENT_OR_BLANK = /^\s*(?:#.*)?$/u;

/** Writes the managed lines of the server's table, adding the table when it
 *  is missing, and leaves every other line as it is. */
function setCodexServer(source: string, entry: JsonRecord): string {
  const managed = stringifyToml(entry).trimEnd().split('\n');
  const lines = source.split('\n');
  const header = lines.findIndex((line) => SERVER_TABLE.test(line));
  if (header < 0) {
    const before = source.trimEnd();
    return [
      ...(before ? [before, ''] : []),
      `[mcp_servers.${SERVER}]`,
      ...managed,
      '',
    ].join('\n');
  }
  let end = header + 1;
  while (end < lines.length && !TABLE_HEADER.test(lines[end] as string)) end++;
  return [
    ...lines.slice(0, header + 1),
    ...managed,
    ...lines.slice(header + 1, end).filter((line) => !MANAGED_LINE.test(line)),
    ...lines.slice(end),
  ].join('\n');
}

/** Removes the server's table and its subtables, which hold Codex's saved
 *  per-tool approvals. Comments after a table belong to what follows it. */
function removeCodexServer(source: string): string {
  const lines = source.split('\n');
  const output: string[] = [];
  for (let index = 0; index < lines.length;) {
    const line = lines[index] as string;
    if (!SERVER_TABLE.test(line) && !SERVER_SUBTABLE.test(line)) {
      output.push(line);
      index++;
      continue;
    }
    let end = index + 1;
    while (end < lines.length && !TABLE_HEADER.test(lines[end] as string))
      end++;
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

/** smol-toml's tables have no prototype, and object spreads do. */
function plain(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(plain);
  if (!isRecord(value) || value instanceof Date) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, plain(item)]),
  );
}

/** Writes an edit only after proving what it changed. */
function writeCodexConfig(
  file: string,
  edited: string,
  isRight: () => boolean,
): void {
  let right: boolean;
  try {
    right = isRight();
  } catch {
    right = false;
  }
  if (!right)
    throw new Error(
      `cannot safely edit [mcp_servers.${SERVER}] in ${file}; edit it by hand`,
    );
  write(file, edited);
}

const codex: Registration = {
  status: (deps) =>
    stateOf(
      codexServer(readOptional(registrationFile('codex', deps)) ?? ''),
      codexEntry(),
    ),
  install(deps) {
    const file = registrationFile('codex', deps);
    const source = readOptional(file) ?? '';
    const existing = codexServer(source);
    const state = stateOf(existing, codexEntry());
    if (state === 'registered' || state === 'custom') return;
    const entry = codexEntry();
    if (isRecord(existing))
      entry['env_vars'] = [
        ...new Set([
          ...strings(existing['env_vars']),
          ...CODEX_SERVER_ENV_VARS,
        ]),
      ];
    const edited = setCodexServer(source, entry);
    writeCodexConfig(file, edited, () => {
      const before = codexRemainder(source);
      if (state === 'missing') {
        before['mcp_servers'] = {
          ...(before['mcp_servers'] as JsonRecord | undefined),
          [SERVER]: {},
        };
      }
      return (
        stateOf(codexServer(edited), entry) === 'registered' &&
        isDeepStrictEqual(plain(codexRemainder(edited)), plain(before))
      );
    });
  },
  uninstall(deps) {
    const file = registrationFile('codex', deps);
    const source = readOptional(file) ?? '';
    const state = stateOf(codexServer(source), codexEntry());
    if (state === 'missing' || state === 'custom') return;
    const edited = removeCodexServer(source);
    writeCodexConfig(file, edited, () => {
      const before = parseConfig(source);
      const servers = before['mcp_servers'] as JsonRecord;
      delete servers[SERVER];
      if (Object.keys(servers).length === 0) delete before['mcp_servers'];
      const after = parseConfig(edited);
      if (isDeepStrictEqual(after['mcp_servers'], {}))
        delete after['mcp_servers'];
      return isDeepStrictEqual(plain(after), plain(before));
    });
  },
};

// --- Antigravity: one key in its MCP file.

function agyEntry(): JsonRecord {
  const [command, ...args] = launchCommand('agy');
  return { command, args };
}

function agyServers(config: JsonRecord): JsonRecord {
  return isRecord(config['mcpServers']) ? config['mcpServers'] : {};
}

const agy: Registration = {
  status: (deps) =>
    stateOf(
      agyServers(readJson(registrationFile('agy', deps)))[SERVER],
      agyEntry(),
    ),
  install(deps) {
    const file = registrationFile('agy', deps);
    const config = readJson(file);
    const servers = agyServers(config);
    const existing = servers[SERVER];
    const state = stateOf(existing, agyEntry());
    if (state === 'registered' || state === 'custom') return;
    servers[SERVER] = {
      ...(isRecord(existing) ? existing : {}),
      ...agyEntry(),
    };
    config['mcpServers'] = servers;
    write(file, `${JSON.stringify(config, null, 2)}\n`);
  },
  uninstall(deps) {
    const file = registrationFile('agy', deps);
    const config = readJson(file);
    const servers = agyServers(config);
    const state = stateOf(servers[SERVER], agyEntry());
    if (state === 'missing' || state === 'custom') return;
    delete servers[SERVER];
    write(file, `${JSON.stringify(config, null, 2)}\n`);
  },
};

// --- OpenCode and Pi: code the harness loads, one file LCARS owns.

const OWNED_FILE_MARKER = '// installed by lcars';

function ownedFile(runtime: 'opencode' | 'pi', body: string): Registration {
  const status = (deps: McpRegistrationDeps) => {
    const current = readOptional(registrationFile(runtime, deps));
    if (current === undefined) return 'missing';
    if (!current.startsWith(OWNED_FILE_MARKER)) return 'custom';
    return current === body ? 'registered' : 'outdated';
  };
  return {
    status,
    install(deps) {
      if (['missing', 'outdated'].includes(status(deps)))
        write(registrationFile(runtime, deps), body);
    },
    uninstall(deps) {
      if (['registered', 'outdated'].includes(status(deps)))
        fs.unlinkSync(registrationFile(runtime, deps));
    },
  };
}

export const OPENCODE_MCP_PLUGIN = `${OWNED_FILE_MARKER}; \`lcars integration install\` overwrites this file.
// Adds the LCARS MCP server unless the configuration already names one.
export default {
  id: 'lcars-mcp',
  async setup(ctx) {
    await ctx.mcp.transform((editor) => {
      if (editor.get('${SERVER}')) return;
      editor.set('${SERVER}', {
        type: 'local',
        command: ${JSON.stringify(launchCommand('opencode'))},
      });
    });
  },
};
`;

const [piCommand, ...piArgs] = launchCommand('pi');
export const PI_MCP_EXTENSION = `${OWNED_FILE_MARKER}; \`lcars integration install\` overwrites this file.
// Pi names no session on an MCP call, so each session registers the server
// with its own ID.
export default function (pi) {
  pi.on('session_start', (_event, ctx) => {
    pi.registerMcpServer('${SERVER}', {
      command: ${JSON.stringify(piCommand)},
      args: ${JSON.stringify(piArgs)},
      env: { PI_SESSION_ID: ctx.sessionManager.getSessionId() },
      exposure: 'direct',
    });
  });
}
`;

const REGISTRATIONS: Readonly<Record<HookRuntime, Registration>> = {
  claude,
  codex,
  opencode: ownedFile('opencode', OPENCODE_MCP_PLUGIN),
  agy,
  pi: ownedFile('pi', PI_MCP_EXTENSION),
};

/** Applies the action and returns the state it leaves. */
export function manageMcpRegistration(
  action: 'install' | 'uninstall' | 'status',
  runtime: HookRuntime,
  deps: McpRegistrationDeps,
): McpRegistrationState {
  const registration = REGISTRATIONS[runtime];
  if (action !== 'status') registration[action](deps);
  return registration.status(deps);
}
