import { asArray, asRecord, asString } from './unknown-value';

export const SESSION_PLAN_FORMATS = [
  'egm-lite',
  'egm-classic',
  'egm-openspec',
  'claude-plan',
  'codex-plan',
  'antigravity-plan',
  'opencode-plan',
  'superpowers-plan',
  'markdown-plan',
] as const;

export type SessionPlanFormat = (typeof SESSION_PLAN_FORMATS)[number];

export const SESSION_PLAN_FORMAT_LABELS: Record<SessionPlanFormat, string> = {
  'egm-lite': 'EGM Lite',
  'egm-classic': 'EGM Classic',
  'egm-openspec': 'OpenSpec',
  'claude-plan': 'Claude Plan',
  'codex-plan': 'Codex Plan',
  'antigravity-plan': 'Antigravity Plan',
  'opencode-plan': 'OpenCode Plan',
  'superpowers-plan': 'Superpowers',
  'markdown-plan': 'Markdown Plan',
};

export const SESSION_PLAN_STEP_STATUSES = [
  'pending',
  'in_progress',
  'completed',
  'skipped',
  'failed',
] as const;

export type SessionPlanStepStatus = (typeof SESSION_PLAN_STEP_STATUSES)[number];

export const SESSION_PLAN_PROOF_KINDS = [
  'spec-review',
  'diff-review',
  'goldfish-review',
  'verification',
  'drift-report',
] as const;

export type SessionPlanProofKind = (typeof SESSION_PLAN_PROOF_KINDS)[number];

export const SESSION_PLAN_PROOF_STATUSES = [
  'passed',
  'failed',
  'pending',
  'skipped',
] as const;

export type SessionPlanProofStatus =
  (typeof SESSION_PLAN_PROOF_STATUSES)[number];

export interface SessionPlanStep {
  title: string;
  status: SessionPlanStepStatus;
  section?: string;
}

export interface SessionPlanProof {
  label: string;
  kind: SessionPlanProofKind;
  status: SessionPlanProofStatus;
  path?: string;
  detail?: string;
}

export interface SessionPlan {
  format: SessionPlanFormat;
  title?: string;
  sourcePath?: string;
  totalSteps: number;
  completedSteps: number;
  inProgressSteps: number;
  failedSteps: number;
  skippedSteps: number;
  steps: SessionPlanStep[];
  truncated?: boolean;
  proofs?: SessionPlanProof[];
  updatedAt?: string;
}

export const MAX_SESSION_PLAN_STEPS = 50;
export const MAX_SESSION_PLAN_PROOFS = 10;
export const MAX_PLAN_TITLE_LEN = 160;
export const MAX_PLAN_SECTION_LEN = 80;
export const MAX_PLAN_PATH_LEN = 200;
export const MAX_PROOF_LABEL_LEN = 80;
export const MAX_PROOF_DETAIL_LEN = 120;

const FORMAT_SET = new Set<string>(SESSION_PLAN_FORMATS);
const STEP_STATUS_SET = new Set<string>(SESSION_PLAN_STEP_STATUSES);
const PROOF_KIND_SET = new Set<string>(SESSION_PLAN_PROOF_KINDS);
const PROOF_STATUS_SET = new Set<string>(SESSION_PLAN_PROOF_STATUSES);

export function isSessionPlanFormat(
  value: unknown,
): value is SessionPlanFormat {
  return typeof value === 'string' && FORMAT_SET.has(value);
}

export function isEgmPlanFormat(format: SessionPlanFormat): boolean {
  return (
    format === 'egm-lite' ||
    format === 'egm-classic' ||
    format === 'egm-openspec'
  );
}

export function cleanSingleLine(
  value: string | undefined,
  maxLength: number,
): string | undefined {
  if (!value) return undefined;
  const collapsed = value.replace(/\s+/gu, ' ').trim();
  if (!collapsed) return undefined;
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) end--;
  return value.slice(0, end);
}

/**
 * Returns the path from the first `<segment>/` path component onward (at the
 * start or after a `/`), requiring at least one character after it. Linear
 * scan instead of a backtracking regex.
 */
function sliceFromSegment(path: string, segment: string): string | undefined {
  const prefix = `${segment}/`;
  const start = path.startsWith(prefix) ? 0 : path.indexOf(`/${prefix}`) + 1;
  if (path.startsWith(prefix) || start > 0) {
    const rest = path.slice(start);
    if (rest.length > prefix.length) return rest;
  }
  return undefined;
}

/**
 * Normalizes a plan or proof file path so Firestore never stores raw
 * workstation home directories. Keeps repo-relative paths when inside `cwd`,
 * collapses `~/.claude/plans/<name>` / `~/.codex/plans/<name>`, and falls back
 * to the basename for other absolute paths.
 */
export function normalizePlanPath(
  rawPath: string | undefined,
  cwd?: string,
): string | undefined {
  if (!rawPath) return undefined;
  const normalized = rawPath.replace(/\\/gu, '/').trim();
  if (!normalized) return undefined;

  if (cwd) {
    const normCwd = trimTrailingSlashes(cwd.replace(/\\/gu, '/'));
    if (normCwd && normalized.startsWith(`${normCwd}/`)) {
      return cleanSingleLine(
        normalized.slice(normCwd.length + 1),
        MAX_PLAN_PATH_LEN,
      );
    }
  }

  const claudePlans = normalized.match(/\/\.claude\/plans\/([^/]+)$/u);
  if (claudePlans?.[1]) {
    return cleanSingleLine(
      `~/.claude/plans/${claudePlans[1]}`,
      MAX_PLAN_PATH_LEN,
    );
  }
  const codexPlans = normalized.match(/\/\.codex\/plans\/([^/]+)$/u);
  if (codexPlans?.[1]) {
    return cleanSingleLine(
      `~/.codex/plans/${codexPlans[1]}`,
      MAX_PLAN_PATH_LEN,
    );
  }
  const openspecRel = sliceFromSegment(normalized, 'openspec');
  if (openspecRel) return cleanSingleLine(openspecRel, MAX_PLAN_PATH_LEN);
  const docsRel = sliceFromSegment(normalized, 'docs');
  if (docsRel) return cleanSingleLine(docsRel, MAX_PLAN_PATH_LEN);

  if (normalized.startsWith('/') || /^[A-Za-z]:\//u.test(normalized)) {
    const parts = normalized.split('/').filter(Boolean);
    const base = parts[parts.length - 1];
    return cleanSingleLine(base, MAX_PLAN_PATH_LEN);
  }

  return cleanSingleLine(normalized.replace(/^\.\//u, ''), MAX_PLAN_PATH_LEN);
}

export interface BuildSessionPlanInput {
  format: SessionPlanFormat;
  title?: string;
  sourcePath?: string;
  steps: readonly SessionPlanStep[];
  proofs?: readonly SessionPlanProof[];
  updatedAt?: string;
}

export function buildSessionPlan(input: BuildSessionPlanInput): SessionPlan {
  const sanitizedSteps: SessionPlanStep[] = [];
  let completedSteps = 0;
  let inProgressSteps = 0;
  let failedSteps = 0;
  let skippedSteps = 0;

  for (const rawStep of input.steps) {
    const title = cleanSingleLine(rawStep.title, MAX_PLAN_TITLE_LEN);
    if (!title) continue;
    const status = STEP_STATUS_SET.has(rawStep.status)
      ? rawStep.status
      : 'pending';
    if (status === 'completed') completedSteps++;
    else if (status === 'in_progress') inProgressSteps++;
    else if (status === 'failed') failedSteps++;
    else if (status === 'skipped') skippedSteps++;

    if (sanitizedSteps.length < MAX_SESSION_PLAN_STEPS) {
      const section = cleanSingleLine(rawStep.section, MAX_PLAN_SECTION_LEN);
      sanitizedSteps.push({
        title,
        status,
        ...(section && { section }),
      });
    }
  }

  const totalSteps =
    completedSteps +
    inProgressSteps +
    failedSteps +
    skippedSteps +
    input.steps.filter((s) => {
      const t = cleanSingleLine(s.title, MAX_PLAN_TITLE_LEN);
      if (!t) return false;
      const st = STEP_STATUS_SET.has(s.status) ? s.status : 'pending';
      return st === 'pending';
    }).length;

  const proofsByKey = new Map<string, SessionPlanProof>();
  if (input.proofs) {
    for (const rawProof of input.proofs) {
      const label = cleanSingleLine(rawProof.label, MAX_PROOF_LABEL_LEN);
      if (!label) continue;
      if (!PROOF_KIND_SET.has(rawProof.kind)) continue;
      if (!PROOF_STATUS_SET.has(rawProof.status)) continue;
      const proofPath = cleanSingleLine(rawProof.path, MAX_PLAN_PATH_LEN);
      const key = `${rawProof.kind}:${label.toLowerCase()}:${proofPath ?? ''}`;
      if (
        !proofsByKey.has(key) &&
        proofsByKey.size >= MAX_SESSION_PLAN_PROOFS
      ) {
        continue;
      }
      const detail = cleanSingleLine(rawProof.detail, MAX_PROOF_DETAIL_LEN);
      proofsByKey.set(key, {
        label,
        kind: rawProof.kind,
        status: rawProof.status,
        ...(proofPath && { path: proofPath }),
        ...(detail && { detail }),
      });
    }
  }
  const sanitizedProofs = Array.from(proofsByKey.values());

  const title = cleanSingleLine(input.title, MAX_PLAN_TITLE_LEN);
  const sourcePath = cleanSingleLine(input.sourcePath, MAX_PLAN_PATH_LEN);
  const updatedAt =
    input.updatedAt && Number.isFinite(Date.parse(input.updatedAt))
      ? input.updatedAt
      : undefined;

  return {
    format: input.format,
    ...(title && { title }),
    ...(sourcePath && { sourcePath }),
    totalSteps,
    completedSteps,
    inProgressSteps,
    failedSteps,
    skippedSteps,
    steps: sanitizedSteps,
    ...(totalSteps > MAX_SESSION_PLAN_STEPS && { truncated: true }),
    ...(sanitizedProofs.length > 0 && { proofs: sanitizedProofs }),
    ...(updatedAt && { updatedAt }),
  };
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/**
 * Defensively validates a persisted or spooled `SessionPlan`. Returns
 * `undefined` when malformed so a bad plan never makes a session unreadable.
 */
export function parseSessionPlan(value: unknown): SessionPlan | undefined {
  const record = asRecord(value);
  if (!record) return undefined;
  const format = record['format'];
  if (!isSessionPlanFormat(format)) return undefined;

  const totalSteps = record['totalSteps'];
  const completedSteps = record['completedSteps'];
  const inProgressSteps = record['inProgressSteps'];
  const failedSteps = record['failedSteps'];
  const skippedSteps = record['skippedSteps'];
  if (
    !isNonNegativeInt(totalSteps) ||
    !isNonNegativeInt(completedSteps) ||
    !isNonNegativeInt(inProgressSteps) ||
    !isNonNegativeInt(failedSteps) ||
    !isNonNegativeInt(skippedSteps)
  ) {
    return undefined;
  }

  const rawSteps = asArray(record['steps']);
  if (!rawSteps || rawSteps.length > MAX_SESSION_PLAN_STEPS) return undefined;
  const steps: SessionPlanStep[] = [];
  for (const item of rawSteps) {
    const stepRecord = asRecord(item);
    if (!stepRecord) return undefined;
    const title = cleanSingleLine(
      asString(stepRecord['title']),
      MAX_PLAN_TITLE_LEN,
    );
    const status = stepRecord['status'];
    if (!title || typeof status !== 'string' || !STEP_STATUS_SET.has(status)) {
      return undefined;
    }
    const section = cleanSingleLine(
      asString(stepRecord['section']),
      MAX_PLAN_SECTION_LEN,
    );
    steps.push({
      title,
      status: status as SessionPlanStepStatus,
      ...(section && { section }),
    });
  }

  let proofs: SessionPlanProof[] | undefined;
  if (record['proofs'] !== undefined) {
    const rawProofs = asArray(record['proofs']);
    if (!rawProofs || rawProofs.length > MAX_SESSION_PLAN_PROOFS) {
      return undefined;
    }
    proofs = [];
    for (const item of rawProofs) {
      const proofRecord = asRecord(item);
      if (!proofRecord) return undefined;
      const label = cleanSingleLine(
        asString(proofRecord['label']),
        MAX_PROOF_LABEL_LEN,
      );
      const kind = proofRecord['kind'];
      const status = proofRecord['status'];
      if (
        !label ||
        typeof kind !== 'string' ||
        !PROOF_KIND_SET.has(kind) ||
        typeof status !== 'string' ||
        !PROOF_STATUS_SET.has(status)
      ) {
        return undefined;
      }
      const proofPath = cleanSingleLine(
        asString(proofRecord['path']),
        MAX_PLAN_PATH_LEN,
      );
      const detail = cleanSingleLine(
        asString(proofRecord['detail']),
        MAX_PROOF_DETAIL_LEN,
      );
      proofs.push({
        label,
        kind: kind as SessionPlanProofKind,
        status: status as SessionPlanProofStatus,
        ...(proofPath && { path: proofPath }),
        ...(detail && { detail }),
      });
    }
  }

  const title = cleanSingleLine(asString(record['title']), MAX_PLAN_TITLE_LEN);
  const sourcePath = cleanSingleLine(
    asString(record['sourcePath']),
    MAX_PLAN_PATH_LEN,
  );
  const rawUpdatedAt = asString(record['updatedAt']);
  const updatedAt =
    rawUpdatedAt && Number.isFinite(Date.parse(rawUpdatedAt))
      ? rawUpdatedAt
      : undefined;
  const truncated = record['truncated'] === true;

  return {
    format,
    ...(title && { title }),
    ...(sourcePath && { sourcePath }),
    totalSteps,
    completedSteps,
    inProgressSteps,
    failedSteps,
    skippedSteps,
    steps,
    ...(truncated && { truncated: true }),
    ...(proofs && proofs.length > 0 && { proofs }),
    ...(updatedAt && { updatedAt }),
  };
}

/**
 * Rebuilds an already-built plan with replaced metadata or proofs while keeping
 * its step counters and `truncated` flag. A built plan holds at most
 * `MAX_SESSION_PLAN_STEPS` steps, so re-running `buildSessionPlan` over its
 * steps alone would shrink the totals of a longer plan.
 */
function rebuildPlan(
  base: SessionPlan,
  fields: Partial<BuildSessionPlanInput>,
): SessionPlan {
  const built = buildSessionPlan({ ...base, ...fields, steps: base.steps });
  const { truncated: _builtTruncated, ...rest } = built;
  const truncated =
    base.truncated === true || base.totalSteps > base.steps.length;
  return {
    ...rest,
    totalSteps: base.totalSteps,
    completedSteps: base.completedSteps,
    inProgressSteps: base.inProgressSteps,
    failedSteps: base.failedSteps,
    skippedSteps: base.skippedSteps,
    ...(truncated && { truncated: true }),
  };
}

/**
 * Merges a file-backed plan (for example EGM or OpenSpec) with a live
 * tool-call plan (TodoWrite / update_plan / update_steps / todowrite).
 *
 * - An EGM/OpenSpec file with parsed steps takes precedence.
 * - An EGM/OpenSpec file without checkboxes (such as a classic design doc)
 *   pairs with live tool-call steps while keeping its EGM format, sourcePath,
 *   title, and proofs.
 * - Otherwise whichever source has parsed steps wins, preferring file plans
 *   when both have steps.
 */
export function mergeSessionPlans(
  filePlan: SessionPlan | undefined,
  toolPlan: SessionPlan | undefined,
  extraProofs?: readonly SessionPlanProof[],
): SessionPlan | undefined {
  const freshProofs = [...(filePlan?.proofs ?? []), ...(extraProofs ?? [])];
  // `buildSessionPlan` assigns capped slots on a key's first occurrence and
  // keeps its last value, so fresh proofs both lead and close the list.
  const combinedProofs = [
    ...freshProofs,
    ...(toolPlan?.proofs ?? []),
    ...freshProofs,
  ];

  if (!filePlan && !toolPlan) return undefined;

  if (filePlan && !toolPlan) {
    return extraProofs?.length
      ? rebuildPlan(filePlan, { proofs: combinedProofs })
      : filePlan;
  }

  if (!filePlan && toolPlan) {
    return extraProofs?.length
      ? rebuildPlan(toolPlan, { proofs: combinedProofs })
      : toolPlan;
  }

  // Both filePlan and toolPlan exist.
  const fp = filePlan!;
  const tp = toolPlan!;

  if (isEgmPlanFormat(fp.format)) {
    if (fp.totalSteps > 0) {
      return rebuildPlan(fp, {
        proofs: combinedProofs,
        updatedAt:
          tp.updatedAt && (!fp.updatedAt || tp.updatedAt > fp.updatedAt)
            ? tp.updatedAt
            : fp.updatedAt,
      });
    }
    return rebuildPlan(tp, {
      format: fp.format,
      title: fp.title ?? tp.title,
      sourcePath: fp.sourcePath ?? tp.sourcePath,
      proofs: combinedProofs,
      updatedAt: tp.updatedAt ?? fp.updatedAt,
    });
  }

  if (fp.totalSteps > 0) {
    return rebuildPlan(fp, { proofs: combinedProofs });
  }

  return rebuildPlan(tp, {
    title: tp.title ?? fp.title,
    sourcePath: fp.sourcePath ?? tp.sourcePath,
    proofs: combinedProofs,
  });
}
