import * as fs from 'node:fs';
import * as path from 'node:path';

import {
  classifyPlanFilePath,
  classifyProofFilePath,
  mergeSessionPlans,
  parseMarkdownPlan,
  parseProofReport,
  type SessionPlan,
  type SessionPlanProof,
} from '@agent-lcars/telemetry';

export const MAX_WORKSPACE_PLAN_BYTES = 256 * 1024;

const ROOT_PLAN_CANDIDATES = [
  'egm_lite_checklist.md',
  'PLAN.md',
  'TODO.md',
] as const;

const PROOF_CANDIDATES = [
  'goldfish_review_report.md',
  'critic_report.md',
  'implementation_readiness_report.md',
  'proof.md',
  'verification.md',
] as const;

function isWithinDir(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return (
    rel === '' ||
    (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

function resolveContainedPath(
  realCwd: string,
  candidatePath: string,
): string | undefined {
  try {
    const realTarget = fs.realpathSync(candidatePath);
    return isWithinDir(realCwd, realTarget) ? realTarget : undefined;
  } catch {
    return undefined;
  }
}

function readBoundedFile(
  filePath: string,
  maxBytes: number,
  realCwd: string,
): { content: string; mtimeIso: string } | undefined {
  const realTarget = resolveContainedPath(realCwd, filePath);
  if (!realTarget) return undefined;
  let fd: number | undefined;
  try {
    const preStat = fs.lstatSync(realTarget);
    if (!preStat.isFile() || preStat.size === 0 || preStat.size > maxBytes) {
      return undefined;
    }
    const flags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0);
    fd = fs.openSync(realTarget, flags);
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > maxBytes) {
      return undefined;
    }
    const content = fs.readFileSync(fd, 'utf8');
    return { content, mtimeIso: stat.mtime.toISOString() };
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure on read-only descriptor.
      }
    }
  }
}

function findLatestOpenSpecTasks(
  cwd: string,
  realCwd: string,
): { filePath: string; mtimeMs: number } | undefined {
  const changesDir = path.join(cwd, 'openspec', 'changes');
  if (!resolveContainedPath(realCwd, changesDir)) {
    return undefined;
  }
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(changesDir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  let latest: { filePath: string; mtimeMs: number } | undefined;
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'archive') continue;
    const candidate = path.join(changesDir, entry.name, 'tasks.md');
    const realCandidate = resolveContainedPath(realCwd, candidate);
    if (!realCandidate) continue;
    try {
      const stat = fs.lstatSync(realCandidate);
      if (stat.isFile() && (!latest || stat.mtimeMs > latest.mtimeMs)) {
        latest = { filePath: candidate, mtimeMs: stat.mtimeMs };
      }
    } catch {
      // Absent or unreadable.
    }
  }
  return latest;
}

function findLatestDriftReport(
  cwd: string,
  realCwd: string,
): string | undefined {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(cwd, { withFileTypes: true });
  } catch {
    return undefined;
  }
  let latest: { filePath: string; mtimeMs: number } | undefined;
  for (const entry of entries) {
    if (
      !entry.name.toLowerCase().endsWith('_drift_report.md') ||
      (!entry.isFile() && !entry.isSymbolicLink())
    ) {
      continue;
    }
    const candidate = path.join(cwd, entry.name);
    const realCandidate = resolveContainedPath(realCwd, candidate);
    if (!realCandidate) continue;
    try {
      const stat = fs.lstatSync(realCandidate);
      if (stat.isFile() && (!latest || stat.mtimeMs > latest.mtimeMs)) {
        latest = { filePath: candidate, mtimeMs: stat.mtimeMs };
      }
    } catch {
      // Ignore unreadable entry.
    }
  }
  return latest?.filePath;
}

function resolveInsideCwd(
  cwd: string,
  realCwd: string,
  relPath: string,
): string | undefined {
  if (relPath.startsWith('~') || path.isAbsolute(relPath)) return undefined;
  const resolvedCwd = path.resolve(cwd);
  const resolved = path.resolve(resolvedCwd, relPath);
  if (!isWithinDir(resolvedCwd, resolved)) {
    return undefined;
  }
  if (!resolveContainedPath(realCwd, resolved)) {
    return undefined;
  }
  return resolved;
}

export interface DiscoverWorkspacePlanOptions {
  existingPlan?: SessionPlan;
  maxFileBytes?: number;
}

/**
 * Discovers EGM and popular Markdown plan/proof files in `cwd` and merges
 * them with any transcript-extracted `existingPlan`. Strictly bounded in file
 * size and directory depth, and always fail-soft on I/O errors.
 */
export function discoverWorkspacePlan(
  cwd: string | undefined,
  options: DiscoverWorkspacePlanOptions = {},
): SessionPlan | undefined {
  const { existingPlan, maxFileBytes = MAX_WORKSPACE_PLAN_BYTES } = options;
  if (!cwd) return existingPlan;

  let realCwd: string;
  try {
    realCwd = fs.realpathSync(cwd);
  } catch {
    return existingPlan;
  }

  const candidates: string[] = [];

  // 1. Explicit existing repo-relative sourcePath (refreshes edits on disk).
  if (existingPlan?.sourcePath) {
    const resolved = resolveInsideCwd(cwd, realCwd, existingPlan.sourcePath);
    if (resolved && classifyPlanFilePath(resolved)) {
      candidates.push(resolved);
    }
  }

  // 2. EGM-Lite checklist at cwd.
  candidates.push(path.join(cwd, 'egm_lite_checklist.md'));

  // 3. Most recently modified active OpenSpec tasks.md.
  const openSpec = findLatestOpenSpecTasks(cwd, realCwd);
  if (openSpec) candidates.push(openSpec.filePath);

  // 4. Generic repository plan files.
  for (const name of ROOT_PLAN_CANDIDATES) {
    if (name !== 'egm_lite_checklist.md') {
      candidates.push(path.join(cwd, name));
    }
  }

  let filePlan: SessionPlan | undefined;
  const seenCandidates = new Set<string>();
  for (const candidate of candidates) {
    if (seenCandidates.has(candidate)) continue;
    seenCandidates.add(candidate);
    const loaded = readBoundedFile(candidate, maxFileBytes, realCwd);
    if (!loaded) continue;
    const parsed = parseMarkdownPlan(loaded.content, {
      filePath: candidate,
      cwd,
      updatedAt: loaded.mtimeIso,
    });
    if (parsed) {
      filePlan = parsed;
      break;
    }
  }

  // Discover companion EGM/verification proof files only when a plan exists
  // (either on disk or from the transcript) so unrelated workspaces stay clean.
  if (!filePlan && !existingPlan) {
    return undefined;
  }

  const proofs: SessionPlanProof[] = [];
  const proofDirs = new Set<string>([cwd]);
  if (filePlan?.sourcePath) {
    const resolved = resolveInsideCwd(cwd, realCwd, filePlan.sourcePath);
    if (resolved) proofDirs.add(path.dirname(resolved));
  }

  const seenProofs = new Set<string>();
  for (const dir of proofDirs) {
    for (const name of PROOF_CANDIDATES) {
      const candidate = path.join(dir, name);
      if (seenProofs.has(candidate)) continue;
      seenProofs.add(candidate);
      if (!classifyProofFilePath(candidate)) continue;
      const loaded = readBoundedFile(candidate, maxFileBytes, realCwd);
      if (!loaded) continue;
      const proof = parseProofReport(loaded.content, candidate, cwd);
      if (proof) proofs.push(proof);
    }
  }

  const driftReport = findLatestDriftReport(cwd, realCwd);
  if (driftReport && !seenProofs.has(driftReport)) {
    const loaded = readBoundedFile(driftReport, maxFileBytes, realCwd);
    if (loaded) {
      const proof = parseProofReport(loaded.content, driftReport, cwd);
      if (proof) proofs.push(proof);
    }
  }

  return mergeSessionPlans(filePlan, existingPlan, proofs);
}
