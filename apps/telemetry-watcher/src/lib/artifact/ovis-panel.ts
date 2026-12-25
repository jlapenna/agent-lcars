import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

/**
 * Shows an artifact's viewer beside the session that published it, in the
 * Ovis that shows this host's herdr-core terminals. The contract is
 * docs/artifacts.md §5.4: one loopback request that asks for the person's
 * own browser profile, so an Ovis that would only draw the page in its
 * agent browser refuses it and nothing opens.
 */

/** What became of one request to show an artifact beside its session. */
export type OvisPanelOutcome =
  /** Ovis opened, or reused, a panel beside the pane. */
  | 'opened'
  /** Ovis does not frame this origin in the person's browser. */
  | 'not-framed'
  /** Ovis keeps no more panels on this PC until one is closed. */
  | 'panels-full'
  /** Not a workstation terminal Ovis can show, or not a viewer URL. */
  | 'skipped'
  /** No Ovis answered, it timed out, or it answered something else. */
  | 'unavailable';

export interface OvisPanelDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly fetchImpl?: typeof fetch;
  /** The text of a settings file, or `undefined` when it cannot be read. */
  readonly readFile?: (file: string) => string | undefined;
  readonly timeoutMs?: number;
}

const DEFAULT_PORT = 7317;
const DEFAULT_TIMEOUT_MS = 3000;
const MAX_SETTINGS_BYTES = 64 * 1024;
/** Ovis's herdr plugin ID, which names its settings directory. */
const OVIS_PLUGIN_ID = 'devswha.ovis';
/** Ovis reads `env` first and lets `.env` override it. */
const SETTINGS_FILES = ['env', '.env'];
const TERMINAL_ID = /^[A-Za-z0-9_-]{1,64}$/u;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

function readSettingsFile(file: string): string | undefined {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_SETTINGS_BYTES) return undefined;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** `KEY=value` lines; quotes around a value and a leading `export` go. */
function parseSettings(text: string): Map<string, string> {
  const settings = new Map<string, string>();
  for (const line of text.split('\n')) {
    const match = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/u.exec(
      line,
    );
    if (!match) continue;
    const raw = match[2].trim();
    const quoted = /^(["'])(.*)\1$/u.exec(raw);
    settings.set(match[1], quoted ? quoted[2] : raw);
  }
  return settings;
}

function pluginSettings(deps: OvisPanelDeps): Map<string, string> {
  const home = deps.homeDir ?? deps.env['HOME'] ?? os.homedir();
  const directory = path.join(
    deps.env['XDG_CONFIG_HOME'] || path.join(home, '.config'),
    'herdr',
    'plugins',
    'config',
    OVIS_PLUGIN_ID,
  );
  const read = deps.readFile ?? readSettingsFile;
  const settings = new Map<string, string>();
  for (const name of SETTINGS_FILES) {
    const text = read(path.join(directory, name));
    if (text === undefined) continue;
    for (const [key, value] of parseSettings(text)) settings.set(key, value);
  }
  return settings;
}

/**
 * The host's own Ovis and the token it wants, or `undefined` when
 * `OVIS_URL` names another computer: a viewer is only ever opened on the
 * host the session runs on.
 */
export function resolveOvisTarget(
  deps: OvisPanelDeps,
): { readonly base: string; readonly token?: string } | undefined {
  const settings = pluginSettings(deps);
  const token =
    deps.env['OVIS_TOKEN']?.trim() || settings.get('OVIS_TOKEN') || undefined;
  const given = deps.env['OVIS_URL']?.trim();
  if (given) {
    let url: URL;
    try {
      url = new URL(given);
    } catch {
      return undefined;
    }
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      !LOOPBACK_HOSTS.has(url.hostname) ||
      url.username ||
      url.password
    ) {
      return undefined;
    }
    return { base: url.origin, ...(token ? { token } : {}) };
  }
  const port = Number(settings.get('PORT') ?? DEFAULT_PORT);
  const safePort =
    Number.isInteger(port) && port >= 1 && port <= 65535 ? port : DEFAULT_PORT;
  return {
    base: `http://127.0.0.1:${safePort}`,
    ...(token ? { token } : {}),
  };
}

function isViewerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password;
  } catch {
    return false;
  }
}

async function refusalCode(response: Response): Promise<string | undefined> {
  try {
    const body = (await response.json()) as {
      readonly error?: { readonly code?: unknown };
    };
    const code = body.error?.code;
    return typeof code === 'string' ? code : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Asks the host's Ovis to open `viewerUrl` beside this process's own
 * terminal. Never throws: publishing an artifact must not depend on it.
 */
export async function openOvisPanel(
  viewerUrl: string,
  deps: OvisPanelDeps,
): Promise<OvisPanelOutcome> {
  const terminal = deps.env['HC_TERMINAL_ID']?.trim();
  if (
    deps.env['LCARS_RUN_ID']?.trim() ||
    !terminal ||
    !TERMINAL_ID.test(terminal) ||
    !isViewerUrl(viewerUrl)
  ) {
    return 'skipped';
  }
  const target = resolveOvisTarget(deps);
  if (!target) return 'skipped';

  try {
    const response = await (deps.fetchImpl ?? fetch)(
      `${target.base}/api/browser-panels`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-herdr-machine': '1',
          ...(target.token ? { authorization: `Bearer ${target.token}` } : {}),
        },
        body: JSON.stringify({
          pane_id: terminal,
          url: viewerUrl,
          profile: 'viewer',
          placement: 'pane',
        }),
        // A redirect would repeat the pane ID and viewer URL off this host.
        redirect: 'error',
        signal: AbortSignal.timeout(deps.timeoutMs ?? DEFAULT_TIMEOUT_MS),
      },
    );
    if (response.ok) return 'opened';
    const code = await refusalCode(response);
    if (code === 'browser_profile_not_shared') return 'not-framed';
    if (code === 'browser_panels_full') return 'panels-full';
    return 'unavailable';
  } catch {
    return 'unavailable';
  }
}

/** The one stderr line an outcome earns, if any. */
export function ovisPanelNote(outcome: OvisPanelOutcome): string | undefined {
  if (outcome === 'opened') return 'Shown beside this session in Ovis.';
  if (outcome === 'panels-full') {
    return 'Ovis has no free browser panel for this artifact: close one to show it beside the session.';
  }
  return undefined;
}
