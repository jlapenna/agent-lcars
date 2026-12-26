import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

interface Step {
  if?: string;
  run?: string;
  env?: Record<string, string>;
}
interface Job {
  if?: string;
  name?: string;
  needs?: string[];
  steps?: Step[];
}
const workflow = parse(readFileSync('.github/workflows/ci.yml', 'utf8')) as {
  on: {
    pull_request: { types?: string[] };
    push: { branches?: string[] };
    workflow_dispatch?: unknown;
  };
  concurrency: {
    group?: string;
    'cancel-in-progress'?: string | boolean;
  };
  env: Record<string, string>;
  jobs: Record<string, Job>;
};
const shards = ['verify-full', 'verify-full-console', 'verify-integration'];
const verify = workflow.jobs.verify;

// Required CI check: pnpm check:contracts consumes this actual-workflow
// regression for #2341. A draft green summary must not replace full proof.
describe('required verification proof across draft readiness', () => {
  it.each([
    [0, 0, true],
    [1, 0, false],
    [0, 1, false],
    [1, 1, false],
  ])(
    'joins isolated direct-runner=%i and Firestore=%i as pass=%s',
    (direct, firestore, pass) => {
      const run = workflow.jobs['verify-integration'].steps?.find((step) =>
        step.run?.includes('direct_runner_pid=$!'),
      )?.run;
      expect(run).toBeDefined();
      const root = mkdtempSync(path.join(tmpdir(), 'lcars-ci-join-'));
      try {
        const fixture = (name: string, other: string, status: number) =>
          `#!/usr/bin/env bash
set -euo pipefail
touch "${root}/${name}.started"
for _ in {1..100}; do
  if [[ -f "${root}/${other}.started" ]]; then break; fi
  sleep 0.01
done
[[ -f "${root}/${other}.started" ]] || exit 91
touch "${root}/${name}.finished"
exit ${status}
`;
        mkdirSync(path.join(root, 'tools'));
        writeFileSync(
          path.join(root, 'tools/nx'),
          `#!/usr/bin/env bash
case "$*" in
  "run @agent-lcars/runner-autoscaler:test-direct-runner") exec bash direct.sh ;;
  "run @agent-lcars/console:test-firestore") exec bash firestore.sh ;;
  *) exit 92 ;;
esac
`,
          { mode: 0o755 },
        );
        writeFileSync(
          path.join(root, 'direct.sh'),
          fixture('direct', 'firestore', direct),
        );
        writeFileSync(
          path.join(root, 'firestore.sh'),
          fixture('firestore', 'direct', firestore),
        );
        let passed = true;
        try {
          execFileSync('bash', ['-e', '-c', run!], {
            cwd: root,
            timeout: 5000,
            stdio: 'pipe',
          });
        } catch {
          passed = false;
        }
        expect(passed).toBe(pass);
        expect(readFileSync(path.join(root, 'direct.finished'), 'utf8')).toBe(
          '',
        );
        expect(
          readFileSync(path.join(root, 'firestore.finished'), 'utf8'),
        ).toBe('');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('runs the full checks on draft as well as ready revisions', () => {
    for (const shard of shards) {
      expect(workflow.jobs[shard].if).toBeUndefined();
      expect(verify.needs).toContain(shard);
    }
    expect(verify.name).toBe('Verify');
    expect(verify.if).toBe('always()');
  });

  it('does not cancel and restart full CI solely on ready_for_review', () => {
    expect(workflow.on.pull_request.types).toEqual([
      'opened',
      'synchronize',
      'reopened',
    ]);
    expect(workflow.on.push.branches).toContain('main');
    expect(workflow.on).toHaveProperty('workflow_dispatch');
    expect(workflow.concurrency['cancel-in-progress']).toBe(
      "${{ github.event_name == 'pull_request' }}",
    );
    expect(JSON.stringify(workflow)).not.toContain('pull_request.draft');
  });

  // #2082 split one serial job into two Nx project partitions. Dropping or
  // narrowing either side would silently remove coverage from `Verify`.
  it('partitions the one Nx task set between the shards without a gap', () => {
    const runMany = (job: string) =>
      (workflow.jobs[job].steps ?? [])
        .map((step) => step.run?.replace(/\s+/gu, ' ').trim() ?? '')
        .filter((run) => run.includes('nx run-many -t test'));
    const targets = './tools/nx run-many -t test typecheck build';
    expect(workflow.env.NX_CONSOLE_SHARD_PROJECTS).toBe(
      '@agent-lcars/console,@agent-lcars/console-e2e',
    );
    expect(runMany('verify-full')).toEqual([
      `${targets} --all --exclude="$NX_CONSOLE_SHARD_PROJECTS" --parallel=2`,
    ]);
    const runs = (job: string) =>
      (workflow.jobs[job].steps ?? []).flatMap(
        (step) => step.run?.trim().split('\n') ?? [],
      );
    // One Console job runs every environment, then the build and its smoke.
    const consoleRuns = runs('verify-full-console');
    expect(consoleRuns).toEqual(
      expect.arrayContaining([
        './tools/nx run @agent-lcars/console:test:ci-node || status=1',
        './tools/nx run @agent-lcars/console:test:ci-dom || status=1',
        'exit "$status"',
        './tools/nx run-many -t typecheck build --projects="$NX_CONSOLE_SHARD_PROJECTS" --parallel=2',
        './tools/nx run-many -t test --projects=@agent-lcars/console-e2e --parallel=2',
      ]),
    );
    const project = JSON.parse(
      readFileSync('apps/console/project.json', 'utf8'),
    );
    for (const group of ['node', 'dom'])
      expect(project.targets.test.configurations[`ci-${group}`].command).toBe(
        `vitest run --project '@agent-lcars/console-${group}*' --no-passWithNoTests`,
      );
    const bundle = consoleRuns.indexOf(
      './tools/nx run @agent-lcars/console:bundle',
    );
    expect(bundle).toBeGreaterThan(-1);
    expect(consoleRuns[bundle + 1]).toBe('./tools/console-standalone-smoke.sh');
    const steps = shards.flatMap((job) => workflow.jobs[job].steps ?? []);
    expect(steps.filter((step) => step.run?.includes('test-race'))).toEqual([
      expect.objectContaining({
        env: expect.objectContaining({ CGO_ENABLED: '1' }),
        run: './tools/nx run-many -t test-race --all --parallel=2',
      }),
    ]);
    for (const command of ['pnpm check:contracts', 'pnpm format:check']) {
      const owners = steps.filter((step) => step.run === command);
      expect(owners).toHaveLength(1);
      expect(owners[0].if).toBeUndefined();
    }
  });

  it.each([
    ['success', 'success', 'success', 'success', true],
    ...['skipped', 'failure', 'cancelled', ''].flatMap((status) => [
      [status, 'success', 'success', 'success', false],
      ['success', status, 'success', 'success', false],
      ['success', 'success', status, 'success', false],
      ['success', 'success', 'success', status, false],
    ]),
  ])(
    'consumes full=%s console=%s integration=%s validation=%s as pass=%s',
    (full, consoleShard, integration, validation, pass) => {
      const gates = verify.steps?.filter((step) => step.env && step.run) ?? [];
      const fullGate = gates.find((step) => step.env?.VERIFY_FULL_RESULT);
      expect(fullGate).toBeDefined();
      // Conditional omission of this step is the observed draft false success.
      expect(fullGate?.if).toBeUndefined();
      const results: Record<string, string> = {
        'needs.verify-full.result': full as string,
        'needs.verify-full-console.result': consoleShard as string,
        'needs.verify-integration.result': integration as string,
        'needs.validation.result': validation as string,
      };
      let passed = true;
      for (const step of gates) {
        expect(step.if).toBeUndefined();
        const env = Object.fromEntries(
          Object.entries(step.env!).map(([key, expression]) => {
            const reference = expression.match(
              /^\$\{\{\s*([^}]+?)\s*\}\}$/u,
            )?.[1];
            if (!reference || !(reference in results))
              throw new Error('unknown actual gate dependency');
            return [key, results[reference]];
          }),
        );
        try {
          execFileSync('bash', ['-e', '-c', step.run!], {
            env: { ...process.env, ...env },
            stdio: 'pipe',
          });
        } catch {
          passed = false;
          break;
        }
      }
      expect(passed).toBe(pass);
    },
  );
});
