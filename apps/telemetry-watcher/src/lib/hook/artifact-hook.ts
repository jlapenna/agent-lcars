import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { type AgentPipeline } from '@agent-lcars/dispatch-contracts';
import { HARNESS_TRANSCRIPT } from '@agent-lcars/telemetry';

const MAX_SHA256_BYTES = 4 * 1024 * 1024;
const MAX_DEDUPE_ENTRIES = 256;
const MAX_TRANSCRIPT_TAIL_BYTES = 256 * 1024;
const MAX_OPENCODE_EXPORT_BYTES = 4 * 1024 * 1024;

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
/** What of a document URL may reach the model: its slug, nothing else. */
const OUTLINE_DOC_SLUG_PATTERN =
  /^https:\/\/outline\.lan\.jlapenna\.net\/doc\/[\w~%.-]+/u;
const EXACT_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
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

export type ArtifactHookRuntime = AgentPipeline;

export interface DeliveredArtifactPublishDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly runtime?: ArtifactHookRuntime;
  readonly transcriptPath?: string;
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
  if (!isSafeOutlineDocUrl(urlMatch[0])) return undefined;
  const url = OUTLINE_DOC_SLUG_PATTERN.exec(urlMatch[0])?.[0];
  if (!url) return undefined;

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
  // The id is repeated to the model, so a free-form value is refused.
  if (!id || !EXACT_UUID_PATTERN.test(id)) return undefined;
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
    // An async spawn failure would otherwise be an uncaught exception.
    child.on('error', () => undefined);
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

function readTextContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item !== 'object' || item === null) continue;
    const block = item as Record<string, unknown>;
    if (
      (block['type'] === 'text' || block['type'] === 'output_text') &&
      typeof block['text'] === 'string' &&
      block['text'].trim().length > 0
    ) {
      parts.push(block['text']);
    }
  }
  return parts.join('\n');
}

function readTailUtf8(filePath: string, maxBytes: number): string | undefined {
  let fd: number | undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size === 0) return undefined;
    const length = Math.min(stat.size, maxBytes);
    const offset = Math.max(0, stat.size - length);
    const buf = Buffer.alloc(length);
    fd = fs.openSync(filePath, 'r');
    const bytesRead = fs.readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, bytesRead).toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

/**
 * Extracts the last assistant text reply from a harness transcript file when
 * the harness's `Stop` hook payload does not supply `last_assistant_message`
 * inline (OpenCode export JSON, Pi JSONL, Antigravity `transcript.jsonl`, or
 * Claude/Codex JSONL fallback).
 */
export function extractLastAssistantMessageFromTranscript(
  transcriptPath: string,
  runtime?: ArtifactHookRuntime,
): string {
  if (!transcriptPath) return '';

  if (runtime && HARNESS_TRANSCRIPT[runtime].format === 'json-export') {
    try {
      const stat = fs.statSync(transcriptPath);
      if (
        !stat.isFile() ||
        stat.size === 0 ||
        stat.size > MAX_OPENCODE_EXPORT_BYTES
      ) {
        return '';
      }
      const parsed = JSON.parse(
        fs.readFileSync(transcriptPath, 'utf8'),
      ) as Record<string, unknown>;
      const messages = Array.isArray(parsed['messages'])
        ? parsed['messages']
        : [];
      for (let i = messages.length - 1; i >= 0; i -= 1) {
        const msg = messages[i];
        if (typeof msg !== 'object' || msg === null) continue;
        const rec = msg as Record<string, unknown>;
        const info =
          typeof rec['info'] === 'object' && rec['info'] !== null
            ? (rec['info'] as Record<string, unknown>)
            : undefined;
        // OpenCode 1: { info: { role: 'assistant' }, parts: [{ type: 'text', text }] }
        if (info?.['role'] === 'assistant') {
          const text = readTextContent(rec['parts']);
          if (text.trim()) return text;
        }
        // OpenCode 2: { type: 'assistant', content: string | [{ type: 'text', text }] }
        if (rec['type'] === 'assistant') {
          const text = readTextContent(rec['content']);
          if (text.trim()) return text;
        }
      }
    } catch {
      return '';
    }
    return '';
  }

  const tail = readTailUtf8(transcriptPath, MAX_TRANSCRIPT_TAIL_BYTES);
  if (!tail) return '';
  const lines = tail.split(/\r?\n/u);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim();
    if (!line || !line.startsWith('{')) continue;
    let row: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        Array.isArray(parsed)
      ) {
        continue;
      }
      row = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    // Antigravity: { type: 'PLANNER_RESPONSE', content: '...' }
    if (
      (runtime === 'agy' || runtime === undefined) &&
      row['type'] === 'PLANNER_RESPONSE' &&
      typeof row['content'] === 'string' &&
      row['content'].trim().length > 0
    ) {
      return row['content'];
    }

    // Pi: { type: 'message', message: { role: 'assistant', content } }
    if (
      (runtime === 'pi' || runtime === undefined) &&
      row['type'] === 'message' &&
      typeof row['message'] === 'object' &&
      row['message'] !== null
    ) {
      const msg = row['message'] as Record<string, unknown>;
      if (msg['role'] === 'assistant') {
        const text = readTextContent(msg['content']);
        if (text.trim()) return text;
      }
    }

    // Claude JSONL: { type: 'assistant', message: { content } }
    if (
      (runtime === 'claude' || runtime === undefined) &&
      row['type'] === 'assistant' &&
      typeof row['message'] === 'object' &&
      row['message'] !== null
    ) {
      const msg = row['message'] as Record<string, unknown>;
      const text = readTextContent(msg['content']);
      if (text.trim()) return text;
    }

    // Codex rollout JSONL: event_msg/agent_message or response_item/message
    if (
      (runtime === 'codex' || runtime === undefined) &&
      typeof row['payload'] === 'object' &&
      row['payload'] !== null
    ) {
      const payload = row['payload'] as Record<string, unknown>;
      if (
        row['type'] === 'event_msg' &&
        payload['type'] === 'agent_message' &&
        typeof payload['message'] === 'string' &&
        payload['message'].trim().length > 0
      ) {
        return payload['message'];
      }
      if (
        row['type'] === 'response_item' &&
        payload['type'] === 'message' &&
        payload['role'] === 'assistant'
      ) {
        const text = readTextContent(payload['content']);
        if (text.trim()) return text;
      }
    }
  }
  return '';
}

/**
 * Platform-level delivered-artifact auto-publishing on `Stop`: when an
 * admitted workstation session's final assistant message (inline or read from
 * the harness's transcript/export) links local/sandbox deliverables, verifies
 * them on disk, deduplicates per `(sessionId, path, fingerprint)`, and spawns
 * a detached `lcars artifact publish outline` so they appear automatically in
 * Outline, `share-viewer`, and LCARS Console without nagging or blocking the
 * model.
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
  const inlineMessage =
    typeof record['last_assistant_message'] === 'string'
      ? record['last_assistant_message']
      : '';
  const transcriptPath =
    deps.transcriptPath ??
    (typeof record['transcript_path'] === 'string'
      ? record['transcript_path']
      : typeof record['transcriptPath'] === 'string'
        ? record['transcriptPath']
        : undefined);
  const message =
    inlineMessage.trim().length > 0
      ? inlineMessage
      : transcriptPath
        ? extractLastAssistantMessageFromTranscript(
            transcriptPath,
            deps.runtime,
          )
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
    spawnDetachedLcars(publishArgs, {
      ...deps.env,
      LCARS_HOOK_LOG_SESSION: sessionId.slice(0, 8),
    });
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
