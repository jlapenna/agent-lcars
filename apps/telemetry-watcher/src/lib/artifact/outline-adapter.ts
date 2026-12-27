import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  type ArtifactFileEntry,
  type ArtifactRecord,
  type ArtifactSummary,
  MAX_ARTIFACT_FILES,
} from '@agent-lcars/work';

import {
  type ArtifactFeedbackEnvelope,
  type OutlineCommentRecord,
  reconstructOutlineFeedback,
} from './feedback';
import { runProgram } from './run-program';
import type { ArtifactTransport } from './transport';

const DEFAULT_OUTLINE_ORIGIN = 'https://outline.lan.jlapenna.net';
const DEFAULT_VIEWER_URL = 'https://share.lan.jlapenna.net/share-viewer/';
const DEFAULT_COLLECTION = 'Shares';

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  '.tsv': 'text/tab-separated-values',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.md': 'text/markdown',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.pdf': 'application/pdf',
  '.stl': 'model/stl',
  '.3mf': 'model/3mf',
  '.step': 'model/step',
  '.stp': 'model/step',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain',
};

const VIEWABLE_EXTS = new Set([
  '.pdf',
  '.stl',
  '.3mf',
  '.step',
  '.stp',
  '.tsv',
  '.csv',
  '.json',
  '.html',
  '.htm',
]);

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg']);
const MARKDOWN_EXTS = new Set(['.md', '.markdown']);

function normalizeTitleForComparison(value: string): string {
  return value.replace(/`/gu, '').replace(/\s+/gu, ' ').trim().toLowerCase();
}

function stripDuplicateTitleHeading(
  markdown: string,
  title: string | undefined,
): string {
  const trimmed = markdown.trim();
  if (!title?.trim()) return trimmed;
  const match = /^#\s+([^\r\n]+)(?:\r?\n)*/u.exec(trimmed);
  if (!match?.[1]) return trimmed;
  if (
    normalizeTitleForComparison(match[1]) !== normalizeTitleForComparison(title)
  ) {
    return trimmed;
  }
  return trimmed.slice(match[0].length).trim();
}

function buildProseBody(
  summary: string,
  markdownPaths: readonly string[],
  title: string | undefined,
): string {
  const blocks: string[] = [];
  const trimmedSummary = stripDuplicateTitleHeading(summary, title);
  if (trimmedSummary) {
    blocks.push(trimmedSummary);
  }
  for (const mdPath of markdownPaths) {
    const cleaned = stripDuplicateTitleHeading(
      fs.readFileSync(mdPath, 'utf8'),
      title,
    );
    if (cleaned && !blocks.includes(cleaned)) {
      blocks.push(cleaned);
    }
  }
  return blocks.join('\n\n');
}

const UUID_PATTERN =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/iu;

export interface OutlineAdapterDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly transport: ArtifactTransport;
  readonly readSecret?: (name: string) => string | undefined;
  readonly watchDoc?: (
    watchKey: string,
  ) => Promise<{ ok: boolean; error?: string }>;
}

export interface OutlinePublishOptions {
  readonly title?: string;
  readonly doc?: string;
  readonly replace?: boolean;
  readonly forceReplace?: boolean;
  readonly summary?: string;
  readonly summaryFile?: string;
  readonly collection?: string;
  readonly viewer?: string;
  readonly watch?: boolean;
  readonly noWatch?: boolean;
  readonly files: readonly string[];
}

export interface OutlinePublishResult {
  readonly ok: true;
  readonly url: string;
  readonly docId: string;
  readonly uri: string;
  readonly artifact?: ArtifactSummary;
  readonly watchWarning?: string;
}

export async function resolveOutlineApiKey(
  env: NodeJS.ProcessEnv,
  readSecret?: (name: string) => string | undefined,
): Promise<string> {
  const fromEnv = env['OUTLINE_AGENT_API_KEY']?.trim();
  if (fromEnv) return fromEnv;
  if (!env['LCARS_RUN_ID']) {
    if (readSecret) {
      const fromFn = readSecret('OUTLINE_AGENT_API_KEY')?.trim();
      if (fromFn) return fromFn;
    } else {
      const res = await runProgram(
        'secrets',
        ['get', 'OUTLINE_AGENT_API_KEY'],
        10_000,
      );
      if (res.status === 0 && res.stdout.trim()) {
        return res.stdout.trim();
      }
    }
  }
  throw new Error(
    'OUTLINE_AGENT_API_KEY is required (set in env or configure `secrets get OUTLINE_AGENT_API_KEY` on workstations)',
  );
}

function sha256Text(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function sha256File(filePath: string): { bytes: number; sha256: string } {
  const buf = fs.readFileSync(filePath);
  return {
    bytes: buf.length,
    sha256: createHash('sha256').update(buf).digest('hex'),
  };
}

function outlineOrigin(env: NodeJS.ProcessEnv): string {
  return (env['OUTLINE_URL'] ?? DEFAULT_OUTLINE_ORIGIN).replace(/\/+$/u, '');
}

function viewerBaseUrl(env: NodeJS.ProcessEnv): string {
  return env['OUTLINE_SHARE_VIEWER_URL'] ?? DEFAULT_VIEWER_URL;
}

async function outlineApi<T>(
  origin: string,
  key: string,
  method: string,
  body: Record<string, unknown>,
  fetchImpl: typeof fetch,
): Promise<T> {
  const res = await fetchImpl(`${origin}/api/${method}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${key}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  const rawBody = await res.text();
  let payload: { data?: T; message?: string } | undefined;
  try {
    payload = JSON.parse(rawBody) as { data?: T; message?: string };
  } catch {
    payload = undefined;
  }
  if (!res.ok || payload?.data === undefined) {
    const detail = payload?.message ?? rawBody.slice(0, 200).trim();
    throw new Error(
      `Outline ${method} failed: HTTP ${res.status} ${detail}`.trim(),
    );
  }
  return payload.data;
}

async function uploadAttachment(
  origin: string,
  key: string,
  filePath: string,
  fetchImpl: typeof fetch,
): Promise<{
  id: string;
  name: string;
  mimeType: string;
  bytes: number;
  sha256: string;
}> {
  const name = path.basename(filePath);
  const ext = path.extname(name).toLowerCase();
  const mimeType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
  const { bytes, sha256 } = sha256File(filePath);

  const created = await outlineApi<{
    uploadUrl: string;
    form?: Record<string, string>;
    attachment: { id: string };
  }>(
    origin,
    key,
    'attachments.create',
    { name, contentType: mimeType, size: bytes },
    fetchImpl,
  );

  const formData = new FormData();
  for (const [k, v] of Object.entries(created.form ?? {})) {
    formData.append(k, v);
  }
  const fileBytes = fs.readFileSync(filePath);
  formData.append('file', new Blob([fileBytes], { type: mimeType }), name);

  const uploadTarget = new URL(created.uploadUrl, `${origin}/`).toString();
  const uploadRes = await fetchImpl(uploadTarget, {
    method: 'POST',
    body: formData,
  });
  if (!uploadRes.ok) {
    throw new Error(`Upload of ${name} failed: HTTP ${uploadRes.status}`);
  }
  return { id: created.attachment.id, name, mimeType, bytes, sha256 };
}

interface OutlineDocInfo {
  readonly id: string;
  readonly title: string;
  readonly text: string;
  readonly url?: string;
  readonly revision?: number;
}

export async function resolveOutlineDocId(
  origin: string,
  key: string,
  value: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  const uuidMatch = UUID_PATTERN.exec(value);
  if (uuidMatch) return uuidMatch[1].toLowerCase();
  let slug = value.trim();
  try {
    const parsed = new URL(value);
    slug = parsed.pathname.replace(/\/+$/u, '').split('/').at(-1) ?? slug;
  } catch {
    slug = slug.replace(/\/+$/u, '').split('/').at(-1) ?? slug;
  }
  const info = await outlineApi<OutlineDocInfo>(
    origin,
    key,
    'documents.info',
    { id: slug },
    fetchImpl,
  );
  return info.id;
}

function buildFileLines(
  origin: string,
  viewerUrl: string,
  docId: string,
  viewerSlug: string | undefined,
  uploads: readonly {
    id: string;
    name: string;
    mimeType: string;
    bytes: number;
    sha256: string;
  }[],
): { markdown: string; entries: ArtifactFileEntry[] } {
  const lines: string[] = [];
  const entries: ArtifactFileEntry[] = [];
  for (const u of uploads) {
    const ext = path.extname(u.name).toLowerCase();
    const downloadUrl = `${origin}/api/attachments.redirect?id=${encodeURIComponent(u.id)}`;
    let itemViewerUrl: string | undefined;
    if (IMAGE_EXTS.has(ext) && !viewerSlug) {
      lines.push(`![${u.name}](${downloadUrl})`);
    } else if (VIEWABLE_EXTS.has(ext) || viewerSlug) {
      const params = new URLSearchParams({
        doc: docId,
        att: u.id,
        name: u.name,
      });
      if (viewerSlug) params.set('viewer', viewerSlug);
      itemViewerUrl = `${viewerUrl}?${params.toString()}`;
      lines.push(
        `- [${u.name}](${itemViewerUrl}) ([download](${downloadUrl}))`,
      );
    } else {
      lines.push(`- [${u.name}](${downloadUrl})`);
    }
    if (entries.length < MAX_ARTIFACT_FILES) {
      entries.push({
        name: u.name,
        attachmentId: u.id,
        mimeType: u.mimeType,
        bytes: u.bytes,
        sha256: u.sha256,
        ...(viewerSlug ? { viewer: viewerSlug } : {}),
        ...(itemViewerUrl ? { viewerUrl: itemViewerUrl } : {}),
        downloadUrl,
      });
    }
  }
  return { markdown: lines.join('\n'), entries };
}

async function findExistingArtifactByUri(
  transport: ArtifactTransport,
  uri: string,
): Promise<ArtifactRecord | undefined> {
  const listed = await transport.list({ limit: 64 });
  if (!listed.ok) return undefined;
  const match = listed.artifacts.find((item) => item.uri === uri);
  if (!match) return undefined;
  const full = await transport.get(match.id);
  return full.ok && full.artifact ? full.artifact : undefined;
}

export async function publishOutline(
  options: OutlinePublishOptions,
  deps: OutlineAdapterDeps,
): Promise<OutlinePublishResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const origin = outlineOrigin(deps.env);
  const viewerUrl = viewerBaseUrl(deps.env);
  const key = await resolveOutlineApiKey(deps.env, deps.readSecret);

  let summary = options.summary ?? '';
  if (options.summaryFile) {
    summary = fs.readFileSync(options.summaryFile, 'utf8');
  }

  for (const filePath of options.files) {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      throw new Error(`File not found: ${filePath}`);
    }
  }

  // Markdown files always render inline as native Outline prose, never as raw
  // downloadable file attachments (even when --summary/--summary-file or other
  // attachments accompany them).
  const markdownPaths: string[] = [];
  const attachPaths: string[] = [];
  for (const filePath of options.files) {
    if (MARKDOWN_EXTS.has(path.extname(filePath).toLowerCase())) {
      markdownPaths.push(filePath);
    } else {
      attachPaths.push(filePath);
    }
  }

  let doc: OutlineDocInfo;
  let uploaded: {
    id: string;
    name: string;
    mimeType: string;
    bytes: number;
    sha256: string;
  }[] = [];
  let fileEntries: ArtifactFileEntry[];
  let totalFiles: number;
  let didWrite = true;
  let priorRecord: ArtifactRecord | undefined;

  if (options.doc) {
    const docId = await resolveOutlineDocId(
      origin,
      key,
      options.doc,
      fetchImpl,
    );
    const uri = `lcars://artifact/outline/${docId}`;
    priorRecord = await findExistingArtifactByUri(deps.transport, uri);

    let currentTitle: string | undefined;
    if (options.replace && !options.forceReplace) {
      const current = await outlineApi<OutlineDocInfo>(
        origin,
        key,
        'documents.info',
        { id: docId },
        fetchImpl,
      );
      currentTitle = current.title;
      if (priorRecord?.remoteRevision === undefined) {
        throw new Error(
          `Refusing --replace on ${docId}: no prior remoteRevision recorded for this owner. Run \`lcars artifact feedback ${uri}\` to inspect human edits, then retry with --force-replace.`,
        );
      }
      const currentSha = sha256Text(current.text ?? '');
      if (
        current.revision !== undefined &&
        String(current.revision) !== String(priorRecord.remoteRevision) &&
        priorRecord.contentSha256 !== undefined &&
        currentSha !== priorRecord.contentSha256
      ) {
        throw new Error(
          `Human edit conflict on ${docId}: remote revision is ${current.revision} (last agent revision ${priorRecord.remoteRevision}). Run \`lcars artifact feedback ${uri}\` to reconcile before using --force-replace.`,
        );
      }
    }

    const trimmedTitle = options.title?.trim();
    if (
      !trimmedTitle &&
      currentTitle === undefined &&
      (markdownPaths.length > 0 || Boolean(summary.trim()))
    ) {
      const current = await outlineApi<OutlineDocInfo>(
        origin,
        key,
        'documents.info',
        { id: docId },
        fetchImpl,
      );
      currentTitle = current.title;
    }
    const proseBody = buildProseBody(
      summary,
      markdownPaths,
      trimmedTitle || currentTitle,
    );

    uploaded = [];
    for (const filePath of attachPaths) {
      uploaded.push(await uploadAttachment(origin, key, filePath, fetchImpl));
    }
    const built = buildFileLines(
      origin,
      viewerUrl,
      docId,
      options.viewer,
      uploaded,
    );
    if (options.replace) {
      fileEntries = built.entries;
      totalFiles = uploaded.length;
    } else {
      const existingFiles = priorRecord?.files ?? [];
      fileEntries = [...existingFiles, ...built.entries].slice(0, 32);
      totalFiles =
        (priorRecord?.totalFiles ?? existingFiles.length) + uploaded.length;
    }
    const parts = [proseBody, built.markdown.trim()].filter(Boolean);
    didWrite = parts.length > 0;
    if (parts.length > 0 || trimmedTitle) {
      doc = await outlineApi<OutlineDocInfo>(
        origin,
        key,
        'documents.update',
        {
          id: docId,
          ...(trimmedTitle ? { title: trimmedTitle } : {}),
          ...(parts.length > 0
            ? { text: parts.join('\n\n'), append: !options.replace }
            : {}),
        },
        fetchImpl,
      );
    } else {
      didWrite = false;
      doc = await outlineApi<OutlineDocInfo>(
        origin,
        key,
        'documents.info',
        { id: docId },
        fetchImpl,
      );
    }
  } else {
    if (!options.title?.trim()) {
      throw new Error(
        'Either --title or --doc is required for outline publish',
      );
    }
    const collectionName = options.collection ?? DEFAULT_COLLECTION;
    const collections = await outlineApi<{ id: string; name: string }[]>(
      origin,
      key,
      'collections.list',
      { limit: 100 },
      fetchImpl,
    );
    const col = collections.find((c) => c.name === collectionName);
    if (!col) {
      throw new Error(`Outline collection "${collectionName}" not found`);
    }
    const trimmedTitle = options.title.trim();
    const proseBody = buildProseBody(summary, markdownPaths, trimmedTitle);
    for (const filePath of attachPaths) {
      uploaded.push(await uploadAttachment(origin, key, filePath, fetchImpl));
    }
    doc = await outlineApi<OutlineDocInfo>(
      origin,
      key,
      'documents.create',
      {
        title: trimmedTitle,
        text: proseBody || trimmedTitle,
        collectionId: col.id,
        publish: true,
      },
      fetchImpl,
    );
    const built = buildFileLines(
      origin,
      viewerUrl,
      doc.id,
      options.viewer,
      uploaded,
    );
    fileEntries = built.entries;
    totalFiles = uploaded.length;
    if (built.markdown.trim()) {
      const parts = [proseBody, built.markdown.trim()].filter(Boolean);
      doc = await outlineApi<OutlineDocInfo>(
        origin,
        key,
        'documents.update',
        { id: doc.id, text: parts.join('\n\n') },
        fetchImpl,
      );
    }
  }

  const docUrl = new URL(
    (doc.url ?? `/doc/${doc.id}`).replace(/^\/+/u, ''),
    `${origin}/`,
  ).toString();
  const uri = `lcars://artifact/outline/${doc.id}`;
  const watchKey = `outline:doc:${doc.id}`;
  const contentSha256 = sha256Text(doc.text ?? '');

  const effectiveContentSha256 = didWrite
    ? contentSha256
    : priorRecord?.contentSha256;
  const effectiveRemoteRevision = didWrite
    ? doc.revision
    : priorRecord?.remoteRevision;

  let artifact: ArtifactSummary | undefined;
  let watchWarning: string | undefined;

  if (deps.transport.mode !== 'none') {
    const upserted = await deps.transport.upsert({
      uri,
      provider: 'outline',
      ...(options.viewer ? { viewer: options.viewer } : {}),
      externalId: doc.id,
      title: doc.title || options.title || doc.id,
      ...(effectiveContentSha256 !== undefined
        ? { contentSha256: effectiveContentSha256 }
        : {}),
      ...(effectiveRemoteRevision !== undefined
        ? { remoteRevision: effectiveRemoteRevision }
        : {}),
      viewerUrl: docUrl,
      watchKey,
      totalFiles,
      files: fileEntries,
      source: 'cli',
    });
    if (upserted.ok) {
      artifact = upserted.artifact;
      const isJobOccurrence = Boolean(artifact.jobOccurrence);
      const shouldWatch = options.noWatch
        ? false
        : options.watch
          ? true
          : !isJobOccurrence;
      if (shouldWatch) {
        if (!upserted.canWatch) {
          watchWarning =
            'This run cannot be woken by LCARS events; artifact was published without a watch.';
        } else if (deps.watchDoc) {
          const watched = await deps.watchDoc(watchKey);
          if (!watched.ok) {
            watchWarning = `Artifact published, but watch registration failed: ${watched.error ?? 'unknown error'}`;
          }
        }
      }
    } else {
      watchWarning = `Artifact published to Outline, but LCARS pointer registration failed: ${upserted.error}`;
    }
  }

  return {
    ok: true,
    url: docUrl,
    docId: doc.id,
    uri,
    ...(artifact ? { artifact } : {}),
    ...(watchWarning ? { watchWarning } : {}),
  };
}

export async function fetchOutlineFeedback(
  target: string,
  options: { readonly since?: string },
  deps: OutlineAdapterDeps,
): Promise<ArtifactFeedbackEnvelope> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const origin = outlineOrigin(deps.env);
  const key = await resolveOutlineApiKey(deps.env, deps.readSecret);

  const docId = await resolveOutlineDocId(origin, key, target, fetchImpl);
  const uri = `lcars://artifact/outline/${docId}`;
  const doc = await outlineApi<OutlineDocInfo>(
    origin,
    key,
    'documents.info',
    { id: docId },
    fetchImpl,
  );

  const comments: OutlineCommentRecord[] = [];
  let offset = 0;
  const limit = 100;
  for (;;) {
    const page = await outlineApi<OutlineCommentRecord[]>(
      origin,
      key,
      'comments.list',
      { documentId: docId, limit, offset },
      fetchImpl,
    );
    if (!Array.isArray(page) || page.length === 0) break;
    comments.push(...page);
    if (page.length < limit) break;
    offset += page.length;
  }

  const prior = await findExistingArtifactByUri(deps.transport, uri);

  return reconstructOutlineFeedback({
    uri,
    ...(prior?.viewer ? { viewer: prior.viewer } : {}),
    comments,
    remoteRevision: doc.revision ?? null,
    ...(prior?.remoteRevision !== undefined
      ? { localRemoteRevision: prior.remoteRevision }
      : {}),
    ...(prior?.contentSha256 !== undefined
      ? { localContentSha256: prior.contentSha256 }
      : {}),
    remoteContentSha256: sha256Text(doc.text ?? ''),
    ...(options.since ? { since: options.since } : {}),
  });
}
