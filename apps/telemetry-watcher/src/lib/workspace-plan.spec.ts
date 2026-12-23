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
});
