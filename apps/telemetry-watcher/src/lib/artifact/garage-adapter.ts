import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  type ArtifactFileEntry,
  type ArtifactSummary,
  MAX_ARTIFACT_FILES,
} from '@agent-lcars/work';

import { type ProgramResult, runProgram } from './run-program';
import type { ArtifactTransport } from './transport';

const DEFAULT_GARAGE_BUCKET = 'lcars-job-artifacts';
const SAFE_PREFIX_PATTERN = /^[A-Za-z0-9._/-]+$/u;

export interface GaragePublishOptions {
  readonly bucket?: string;
  readonly prefix?: string;
  readonly rcloneConfig?: string;
  readonly title?: string;
  readonly sources: readonly string[];
}

export interface GarageAdapterDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly transport: ArtifactTransport;
  readonly runRclone?: (args: readonly string[]) => Promise<ProgramResult>;
}

export interface GaragePublishResult {
  readonly ok: true;
  readonly uri: string;
  readonly externalId: string;
  readonly totalFiles: number;
  readonly artifact?: ArtifactSummary;
  readonly warning?: string;
}

function collectFiles(
  sources: readonly string[],
): { readonly fullPath: string; readonly relName: string }[] {
  const out: { fullPath: string; relName: string }[] = [];
  const walk = (baseDir: string, current: string) => {
    const stat = fs.statSync(current);
    if (stat.isFile()) {
      out.push({
        fullPath: current,
        relName: path.relative(baseDir, current).replaceAll(path.sep, '/'),
      });
      return;
    }
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(current).sort()) {
        walk(baseDir, path.join(current, entry));
      }
    }
  };
  for (const src of sources) {
    if (!fs.existsSync(src)) {
      throw new Error(`Source path not found: ${src}`);
    }
    const stat = fs.statSync(src);
    if (stat.isDirectory()) {
      walk(src, src);
    } else if (stat.isFile()) {
      out.push({ fullPath: src, relName: path.basename(src) });
    }
  }
  return out;
}

/** The rclone configuration a job's secrets provisioned, if any. */
function provisionedRcloneConfig(env: NodeJS.ProcessEnv): string | undefined {
  const secretDir = env['LCARS_JOB_SECRET_FILES_DIR']?.trim();
  if (!secretDir) return undefined;
  const config = path.join(secretDir, 'garage-rclone');
  return fs.existsSync(config) ? config : undefined;
}

export async function publishGarage(
  options: GaragePublishOptions,
  deps: GarageAdapterDeps,
): Promise<GaragePublishResult> {
  const bucket = (options.bucket ?? DEFAULT_GARAGE_BUCKET).trim();
  if (bucket === 'eval-history') {
    throw new Error(
      'Bucket "eval-history" is reserved for `repo-eval-history` (see homelab docs/garage.md); do not upload raw files directly.',
    );
  }
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/u.test(bucket)) {
    throw new Error(`Invalid Garage bucket name: ${bucket}`);
  }

  const rawPrefix = (options.prefix ?? '').trim().replace(/\/+$/u, '');
  if (
    !rawPrefix ||
    rawPrefix.startsWith('/') ||
    !SAFE_PREFIX_PATTERN.test(rawPrefix) ||
    rawPrefix.split('/').includes('..')
  ) {
    throw new Error(
      '--prefix is required and must match [A-Za-z0-9._/-] with no leading "/" or ".." segments',
    );
  }

  const rcloneConfig =
    options.rcloneConfig?.trim() || provisionedRcloneConfig(deps.env);
  if (!rcloneConfig || !fs.existsSync(rcloneConfig)) {
    throw new Error(
      'Garage publish requires an explicit --rclone-config file (or $LCARS_JOB_SECRET_FILES_DIR/garage-rclone on provisioned jobs)',
    );
  }
  if (options.sources.length === 0) {
    throw new Error('At least one source file or directory is required');
  }

  const allFiles = collectFiles(options.sources);
  const digest = createHash('sha256');
  const entries: ArtifactFileEntry[] = [];

  for (const item of allFiles) {
    const buf = fs.readFileSync(item.fullPath);
    const sha256 = createHash('sha256').update(buf).digest('hex');
    digest.update(`${item.relName}:${sha256}\n`);
    if (entries.length < MAX_ARTIFACT_FILES) {
      entries.push({
        name: item.relName.slice(0, 256),
        bytes: buf.length,
        sha256,
      });
    }
  }

  const remoteTarget = `garage:${bucket}/${rawPrefix}`;
  const runRclone =
    deps.runRclone ??
    ((args: readonly string[]) => runProgram('rclone', args, 300_000));

  for (const src of options.sources) {
    const res = await runRclone([
      '--config',
      rcloneConfig,
      'copy',
      src,
      remoteTarget,
      '--immutable',
      '--checksum',
    ]);
    if (res.status !== 0) {
      throw new Error(
        `rclone copy failed (exit ${res.status ?? 'error'}): ${res.stderr.trim()}`,
      );
    }
  }

  const externalId = `${bucket}/${rawPrefix}`;
  const uri = `lcars://artifact/garage/${externalId}`;
  const contentSha256 = digest.digest('hex');

  let artifact: ArtifactSummary | undefined;
  let warning: string | undefined;
  if (deps.transport.mode !== 'none') {
    const upserted = await deps.transport.upsert({
      uri,
      provider: 'garage',
      externalId,
      title: options.title?.trim() || externalId,
      contentSha256,
      totalFiles: allFiles.length,
      files: entries,
      source: 'cli',
      // This publisher subscribes nobody, so it must not end another watch.
      watch: false,
    });
    if (upserted.ok) {
      artifact = upserted.artifact;
    } else {
      warning = `Artifact uploaded to Garage, but LCARS pointer registration failed: ${upserted.error}`;
    }
  }

  return {
    ok: true,
    uri,
    externalId,
    totalFiles: allFiles.length,
    ...(artifact ? { artifact } : {}),
    ...(warning ? { warning } : {}),
  };
}
