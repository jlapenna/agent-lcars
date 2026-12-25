import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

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
  /** Present, but not what this version writes. */
  | 'outdated'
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

/** Keeps a symlinked file a symlink, and an existing file its mode. */
function write(file: string, body: string): void {
  if (!fs.existsSync(file)) return writeFileAtomic(file, body);
  const target = fs.realpathSync(file);
  writeFileAtomic(target, body, fs.statSync(target).mode & 0o777);
}

function configDirectory(
  deps: McpRegistrationDeps,
  variable: string,
  ...fallback: string[]
): string {
  return (
    deps.env[variable]?.trim() || path.join(deps.homeDirectory, ...fallback)
  );
}

function stateOf(
  entry: unknown,
  expected: JsonRecord,
): 'registered' | 'missing' | 'outdated' {
  if (entry === undefined) return 'missing';
  return isRecord(entry) &&
    Object.entries(expected).every(([key, value]) =>
      isDeepStrictEqual(entry[key], value),
    )
    ? 'registered'
    : 'outdated';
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

function claudeState(deps: McpRegistrationDeps): McpRegistrationState {
  const servers = readJson(claudeStateFile(deps))['mcpServers'];
  const state = stateOf(
    isRecord(servers) ? servers[SERVER] : undefined,
    CLAUDE_ENTRY,
  );
  return state === 'registered' || claudeProgram(deps) ? state : 'unavailable';
}

function runClaude(deps: McpRegistrationDeps, args: readonly string[]): void {
  const program = claudeProgram(deps);
  if (!program) throw new Error('claude is not installed');
  const result = spawnSync(program, ['mcp', ...args], {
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

const claude: Registration = {
  status: claudeState,
  install(deps) {
    const state = claudeState(deps);
    if (state === 'registered' || state === 'unavailable') return;
    // `add-json` refuses to replace an entry.
    if (state === 'outdated') runClaude(deps, ['remove', '-s', 'user', SERVER]);
    runClaude(deps, [
      'add-json',
      '-s',
      'user',
      SERVER,
      JSON.stringify(CLAUDE_ENTRY),
    ]);
  },
  uninstall(deps) {
    const servers = readJson(claudeStateFile(deps))['mcpServers'];
    if (isRecord(servers) && servers[SERVER] !== undefined)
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

function codexConfigFile(deps: McpRegistrationDeps): string {
  return path.join(
    configDirectory(deps, 'CODEX_HOME', '.codex'),
    'config.toml',
  );
}

function codexServers(source: string): JsonRecord {
  const servers = parseToml(source)['mcp_servers'];
  return isRecord(servers) ? servers : {};
}

/** The file without its LCARS server, for proving an edit changed no more. */
function codexRemainder(source: string): JsonRecord {
  const config = parseToml(source) as JsonRecord;
  const servers = config['mcp_servers'];
  if (isRecord(servers)) {
    delete servers[SERVER];
    if (Object.keys(servers).length === 0) delete config['mcp_servers'];
  }
  return config;
}

const TABLE_HEADER = /^\s*\[/u;
const SERVER_TABLE = /^\s*\[mcp_servers\.(?:lcars|"lcars")\]\s*(?:#.*)?$/u;
const SERVER_SUBTABLE = /^\s*\[mcp_servers\.(?:lcars|"lcars")\./u;

/** Replaces the server's table, or with no entry removes it and its
 *  subtables. Subtables hold Codex's saved per-tool approvals. */
function editCodexConfig(
  source: string,
  entry: JsonRecord | undefined,
): string {
  const lines = source.split('\n');
  const output: string[] = [];
  const table = entry
    ? [`[mcp_servers.${SERVER}]`, ...stringifyToml(entry).trimEnd().split('\n')]
    : [];
  let placed = false;
  for (let index = 0; index < lines.length;) {
    const line = lines[index] as string;
    const ours = SERVER_TABLE.test(line);
    if (!ours && (entry || !SERVER_SUBTABLE.test(line))) {
      output.push(line);
      index++;
      continue;
    }
    index++;
    while (index < lines.length && !TABLE_HEADER.test(lines[index] as string))
      index++;
    if (ours && entry) {
      output.push(...table, ...(index < lines.length ? [''] : []));
      placed = true;
    }
  }
  let edited = output.join('\n');
  if (entry && !placed)
    edited = `${edited.trimEnd()}${edited.trim() ? '\n\n' : ''}${table.join('\n')}`;
  edited = `${edited.trimEnd()}\n`;

  let intact: boolean;
  try {
    intact =
      isDeepStrictEqual(codexRemainder(source), codexRemainder(edited)) &&
      stateOf(codexServers(edited)[SERVER], entry ?? {}) ===
        (entry ? 'registered' : 'missing');
  } catch {
    intact = false;
  }
  if (!intact)
    throw new Error(
      `the ${SERVER} server in config.toml is not a plain [mcp_servers.${SERVER}] table; edit it by hand`,
    );
  return edited;
}

const codex: Registration = {
  status: (deps) =>
    stateOf(
      codexServers(readOptional(codexConfigFile(deps)) ?? '')[SERVER],
      codexEntry(),
    ),
  install(deps) {
    const file = codexConfigFile(deps);
    const source = readOptional(file) ?? '';
    const existing = codexServers(source)[SERVER];
    if (stateOf(existing, codexEntry()) === 'registered') return;
    const kept = Object.fromEntries(
      Object.entries(isRecord(existing) ? existing : {}).filter(
        ([, value]) => !isRecord(value),
      ),
    );
    write(file, editCodexConfig(source, { ...kept, ...codexEntry() }));
  },
  uninstall(deps) {
    const file = codexConfigFile(deps);
    const source = readOptional(file);
    if (source !== undefined && codexServers(source)[SERVER] !== undefined)
      write(file, editCodexConfig(source, undefined));
  },
};

// --- Antigravity: one key in its MCP file.

function agyEntry(): JsonRecord {
  const [command, ...args] = launchCommand('agy');
  return { command, args };
}

function agyConfigFile(deps: McpRegistrationDeps): string {
  return path.join(
    configDirectory(deps, 'ANTIGRAVITY_CONFIG_DIR', '.gemini', 'config'),
    'mcp_config.json',
  );
}

function agyServers(config: JsonRecord): JsonRecord {
  return isRecord(config['mcpServers']) ? config['mcpServers'] : {};
}

const agy: Registration = {
  status: (deps) =>
    stateOf(agyServers(readJson(agyConfigFile(deps)))[SERVER], agyEntry()),
  install(deps) {
    const file = agyConfigFile(deps);
    const config = readJson(file);
    const servers = agyServers(config);
    const existing = servers[SERVER];
    if (stateOf(existing, agyEntry()) === 'registered') return;
    servers[SERVER] = {
      ...(isRecord(existing) ? existing : {}),
      ...agyEntry(),
    };
    config['mcpServers'] = servers;
    write(file, `${JSON.stringify(config, null, 2)}\n`);
  },
  uninstall(deps) {
    const file = agyConfigFile(deps);
    const config = readJson(file);
    const servers = agyServers(config);
    if (servers[SERVER] === undefined) return;
    delete servers[SERVER];
    write(file, `${JSON.stringify(config, null, 2)}\n`);
  },
};

// --- OpenCode and Pi: code the harness loads, one file LCARS owns.

const OWNED_FILE_MARKER = '// installed by lcars';

function ownedFile(
  body: string,
  locate: (deps: McpRegistrationDeps) => string,
): Registration {
  const refuseForeign = (file: string) => {
    const current = readOptional(file);
    if (current !== undefined && !current.startsWith(OWNED_FILE_MARKER))
      throw new Error(`${file} was not installed by lcars`);
    return current;
  };
  return {
    status(deps) {
      const current = readOptional(locate(deps));
      if (current === undefined) return 'missing';
      return current === body ? 'registered' : 'outdated';
    },
    install(deps) {
      const file = locate(deps);
      if (refuseForeign(file) !== body) write(file, body);
    },
    uninstall(deps) {
      const file = locate(deps);
      if (refuseForeign(file) !== undefined) fs.unlinkSync(file);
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
  opencode: ownedFile(OPENCODE_MCP_PLUGIN, (deps) =>
    path.join(
      configDirectory(deps, 'XDG_CONFIG_HOME', '.config'),
      'opencode',
      'plugins',
      'lcars-mcp.js',
    ),
  ),
  agy,
  pi: ownedFile(PI_MCP_EXTENSION, (deps) =>
    path.join(
      configDirectory(deps, 'PI_CODING_AGENT_DIR', '.pi', 'agent'),
      'extensions',
      'lcars-mcp.ts',
    ),
  ),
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
