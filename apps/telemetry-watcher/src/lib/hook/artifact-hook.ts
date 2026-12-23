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

const FILE_WRITE_TOOLS: ReadonlySet<string> = new Set([
  'write',
  'edit',
  'multiedit',
  'write_file',
  'edit_file',
  'apply_patch',
  'create_file',
]);

const SHELL_TOOLS: ReadonlySet<string> = new Set([
  'bash',
  'exec',
  'exec_command',
  'shell',
  'shell_command',
  'run_command',
]);

const SHELL_ARTIFACT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.html',
  '.htm',
  '.pdf',
  '.csv',
  '.tsv',
  '.jsonl',
  '.ndjson',
  '.stl',
  '.3mf',
  '.step',
  '.stp',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.svg',
]);

const SHELL_RECENT_MS = 30_000;
const APPLY_PATCH_FILE_RE =
  /^\*\*\* (?:Add File|Update File|Move to): (.+?)\r?$/gmu;
const PATH_CANDIDATE_RE =
  /(?:^|[\s"'`(=:])((?:\/|\.\.?\/|[A-Za-z0-9_.-]+\/)?[A-Za-z0-9_./-]+\.(?:html|htm|pdf|csv|tsv|jsonl|ndjson|stl|3mf|step|stp|png|jpg|jpeg|webp|svg))(?=$|[\s"'`),:;])/giu;

export const SHARE_VIEWER_EXTENSIONS: ReadonlySet<string> = new Set([
  '.html',
  '.htm',
  '.pdf',
  '.csv',
  '.tsv',
  '.jsonl',
  '.ndjson',
  '.json',
  '.stl',
  '.3mf',
  '.step',
  '.stp',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.svg',
]);

const OUTLINE_DOC_URL_PATTERN =
  /https:\/\/outline\.lan\.jlapenna\.net\/doc\/[^\s"')]+/u;
const UUID_PATTERN =
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/iu;

export interface ArtifactHookDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly isAllowedCwd: (cwd: string) => boolean | Promise<boolean>;
  readonly spawnDetachedRegister?: (args: readonly string[]) => void;
}

export interface ArtifactHookResult {
  readonly additionalContext?: string;
  readonly tier?: 'A' | 'B';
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

function resolveCandidatePath(rawPath: string, cwd: string): string {
  return path.isAbsolute(rawPath) ? rawPath : path.resolve(cwd, rawPath);
}

function extractWrittenPaths(
  toolNameLower: string,
  toolInput: unknown,
  toolResponse: unknown,
  cwd: string,
): { readonly filePath: string; readonly userFacingArtifact: boolean }[] {
  const results: {
    readonly filePath: string;
    readonly userFacingArtifact: boolean;
  }[] = [];

  if (toolNameLower === 'apply_patch') {
    const rawPatch =
      typeof toolInput === 'string'
        ? toolInput
        : typeof toolInput === 'object' && toolInput !== null
          ? String(
              (toolInput as Record<string, unknown>)['patch'] ??
                (toolInput as Record<string, unknown>)['input'] ??
                (toolInput as Record<string, unknown>)['command'] ??
                '',
            )
          : '';
    for (const match of rawPatch.matchAll(APPLY_PATCH_FILE_RE)) {
      const p = match[1]?.trim();
      if (p) {
        results.push({
          filePath: resolveCandidatePath(p, cwd),
          userFacingArtifact: false,
        });
      }
    }
    return results;
  }

  if (FILE_WRITE_TOOLS.has(toolNameLower)) {
    if (typeof toolInput !== 'object' || toolInput === null) return results;
    const input = toolInput as Record<string, unknown>;
    const rawPath =
      input['file_path'] ??
      input['filePath'] ??
      input['Path'] ??
      input['path'] ??
      input['TargetFile'];
    if (typeof rawPath !== 'string' || rawPath.length === 0) return results;
    const meta = input['ArtifactMetadata'] as
      { UserFacing?: unknown } | undefined;
    const userFacingArtifact =
      (toolNameLower === 'write_file' || toolNameLower === 'edit_file') &&
      meta?.UserFacing === true;
    results.push({
      filePath: resolveCandidatePath(rawPath, cwd),
      userFacingArtifact,
    });
    return results;
  }

  if (SHELL_TOOLS.has(toolNameLower)) {
    const textParts: string[] = [];
    if (typeof toolInput === 'string') {
      textParts.push(toolInput);
    } else if (typeof toolInput === 'object' && toolInput !== null) {
      const input = toolInput as Record<string, unknown>;
      for (const field of [
        'command',
        'CommandLine',
        'cmd',
        'script',
        'input',
      ]) {
        if (typeof input[field] === 'string') textParts.push(input[field]);
      }
    }
    if (typeof toolResponse === 'string') {
      textParts.push(toolResponse);
    } else if (typeof toolResponse === 'object' && toolResponse !== null) {
      textParts.push(JSON.stringify(toolResponse));
    }
    const combined = textParts.join('\n');
    const seen = new Set<string>();
    const nowMs = Date.now();
    for (const match of combined.matchAll(PATH_CANDIDATE_RE)) {
      const raw = match[1]?.trim();
      if (!raw || raw.startsWith('http://') || raw.startsWith('https://')) {
        continue;
      }
      const resolved = resolveCandidatePath(raw, cwd);
      if (seen.has(resolved)) continue;
      seen.add(resolved);
      const ext = path.extname(resolved).toLowerCase();
      if (!SHELL_ARTIFACT_EXTENSIONS.has(ext)) continue;
      try {
        const stat = fs.lstatSync(resolved);
        if (
          stat.isFile() &&
          !stat.isSymbolicLink() &&
          nowMs - stat.mtimeMs <= SHELL_RECENT_MS
        ) {
          results.push({ filePath: resolved, userFacingArtifact: false });
        }
      } catch {
        // non-existent path mentioned in command/output
      }
    }
  }

  return results;
}

function insideGitWorktree(filePath: string): boolean {
  let dir = path.dirname(filePath);
  for (let i = 0; i < 16; i += 1) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return false;
}

function isTierATarget(
  canonicalPath: string,
  userFacingArtifact: boolean,
  homeDir: string,
  env: NodeJS.ProcessEnv,
): boolean {
  const normalized = canonicalPath.replaceAll(path.sep, '/');

  // 1. Antigravity UserFacing brain/*.md (excluding scratch/ and .system_generated/)
  if (
    userFacingArtifact &&
    normalized.includes('/brain/') &&
    normalized.endsWith('.md') &&
    !normalized.includes('/scratch/') &&
    !normalized.includes('/.system_generated/')
  ) {
    return true;
  }

  // 2. Claude Code ~/.claude/plans/*.md
  const claudePlansPrefix = `${path.join(homeDir, '.claude', 'plans').replaceAll(path.sep, '/')}/`;
  if (normalized.startsWith(claudePlansPrefix) && normalized.endsWith('.md')) {
    return true;
  }

  // Never nudge on harness config directories
  if (
    normalized.includes('/.claude/') ||
    normalized.includes('/.codex/') ||
    normalized.includes('/.gemini/')
  ) {
    return false;
  }

  // 3. Standalone shareable files under /tmp, $TMPDIR, */scratch/*, or outside Git worktrees
  const ext = path.extname(normalized).toLowerCase();
  if (!SHARE_VIEWER_EXTENSIONS.has(ext)) return false;

  const tmpDir = (env['TMPDIR'] ?? os.tmpdir())
    .replaceAll(path.sep, '/')
    .replace(/\/+$/u, '');
  const inTmp =
    normalized.startsWith('/tmp/') ||
    normalized.startsWith('/mnt/data/') ||
    (tmpDir.length > 0 && normalized.startsWith(`${tmpDir}/`));
  const inScratch = normalized.includes('/scratch/');
  if (inTmp || inScratch) return true;
  return !insideGitWorktree(canonicalPath);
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

function defaultSpawnDetachedRegister(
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
    // best-effort passive registration
  }
}

/**
 * Evaluates a `PostToolUse` stdin JSON payload for Tier A (zero-network
 * synchronous publish nudge) or Tier B (deduplicated detached Outline MCP
 * pointer capture). Fast-path exits on non-matching tool names before invoking
 * the repository/workspace privacy gate.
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

  // Fast-path exit on non-matching tool names BEFORE running privacy gate
  const toolName = extractToolName(record);
  if (!toolName) return {};
  const toolNameLower = toolName.toLowerCase();
  const isFileWrite = FILE_WRITE_TOOLS.has(toolNameLower);
  const isShell = SHELL_TOOLS.has(toolNameLower);
  const isOutlineMcp = isOutlineMcpTool(toolName);
  if (!isFileWrite && !isShell && !isOutlineMcp) return {};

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

  const toolInput =
    record['tool_input'] ?? record['toolInput'] ?? record['arguments'];
  const toolResponse =
    record['tool_response'] ?? record['toolResponse'] ?? record['result'];

  // Fast-path shell tools before privacy gate if no recent shareable file exists
  const candidates =
    isFileWrite || isShell
      ? extractWrittenPaths(toolNameLower, toolInput, toolResponse, cwd)
      : [];
  if ((isFileWrite || isShell) && candidates.length === 0) return {};

  // Privacy gate: unadmitted directories never emit nudges or capture pointers
  if (!(await deps.isAllowedCwd(cwd))) return {};

  const homeDir = deps.homeDir ?? os.homedir();

  if (isFileWrite || isShell) {
    const matchedPaths: string[] = [];
    for (const written of candidates) {
      let canonicalPath: string;
      try {
        canonicalPath = fs.realpathSync(written.filePath);
      } catch {
        continue;
      }
      if (
        !isTierATarget(
          canonicalPath,
          written.userFacingArtifact,
          homeDir,
          deps.env,
        )
      ) {
        continue;
      }
      const fingerprint = fingerprintFile(canonicalPath);
      if (!fingerprint) continue;
      const dedupeKey = `A:${sessionId}:${canonicalPath}:${fingerprint}`;
      if (!recordDedupeKey(homeDir, dedupeKey)) continue;
      matchedPaths.push(canonicalPath);
    }
    if (matchedPaths.length === 0) return {};

    const shellQuote = (v: string) => `'${v.replaceAll("'", "'\\''")}'`;
    const title = path.basename(matchedPaths[0] ?? 'artifact');
    const pathArgs = matchedPaths.map(shellQuote).join(' ');
    return {
      tier: 'A',
      additionalContext: `Publish this artifact to Outline with \`lcars artifact publish outline --title ${shellQuote(title)} ${pathArgs}\` to share it and watch for review comments.`,
    };
  }

  // Tier B: Passive Outline MCP pointer capture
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
    defaultSpawnDetachedRegister(registerArgs, deps.env);
  }
  return {
    tier: 'B',
    additionalContext: `Registered Outline artifact ${outline.url} on this session (watch with \`lcars watch outline:doc:${outline.id}\` if not already watching).`,
  };
}
