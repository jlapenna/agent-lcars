import type { SessionAgent } from '@agent-lcars/telemetry';

/** Sessions that started before this are never uploaded. */
export const ARCHIVE_START = new Date('2026-12-27T08:00:00.000Z');

const AGENTS: readonly SessionAgent[] = [
  'claude-code',
  'codex',
  'pi',
  'opencode',
  'antigravity',
];

/** Which agents upload, by archive host. A host without an entry only reports
 * `dry_run`. Hosts update themselves, so this is what limits a release. */
const UPLOADING: Readonly<Record<string, readonly SessionAgent[]>> = {
  homelab: AGENTS,
  laforge: AGENTS,
  laptop: AGENTS,
  pike: AGENTS,
  worf: AGENTS,
  // OpenClaw's own account on worf.
  'worf-openclaw': ['openclaw'],
};

export function uploadingAgents(host: string): readonly SessionAgent[] {
  return Object.hasOwn(UPLOADING, host) ? (UPLOADING[host] ?? []) : [];
}
