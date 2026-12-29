import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  isSafeIdentifier,
  sessionArchiveBucketName,
} from '@agent-lcars/telemetry';

import {
  HOOK_CONFIG_DIRECTORY,
  type HookWriterCredentials,
  loadHookClientConfig,
} from '../hook/hook-config';
import { EVENTS_KEY } from './host-secrets';
import { uploadingAgents } from './rollout';

export interface ArchiveHost {
  /** The host's folder in the archive. */
  readonly name: string;
  readonly bucket: string;
  /** Allowlist spellings, which fix a repository's capitals. */
  readonly repos: readonly string[];
  /** The key that uploads files. */
  readonly uploadKeyFile: string;
  /** Writes entries; absent when the telemetry key is missing. */
  readonly writer?: HookWriterCredentials;
}

export function archiveHost(env: NodeJS.ProcessEnv, home: string): ArchiveHost {
  const config = loadHookClientConfig({ env, homeDirectory: home });
  const name = env['LCARS_ARCHIVE_HOST']?.trim() || config.host;
  if (!isSafeIdentifier(name)) throw new Error('invalid archive host name');
  return {
    name,
    bucket:
      env['AGENT_TELEMETRY_ARCHIVE_BUCKET']?.trim() ||
      sessionArchiveBucketName(config.writer?.projectId ?? 'agent-lcars'),
    repos: config.repos,
    uploadKeyFile:
      env['LCARS_ARCHIVE_CREDENTIALS_FILE']?.trim() ||
      env['LCARS_EVENTS_CREDENTIALS_FILE']?.trim() ||
      path.join(home, HOOK_CONFIG_DIRECTORY, EVENTS_KEY),
    // A runner archives its own sessions when it finalizes them.
    ...(config.writer && !config.runner && { writer: config.writer }),
  };
}

export function archiveMode(
  env: NodeJS.ProcessEnv,
  home: string,
): 'off' | 'dry_run' | 'upload' {
  let host: ArchiveHost;
  try {
    host = archiveHost(env, home);
  } catch {
    // The archiver's own process reports it, and event delivery goes on.
    return 'upload';
  }
  if (!host.writer || !fs.existsSync(host.uploadKeyFile)) return 'off';
  return uploadingAgents(host.name).length > 0 ? 'upload' : 'dry_run';
}
