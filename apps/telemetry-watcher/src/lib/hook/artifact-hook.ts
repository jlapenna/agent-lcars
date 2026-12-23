import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const MAX_SHA256_BYTES = 4 * 1024 * 1024;
const MAX_DEDUPE_ENTRIES = 256;

const DENIED_QUERY_PARAMS = new Set([
  'awsaccesskeyid',
  'signature',
  'sig',
  'token',
  'access_token',
  'api_key',
  'apikey',
  'key',
  'secret',
  'auth',
  'credential',
]);

function isSafeOutlineDocUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (
    parsed.protocol !== 'https:' ||
    parsed.hostname !== 'outline.lan.jlapenna.net'
  ) {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  if (!parsed.pathname.startsWith('/doc/')) return false;
  for (const key of parsed.searchParams.keys()) {
    const lower = key.toLowerCase();
    if (lower.startsWith('x-amz-') || DENIED_QUERY_PARAMS.has(lower)) {
      return false;
    }
  }
  return true;
}

const OUTLINE_DOC_URL_PATTERN =
  /https:\/\/outline\.lan\.jlapenna\.net\/doc\/[^\s"')]+/u;
const UUID_PATTERN =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;

/**
 * Matches local/sandbox artifact links explicitly delivered in an assistant
 * message: `sandbox:/mnt/data/...`, `file:///mnt/data/...`, `file:///tmp/...`,
 * or markdown link targets `(/mnt/data/...)` / `(/tmp/...)`.
 */
const DELIVERED_URI_RE = /(?:sandbox:|file:\/\/)(\/[^\s"'`<>)]+)/giu;
const DELIVERED_MD_LINK_RE = /\]\(\s*(\/[^\s"'`<>)]+)\s*\)/giu;

export interface ArtifactHookDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly isAllowedCwd: (cwd: string) => boolean | Promise<boolean>;
  readonly spawnDetachedRegister?: (args: readonly string[]) => void;
}

export interface DeliveredArtifactPublishDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly title?: string;
  readonly spawnDetachedPublish?: (args: readonly string[]) => void;
}

export interface ArtifactHookResult {
  readonly additionalContext?: string;
  readonly tier?: 'B';
}

export interface DeliveredArtifactPublishResult {
  readonly publishedPaths: readonly string[];
}

interface DedupeStore {
  entries: string[];
}

function dedupeFilePath(homeDir: string): string {
  return path.join(
    homeDir,
    '.local',
    'state',
    'agent-lcars',
    'artifact-hook-dedupe.json',
  );
}

function recordDedupeKey(homeDir: string, key: string): boolean {
  const filePath = dedupeFilePath(homeDir);
  let store: DedupeStore = { entries: [] };
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<DedupeStore>;
    if (Array.isArray(parsed.entries)) {
      store = {
        entries: parsed.entries.filter(
          (e): e is string => typeof e === 'string',
        ),
      };
    }
  } catch {
    // fresh store
  }
  if (store.entries.includes(key)) {
    return false;
  }
  store.entries.push(key);
  if (store.entries.length > MAX_DEDUPE_ENTRIES) {
    store.entries = store.entries.slice(-MAX_DEDUPE_ENTRIES);
  }
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(filePath, JSON.stringify(store), { mode: 0o600 });
  } catch {
    // non-fatal
  }
  return true;
}

function isOutlineMcpTool(toolName: string): boolean {
  return (
    toolName.endsWith('create_document') || toolName.endsWith('update_document')
  );
}

function extractToolName(record: Record<string, unknown>): string | undefined {
  const raw = record['tool_name'] ?? record['toolName'] ?? record['name'];
  return typeof raw === 'string' && raw.length > 0 ? raw : undefined;
}

function fingerprintFile(canonicalPath: string): string | undefined {
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(canonicalPath);
  } catch {
    return undefined;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) return undefined;
  if (stat.size <= MAX_SHA256_BYTES) {
    try {
      const buf = fs.readFileSync(canonicalPath);
      return createHash('sha256').update(buf).digest('hex');
    } catch {
      return undefined;
    }
  }
  return `${stat.size}:${Math.trunc(stat.mtimeMs)}`;
}

function extractOutlineResponse(
  toolResponse: unknown,
):
  | { readonly url: string; readonly id: string; readonly title: string }
  | undefined {
  const rawText =
    typeof toolResponse === 'string'
      ? toolResponse
      : toolResponse !== undefined && toolResponse !== null
        ? JSON.stringify(toolResponse)
        : '';
  if (!rawText) return undefined;
  const urlMatch = OUTLINE_DOC_URL_PATTERN.exec(rawText);
  if (!urlMatch) return undefined;
  const url = urlMatch[0];
  if (!isSafeOutlineDocUrl(url)) {
    return undefined;
  }

  let id: string | undefined;
  let title: string | undefined;
  try {
    const parsed =
      typeof toolResponse === 'string'
        ? (JSON.parse(toolResponse) as Record<string, unknown>)
        : (toolResponse as Record<string, unknown>);
    if (typeof parsed?.['id'] === 'string') id = parsed['id'];
    if (typeof parsed?.['title'] === 'string') title = parsed['title'];
  } catch {
    // regex fallback below
  }
  id ??= UUID_PATTERN.exec(rawText)?.[0]?.toLowerCase();
  if (!id) return undefined;
  title ??= path.basename(new URL(url).pathname) || 'Outline document';
  return { url, id, title };
}

function spawnDetachedLcars(
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): void {
  const localBin = path.join(os.homedir(), '.local', 'bin', 'lcars');
  const bin = fs.existsSync(localBin) ? localBin : 'lcars';
  try {
    const child = spawn(bin, [...args], {
      detached: true,
      stdio: 'ignore',
      env,
    });
    child.unref();
  } catch {
    // best-effort detached artifact operation
  }
}

/**
 * Extracts local/sandbox file paths explicitly linked in an assistant's final
 * message (`sandbox:/mnt/data/...`, `file:///mnt/data/...`, `file:///tmp/...`,
 * or markdown links to `/mnt/data/...` / `/tmp/...`).
 */
function allowedDeliveredRoots(env: NodeJS.ProcessEnv): string[] {
  const roots = ['/mnt/data/', '/tmp/'];
  const rawTmp = (env['TMPDIR'] ?? os.tmpdir())
    .replaceAll(path.sep, '/')
    .replace(/\/+$/u, '');
  if (rawTmp.startsWith('/') && rawTmp.length > 1) {
    roots.push(`${rawTmp}/`);
  }
  return roots;
}

export function extractDeliveredLocalPaths(
  message: string,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const roots = allowedDeliveredRoots(env);
  const seen = new Set<string>();
  const add = (raw: string | undefined) => {
    if (!raw) return;
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw.replace(/[.,;:!?]+$/u, ''));
    } catch {
      decoded = raw.replace(/[.,;:!?]+$/u, '');
    }
    if (roots.some((root) => decoded.startsWith(root))) {
      seen.add(decoded);
    }
  };
  for (const m of message.matchAll(DELIVERED_URI_RE)) {
    add(m[1]);
  }
  for (const m of message.matchAll(DELIVERED_MD_LINK_RE)) {
    add(m[1]);
  }
  return [...seen];
}

function isAllowedDeliveredPath(
  canonicalPath: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const normalized = canonicalPath.replaceAll(path.sep, '/');
  if (
    normalized.includes('/.git/') ||
    normalized.includes('/.claude/') ||
    normalized.includes('/.codex/') ||
    normalized.includes('/.gemini/')
  ) {
    return false;
  }
  return allowedDeliveredRoots(env).some((root) => normalized.startsWith(root));
}

/**
 * Platform-level delivered-artifact auto-publishing on `Stop`: when an
 * admitted workstation session's `last_assistant_message` links local/sandbox
 * deliverables, verifies them on disk, deduplicates per `(sessionId, path,
 * fingerprint)`, and spawns a detached `lcars artifact publish outline` so
 * they appear automatically in Outline, `share-viewer`, and LCARS Console
 * without nagging or blocking the model.
 */
export function scheduleDeliveredArtifactPublish(
  rawStdin: string,
  deps: DeliveredArtifactPublishDeps,
): DeliveredArtifactPublishResult {
  if (!rawStdin.trim() || deps.env['LCARS_RUN_ID']) {
    return { publishedPaths: [] };
  }
  let record: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawStdin);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return { publishedPaths: [] };
    }
    record = parsed as Record<string, unknown>;
  } catch {
    return { publishedPaths: [] };
  }
  if (record['agent_id'] !== undefined) return { publishedPaths: [] };

  const sessionId =
    (typeof record['session_id'] === 'string' && record['session_id']) ||
    (typeof record['conversationId'] === 'string' && record['conversationId']);
  const message =
    typeof record['last_assistant_message'] === 'string'
      ? record['last_assistant_message']
      : '';
  if (!sessionId || !message) return { publishedPaths: [] };

  const candidates = extractDeliveredLocalPaths(message, deps.env);
  if (candidates.length === 0) return { publishedPaths: [] };

  const homeDir = deps.homeDir ?? os.homedir();
  const publishedPaths: string[] = [];
  for (const candidate of candidates) {
    let canonicalPath: string;
    try {
      const lstat = fs.lstatSync(candidate);
      if (!lstat.isFile() || lstat.isSymbolicLink()) continue;
      canonicalPath = fs.realpathSync(candidate);
    } catch {
      continue;
    }
    if (!isAllowedDeliveredPath(canonicalPath, deps.env)) continue;
    const fingerprint = fingerprintFile(canonicalPath);
    if (!fingerprint) continue;
    const dedupeKey = `D:${sessionId}:${canonicalPath}:${fingerprint}`;
    if (!recordDedupeKey(homeDir, dedupeKey)) continue;
    publishedPaths.push(canonicalPath);
  }
  if (publishedPaths.length === 0) return { publishedPaths: [] };

  const title =
    deps.title?.trim() || path.basename(publishedPaths[0] ?? 'Artifact');
  const publishArgs = [
    'artifact',
    'publish',
    'outline',
    '--title',
    title,
    ...publishedPaths,
  ];
  if (deps.spawnDetachedPublish) {
    deps.spawnDetachedPublish(publishArgs);
  } else {
    spawnDetachedLcars(publishArgs, deps.env);
  }
  return { publishedPaths };
}

/**
 * Evaluates a `PostToolUse` stdin JSON payload strictly for deterministic
 * Tier B passive Outline MCP pointer capture (`create_document` /
 * `update_document`). Fast-path exits on all other tools before invoking the
 * repository/workspace privacy gate.
 */
export async function evaluateArtifactHook(
  rawStdin: string,
  deps: ArtifactHookDeps,
): Promise<ArtifactHookResult> {
  if (!rawStdin.trim()) return {};
  if (deps.env['LCARS_RUN_ID']) return {};

  let record: Record<string, unknown>;
  try {
    const parsed = JSON.parse(rawStdin);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return {};
    }
    record = parsed as Record<string, unknown>;
  } catch {
    return {};
  }

  // Subagent skip
  if (record['agent_id'] !== undefined) return {};

  // Fast-path exit on non-Outline MCP tools BEFORE running privacy gate
  const toolName = extractToolName(record);
  if (!toolName || !isOutlineMcpTool(toolName)) return {};

  const sessionId =
    (typeof record['session_id'] === 'string' && record['session_id']) ||
    (typeof record['conversationId'] === 'string' && record['conversationId']);
  const workspacePaths = Array.isArray(record['workspacePaths'])
    ? record['workspacePaths']
    : undefined;
  const cwd =
    (typeof record['cwd'] === 'string' && record['cwd']) ||
    (typeof workspacePaths?.[0] === 'string' && workspacePaths[0]);
  if (!sessionId || !cwd) return {};

  // Privacy gate: unadmitted directories never capture pointers
  if (!(await deps.isAllowedCwd(cwd))) return {};

  const homeDir = deps.homeDir ?? os.homedir();
  const toolResponse =
    record['tool_response'] ?? record['toolResponse'] ?? record['result'];
  const outline = extractOutlineResponse(toolResponse);
  if (!outline) return {};
  const dedupeKey = `B:${sessionId}:${outline.url}`;
  if (!recordDedupeKey(homeDir, dedupeKey)) return {};

  const registerArgs = [
    'artifact',
    'register',
    '--source',
    'hook-passive',
    '--provider',
    'outline',
    '--external-id',
    outline.id,
    '--title',
    outline.title,
    '--no-watch',
    outline.url,
  ];
  if (deps.spawnDetachedRegister) {
    deps.spawnDetachedRegister(registerArgs);
  } else {
    spawnDetachedLcars(registerArgs, deps.env);
  }
  return {
    tier: 'B',
    additionalContext: `Registered Outline artifact ${outline.url} on this session (watch with \`lcars watch outline:doc:${outline.id}\` if not already watching).`,
  };
}
