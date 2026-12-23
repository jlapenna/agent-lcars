import {
  buildSessionPlan,
  cleanSingleLine,
  MAX_PLAN_TITLE_LEN,
  MAX_PROOF_DETAIL_LEN,
  normalizePlanPath,
  type SessionPlan,
  type SessionPlanFormat,
  type SessionPlanProof,
  type SessionPlanProofKind,
  type SessionPlanProofStatus,
  type SessionPlanStep,
  type SessionPlanStepStatus,
} from './session-plan';
import { asArray, asRecord, asString } from './unknown-value';

const EGM_LITE_FILE_RE = /(?:^|\/)egm_lite_checklist\.md$/iu;
const OPENSPEC_TASKS_RE = /(?:^|\/)openspec\/changes\/([^/]+)\/tasks\.md$/iu;
const EGM_CLASSIC_DESIGN_RE = /(?:^|\/)docs\/designs\/([^/]+)\.md$/iu;
const CLAUDE_PLAN_FILE_RE = /(?:^|\/)\.claude\/plans\/([^/]+)\.md$/iu;
const CODEX_PLAN_FILE_RE = /(?:^|\/)\.codex\/plans\/([^/]+)\.md$/iu;
const SUPERPOWERS_PLAN_RE = /(?:^|\/)docs\/superpowers\/plans\/([^/]+)\.md$/iu;
const ANTIGRAVITY_PLAN_RE = /(?:^|\/)(?:implementation_plan|task)\.md$/iu;
const GENERIC_PLAN_FILE_RE =
  /(?:^|\/)(?:PLAN|TODO)\.md$|(?:^|\/)docs\/plans\/([^/]+)\.md$/iu;

const IGNORED_DESIGN_FILES = new Set(['readme.md', 'sitemap.md']);

export function classifyPlanFilePath(
  filePath: string | undefined,
): SessionPlanFormat | undefined {
  if (!filePath) return undefined;
  const norm = filePath.replace(/\\/gu, '/').trim();
  if (!norm) return undefined;
  const baseLower = norm.slice(norm.lastIndexOf('/') + 1).toLowerCase();

  if (EGM_LITE_FILE_RE.test(norm)) return 'egm-lite';
  if (OPENSPEC_TASKS_RE.test(norm)) return 'egm-openspec';
  if (
    EGM_CLASSIC_DESIGN_RE.test(norm) &&
    !IGNORED_DESIGN_FILES.has(baseLower)
  ) {
    return 'egm-classic';
  }
  if (CLAUDE_PLAN_FILE_RE.test(norm)) return 'claude-plan';
  if (CODEX_PLAN_FILE_RE.test(norm)) return 'codex-plan';
  if (SUPERPOWERS_PLAN_RE.test(norm)) return 'superpowers-plan';
  if (ANTIGRAVITY_PLAN_RE.test(norm)) return 'antigravity-plan';
  if (GENERIC_PLAN_FILE_RE.test(norm)) return 'markdown-plan';
  return undefined;
}

export function classifyProofFilePath(
  filePath: string | undefined,
): { kind: SessionPlanProofKind; label: string } | undefined {
  if (!filePath) return undefined;
  const norm = filePath.replace(/\\/gu, '/').trim();
  if (!norm) return undefined;
  const baseLower = norm.slice(norm.lastIndexOf('/') + 1).toLowerCase();

  if (baseLower === 'goldfish_review_report.md') {
    return { kind: 'goldfish-review', label: 'Goldfish Review' };
  }
  if (baseLower === 'critic_report.md') {
    return { kind: 'spec-review', label: 'Critic Review' };
  }
  if (baseLower === 'implementation_readiness_report.md') {
    return { kind: 'spec-review', label: 'Implementation Readiness' };
  }
  if (baseLower.endsWith('_drift_report.md')) {
    return { kind: 'drift-report', label: 'Drift Report' };
  }
  if (
    baseLower === 'proof.md' ||
    baseLower.endsWith('_proof.md') ||
    baseLower === 'verification.md' ||
    baseLower.endsWith('_verification.md')
  ) {
    return { kind: 'verification', label: 'Verification Proof' };
  }
  return undefined;
}

function stripMarkdownSyntax(text: string): string {
  return text
    .replace(/\[([^\]]{1,500})\]\([^)]{1,500}\)/gu, '$1')
    .replace(/`([^`]+)`/gu, '$1')
    .replace(/\*\*([^*]+)\*\*/gu, '$1')
    .replace(/__([^_]+)__/gu, '$1')
    .replace(/\*([^*]+)\*/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
}

function checkboxToStatus(mark: string): SessionPlanStepStatus {
  const lower = mark.toLowerCase();
  if (lower === 'x') return 'completed';
  if (lower === '/') return 'in_progress';
  if (lower === '-' || lower === '~') return 'skipped';
  if (lower === '!') return 'failed';
  return 'pending';
}

function detectFormatFromContent(
  content: string,
  pathFormat: SessionPlanFormat | undefined,
): SessionPlanFormat | undefined {
  if (pathFormat) return pathFormat;
  if (
    content.includes('Assumption Lifecycle Legend') ||
    /\*\*Spec Review Status:\*\*/iu.test(content)
  ) {
    return 'egm-lite';
  }
  if (
    content.includes('*Drafted with EGM*') ||
    /^##\s+Detailed Implementation Plan\b/im.test(content)
  ) {
    return 'egm-classic';
  }
  return undefined;
}

export interface ParseMarkdownPlanOptions {
  filePath?: string;
  cwd?: string;
  format?: SessionPlanFormat;
  updatedAt?: string;
}

/**
 * Parses EGM (Lite, Classic, OpenSpec) and popular Markdown plan formats into
 * a bounded `SessionPlan`. Returns `undefined` when neither steps nor proofs
 * are found.
 */
export function parseMarkdownPlan(
  content: string,
  options: ParseMarkdownPlanOptions = {},
): SessionPlan | undefined {
  const pathFormat = options.format ?? classifyPlanFilePath(options.filePath);
  const format = detectFormatFromContent(content, pathFormat);
  if (!format) return undefined;

  const lines = content.split(/\r?\n/u);
  let h1Title: string | undefined;
  let currentSection: string | undefined;
  let inCodeFence = false;
  let inDetailedPlan = false;
  let inVerificationSection = false;
  let verificationTotal = 0;
  let verificationCompleted = 0;
  let sawVerificationHeading = false;

  const checkboxSteps: SessionPlanStep[] = [];
  const fallbackHeadingSteps: SessionPlanStep[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    const headingMatch = /^(#{1,4})[ \t]+(\S.*)$/u.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = stripMarkdownSyntax(headingMatch[2]);
      if (level === 1 && !h1Title) {
        h1Title = headingText;
      } else if (level === 2) {
        currentSection = headingText;
        inDetailedPlan =
          /^(?:Detailed Implementation Plan|Implementation Plan|Work Breakdown|Implementation Steps)\b/iu.test(
            headingText,
          );
        inVerificationSection = /^(?:Verification|Proof)\b/iu.test(headingText);
        if (inVerificationSection) sawVerificationHeading = true;

        if (/^Task\s+\d+/iu.test(headingText)) {
          fallbackHeadingSteps.push({
            title: headingText,
            status: 'pending',
          });
        }
      } else if (level === 3) {
        if (/^(?:Verification|Proof)\b/iu.test(headingText)) {
          inVerificationSection = true;
          sawVerificationHeading = true;
        } else if (inVerificationSection) {
          inVerificationSection = false;
        }
        if (/^(?:Step|Task|Phase)\s+\d+/iu.test(headingText)) {
          fallbackHeadingSteps.push({
            title: headingText,
            status: 'pending',
            ...(currentSection && { section: currentSection }),
          });
        }
      } else if (level === 4 && inDetailedPlan) {
        if (/^\d+\.\s+/u.test(headingText)) {
          fallbackHeadingSteps.push({
            title: headingText.replace(/^\d+\.\s+/u, ''),
            status: 'pending',
            ...(currentSection && { section: currentSection }),
          });
        }
      }
      continue;
    }

    const checkboxMatch = /^\s*[-*+][ \t]+\[([ xX/~!-])\][ \t]+(\S.*)$/u.exec(
      rawLine,
    );
    if (checkboxMatch) {
      const status = checkboxToStatus(checkboxMatch[1]);
      const stepTitle = stripMarkdownSyntax(checkboxMatch[2]);
      if (!stepTitle) continue;
      if (inVerificationSection) {
        verificationTotal++;
        if (status === 'completed') verificationCompleted++;
      }
      checkboxSteps.push({
        title: stepTitle,
        status,
        ...(currentSection && { section: currentSection }),
      });
      continue;
    }

    if (inDetailedPlan && checkboxSteps.length === 0) {
      const numberedMatch = /^\s*\d+\.[ \t]+(\S.*)$/u.exec(rawLine);
      if (numberedMatch) {
        const stepTitle = stripMarkdownSyntax(numberedMatch[1]);
        if (stepTitle) {
          fallbackHeadingSteps.push({
            title: stepTitle,
            status: 'pending',
            ...(currentSection && { section: currentSection }),
          });
        }
      }
    }
  }

  const proofs: SessionPlanProof[] = [];

  // EGM-Lite inline Spec Review Status (linear line scan, no polynomial regex)
  const specReviewMarker = '**spec review status:**';
  let specReviewRaw: string | undefined;
  for (const line of lines) {
    const idx = line.toLowerCase().indexOf(specReviewMarker);
    if (idx !== -1) {
      specReviewRaw = line.slice(idx + specReviewMarker.length).trim();
      break;
    }
  }
  if (specReviewRaw) {
    const rawVerdict = stripMarkdownSyntax(specReviewRaw);
    let status: SessionPlanProofStatus = 'pending';
    if (/\bLGTM\b|✅|passed|approved/iu.test(rawVerdict)) status = 'passed';
    else if (/blocker|failed|rejected|P0|P1/iu.test(rawVerdict))
      status = 'failed';
    else if (/skipped/iu.test(rawVerdict)) status = 'skipped';
    proofs.push({
      label: 'Spec Review',
      kind: 'spec-review',
      status,
      detail: cleanSingleLine(rawVerdict, MAX_PROOF_DETAIL_LEN),
    });
  }

  // EGM-Lite assumption tags (exclude legend lines)
  const bodyWithoutLegend = content.split(/Assumption Lifecycle Legend/iu)[0];
  const unverifiedCount = (
    bodyWithoutLegend.match(/\[⚠️\s*UNVERIFIED\]|\[UNVERIFIED\]/giu) ?? []
  ).length;
  if (unverifiedCount > 0) {
    proofs.push({
      label: 'Unverified Assumptions',
      kind: 'verification',
      status: 'pending',
      detail: `${unverifiedCount} unverified`,
    });
  }
  const ackCount = (bodyWithoutLegend.match(/\[⏳\s*ACK\]|\[ACK\]/giu) ?? [])
    .length;
  if (ackCount > 0) {
    proofs.push({
      label: 'Empirical Tests',
      kind: 'verification',
      status: 'pending',
      detail: `${ackCount} scheduled`,
    });
  }

  if (sawVerificationHeading) {
    const status: SessionPlanProofStatus =
      verificationTotal > 0 && verificationCompleted === verificationTotal
        ? 'passed'
        : 'pending';
    const detail =
      verificationTotal > 0
        ? `${verificationCompleted}/${verificationTotal} verified`
        : 'Verification plan defined';
    proofs.push({
      label: 'Verification Plan',
      kind: 'verification',
      status,
      detail,
    });
  }

  const steps = checkboxSteps.length > 0 ? checkboxSteps : fallbackHeadingSteps;

  if (steps.length === 0 && proofs.length === 0) {
    return undefined;
  }

  const sourcePath = normalizePlanPath(options.filePath, options.cwd);
  const title =
    cleanSingleLine(h1Title, MAX_PLAN_TITLE_LEN) ??
    (sourcePath ? cleanSingleLine(sourcePath, MAX_PLAN_TITLE_LEN) : undefined);

  return buildSessionPlan({
    format,
    title,
    sourcePath,
    steps,
    proofs,
    updatedAt: options.updatedAt,
  });
}

export function parseProofReport(
  content: string,
  filePath: string,
  cwd?: string,
): SessionPlanProof | undefined {
  const classified = classifyProofFilePath(filePath);
  if (!classified) return undefined;

  const blockerCount = (content.match(/\[Blocker\]|\[P0\]/giu) ?? []).length;
  const majorCount = (content.match(/\[Major\]|\[P1\]/giu) ?? []).length;
  const hasLgtm = /\bLGTM\b|✅\s*LGTM|\bPASSED\b|\bAPPROVED\b/iu.test(content);
  const hasFailed = /\bREJECTED\b|\bFAILED\b|CLI validation skipped/iu.test(
    content,
  );

  let status: SessionPlanProofStatus = 'pending';
  let detail: string | undefined;

  if (blockerCount > 0) {
    status = 'failed';
    detail =
      majorCount > 0
        ? `${blockerCount} blocker${blockerCount === 1 ? '' : 's'}, ${majorCount} major`
        : `${blockerCount} blocker${blockerCount === 1 ? '' : 's'}`;
  } else if (hasFailed) {
    status = 'failed';
    detail = content.includes('CLI validation skipped')
      ? 'CLI validation skipped'
      : 'Issues reported';
  } else if (hasLgtm) {
    status = 'passed';
    detail = 'LGTM';
  } else if (majorCount > 0) {
    status = 'pending';
    detail = `${majorCount} major finding${majorCount === 1 ? '' : 's'}`;
  } else {
    // Check checkboxes inside proof/verification files
    const checked = (content.match(/^[ \t]*[-*+][ \t]+\[[xX]\][ \t]+/gmu) ?? [])
      .length;
    const unchecked = (content.match(/^[ \t]*[-*+][ \t]+\[ \][ \t]+/gmu) ?? [])
      .length;
    if (checked + unchecked > 0) {
      status = unchecked === 0 ? 'passed' : 'pending';
      detail = `${checked}/${checked + unchecked} checks`;
    }
  }

  return {
    label: classified.label,
    kind: classified.kind,
    status,
    path: normalizePlanPath(filePath, cwd),
    ...(detail && { detail }),
  };
}

function normalizeToolStepStatus(raw: unknown): SessionPlanStepStatus {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (s === 'completed' || s === 'done') return 'completed';
  if (s === 'in_progress' || s === 'in-progress' || s === 'active') {
    return 'in_progress';
  }
  if (s === 'skipped' || s === 'cancelled' || s === 'canceled') {
    return 'skipped';
  }
  if (s === 'failed' || s === 'error' || s === 'blocked') return 'failed';
  return 'pending';
}

export function parseClaudeTodoWrite(
  input: unknown,
  timestamp?: string,
): SessionPlan | undefined {
  const record = asRecord(input);
  const todos = asArray(record?.['todos']);
  if (!todos || todos.length === 0) return undefined;

  const steps: SessionPlanStep[] = [];
  for (const item of todos) {
    const todo = asRecord(item);
    const title = asString(todo?.['content']) ?? asString(todo?.['subject']);
    if (!title) continue;
    steps.push({
      title,
      status: normalizeToolStepStatus(todo?.['status']),
    });
  }
  if (steps.length === 0) return undefined;
  return buildSessionPlan({
    format: 'claude-plan',
    title: 'Claude checklist',
    steps,
    updatedAt: timestamp,
  });
}

export function parseCodexUpdatePlan(
  input: unknown,
  timestamp?: string,
): SessionPlan | undefined {
  const record = asRecord(input);
  const plan = asArray(record?.['plan']);
  if (!plan || plan.length === 0) return undefined;

  const steps: SessionPlanStep[] = [];
  for (const item of plan) {
    const entry = asRecord(item);
    const title = asString(entry?.['step']) ?? asString(entry?.['title']);
    if (!title) continue;
    steps.push({
      title,
      status: normalizeToolStepStatus(entry?.['status']),
    });
  }
  if (steps.length === 0) return undefined;
  const explanation = asString(record?.['explanation']);
  return buildSessionPlan({
    format: 'codex-plan',
    title: explanation
      ? cleanSingleLine(explanation, MAX_PLAN_TITLE_LEN)
      : 'Codex plan',
    steps,
    updatedAt: timestamp,
  });
}

export function parseAntigravityUpdateSteps(
  input: unknown,
  timestamp?: string,
): SessionPlan | undefined {
  const record = asRecord(input);
  const rawSteps = asArray(record?.['steps']);
  if (!rawSteps || rawSteps.length === 0) return undefined;

  const steps: SessionPlanStep[] = [];
  for (const item of rawSteps) {
    const entry = asRecord(item);
    const title = asString(entry?.['title']) ?? asString(entry?.['step']);
    if (!title) continue;
    steps.push({
      title,
      status: normalizeToolStepStatus(entry?.['status']),
    });
  }
  if (steps.length === 0) return undefined;
  return buildSessionPlan({
    format: 'antigravity-plan',
    title: 'Antigravity steps',
    steps,
    updatedAt: timestamp,
  });
}

export function parseOpencodeTodoWrite(
  input: unknown,
  timestamp?: string,
): SessionPlan | undefined {
  const record = asRecord(input);
  const todos = asArray(record?.['todos']);
  if (!todos || todos.length === 0) return undefined;

  const steps: SessionPlanStep[] = [];
  for (const item of todos) {
    const todo = asRecord(item);
    const title = asString(todo?.['content']) ?? asString(todo?.['title']);
    if (!title) continue;
    steps.push({
      title,
      status: normalizeToolStepStatus(todo?.['status']),
    });
  }
  if (steps.length === 0) return undefined;
  return buildSessionPlan({
    format: 'opencode-plan',
    title: 'OpenCode checklist',
    steps,
    updatedAt: timestamp,
  });
}
