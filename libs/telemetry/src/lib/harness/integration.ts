import { type HostHarness } from './host-harness';

interface HarnessConfigDirectory {
  /** Environment variable that relocates the configuration directory. */
  readonly configDirEnv: string;
  /** Configuration directory relative to `$HOME` when that is unset. */
  readonly defaultConfigDir: string;
}

/** Hook entries in a settings file, each running the LCARS launcher stub. */
export interface SettingsHooksIntegration extends HarnessConfigDirectory {
  readonly mechanism: 'settings-hooks';
  /** File holding the hook entries, relative to the config directory. */
  readonly settingsFile: string;
  /** Top-level key in that file under which LCARS writes its entries. */
  readonly settingsKey: string;
  /** Launcher stub, relative to the config directory. */
  readonly stubFile: string;
  /** Absolute path of the root-owned file that registers `managed` events. */
  readonly managedSettingsFile?: string;
}

/** Code the harness loads in its own process. */
export interface LoadedCodeIntegration extends HarnessConfigDirectory {
  readonly mechanism: 'plugin' | 'extension';
  /** Entry file, relative to the config directory. */
  readonly entryFile: string;
}

export type HarnessIntegration =
  SettingsHooksIntegration | LoadedCodeIntegration;

/** What `lcars integration install` writes. Paths use `/` separators. */
export const HARNESS_INTEGRATION = {
  claude: {
    mechanism: 'settings-hooks',
    configDirEnv: 'CLAUDE_CONFIG_DIR',
    defaultConfigDir: '.claude',
    settingsFile: 'settings.json',
    settingsKey: 'hooks',
    stubFile: 'hooks/lcars-hook.sh',
  },
  codex: {
    mechanism: 'settings-hooks',
    configDirEnv: 'CODEX_HOME',
    defaultConfigDir: '.codex',
    settingsFile: 'hooks.json',
    settingsKey: 'hooks',
    stubFile: 'lcars-hook.sh',
    managedSettingsFile: '/etc/codex/hooks.json',
  },
  opencode: {
    mechanism: 'plugin',
    configDirEnv: 'XDG_CONFIG_HOME',
    defaultConfigDir: '.config',
    entryFile: 'opencode/plugins/lcars-telemetry/index.js',
  },
  agy: {
    mechanism: 'settings-hooks',
    configDirEnv: 'ANTIGRAVITY_CONFIG_DIR',
    defaultConfigDir: '.gemini/config',
    settingsFile: 'hooks.json',
    // Antigravity keys hooks.json by hook name rather than by event.
    settingsKey: 'lcars',
    stubFile: 'hooks/lcars-hook.sh',
  },
  pi: {
    mechanism: 'extension',
    configDirEnv: 'PI_CODING_AGENT_DIR',
    defaultConfigDir: '.pi/agent',
    entryFile: 'extensions/lcars-telemetry.ts',
  },
  openclaw: {
    mechanism: 'plugin',
    configDirEnv: 'OPENCLAW_STATE_DIR',
    defaultConfigDir: '.openclaw',
    entryFile: 'extensions/lcars-telemetry/index.js',
  },
} as const satisfies Readonly<Record<HostHarness, HarnessIntegration>>;

/** Harnesses that register LCARS as hook entries in a settings file. */
export type SettingsHooksPipeline = {
  [P in HostHarness]: (typeof HARNESS_INTEGRATION)[P] extends {
    mechanism: 'settings-hooks';
  }
    ? P
    : never;
}[HostHarness];
