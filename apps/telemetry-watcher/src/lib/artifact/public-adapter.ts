import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  type ArtifactFileEntry,
  artifactRecordId,
  type ArtifactSummary,
  artifactUriSchema,
  MAX_ARTIFACT_FILES,
} from '@agent-lcars/work';

import { type ProgramResult, runProgram } from './run-program';
import type { ArtifactTransport } from './transport';

export const PUBLIC_ORIGIN = 'https://pub.jlapenna.net';
const REMOTE = 'garage:public-artifacts';
const NAME_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
/** Homelab's probes read this object; it is not a folder to publish over. */
const RESERVED_NAMES: ReadonlySet<string> = new Set(['healthz']);
const MAX_FILE_BYTES = 100 * 1024 * 1024;
const RCLONE_DIRECTORY_NOT_FOUND = 3;

export interface PublicAdapterDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly transport: ArtifactTransport;
  readonly runRclone?: (args: readonly string[]) => Promise<ProgramResult>;
}

export interface PublicPublishOptions {
  readonly title?: string;
  readonly name?: string;
  readonly replace?: boolean;
  readonly rcloneConfig?: string;
  /** The original's record id or `uri` (docs/artifacts.md §5.3). */
  readonly from?: string;
  readonly sources: readonly string[];
}

export interface PublicPublishResult {
  readonly ok: true;
  readonly name: string;
  /** The page, or each file when there is no page. */
  readonly urls: readonly string[];
  readonly totalFiles: number;
  readonly artifact?: ArtifactSummary;
  readonly warning?: string;
}

type Rclone = (args: readonly string[]) => Promise<ProgramResult>;

function rcloneFor(
  rcloneConfig: string | undefined,
  deps: PublicAdapterDeps,
): Rclone {
  const home = deps.homeDir ?? deps.env['HOME'] ?? os.homedir();
  const config =
    rcloneConfig?.trim() ||
    path.join(home, '.config', 'agent-lcars', 'public-artifacts-rclone.conf');
  if (!fs.existsSync(config)) {
    throw new Error(
      `Public files credential not found: ${config}. Homelab installs it (docs/garage.md, "Public files"); repository jobs do not have it.`,
    );
  }
  const run =
    deps.runRclone ??
    ((args: readonly string[]) => runProgram('rclone', args, 600_000));
  return (args) => run(['--config', config, ...args]);
}

async function mustRun(rclone: Rclone, args: readonly string[]) {
  const res = await rclone(args);
  if (res.status !== 0) {
    throw new Error(
      `rclone ${args[0]} failed (exit ${res.status ?? 'error'}): ${res.stderr.trim()}`,
    );
  }
  return res.stdout;
}

/** The names directly under a remote folder; empty when it does not exist. */
async function remoteEntries(
  rclone: Rclone,
  args: readonly string[],
): Promise<string[]> {
  const res = await rclone(['lsf', ...args]);
  if (res.status === RCLONE_DIRECTORY_NOT_FOUND) return [];
  if (res.status !== 0) {
    throw new Error(
      `rclone lsf failed (exit ${res.status ?? 'error'}): ${res.stderr.trim()}`,
    );
  }
  return res.stdout.split('\n').filter(Boolean);
}

function validName(name: string): string {
  if (!NAME_PATTERN.test(name) || RESERVED_NAMES.has(name)) {
    throw new Error(
      `Invalid public name "${name}": use up to 64 lowercase letters, digits and hyphens`,
    );
  }
  return name;
}

function nameFromTitle(title: string): string {
  return title
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .slice(0, 64)
    .replace(/^-+|-+$/gu, '');
}

/** Everything here becomes public, so a file the caller may not have noticed
 * (hidden, or a link) stops the publish. The path leading to a source is the
 * caller's own choice: worktrees and scratch folders sit under hidden ones. */
function collectPublicFiles(sources: readonly string[]): Map<string, string> {
  const files = new Map<string, string>();
  const add = (relName: string, fullPath: string, size: number) => {
    if (files.has(relName)) {
      throw new Error(`Two files would be published as "${relName}"`);
    }
    if (size > MAX_FILE_BYTES) {
      throw new Error(`File is over 100 MiB: ${fullPath}`);
    }
    files.set(relName, fullPath);
  };
  const visible = (fullPath: string) => {
    if (path.basename(fullPath).startsWith('.')) {
      throw new Error(`Refusing to publish a hidden file: ${fullPath}`);
    }
  };
  const walk = (dir: string, prefix: string) => {
    for (const entry of fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name))) {
      const fullPath = path.join(dir, entry.name);
      visible(fullPath);
      if (entry.isDirectory()) {
        walk(fullPath, `${prefix}${entry.name}/`);
      } else if (entry.isFile()) {
        add(`${prefix}${entry.name}`, fullPath, fs.statSync(fullPath).size);
      } else {
        throw new Error(
          `Refusing to publish a link or special file: ${fullPath}`,
        );
      }
    }
  };
  for (const source of sources) {
    const fullPath = path.resolve(source);
    if (!fs.existsSync(fullPath)) {
      throw new Error(`Source path not found: ${source}`);
    }
    visible(fullPath);
    const stat = fs.lstatSync(fullPath);
    if (stat.isDirectory()) {
      walk(fullPath, '');
    } else if (stat.isFile()) {
      add(path.basename(fullPath), fullPath, stat.size);
    } else {
      throw new Error(`Refusing to publish a link or special file: ${source}`);
    }
  }
  if (files.size === 0) {
    throw new Error('At least one source file is required');
  }
  return files;
}

/** Picks what the folder's URL shows, rendering Markdown to a page. */
async function stagePublicFiles(
  files: Map<string, string>,
  title: string,
  stageDir: string,
): Promise<{ readonly names: string[]; readonly hasPage: boolean }> {
  const markdown = [...files.keys()].filter((f) =>
    /\.(md|markdown)$/iu.test(f),
  );
  if (markdown.length > 1) {
    throw new Error(
      `Publish one Markdown file at a time; got ${markdown.join(', ')}`,
    );
  }
  if (markdown.length === 1 && files.has('index.html')) {
    throw new Error('Publish either a Markdown file or index.html, not both');
  }
  const topLevelHtml = [...files.keys()].filter((f) =>
    /^[^/]+\.html?$/iu.test(f),
  );
  const soleHtml =
    markdown.length === 0 && topLevelHtml.length === 1
      ? topLevelHtml[0]
      : undefined;

  const names: string[] = [];
  const target = (relName: string) => {
    const dest = path.join(stageDir, relName);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    names.push(relName);
    return dest;
  };
  for (const [relName, fullPath] of files) {
    if (relName === markdown[0]) {
      // eslint-disable-next-line no-restricted-syntax -- loaded on demand: other `lcars` commands must not evaluate React.
      const { renderPublicPage } = await import('./public-page');
      const page = renderPublicPage(fs.readFileSync(fullPath, 'utf8'), title);
      const missing = page.localImages.filter(
        (image) => !files.has(path.posix.normalize(image)),
      );
      if (missing.length > 0) {
        throw new Error(
          `${relName} shows images that are not among the published files: ${missing.join(', ')}`,
        );
      }
      fs.writeFileSync(target('index.html'), page.html);
    } else {
      fs.copyFileSync(
        fullPath,
        target(relName === soleHtml ? 'index.html' : relName),
      );
    }
  }
  return { names, hasPage: names.includes('index.html') };
}

/** The original a copy is made from and its version now, read before anything
 * becomes public. */
async function readOriginal(
  from: string,
  transport: ArtifactTransport,
): Promise<{ uri: string; revision: number }> {
  if (transport.mode !== 'run' && transport.mode !== 'session') {
    throw new Error(
      '--from needs an LCARS session or run to record the copy; nothing was published',
    );
  }
  const uri = artifactUriSchema.safeParse(from);
  const found = await transport.get(
    uri.success ? artifactRecordId(uri.data) : from,
  );
  if (!found.ok) {
    throw new Error(`Could not read ${from}: ${found.error}`);
  }
  if (!found.artifact) {
    throw new Error(
      `No artifact ${from} that this caller may update; nothing was published`,
    );
  }
  if (found.artifact.provider === 'public') {
    throw new Error(`${from} is itself a public item; nothing was published`);
  }
  const { uri: originalUri, revision } = found.artifact;
  return { uri: originalUri, revision };
}

export async function publishPublic(
  options: PublicPublishOptions,
  deps: PublicAdapterDeps,
): Promise<PublicPublishResult> {
  const title = options.title?.trim() || options.name?.trim();
  if (!title) throw new Error('--title or --name is required');
  const name = validName(options.name?.trim() || nameFromTitle(title));
  const files = collectPublicFiles(options.sources);
  const rclone = rcloneFor(options.rcloneConfig, deps);
  const copyOf =
    options.from === undefined
      ? undefined
      : await readOriginal(options.from, deps.transport);

  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-public-'));
  try {
    const { names, hasPage } = await stagePublicFiles(files, title, stageDir);
    const remote = `${REMOTE}/${name}`;
    if (
      !options.replace &&
      (await remoteEntries(rclone, [remote])).length > 0
    ) {
      throw new Error(
        `${PUBLIC_ORIGIN}/${name}/ already exists. Pass --replace to overwrite it, or choose another --name.`,
      );
    }
    // Without --replace, never change or delete an object another publisher
    // wrote after the check above.
    await mustRun(rclone, [
      ...(options.replace ? ['sync'] : ['copy', '--immutable']),
      '--checksum',
      stageDir,
      remote,
    ]);

    const digest = createHash('sha256');
    const entries: ArtifactFileEntry[] = [];
    for (const relName of names) {
      const buf = fs.readFileSync(path.join(stageDir, relName));
      const sha256 = createHash('sha256').update(buf).digest('hex');
      digest.update(`${relName}:${sha256}\n`);
      if (entries.length < MAX_ARTIFACT_FILES) {
        entries.push({
          name: relName.slice(0, 256),
          bytes: buf.length,
          sha256,
        });
      }
    }
    const base = `${PUBLIC_ORIGIN}/${name}/`;
    const urls = hasPage
      ? [base]
      : names.map(
          (relName) =>
            base + relName.split('/').map(encodeURIComponent).join('/'),
        );

    let artifact: ArtifactSummary | undefined;
    let warning: string | undefined;
    if (deps.transport.mode !== 'none') {
      const upserted = await deps.transport.upsert({
        uri: `lcars://artifact/public/${name}`,
        provider: 'public',
        externalId: name,
        title,
        viewerUrl: urls[0],
        contentSha256: digest.digest('hex'),
        totalFiles: names.length,
        files: entries,
        source: 'cli',
        ...(copyOf && { copyOf }),
      });
      if (upserted.ok) {
        artifact = upserted.artifact;
      } else {
        warning = `Published, but LCARS pointer registration failed: ${upserted.error}`;
      }
    }
    return {
      ok: true,
      name,
      urls,
      totalFiles: names.length,
      ...(artifact ? { artifact } : {}),
      ...(warning ? { warning } : {}),
    };
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

export interface UnpublishResult {
  readonly name: string;
  /** False when the folder was already gone and only LCARS needed clearing. */
  readonly deleted: boolean;
  readonly warning?: string;
}

/** Accepts a name or any URL inside its folder. */
export async function unpublishPublic(
  target: string,
  rcloneConfig: string | undefined,
  deps: PublicAdapterDeps,
): Promise<UnpublishResult> {
  let raw = target;
  if (/^[a-z]+:\/\//iu.test(target)) {
    const url = new URL(target);
    if (url.origin !== PUBLIC_ORIGIN) {
      throw new Error(`Not a ${PUBLIC_ORIGIN} URL: ${target}`);
    }
    raw = url.pathname.split('/')[1] ?? '';
  }
  const name = validName(raw);
  const rclone = rcloneFor(rcloneConfig, deps);
  const remote = `${REMOTE}/${name}`;
  const deleted = (await remoteEntries(rclone, [remote])).length > 0;
  if (deleted) await mustRun(rclone, ['purge', remote]);
  const cleared = await deps.transport.upsert({
    uri: `lcars://artifact/public/${name}`,
    provider: 'public',
    externalId: name,
    title: name,
    totalFiles: 0,
    files: [],
    source: 'cli',
    unpublished: true,
  });
  if (cleared.ok) return { name, deleted };
  if (!deleted) {
    throw new Error(
      `Nothing is published at ${PUBLIC_ORIGIN}/${name}/ (LCARS: ${cleared.error})`,
    );
  }
  return {
    name,
    deleted,
    warning: `Unpublished, but LCARS could not clear its record: ${cleared.error}`,
  };
}

export async function listPublic(
  rcloneConfig: string | undefined,
  deps: PublicAdapterDeps,
): Promise<string[]> {
  const entries = await remoteEntries(rcloneFor(rcloneConfig, deps), [
    '--dirs-only',
    REMOTE,
  ]);
  return entries.map((entry) => `${PUBLIC_ORIGIN}/${entry}`);
}
