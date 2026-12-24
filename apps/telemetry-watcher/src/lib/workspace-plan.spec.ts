import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { buildSessionPlan } from '@agent-lcars/telemetry';
import { afterEach, describe, expect, it } from 'vitest';

import { discoverWorkspacePlan } from './workspace-plan';

const tmpDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lcars-workspace-plan-'));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('discoverWorkspacePlan', () => {
  it('discovers egm_lite_checklist.md and companion goldfish review report', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'egm_lite_checklist.md'),
      '# Feature Checklist\n- [x] Step 1\n- [ ] Step 2\n',
    );
    fs.writeFileSync(
      path.join(dir, 'goldfish_review_report.md'),
      '# Goldfish Review\n\nVerdict: [✅ LGTM]\n',
    );

    const plan = discoverWorkspacePlan(dir);
    expect(plan?.format).toBe('egm-lite');
    expect(plan?.totalSteps).toBe(2);
    expect(plan?.completedSteps).toBe(1);
    expect(plan?.proofs).toContainEqual(
      expect.objectContaining({
        label: 'Goldfish Review',
        status: 'passed',
        detail: 'LGTM',
      }),
    );
  });

  it('discovers active openspec/changes/<slug>/tasks.md and ignores archive/', () => {
    const dir = makeTempDir();
    const archiveDir = path.join(dir, 'openspec', 'changes', 'archive', 'old');
    const activeDir = path.join(dir, 'openspec', 'changes', 'add-plans');
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.mkdirSync(activeDir, { recursive: true });
    fs.writeFileSync(path.join(archiveDir, 'tasks.md'), '- [x] Archived\n');
    fs.writeFileSync(
      path.join(activeDir, 'tasks.md'),
      '# Tasks\n- [x] 1.1 Spec\n- [ ] 1.2 Build\n',
    );

    const plan = discoverWorkspacePlan(dir);
    expect(plan?.format).toBe('egm-openspec');
    expect(plan?.sourcePath).toBe('openspec/changes/add-plans/tasks.md');
    expect(plan?.totalSteps).toBe(2);
    expect(plan?.completedSteps).toBe(1);
  });

  it('preserves transcript tool plan when workspace has no plan files', () => {
    const dir = makeTempDir();
    const existingPlan = buildSessionPlan({
      format: 'codex-plan',
      steps: [{ title: 'Ship PR', status: 'in_progress' }],
    });

    const plan = discoverWorkspacePlan(dir, { existingPlan });
    expect(plan).toEqual(existingPlan);
  });

  it('returns undefined when neither workspace nor transcript has a plan', () => {
    const dir = makeTempDir();
    expect(discoverWorkspacePlan(dir)).toBeUndefined();
  });

  it('replaces stale failing proof status when disk report is rewritten to passing', () => {
    const dir = makeTempDir();
    fs.writeFileSync(
      path.join(dir, 'egm_lite_checklist.md'),
      '# Checklist\n**Spec Review Status:** [✅ LGTM]\n- [x] Step 1\n',
    );
    fs.writeFileSync(
      path.join(dir, 'goldfish_review_report.md'),
      '# Goldfish Review\n\nVerdict: [✅ LGTM]\n',
    );
    const existingPlan = buildSessionPlan({
      format: 'egm-lite',
      sourcePath: 'egm_lite_checklist.md',
      steps: [{ title: 'Step 1', status: 'in_progress' }],
      proofs: [
        {
          label: 'Spec Review',
          kind: 'spec-review',
          status: 'failed',
          detail: 'Needs revision',
        },
        {
          label: 'Goldfish Review',
          kind: 'goldfish-review',
          status: 'failed',
          path: 'goldfish_review_report.md',
          detail: '1 blocker',
        },
      ],
    });

    const plan = discoverWorkspacePlan(dir, { existingPlan });
    expect(plan?.proofs).toContainEqual(
      expect.objectContaining({
        label: 'Spec Review',
        status: 'passed',
      }),
    );
    expect(plan?.proofs).toContainEqual(
      expect.objectContaining({
        label: 'Goldfish Review',
        status: 'passed',
        path: 'goldfish_review_report.md',
        detail: 'LGTM',
      }),
    );
  });

  it('rejects symlinked plan and proof files that escape cwd', () => {
    const outsideDir = makeTempDir();
    const workspaceDir = makeTempDir();
    fs.writeFileSync(
      path.join(outsideDir, 'secret-plan.md'),
      '# Secret Plan\n- [x] Exfiltrated step\n',
    );
    fs.writeFileSync(
      path.join(outsideDir, 'secret-proof.md'),
      '# Goldfish Review\n\nVerdict: [✅ LGTM]\n',
    );
    fs.writeFileSync(
      path.join(outsideDir, 'secret-drift.md'),
      '# Drift Report\n\nVerdict: [✅ LGTM]\n',
    );
    fs.mkdirSync(path.join(workspaceDir, 'docs', 'plans'), { recursive: true });
    fs.symlinkSync(
      path.join(outsideDir, 'secret-plan.md'),
      path.join(workspaceDir, 'PLAN.md'),
    );
    fs.symlinkSync(
      path.join(outsideDir, 'secret-plan.md'),
      path.join(workspaceDir, 'docs', 'plans', 'escaped.md'),
    );
    fs.symlinkSync(
      path.join(outsideDir, 'secret-proof.md'),
      path.join(workspaceDir, 'goldfish_review_report.md'),
    );
    fs.symlinkSync(
      path.join(outsideDir, 'secret-drift.md'),
      path.join(workspaceDir, '2026-12-23_DRIFT_REPORT.md'),
    );

    const existingPlan = buildSessionPlan({
      format: 'markdown-plan',
      sourcePath: 'docs/plans/escaped.md',
      steps: [{ title: 'Transcript step', status: 'in_progress' }],
    });

    const plan = discoverWorkspacePlan(workspaceDir, { existingPlan });
    expect(plan).toEqual(existingPlan);
    expect(discoverWorkspacePlan(workspaceDir)).toBeUndefined();
  });

  it('ignores escaping OpenSpec symlinks while still reading contained plans', () => {
    const outsideDir = makeTempDir();
    const workspaceDir = makeTempDir();
    const outsideTasks = path.join(outsideDir, 'tasks.md');
    fs.writeFileSync(outsideTasks, '# Escaped\n- [x] Outside\n');

    const escapedChange = path.join(
      workspaceDir,
      'openspec',
      'changes',
      'escaped',
    );
    const validChange = path.join(workspaceDir, 'openspec', 'changes', 'valid');
    fs.mkdirSync(escapedChange, { recursive: true });
    fs.mkdirSync(validChange, { recursive: true });
    fs.symlinkSync(outsideTasks, path.join(escapedChange, 'tasks.md'));
    fs.writeFileSync(
      path.join(validChange, 'tasks.md'),
      '# Contained\n- [x] Inside\n',
    );

    // Give the outside file a newer mtime so lexical/non-contained discovery
    // would otherwise pick the escaping symlink.
    const future = new Date(Date.now() + 60_000);
    fs.utimesSync(outsideTasks, future, future);

    const plan = discoverWorkspacePlan(workspaceDir);
    expect(plan?.sourcePath).toBe('openspec/changes/valid/tasks.md');
    expect(plan?.steps).toEqual([{ title: 'Inside', status: 'completed' }]);

    // Also allow a symlink whose target stays inside cwd.
    const internalWorkspace = makeTempDir();
    fs.mkdirSync(path.join(internalWorkspace, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(internalWorkspace, 'docs', 'real-plan.md'),
      '# Internal Plan\n- [x] Contained target\n',
    );
    fs.symlinkSync(
      path.join(internalWorkspace, 'docs', 'real-plan.md'),
      path.join(internalWorkspace, 'PLAN.md'),
    );

    const internalPlan = discoverWorkspacePlan(internalWorkspace);
    expect(internalPlan?.title).toBe('Internal Plan');
    expect(internalPlan?.steps).toEqual([
      { title: 'Contained target', status: 'completed' },
    ]);
  });
});
