import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  HARNESS_INTEGRATION,
  HARNESS_LIFECYCLE,
  type HarnessIntegration,
  type HarnessLifecycleEvent,
  type SettingsHooksPipeline,
} from '@agent-lcars/telemetry';

import { writeFileAtomic } from '../atomic-file';
import { openclawStateDirectory } from '../openclaw-sessions';
import { CLAUDE_NOTICES_MOD } from './claude-notices-source';
import { HOOK_RUNTIMES, type HookRuntime, isHookRuntime } from './hook-payload';
import { OPENCLAW_PLUGIN_FILES } from './openclaw-plugin-source';
import {
  OPENCODE_NOTICES_MODULE,
  OPENCODE_TELEMETRY_PLUGIN,
  OPENCODE_TELEMETRY_PLUGIN_PACKAGE_JSON,
} from './opencode-plugin-source';
import { PI_EXTENSION } from './pi-extension-source';

/**
 * `lcars integration install|uninstall|status <runtime>`: the self-installing
 * hook integration borrowed from herdr (docs/hooks-telemetry-design.md §4.7).
 *
 * The settings entry is a constant launcher stub: Codex hashes the hook
 * entry for trust, not the script it launches, so behavior changes ship in the
 * `lcars` bundle. A new or changed user-level Codex entry stops every
 * interactive start until a person reviews it, so new ones are `managed` and
 * Homelab installs them; this installer never writes trust decisions. The settings
 * command owns the fail-open boundary; the stub replaces itself with lcars.
 * New ordinary hooks pass stdin directly. The event-less SessionEnd command
 * retains its buffered handoff, including for already-loaded old commands.
 */
export const INTEGRATION_VERSION = 3;

type HookEntrySpec = HarnessLifecycleEvent;

/** Runtimes that register hooks as entries in a settings file. OpenCode and
 *  Pi instead load code from a directory; see their functions below. */
type SettingsRuntime = SettingsHooksPipeline;

interface ResolvedTarget {
  readonly settingsPath: string;
  readonly stubPath: string;
  /** How the hook entry names the stub: `$HOME/...` for the default config
   *  directory (one constant string across hosts, so Codex trusts it once),
   *  otherwise the absolute path. */
  readonly stubRef: string;
}

export function resolveTarget(
  runtime: SettingsRuntime,
  homeDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedTarget {
  const target = HARNESS_INTEGRATION[runtime];
  const relocated = env[target.configDirEnv]?.trim();
  if (relocated && /["`$\\]/u.test(relocated)) {
    // The path is embedded in a double-quoted shell command.
    throw new Error(`${target.configDirEnv} contains a shell-unsafe character`);
  }
  const configDir =
    relocated || path.join(homeDirectory, target.defaultConfigDir);
  return {
    settingsPath: path.join(configDir, target.settingsFile),
    stubPath: path.join(configDir, target.stubFile),
    stubRef: relocated
      ? path.join(relocated, target.stubFile)
      : `$HOME/${path.join(target.defaultConfigDir, target.stubFile)}`,
  };
}

export function stubCommand(
  runtime: SettingsRuntime,
  event: string,
  stubRef = `$HOME/${path.join(HARNESS_INTEGRATION[runtime].defaultConfigDir, HARNESS_INTEGRATION[runtime].stubFile)}`,
): string {
  if (runtime === 'agy') {
    return `[ -x "${stubRef}" ] && sh "${stubRef}" agy ${event} || printf '{}\\n'`;
  }
  if (event === 'notice') {
    return `[ -x "${stubRef}" ] && sh "${stubRef}" ${runtime} notice || true`;
  }
  const argument =
    runtime === 'codex'
      ? event !== 'SessionEnd'
        ? ` ${event}`
        : ''
      : event === 'StopFailure'
        ? ` ${event}`
        : '';
  return `[ -x "${stubRef}" ] && sh "${stubRef}" ${runtime}${argument} || true`;
}

/** Current commands plus the previous event-less command, for managed-entry migration. */
const OUR_COMMAND_RE =
  /^\[ -x "([^"]+\/lcars-hook\.sh)" \] && sh "\1" (claude(?: (?:notice|StopFailure))?|codex(?: (?:notice|SessionStart|UserPromptSubmit|PostToolUse|Stop|SubagentStop|Interrupt|PermissionRequest))?|agy (?:SessionStart|PreInvocation|PostToolUse|Stop)) \|\| (?:true|printf '\{\}\\n')$/u;

export function stubScript(runtime: SettingsRuntime): string {
  return [
    '#!/bin/sh',
    '# installed by lcars',
    '# managed by lcars; `lcars integration install` overwrites this file.',
    '# add custom hooks beside this file instead of editing it.',
    `# LCARS_INTEGRATION_ID=${runtime}`,
    `# LCARS_INTEGRATION_VERSION=${INTEGRATION_VERSION}`,
    '',
    'set -u',
    `runtime="\${1:-${runtime}}"`,
    ...(runtime === 'agy' ? ['event="${2:-}"'] : []),
    'if command -v lcars >/dev/null 2>&1; then',
    '  lcars_bin=lcars',
    'elif [ -x "$HOME/.local/bin/lcars" ]; then',
    '  lcars_bin="$HOME/.local/bin/lcars"',
    'else',
    ...(runtime === 'agy' ? ["  printf '{}\\n'"] : []),
    '  exit 0',
    'fi',
    ...(runtime !== 'agy'
      ? [
          'if [ "${2:-}" = notice ]; then',
          '  [ -z "${LCARS_RUN_ID:-}" ] || exit 0',
          '  exec "$lcars_bin" hook notice 2>/dev/null',
          'fi',
        ]
      : []),
    ...(runtime !== 'agy'
      ? [
          runtime === 'codex'
            ? 'if [ "${2:-SessionEnd}" = SessionEnd ]; then'
            : 'if [ "${2:-}" = StopFailure ]; then',
          'input="$(mktemp "${TMPDIR:-/tmp}/lcars-hook.XXXXXX")" || exit 0',
          'trap \'rm -f "$input"\' EXIT HUP INT TERM',
          'cat >"$input" 2>/dev/null || exit 0',
          ...detachedHandoff(
            runtime === 'codex' ? 'SessionEnd' : 'StopFailure',
          ),
          'exec <"$input"',
          'rm -f "$input"',
          'trap - EXIT HUP INT TERM',
          'fi',
        ]
      : []),
    runtime === 'agy'
      ? 'out="$("$lcars_bin" hook "$runtime" "$event" 2>/dev/null)"; if [ -n "$out" ]; then printf \'%s\\n\' "$out"; else printf \'{}\\n\'; fi'
      : 'exec "$lcars_bin" hook "$runtime" >/dev/null 2>&1',
    '',
  ].join('\n');
}

/** Directory, under the hook state root, holding the payloads a
 *  detached client has not finished with. The runner's drain waits for it to
 *  empty before fencing (runtime/hook-telemetry-bootstrap.sh). */
export const HOOK_INFLIGHT_DIRECTORY = 'hook-inflight';

/**
 * Codex kills a SessionEnd hook after 3 s whatever its `timeout`. Starting
 * node and reducing the rollout can take longer on a slow host (the arm64
 * image smoke under QEMU took ~3 s per hook and lost the end, #2827), so the
 * stub returns at once and a detached client records the end. The payload
 * waits in `hook-inflight/` until that client is done with it, so the
 * runner's drain cannot fence it away. A match only changes where the
 * payload is handled; `lcars hook` still parses it properly. Escaped quotes
 * inside model text cannot match the unescaped key pattern.
 *
 * Claude Code does not wait for StopFailure hooks at all: `claude -p` exits
 * and kills them, so its failed turns take the same way out.
 */
const detachedHandoff = (event: string): readonly string[] => [
  `if grep -q '"hook_event_name"[[:space:]]*:[[:space:]]*"${event}"' "$input" 2>/dev/null &&`,
  `  inflight="\${HOME:-}/${path.posix.join('.local', 'state', 'agent-lcars', HOOK_INFLIGHT_DIRECTORY)}" &&`,
  '  [ -n "${HOME:-}" ] && (umask 077 && mkdir -p "$inflight") 2>/dev/null &&',
  '  pending="$(mktemp "$inflight/end.XXXXXX" 2>/dev/null)"; then',
  // Without setsid (stock macOS) the child would stay in the hook's process
  // group, which Codex may kill with it; running in place is safer there.
  '  if command -v setsid >/dev/null 2>&1 && cat "$input" >"$pending" 2>/dev/null; then',
  '    setsid sh -c \'"$1" hook "$2" <"$3" >/dev/null 2>&1; rm -f "$3"\' lcars-hook-end \\',
  '      "$lcars_bin" "$runtime" "$pending" </dev/null >/dev/null 2>&1 &',
  '    exit 0',
  '  fi',
  '  rm -f "$pending"',
  'fi',
];

export interface IntegrationDependencies {
  homeDirectory?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

export interface IntegrationStatus {
  readonly runtime: HookRuntime;
  readonly stubInstalled: boolean;
  readonly stubVersion?: number;
  readonly stubCurrent: boolean;
  /** How many of the expected hook events carry our entry. */
  readonly entriesPresent: number;
  readonly entriesExpected: number;
  /** Managed entries beyond one per event; any makes the integration not
   *  current, since each copy runs the hook again. */
  readonly duplicateEntries: number;
  /** Claude Code only: the event notice mod is the one this CLI installs. */
  readonly noticesCurrent?: boolean;
  readonly installed: boolean;
}

export const INTEGRATION_CLI_USAGE = `usage: lcars integration (install|uninstall|status) (${HOOK_RUNTIMES.join('|')}|all)
       lcars integration managed codex`;

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readSettings(filePath: string): JsonRecord {
  let raw: string;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch {
    return {};
  }
  if (raw.trim() === '') return {};
  const parsed: unknown = JSON.parse(raw);
  if (!isRecord(parsed)) {
    throw new Error(`${filePath} is not a JSON object`);
  }
  return parsed;
}

/** Mode for a settings file: keep what the runtime already chose for it,
 *  otherwise owner-only, since these files can carry environment values. */
function settingsMode(filePath: string): number {
  try {
    return fs.statSync(filePath).mode & 0o777;
  } catch {
    return 0o600;
  }
}

function writeAtomically(target: string, body: string, mode: number): void {
  // Write through a symlink rather than replacing it with a regular file.
  let filePath = target;
  try {
    filePath = fs.realpathSync(target);
  } catch {
    // Not there yet.
  }
  // writeFileAtomic creates an owner-only parent: the stub is executed by
  // the owner's agent, and a directory anyone else could write to would let
  // them replace it.
  writeFileAtomic(filePath, body, mode);
}

function hookIsOurs(hook: unknown): boolean {
  return (
    isRecord(hook) &&
    typeof hook['command'] === 'string' &&
    OUR_COMMAND_RE.test(hook['command'])
  );
}

function groupIsOurs(group: unknown): boolean {
  return (
    isRecord(group) &&
    Array.isArray(group['hooks']) &&
    group['hooks'].some(hookIsOurs)
  );
}

function groupIsEmpty(group: unknown): boolean {
  return (
    isRecord(group) &&
    Array.isArray(group['hooks']) &&
    group['hooks'].length === 0
  );
}

function expectedHandlers(
  runtime: SettingsRuntime,
  spec: HookEntrySpec,
  stubRef: string,
): JsonRecord[] {
  const telemetry = {
    type: 'command',
    command: stubCommand(runtime, spec.native, stubRef),
    ...(spec.async && { async: true }),
    ...(spec.timeout !== undefined && { timeout: spec.timeout }),
  };
  if (spec.native !== 'PostToolUse' || runtime === 'agy') return [telemetry];
  // A background hook can finish after the last model request of a turn.
  // Keep notice delivery synchronous and telemetry off the critical path.
  return [
    telemetry,
    {
      type: 'command',
      command: stubCommand(runtime, 'notice', stubRef),
      timeout: 5,
    },
  ];
}

/** Removes our hook entries from every group of every event, keeping any
 *  foreign entries that share a group; drops groups and events that end up
 *  empty. Returns how many of our entries were removed. */
function stripOurHooks(hooks: JsonRecord): number {
  let removed = 0;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    const kept: unknown[] = [];
    for (const group of groups) {
      if (!isRecord(group) || !Array.isArray(group['hooks'])) {
        kept.push(group);
        continue;
      }
      const foreign = group['hooks'].filter((hook) => !hookIsOurs(hook));
      removed += group['hooks'].length - foreign.length;
      if (foreign.length > 0) {
        kept.push(
          foreign.length === group['hooks'].length
            ? group
            : { ...group, hooks: foreign },
        );
      }
    }
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
  return removed;
}

/** Removes our entries from the events install does not register. Codex keeps
 *  its trust by position, so a group left empty stays while a later one
 *  follows it. Only another tool's hook behind ours in one group has to move,
 *  and `report` names its event. */
function retireOurHooks(
  hooks: JsonRecord,
  registered: ReadonlySet<string>,
  report: (line: string) => void,
): void {
  for (const [event, groups] of Object.entries(hooks)) {
    if (registered.has(event) || !Array.isArray(groups)) continue;
    if (!groups.some(groupIsOurs)) continue;
    const kept = groups.map((group: unknown) => {
      if (!groupIsOurs(group)) return group;
      const record = group as JsonRecord;
      const entries = record['hooks'] as unknown[];
      const foreign = entries.filter((hook) => !hookIsOurs(hook));
      if (foreign.some((hook, index) => entries[index] !== hook))
        report(
          `${event}: another tool's hook moves up because it follows the LCARS entry being removed. Codex asks for one review of it.`,
        );
      return { ...record, hooks: foreign };
    });
    while (kept.length > 0 && groupIsEmpty(kept.at(-1))) kept.pop();
    if (kept.length === 0) delete hooks[event];
    else hooks[event] = kept;
  }
}

/** Installs the expected managed handlers for the event. The first group carrying
 *  one keeps it, refreshed in place (with any foreign hooks sharing that
 *  group and the group's position, so a file another tool also manages is
 *  not reordered on every install). Later groups lose our entries, and a
 *  group left with no foreign hook is dropped, as `stripOurHooks` does: a
 *  second copy would run the hook twice (#3168). Without any, a fresh group
 *  is appended. */
function placeOurGroup(
  hooks: JsonRecord,
  event: string,
  handlers: JsonRecord[],
): void {
  const groups: unknown[] = [];
  let found = false;
  for (const existing of Array.isArray(hooks[event])
    ? (hooks[event] as unknown[])
    : []) {
    if (!groupIsOurs(existing)) {
      groups.push(existing);
      continue;
    }
    const record = existing as JsonRecord;
    const entries = record['hooks'] as unknown[];
    if (found) {
      const foreign = entries.filter((hook) => !hookIsOurs(hook));
      if (foreign.length > 0) groups.push({ ...record, hooks: foreign });
      continue;
    }
    found = true;
    const first = entries.findIndex(hookIsOurs);
    groups.push({
      ...record,
      hooks: [
        ...entries.slice(0, first),
        ...handlers,
        ...entries.slice(first + 1).filter((hook) => !hookIsOurs(hook)),
      ],
    });
  }
  if (!found) groups.push({ hooks: handlers });
  hooks[event] = groups;
}

/** The events `lcars integration install` registers for the user. */
function userEvents(runtime: SettingsRuntime): readonly HookEntrySpec[] {
  return HARNESS_LIFECYCLE[runtime].events.filter((spec) => !spec.managed);
}

/** The whole root-owned hooks file for the runtime's `managed` events, or
 *  undefined when it has none. Homelab installs exactly this text. */
export function managedHooksFile(runtime: HookRuntime): string | undefined {
  const target: HarnessIntegration = HARNESS_INTEGRATION[runtime];
  if (target.mechanism !== 'settings-hooks' || !target.managedSettingsFile)
    return undefined;
  const settingsRuntime = runtime as SettingsRuntime;
  // One file serves every account, so each account's own directory is resolved
  // when the hook runs.
  const stubRef = `\${${target.configDirEnv}:-$HOME/${target.defaultConfigDir}}/${target.stubFile}`;
  const hooks: JsonRecord = {};
  for (const spec of HARNESS_LIFECYCLE[runtime].events) {
    if (spec.managed)
      hooks[spec.native] = [
        { hooks: expectedHandlers(settingsRuntime, spec, stubRef) },
      ];
  }
  return `${JSON.stringify({ [target.settingsKey]: hooks }, null, 2)}\n`;
}

/** How the host's managed hooks file compares with this CLI's. */
export function managedHooksState(
  runtime: HookRuntime,
  file?: string,
): 'current' | 'missing' | 'different' | undefined {
  const expected = managedHooksFile(runtime);
  if (expected === undefined) return undefined;
  const target: HarnessIntegration = HARNESS_INTEGRATION[runtime];
  const installed = readOptionalUtf8(
    (file ??
      (target.mechanism === 'settings-hooks' && target.managedSettingsFile)) ||
      '',
  );
  if (installed === undefined) return 'missing';
  return installed === expected ? 'current' : 'different';
}

function stubVersionOf(script: string | undefined): number | undefined {
  const match = script?.match(/^# LCARS_INTEGRATION_VERSION=(\d+)$/m);
  return match ? Number(match[1]) : undefined;
}

function agyManagedHooksForEvent(
  hookSet: JsonRecord,
  event: string,
): unknown[] {
  const entries = hookSet[event];
  if (!Array.isArray(entries)) return [];
  if (event === 'PostToolUse' || event === 'PreToolUse') {
    return entries.flatMap((group) =>
      isRecord(group) && Array.isArray(group['hooks'])
        ? group['hooks'].filter(hookIsOurs)
        : [],
    );
  }
  return entries.filter(hookIsOurs);
}

/** The mod that attaches Claude Code sessions for event notices. Claude Code
 *  loads every mod in its `skills` directory. */
function claudeNoticesDir(resolved: ResolvedTarget): string {
  return path.join(
    path.dirname(resolved.settingsPath),
    'skills',
    'lcars-notices',
  );
}

/** Removes the files install wrote, then the directories that leaves empty. */
function removeClaudeNotices(dir: string): void {
  const files = Object.keys(CLAUDE_NOTICES_MOD);
  for (const file of files) fs.rmSync(path.join(dir, file), { force: true });
  for (const parent of [...new Set(files.map((f) => path.dirname(f))), '.']) {
    try {
      fs.rmdirSync(path.join(dir, parent));
    } catch {
      // Already absent or holds foreign files.
    }
  }
}

function claudeNoticesCurrent(resolved: ResolvedTarget): boolean {
  return Object.entries(CLAUDE_NOTICES_MOD).every(
    ([file, body]) =>
      readOptionalUtf8(path.join(claudeNoticesDir(resolved), file)) === body,
  );
}

function settingsIntegrationStatus(
  runtime: SettingsRuntime,
  homeDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): IntegrationStatus {
  const target = HARNESS_INTEGRATION[runtime];
  const entries = userEvents(runtime);
  const resolved = resolveTarget(runtime, homeDirectory, env);
  let script: string | undefined;
  try {
    script = fs.readFileSync(resolved.stubPath, 'utf8');
  } catch {
    script = undefined;
  }
  const stubVersion = stubVersionOf(script);
  const stubCurrent = script === stubScript(runtime);
  let entriesPresent = 0;
  let entriesCurrent = 0;
  let duplicateEntries = 0;
  let staleEntries = 0;
  try {
    const settings = readSettings(resolved.settingsPath);
    const hooksKey = target.settingsKey;
    const hooks = isRecord(settings[hooksKey]) ? settings[hooksKey] : {};
    for (const spec of entries) {
      let managedHooks: unknown[];
      if (runtime === 'agy') {
        managedHooks = agyManagedHooksForEvent(hooks, spec.native);
      } else {
        const groups = hooks[spec.native];
        if (!Array.isArray(groups)) continue;
        managedHooks = groups.flatMap((group) =>
          isRecord(group) && Array.isArray(group['hooks'])
            ? group['hooks'].filter(hookIsOurs)
            : [],
        );
      }
      if (managedHooks.length === 0) continue;
      entriesPresent++;
      const expected = expectedHandlers(runtime, spec, resolved.stubRef);
      const commands = new Set(
        managedHooks.filter(isRecord).map((hook) => hook['command']),
      );
      duplicateEntries += Math.max(
        managedHooks.length - commands.size,
        managedHooks.length - expected.length,
      );
      if (
        managedHooks.length === expected.length &&
        expected.every((handler) =>
          managedHooks.some(
            (hook) =>
              isRecord(hook) &&
              hook['type'] === handler['type'] &&
              hook['command'] === handler['command'] &&
              (hook['async'] === undefined ? false : hook['async']) ===
                (handler['async'] ?? false) &&
              hook['timeout'] === handler['timeout'],
          ),
        )
      )
        entriesCurrent++;
    }
    // The host's managed file registers these; a user copy left by an earlier
    // CLI runs the hook again, or stops Codex to have it reviewed.
    for (const spec of HARNESS_LIFECYCLE[runtime].events) {
      const groups = hooks[spec.native];
      if (!spec.managed || !Array.isArray(groups)) continue;
      staleEntries += groups.flatMap((group) =>
        groupIsOurs(group)
          ? ((group as JsonRecord)['hooks'] as unknown[]).filter(hookIsOurs)
          : [],
      ).length;
    }
  } catch {
    entriesPresent = 0;
    entriesCurrent = 0;
    duplicateEntries = 0;
  }
  const noticesCurrent =
    runtime === 'claude' ? claudeNoticesCurrent(resolved) : undefined;
  return {
    runtime,
    stubInstalled: script !== undefined,
    ...(stubVersion !== undefined && { stubVersion }),
    stubCurrent,
    entriesPresent,
    entriesExpected: entries.length,
    duplicateEntries: duplicateEntries + staleEntries,
    ...(noticesCurrent !== undefined && { noticesCurrent }),
    installed:
      stubCurrent &&
      entriesCurrent === entries.length &&
      staleEntries === 0 &&
      noticesCurrent !== false,
  };
}

function settingsInstallIntegration(
  runtime: SettingsRuntime,
  homeDirectory: string,
  env: NodeJS.ProcessEnv,
  report: (line: string) => void,
): IntegrationStatus {
  const entries = userEvents(runtime);
  const resolved = resolveTarget(runtime, homeDirectory, env);
  writeAtomically(resolved.stubPath, stubScript(runtime), 0o700);
  if (runtime === 'claude') {
    for (const [file, body] of Object.entries(CLAUDE_NOTICES_MOD))
      writeAtomically(path.join(claudeNoticesDir(resolved), file), body, 0o600);
  }
  const settingsPath = resolved.settingsPath;
  const settings = readSettings(settingsPath);
  if (runtime === 'agy') {
    const hookSet: JsonRecord = {};
    for (const spec of entries) {
      const handler: JsonRecord = {
        type: 'command',
        command: stubCommand(runtime, spec.native, resolved.stubRef),
        ...(spec.timeout !== undefined && { timeout: spec.timeout }),
      };
      hookSet[spec.native] =
        spec.native === 'PostToolUse' || spec.native === 'PreToolUse'
          ? [{ matcher: '*', hooks: [handler] }]
          : [handler];
    }
    settings['lcars'] = hookSet;
  } else {
    const hooks = isRecord(settings['hooks']) ? settings['hooks'] : {};
    for (const spec of entries) {
      placeOurGroup(
        hooks,
        spec.native,
        expectedHandlers(runtime, spec, resolved.stubRef),
      );
    }
    // Events we no longer install into lose only our entries.
    retireOurHooks(hooks, new Set(entries.map((spec) => spec.native)), report);
    settings['hooks'] = hooks;
  }
  writeAtomically(
    settingsPath,
    `${JSON.stringify(settings, null, 2)}\n`,
    settingsMode(settingsPath),
  );
  return settingsIntegrationStatus(runtime, homeDirectory, env);
}

function settingsUninstallIntegration(
  runtime: SettingsRuntime,
  homeDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): IntegrationStatus {
  const resolved = resolveTarget(runtime, homeDirectory, env);
  const settingsPath = resolved.settingsPath;
  let settings: JsonRecord | undefined;
  try {
    settings = readSettings(settingsPath);
  } catch {
    settings = undefined;
  }
  if (runtime === 'agy') {
    if (settings && isRecord(settings['lcars'])) {
      delete settings['lcars'];
      writeAtomically(
        settingsPath,
        `${JSON.stringify(settings, null, 2)}\n`,
        settingsMode(settingsPath),
      );
    }
  } else if (settings && isRecord(settings['hooks'])) {
    const hooks = settings['hooks'];
    if (stripOurHooks(hooks) > 0) {
      if (Object.keys(hooks).length === 0) delete settings['hooks'];
      writeAtomically(
        settingsPath,
        `${JSON.stringify(settings, null, 2)}\n`,
        settingsMode(settingsPath),
      );
    }
  }
  if (runtime === 'claude') removeClaudeNotices(claudeNoticesDir(resolved));
  try {
    fs.unlinkSync(resolved.stubPath);
  } catch {
    // Already absent.
  }
  return settingsIntegrationStatus(runtime, homeDirectory, env);
}

/** OpenCode's global plugin package directory, honoring XDG_CONFIG_HOME. */
export function opencodePluginDir(
  homeDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configHome =
    env['XDG_CONFIG_HOME']?.trim() || path.join(homeDirectory, '.config');
  return path.join(configHome, 'opencode', 'plugins', 'lcars-telemetry');
}

export function opencodePluginPath(
  homeDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return path.join(opencodePluginDir(homeDirectory, env), 'index.js');
}

// Earlier installs also wrote an OpenCode 1 entry point: `v1.js` in the plugin
// package and a one-line re-export in the flat `plugin/` directory. OpenCode 2
// fails to load the flat file and logs a warning on every start, so install
// and uninstall remove both. The flat file is removed only while it is still
// that exact re-export, never a file someone else wrote.
const RETIRED_OPENCODE_FLAT_PLUGIN =
  'export { default } from "../plugins/lcars-telemetry/v1.js";\n';

function removeRetiredOpencodeFiles(dir: string): void {
  const flat = path.join(dir, '..', '..', 'plugin', 'lcars-telemetry.js');
  if (readOptionalUtf8(flat) === RETIRED_OPENCODE_FLAT_PLUGIN) {
    fs.rmSync(flat, { force: true });
  }
  fs.rmSync(path.join(dir, 'v1.js'), { force: true });
}

function readOptionalUtf8(filePath: string): string | undefined {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function opencodeStatus(
  homeDirectory: string,
  env: NodeJS.ProcessEnv,
): IntegrationStatus {
  const dir = opencodePluginDir(homeDirectory, env);
  const plugin = readOptionalUtf8(path.join(dir, 'index.js'));
  const notices = readOptionalUtf8(path.join(dir, 'notices.js'));
  const pkg = readOptionalUtf8(path.join(dir, 'package.json'));
  const match = plugin?.match(/LCARS_INTEGRATION_VERSION=(\d+)/u);
  const stubInstalled = plugin !== undefined || pkg !== undefined;
  const current =
    plugin === OPENCODE_TELEMETRY_PLUGIN &&
    notices === OPENCODE_NOTICES_MODULE &&
    pkg === OPENCODE_TELEMETRY_PLUGIN_PACKAGE_JSON;
  return {
    runtime: 'opencode',
    stubInstalled,
    ...(match && { stubVersion: Number(match[1]) }),
    stubCurrent: current,
    entriesPresent: current ? 1 : 0,
    entriesExpected: 1,
    duplicateEntries: 0,
    installed: current,
  };
}

function piIntegration(
  home: string,
  env: NodeJS.ProcessEnv,
  action: 'status' | 'install' | 'uninstall',
): IntegrationStatus {
  const file = path.join(
    env['PI_CODING_AGENT_DIR'] || path.join(home, '.pi', 'agent'),
    'extensions',
    'lcars-telemetry.ts',
  );
  const previous = readOptionalUtf8(file);
  if (
    action !== 'status' &&
    previous !== undefined &&
    !previous.startsWith('// LCARS_INTEGRATION_VERSION=')
  )
    throw new Error('Unmanaged Pi extension at ' + file);
  if (action === 'install') writeAtomically(file, PI_EXTENSION, 0o600);
  if (action === 'uninstall' && previous !== undefined) fs.unlinkSync(file);
  const plugin = readOptionalUtf8(file);
  const match = plugin?.match(/^\/\/ LCARS_INTEGRATION_VERSION=(\d+)/u);
  const current = plugin === PI_EXTENSION;
  return {
    runtime: 'pi',
    stubInstalled: plugin !== undefined,
    ...(match && { stubVersion: Number(match[1]) }),
    stubCurrent: current,
    entriesPresent: current ? 1 : 0,
    entriesExpected: 1,
    duplicateEntries: 0,
    installed: current,
  };
}

function openclawStatus(dir: string): IntegrationStatus {
  const plugin = readOptionalUtf8(path.join(dir, 'index.js'));
  const match = plugin?.match(/^\/\/ LCARS_INTEGRATION_VERSION=(\d+)/u);
  const current = Object.entries(OPENCLAW_PLUGIN_FILES).every(
    ([name, source]) => readOptionalUtf8(path.join(dir, name)) === source,
  );
  return {
    runtime: 'openclaw',
    stubInstalled: plugin !== undefined,
    ...(match && { stubVersion: Number(match[1]) }),
    stubCurrent: current,
    entriesPresent: current ? 1 : 0,
    entriesExpected: 1,
    duplicateEntries: 0,
    installed: current,
  };
}

function openclawIntegration(
  home: string,
  env: NodeJS.ProcessEnv,
  action: 'status' | 'install' | 'uninstall',
): IntegrationStatus {
  const dir = path.join(
    openclawStateDirectory(env, home),
    'extensions/lcars-telemetry',
  );
  if (action === 'install')
    for (const [name, source] of Object.entries(OPENCLAW_PLUGIN_FILES))
      writeAtomically(path.join(dir, name), source, 0o600);
  if (action === 'uninstall')
    for (const name of Object.keys(OPENCLAW_PLUGIN_FILES))
      fs.rmSync(path.join(dir, name), { force: true });
  return openclawStatus(dir);
}

export function integrationStatus(
  runtime: HookRuntime,
  homeDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): IntegrationStatus {
  if (runtime === 'pi') return piIntegration(homeDirectory, env, 'status');
  if (runtime === 'openclaw')
    return openclawIntegration(homeDirectory, env, 'status');
  return runtime === 'opencode'
    ? opencodeStatus(homeDirectory, env)
    : settingsIntegrationStatus(runtime, homeDirectory, env);
}

export function installIntegration(
  runtime: HookRuntime,
  homeDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
  report: (line: string) => void = () => undefined,
): IntegrationStatus {
  if (runtime === 'pi') return piIntegration(homeDirectory, env, 'install');
  if (runtime === 'openclaw')
    return openclawIntegration(homeDirectory, env, 'install');
  if (runtime !== 'opencode') {
    return settingsInstallIntegration(runtime, homeDirectory, env, report);
  }
  // OpenCode discovers folder packages under plugins/.
  const dir = opencodePluginDir(homeDirectory, env);
  writeAtomically(
    path.join(dir, 'package.json'),
    OPENCODE_TELEMETRY_PLUGIN_PACKAGE_JSON,
    0o600,
  );
  writeAtomically(path.join(dir, 'notices.js'), OPENCODE_NOTICES_MODULE, 0o600);
  writeAtomically(path.join(dir, 'index.js'), OPENCODE_TELEMETRY_PLUGIN, 0o600);
  removeRetiredOpencodeFiles(dir);
  return opencodeStatus(homeDirectory, env);
}

export function uninstallIntegration(
  runtime: HookRuntime,
  homeDirectory: string,
  env: NodeJS.ProcessEnv = process.env,
): IntegrationStatus {
  if (runtime === 'pi') return piIntegration(homeDirectory, env, 'uninstall');
  if (runtime === 'openclaw')
    return openclawIntegration(homeDirectory, env, 'uninstall');
  if (runtime !== 'opencode') {
    return settingsUninstallIntegration(runtime, homeDirectory, env);
  }
  const dir = opencodePluginDir(homeDirectory, env);
  // Disable the active plugin first; a retired file that cannot be removed
  // (for example a read-only directory) must not keep telemetry running.
  for (const file of ['index.js', 'notices.js', 'package.json']) {
    try {
      fs.unlinkSync(path.join(dir, file));
    } catch {
      // Already absent.
    }
  }
  let retiredFailure: unknown;
  try {
    removeRetiredOpencodeFiles(dir);
  } catch (error) {
    retiredFailure = error;
  }
  try {
    fs.rmdirSync(dir);
  } catch {
    // Already absent or holds foreign files.
  }
  if (retiredFailure !== undefined) {
    throw retiredFailure;
  }
  return opencodeStatus(homeDirectory, env);
}

function formatStatus(status: IntegrationStatus): string {
  if (HARNESS_INTEGRATION[status.runtime].mechanism !== 'settings-hooks') {
    const plugin = status.stubInstalled
      ? `plugin v${status.stubVersion ?? '?'}${status.stubCurrent ? '' : ' (outdated)'}`
      : 'plugin missing';
    return `${status.runtime}: ${status.installed ? 'installed' : 'not installed'} (${plugin})`;
  }
  const stub = status.stubInstalled
    ? `stub v${status.stubVersion ?? '?'}${status.stubCurrent ? '' : ' (outdated)'}`
    : 'stub missing';
  const duplicates =
    status.duplicateEntries > 0
      ? `, ${status.duplicateEntries} duplicate${status.duplicateEntries === 1 ? '' : 's'}`
      : '';
  const managed = managedHooksState(status.runtime);
  return `${status.runtime}: ${status.installed ? 'installed' : 'not installed'} (${stub}, ${status.entriesPresent}/${status.entriesExpected} hook entries${duplicates}${status.noticesCurrent === false ? ', notices mod missing or outdated' : ''}${managed ? `, managed hooks ${managed}` : ''})`;
}

/** Returns the process exit code. Unlike `lcars hook`, this is an operator
 *  command, so it reports on stdout and fails loudly. */
export function executeIntegrationCommand(
  argv: readonly string[],
  dependencies: IntegrationDependencies = {},
): number {
  const home = dependencies.homeDirectory ?? os.homedir();
  const env = dependencies.env ?? process.env;
  const stdout =
    dependencies.stdout ?? ((line) => process.stdout.write(`${line}\n`));
  const stderr =
    dependencies.stderr ?? ((line) => process.stderr.write(`${line}\n`));
  const [action, runtimeArg] = argv;
  if (action === 'managed' && argv.length === 2 && isHookRuntime(runtimeArg)) {
    const file = managedHooksFile(runtimeArg);
    if (file !== undefined) {
      stdout(file.trimEnd());
      return 0;
    }
  }
  const runtimes: HookRuntime[] = isHookRuntime(runtimeArg)
    ? [runtimeArg]
    : runtimeArg === 'all'
      ? HOOK_RUNTIMES.filter(
          (runtime) =>
            runtime !== 'openclaw' ||
            fs.existsSync(openclawStateDirectory(env, home)),
        )
      : [];
  if (
    (action !== 'install' && action !== 'uninstall' && action !== 'status') ||
    runtimes.length === 0 ||
    argv.length > 2
  ) {
    stderr(INTEGRATION_CLI_USAGE);
    return 1;
  }
  let exitCode = 0;
  for (const runtime of runtimes) {
    try {
      const status =
        action === 'install'
          ? installIntegration(runtime, home, env, (line) =>
              stderr(`${runtime}: ${line}`),
            )
          : action === 'uninstall'
            ? uninstallIntegration(runtime, home, env)
            : integrationStatus(runtime, home, env);
      stdout(formatStatus(status));
      if (action === 'status' && !status.installed) exitCode = 1;
    } catch (error) {
      stderr(`${runtime}: ${action} failed: ${(error as Error).message}`);
      exitCode = 1;
    }
  }
  return exitCode;
}
