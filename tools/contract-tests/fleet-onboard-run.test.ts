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

import { ADMIT_FILES } from '../fleet-onboard.mjs';
import {
  createRunner,
  main,
  renderSummary,
  resolveRunSpec,
  runAll,
  RunError,
  stepGithub,
  stepHomelab,
  stepLcars,
  STEPS,
  stepTarget,
} from '../fleet-onboard-run.mjs';

type Call = { command: string; args: string[]; cwd?: string };
type Reply = { status?: number; stdout?: string; stderr?: string };

/** Fake executor: canned replies keyed by a predicate, every call recorded. */
function fakeExec(rules: Array<[(call: Call) => boolean, Reply]> = []) {
  const calls: Call[] = [];
  const exec = (
    command: string,
    args: string[],
    { cwd }: { cwd?: string } = {},
  ) => {
    const call = { command, args, cwd };
    calls.push(call);
    const rule = rules.find(([match]) => match(call));
    // Every checkout shares one repository unless a test says otherwise.
    const common = args.includes('--git-common-dir') ? tmpdir() : '';
    const origin = args.includes('get-url')
      ? 'https://github.com/example/project.git'
      : '';
    return {
      status: 0,
      stdout:
        common ||
        origin ||
        (args[0] === 'symbolic-ref' && cwd?.endsWith('project-onboard')
          ? 'fleet/onboard'
          : ''),
      stderr: '',
      ...(rule?.[1] ?? {}),
    };
  };
  return { exec, calls };
}

const quiet = (_line: string): void => undefined;

const has = (needle: string) => (call: Call) =>
  [call.command, ...call.args].join(' ').includes(needle);

function context(overrides: Record<string, unknown> = {}) {
  const log: string[] = [];
  const workdir = mkdtempSync(path.join(tmpdir(), 'fleet-onboard-run-'));
  // The target clone and its feature worktree already exist, so the
  // scaffold check runs in the worktree.
  mkdirSync(path.join(workdir, 'project'));
  mkdirSync(path.join(workdir, 'project-onboard'));
  const spec = resolveRunSpec({
    repo: 'example/project',
    'runner-label': 'project-default',
    'ci-workflow': ['ci.yml'],
    'ci-checks': 'Unit tests',
    ...((overrides.options as Record<string, unknown>) ?? {}),
  });
  return {
    log,
    workdir,
    spec,
    root: '/repo/agent-lcars',
    toolsDir: '/repo/agent-lcars/tools',
    homelab: (overrides.homelab as string) ?? '/nonexistent/homelab',
  };
}

describe('resolveRunSpec', () => {
  it('validates repositories and step names', () => {
    expect(() => resolveRunSpec({ repo: 'nope' })).toThrow(RunError);
    expect(() => resolveRunSpec({ repo: 'a/b', skip: ['nonsense'] })).toThrow(
      RunError,
    );
    const spec = resolveRunSpec({
      repo: 'a/b',
      skip: ['homelab,github'],
      'ci-workflow': ['ci.yml,lint.yml'],
    });
    expect([...spec.skip]).toEqual(['homelab', 'github']);
    expect(spec.ciWorkflows).toEqual(['ci.yml', 'lint.yml']);
    expect(spec.copyFrom).toBe('jlapenna/sync-padd');
  });
});

describe('dry run', () => {
  it('performs no mutating command and reports a plan for every step', () => {
    const ctx = context();
    const { exec, calls } = fakeExec([
      // scaffold --check reports drift on a target that is not onboarded.
      [has('fleet-onboard.mjs scaffold'), { status: 1 }],
      [has('fleet-onboard.mjs admit'), { status: 1 }],
      [
        has('fleet-onboard-github.mjs'),
        {
          stdout: [
            JSON.stringify({
              fact: 'variable:AGENT_FLEET_LOGIN',
              status: 'PLAN',
            }),
            JSON.stringify({
              fact: 'installation:fleet',
              status: 'UNVERIFIED',
              detail: 'credential absent',
            }),
          ].join('\n'),
        },
      ],
    ]);
    const run = createRunner({
      exec,
      dryRun: true,
      log: (l: string) => ctx.log.push(l),
    });
    const results = runAll({
      ...ctx,
      run,
      log: (l: string) => ctx.log.push(l),
    });

    expect(results.target.status).toBe('planned');
    expect(results.lcars.status).toBe('planned');
    expect(results.homelab.status).toBe('blocked');
    expect(results.github.status).toBe('done');
    expect(results.github.human[0]).toBe(
      'installation:fleet: credential absent',
    );
    // Not admitted in this checkout's manifest: labels are deferred, not failed.
    expect(results.github.human[1]).toContain('sync-github-labels.mjs');
    const github = calls.find(has('fleet-onboard-github.mjs'));
    expect(github?.args).toContain('--skip-labels');

    const mutating = calls.filter(
      (call) =>
        (call.command === 'git' &&
          ['commit', 'push', 'checkout', 'worktree', 'add'].includes(
            call.args[0],
          )) ||
        (call.command === 'gh' &&
          ['create', 'clone'].includes(call.args[1] ?? '')),
    );
    expect(mutating).toEqual([]);
    expect(ctx.log.some((line) => line.startsWith('would-run\t'))).toBe(true);
    // Scaffold options are forwarded verbatim, with --check appended.
    const scaffold = calls.find(has('fleet-onboard.mjs scaffold'));
    expect(scaffold?.args).toEqual(
      expect.arrayContaining([
        '--repo',
        'example/project',
        '--runner-label',
        'project-default',
        '--ci-workflow',
        'ci.yml',
        '--ci-checks',
        'Unit tests',
        '--check',
      ]),
    );
    // The GitHub helper receives --dry-run and the copy-from source.
    expect(github?.args).toEqual(
      expect.arrayContaining([
        '--copy-from',
        'jlapenna/sync-padd',
        '--dry-run',
      ]),
    );
  });
});

describe('resumability', () => {
  it('treats an open pull request on the step branch as done', () => {
    const ctx = context();
    const prList = (url: string) => ({
      stdout: JSON.stringify([{ number: 7, url, isDraft: true }]),
    });
    const { exec, calls } = fakeExec([
      [
        (call) => has('pr list')(call) && call.args.includes('example/project'),
        prList('https://github.com/example/project/pull/7'),
      ],
      [
        (call) =>
          has('pr list')(call) && call.args.includes('jlapenna/agent-lcars'),
        prList('https://github.com/jlapenna/agent-lcars/pull/9'),
      ],
    ]);
    const run = createRunner({ exec, dryRun: false, log: quiet });
    const results = runAll({
      ...ctx,
      run,
      spec: { ...ctx.spec, skip: new Set(['homelab', 'github']) },
      log: quiet,
    });
    expect(results.target).toMatchObject({
      status: 'done',
      url: 'https://github.com/example/project/pull/7',
    });
    expect(results.lcars).toMatchObject({
      status: 'done',
      url: 'https://github.com/jlapenna/agent-lcars/pull/9',
    });
    expect(results.homelab.status).toBe('skipped');
    expect(calls.some(has('repo clone'))).toBe(false);
    expect(calls.some(has('worktree add'))).toBe(false);
  });

  it('blocks the Homelab step until the helper is on main', () => {
    const homelab = mkdtempSync(path.join(tmpdir(), 'homelab-'));
    // A directory with a .git marker but no helper on origin/main.
    const ctx = context({ homelab });
    const { exec } = fakeExec([[has('cat-file -e'), { status: 1 }]]);
    const run = createRunner({ exec, dryRun: true, log: quiet });
    const results = runAll({
      ...ctx,
      run,
      spec: { ...ctx.spec, skip: new Set(['target', 'lcars', 'github']) },
      log: quiet,
    });
    expect(results.homelab.status).toBe('blocked');
    expect(results.homelab.detail).toContain('no Homelab checkout');
  });

  it('turns a failing step into a failed result and keeps going', () => {
    const ctx = context();
    const { exec } = fakeExec([
      [has('fleet-onboard.mjs scaffold'), { status: 2, stderr: 'bad input' }],
      [has('fleet-onboard-github.mjs'), { status: 0 }],
    ]);
    const run = createRunner({ exec, dryRun: true, log: quiet });
    const results = runAll({
      ...ctx,
      run,
      spec: { ...ctx.spec, skip: new Set(['lcars', 'homelab']) },
      log: quiet,
    });
    expect(results.target.status).toBe('failed');
    expect(results.target.detail).toContain('scaffold failed');
    expect(results.github.status).toBe('done');
  });
});

describe('summary and CLI', () => {
  it('lists every step and the remaining human actions', () => {
    const spec = resolveRunSpec({ repo: 'example/project' });
    const summary = renderSummary(spec, {
      target: { status: 'done', detail: 'https://x/1' },
      lcars: { status: 'done', detail: 'https://x/2' },
      homelab: { status: 'blocked', detail: 'helper missing' },
      github: {
        status: 'attention',
        detail: '7 facts',
        human: ['installation:autoscaler: add it in the UI'],
      },
    });
    for (const step of STEPS) expect(summary).toContain(`- ${step}:`);
    expect(summary).toContain('installation:autoscaler: add it in the UI');
    expect(summary).toContain('verify-onboarding.mjs --repo=example/project');
  });

  it('exits 1 when any step is blocked and 0 when all are done', () => {
    const log: string[] = [];
    const cliWorkdir = mkdtempSync(
      path.join(tmpdir(), 'fleet-onboard-run-cli-'),
    );
    mkdirSync(path.join(cliWorkdir, 'project'));
    const { exec } = fakeExec([
      [has('fleet-onboard.mjs scaffold'), { status: 0 }],
      [has('fleet-onboard.mjs admit'), { status: 0 }],
      [has('fleet-onboard-github.mjs'), { status: 0 }],
    ]);
    const code = main(
      [
        '--repo',
        'example/project',
        '--dry-run',
        '--skip',
        'homelab',
        '--workdir',
        cliWorkdir,
      ],
      { root: '/repo/agent-lcars', exec, log: (l: string) => log.push(l) },
    );
    expect(code).toBe(0);
    expect(log.join('\n')).toContain('target\tunchanged');

    const blocked = main(
      ['--repo', 'example/project', '--dry-run', '--homelab', '/nonexistent'],
      { root: '/repo/agent-lcars', exec, log: quiet },
    );
    expect(blocked).toBe(1);
  });
});

describe('apply path', () => {
  it('stages with git add -A, bases on the real default branch, and opens the PR', () => {
    const ctx = context();
    const { exec, calls } = fakeExec([
      [has('pr list'), { stdout: '[]' }],
      [has('repo view'), { stdout: 'trunk\n' }],
      [has('fleet-onboard.mjs scaffold'), { status: 0 }],
      [has('diff --cached --quiet'), { status: 1 }],
      [
        has('pr create'),
        { stdout: 'https://github.com/example/project/pull/3\n' },
      ],
    ]);
    const run = createRunner({ exec, dryRun: false, log: quiet });
    const result = stepTarget({ ...ctx, run, log: quiet });
    expect(result).toMatchObject({
      status: 'done',
      url: 'https://github.com/example/project/pull/3',
    });
    const add = calls.find(
      (call) => call.command === 'git' && call.args[0] === 'add',
    );
    expect(add?.args).toEqual(['add', '-A']);
    expect(calls.find(has('checkout -q -B'))?.args).toContain('origin/trunk');
    const scaffold = calls.find(has('fleet-onboard.mjs scaffold'));
    expect(scaffold?.args).toEqual(
      expect.arrayContaining(['--default-branch', 'trunk']),
    );
    expect(scaffold?.args).not.toContain('--check');
  });

  it('refuses to reuse a worktree path that belongs to another repository', () => {
    const ctx = context();
    const worktree = path.join(ctx.workdir, 'project-onboard');
    const { exec, calls } = fakeExec([
      [has('pr list'), { stdout: '[]' }],
      [
        (call) =>
          call.args.includes('--git-common-dir') && call.cwd === worktree,
        { stdout: path.join(ctx.workdir, 'project') },
      ],
    ]);
    const run = createRunner({ exec, dryRun: false, log: quiet });
    expect(() => stepTarget({ ...ctx, run, log: quiet })).toThrow(
      /is not a worktree of/,
    );
    expect(calls.some(has('checkout -q -B'))).toBe(false);
  });

  it.each(['manual-edits', ''])(
    'preserves a reused worktree on another branch or detached HEAD (%s)',
    (branch) => {
      const ctx = context();
      const worktree = path.join(ctx.workdir, 'project-onboard');
      const { exec, calls } = fakeExec([
        [
          (call) => call.cwd === worktree && call.args[0] === 'symbolic-ref',
          { stdout: branch },
        ],
      ]);
      const run = createRunner({ exec, dryRun: false, log: quiet });
      expect(stepTarget({ ...ctx, run, log: quiet }).status).toBe('blocked');
      expect(calls.some(has('checkout -q -B'))).toBe(false);
      expect(calls.some(has('fleet-onboard.mjs scaffold'))).toBe(false);
    },
  );

  it('installs local guard dependencies when a shared dispatcher is already active', () => {
    const ctx = context();
    const target = path.join(ctx.workdir, 'project-onboard');
    writeFileSync(path.join(target, 'package.json'), '{}');
    const hooks = path.join(ctx.workdir, 'shared-hooks');
    mkdirSync(hooks);
    writeFileSync(path.join(hooks, 'pre-commit'), '#!/bin/sh', { mode: 0o755 });
    const { exec, calls } = fakeExec([
      [has('config --path --get core.hooksPath'), { stdout: hooks }],
    ]);
    const run = createRunner({ exec, dryRun: false, log: quiet });
    stepTarget({ ...ctx, run, log: quiet });
    expect(calls.some((c) => c.cwd === target && has('npm install')(c))).toBe(
      true,
    );
  });

  it('moves a clone left on the branch by an earlier run back to the base', () => {
    const ctx = context();
    rmSync(path.join(ctx.workdir, 'project-onboard'), { recursive: true });
    const { exec, calls } = fakeExec([
      [has('pr list'), { stdout: '[]' }],
      [has('repo view'), { stdout: 'main\n' }],
      [has('symbolic-ref'), { stdout: 'fleet/onboard\n' }],
    ]);
    const run = createRunner({ exec, dryRun: false, log: quiet });
    stepTarget({ ...ctx, run, log: quiet });
    const detach = calls.findIndex(has('checkout -q --detach origin/main'));
    expect(detach).toBeGreaterThanOrEqual(0);
    expect(detach).toBeLessThan(calls.findIndex(has('worktree add')));

    const dirty = fakeExec([
      [has('pr list'), { stdout: '[]' }],
      [has('symbolic-ref'), { stdout: 'fleet/onboard\n' }],
      [has('status --porcelain'), { stdout: ' M package.json\n' }],
    ]);
    const blocked = stepTarget({
      ...ctx,
      run: createRunner({ exec: dirty.exec, dryRun: false, log: quiet }),
      log: quiet,
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.detail).toContain('uncommitted changes');
    expect(
      dirty.calls.some(has('--detach')) || dirty.calls.some(has('worktree')),
    ).toBe(false);
  });

  it.each([
    ['blocks when the install leaves Husky inactive', '', false, 'blocked'],
    [
      'blocks when the hooks path has no pre-commit',
      '.husky/_\n',
      false,
      'blocked',
    ],
    ['commits once Husky is active', '.husky/_\n', true, 'done'],
  ])('%s', (_name, hooksPath, withEntry, expectedStatus) => {
    const expectedCommit = expectedStatus === 'done';
    const ctx = context();
    const clone = path.join(ctx.workdir, 'project-onboard');
    const pkg = path.join(clone, 'package.json');
    writeFileSync(pkg, '{"name":"project"}\n');
    const { exec, calls } = fakeExec([
      [has('pr list'), { stdout: '[]' }],
      [has('config --path --get core.hooksPath'), { stdout: hooksPath }],
      [has('diff --cached --quiet'), { status: 1 }],
      [has('pr create'), { stdout: 'https://x/pull/1\n' }],
    ]);
    const run = createRunner({
      dryRun: false,
      log: quiet,
      exec: (command, args, options) => {
        if (has('fleet-onboard.mjs scaffold')({ command, args })) {
          writeFileSync(
            pkg,
            '{"name":"project","scripts":{"prepare":"husky"},"devDependencies":{"husky":"^9.1.7"}}\n',
          );
          mkdirSync(path.join(clone, '.husky'));
          writeFileSync(path.join(clone, '.husky', 'pre-commit'), '');
          if (withEntry) {
            mkdirSync(path.join(clone, '.husky', '_'));
            writeFileSync(path.join(clone, '.husky', '_', 'pre-commit'), '', {
              mode: 0o755,
            });
          }
        }
        return exec(command, args, options);
      },
    });
    const result = stepTarget({ ...ctx, run, log: quiet });
    const committed = calls.some(
      (call) => call.command === 'git' && call.args[0] === 'commit',
    );
    expect(result.status).toBe(expectedStatus);
    expect(committed).toBe(expectedCommit);
    expect(result.detail ?? '').toContain(expectedCommit ? '' : 'not active');
  });

  it.each([
    ['husky', true],
    ['none', false],
    ['pre-commit', false],
  ])(
    'checks inactive hooks with unchanged package.json only in Husky mode (%s)',
    (hooks, shouldInstall) => {
      const ctx = context({ options: { hooks } });
      const clone = path.join(ctx.workdir, 'project-onboard');
      writeFileSync(path.join(clone, 'package.json'), '{}');
      mkdirSync(path.join(clone, '.husky'));
      writeFileSync(path.join(clone, '.husky', 'pre-commit'), '');
      const { exec, calls } = fakeExec([[has('pr list'), { stdout: '[]' }]]);
      const run = createRunner({ exec, dryRun: false, log: quiet });
      const result = stepTarget({ ...ctx, run, log: quiet });
      expect(
        calls.some(
          (call) => call.command === 'npm' && call.args[0] === 'install',
        ),
      ).toBe(shouldInstall);
      expect(result.status).toBe(shouldInstall ? 'blocked' : 'unchanged');
      expect(calls.some((call) => call.args[0] === 'commit')).toBe(false);
    },
  );

  it('refuses a reused clone whose origin is another repository', () => {
    const ctx = context();
    const { exec, calls } = fakeExec([
      [has('pr list'), { stdout: '[]' }],
      [has('remote get-url'), { stdout: 'git@github.com:example/other.git\n' }],
    ]);
    const run = createRunner({ exec, dryRun: false, log: quiet });
    expect(() => stepTarget({ ...ctx, run, log: quiet })).toThrow(
      /is not a clone of example\/project/,
    );
    expect(calls.some(has('fetch'))).toBe(false);
  });

  it('keeps an origin credential out of the clone mismatch error', () => {
    const ctx = context();
    const { exec } = fakeExec([
      [has('pr list'), { stdout: '[]' }],
      [
        has('remote get-url'),
        { stdout: 'https://user:s3cret-token@github.com/example/other.git\n' },
      ],
    ]);
    const run = createRunner({ exec, dryRun: false, log: quiet });
    expect(() => stepTarget({ ...ctx, run, log: quiet })).toThrow(
      expect.not.objectContaining({
        message: expect.stringContaining('s3cret'),
      }),
    );
  });

  // Once the install wires Husky, the scaffolded repo-require-worktree hook
  // rejects a commit from the clone's primary checkout.
  it('scaffolds and commits the target in a linked feature worktree', () => {
    const ctx = context();
    const clone = path.join(ctx.workdir, 'project');
    const worktree = path.join(ctx.workdir, 'project-onboard');
    rmSync(worktree, { recursive: true });
    const { exec, calls } = fakeExec([
      [has('pr list'), { stdout: '[]' }],
      [has('repo view'), { stdout: 'main\n' }],
      [has('diff --cached --quiet'), { status: 1 }],
      [
        has('pr create'),
        { stdout: 'https://github.com/example/project/pull/3\n' },
      ],
    ]);
    const run = createRunner({
      exec: (command, args, options) => {
        if (command === 'git' && args[0] === 'worktree') mkdirSync(worktree);
        return exec(command, args, options);
      },
      dryRun: false,
      log: quiet,
    });
    expect(stepTarget({ ...ctx, run, log: quiet }).status).toBe('done');
    const add = calls.find(has('worktree add'));
    expect(add?.cwd).toBe(clone);
    expect(add?.args).toEqual([
      'worktree',
      'add',
      '-q',
      '-B',
      'fleet/onboard',
      worktree,
      'origin/main',
    ]);
    const scaffold = calls.find(has('fleet-onboard.mjs scaffold'));
    expect(scaffold?.args).toEqual(
      expect.arrayContaining(['--target', worktree]),
    );
    for (const verb of ['add', 'commit', 'push'])
      expect(
        calls.find((call) => call.command === 'git' && call.args[0] === verb)
          ?.cwd,
      ).toBe(worktree);
  });

  it.each([
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lock', 'bun'],
    ['package-lock.json', 'npm'],
  ])(
    'updates %s before committing a new Husky dependency',
    (lockfile, manager) => {
      const ctx = context();
      const clone = path.join(ctx.workdir, 'project-onboard');
      const pkg = path.join(clone, 'package.json');
      writeFileSync(pkg, '{"name":"project"}\n');
      writeFileSync(path.join(clone, lockfile), 'old lock');
      const { exec, calls } = fakeExec([
        [has('diff --cached --quiet'), { status: 1 }],
        [has('config --path --get core.hooksPath'), { stdout: '.husky/_' }],
        [
          has('pr create'),
          { stdout: 'https://github.com/example/project/pull/3\n' },
        ],
      ]);
      const committedLocks: string[] = [];
      const run = createRunner({
        dryRun: false,
        log: quiet,
        exec: (command, args, options) => {
          if (has('fleet-onboard.mjs scaffold')({ command, args }))
            writeFileSync(
              pkg,
              '{"name":"project","devDependencies":{"@jlapenna/repo-tools":"github:jlapenna/repo-tools#v2.0.8"}}\n',
            );
          if (command === manager && args[0] === 'install') {
            mkdirSync(path.join(clone, '.husky', '_'), { recursive: true });
            writeFileSync(path.join(clone, '.husky', '_', 'pre-commit'), '', {
              mode: 0o755,
            });
            writeFileSync(
              path.join(clone, lockfile),
              'lock includes repo-tools',
            );
          }
          if (command === 'git' && args[0] === 'commit')
            committedLocks.push(
              readFileSync(path.join(clone, lockfile), 'utf8'),
            );
          return exec(command, args, options);
        },
      });
      expect(stepTarget({ ...ctx, run, log: quiet }).status).toBe('done');
      expect(committedLocks).toEqual(['lock includes repo-tools']);
      expect(
        calls
          .filter((call) => call.command === manager)
          .map((call) => call.args),
      ).toEqual([['install']]);
    },
  );

  it('does not commit or push when installing the scaffold dependency fails', () => {
    const ctx = context();
    const pkg = path.join(ctx.workdir, 'project-onboard', 'package.json');
    writeFileSync(pkg, '{"name":"project"}\n');
    const { exec, calls } = fakeExec([
      [has('npm install'), { status: 1, stderr: 'registry unavailable' }],
    ]);
    const run = createRunner({
      dryRun: false,
      log: quiet,
      exec: (command, args, options) => {
        if (has('fleet-onboard.mjs scaffold')({ command, args }))
          writeFileSync(
            pkg,
            '{"name":"project","devDependencies":{"@jlapenna/repo-tools":"github:jlapenna/repo-tools#v2.0.8"}}\n',
          );
        return exec(command, args, options);
      },
    });
    expect(() => stepTarget({ ...ctx, run, log: quiet })).toThrow(
      /npm install exited 1/,
    );
    expect(
      calls.some(
        (call) =>
          call.command === 'git' && ['commit', 'push'].includes(call.args[0]),
      ),
    ).toBe(false);
  });

  it.each(['node_modules', '.yarn/unplugged'])(
    'does not stage %s when the target lacks an ignore rule',
    (directory) => {
      const ctx = context();
      const clone = path.join(ctx.workdir, 'project-onboard');
      const pkg = path.join(clone, 'package.json');
      execFileSync('git', ['init', '--quiet', clone]);
      execFileSync('git', [
        '-C',
        clone,
        'config',
        'core.excludesFile',
        '/dev/null',
      ]);
      writeFileSync(pkg, '{"name":"project"}\n');
      const { exec, calls } = fakeExec();
      const run = createRunner({
        dryRun: false,
        log: quiet,
        exec: (command, args, options) => {
          if (has('fleet-onboard.mjs scaffold')({ command, args }))
            writeFileSync(
              pkg,
              '{"name":"project","devDependencies":{"@jlapenna/repo-tools":"github:jlapenna/repo-tools#v2.0.8"}}\n',
            );
          if (command === 'npm' && args[0] === 'install') {
            mkdirSync(path.join(clone, directory, 'installed'), {
              recursive: true,
            });
            writeFileSync(
              path.join(clone, directory, 'installed', 'package.json'),
              '{}',
            );
          }
          const result = exec(command, args, options);
          if (command === 'git' && args[0] === 'ls-files')
            return {
              ...result,
              stdout: execFileSync(command, args, {
                cwd: clone,
                encoding: 'utf8',
              }),
            };
          return result;
        },
      });
      expect(() => stepTarget({ ...ctx, run, log: quiet })).toThrow(
        /unignored node_modules/,
      );
      expect(
        calls.some(
          (call) =>
            call.command === 'git' &&
            ['add', 'commit', 'push'].includes(call.args[0]),
        ),
      ).toBe(false);
    },
  );

  it('runs the GitHub helper from the admission worktree once it lists the repo', () => {
    const ctx = context();
    const worktree = mkdtempSync(path.join(tmpdir(), 'lcars-admit-'));
    mkdirSync(path.join(worktree, 'tools'));
    mkdirSync(path.join(worktree, 'config'));
    writeFileSync(
      path.join(worktree, 'config', 'github-labels.json'),
      JSON.stringify({ repositories: { 'example/project': { labels: [] } } }),
    );
    const { exec, calls } = fakeExec([
      [has('fleet-onboard-github.mjs'), { stdout: '' }],
    ]);
    const run = createRunner({ exec, dryRun: false, log: quiet });
    const result = stepGithub({
      ...ctx,
      run,
      log: quiet,
      copyFrom: ctx.spec.copyFrom,
      lcarsWorktree: worktree,
    });
    const helper = calls.find(has('fleet-onboard-github.mjs'));
    // This revision's helper, so its flags match the runner, reading the
    // admission worktree's label contract.
    expect(helper?.args[0]).toBe(
      path.join(ctx.toolsDir, 'fleet-onboard-github.mjs'),
    );
    expect(helper?.args).toEqual(
      expect.arrayContaining([
        '--label-manifest',
        path.join(worktree, 'config', 'github-labels.json'),
      ]),
    );
    expect(helper?.args).not.toContain('--skip-labels');
    expect(result.human).toEqual([]);
  });

  // agent-lcars#3799: admit wrote config/github-variables.json, the commit
  // left it out, and the repository's pre-push hook rejected the push.
  it('commits every projection admit writes', () => {
    const ctx = context();
    mkdirSync(path.join(ctx.workdir, 'agent-lcars-admit-project'));
    const { exec, calls } = fakeExec([
      [has('pr list'), { stdout: '[]' }],
      [has('rev-parse --abbrev-ref HEAD'), { stdout: 'fleet/admit-project\n' }],
      [has('diff --cached --quiet'), { status: 1 }],
      [
        has('pr create'),
        { stdout: 'https://github.com/jlapenna/agent-lcars/pull/5\n' },
      ],
    ]);
    const run = createRunner({ exec, dryRun: false, log: quiet });
    expect(stepLcars({ ...ctx, run, log: quiet }).status).toBe('done');
    const add = calls.find(
      (call) => call.command === 'git' && call.args[0] === 'add',
    );
    expect(add?.args).toEqual(['add', '--', ...ADMIT_FILES]);
    expect(add?.args).toContain('config/github-variables.json');
  });

  it('refuses to commit when a generator left a change outside the commit', () => {
    const ctx = context();
    mkdirSync(path.join(ctx.workdir, 'agent-lcars-admit-project'));
    const { exec, calls } = fakeExec([
      [has('pr list'), { stdout: '[]' }],
      [has('rev-parse --abbrev-ref HEAD'), { stdout: 'fleet/admit-project\n' }],
      [has('diff --name-only'), { stdout: 'config/new-projection.json\n' }],
    ]);
    const run = createRunner({ exec, dryRun: false, log: quiet });
    expect(() => stepLcars({ ...ctx, run, log: quiet })).toThrow(
      /outside the commit: config\/new-projection.json/,
    );
    expect(
      calls.some(
        (call) =>
          call.command === 'git' && ['commit', 'push'].includes(call.args[0]),
      ),
    ).toBe(false);
  });

  // agent-lcars#3799: without Homelab's setup script its compose pre-commit
  // hook failed on a missing .env.
  it('prepares the Homelab worktree with its setup script before committing', () => {
    const homelab = mkdtempSync(path.join(tmpdir(), 'homelab-'));
    mkdirSync(path.join(homelab, '.git'));
    const ctx = context({ homelab });
    const worktree = path.join(ctx.workdir, 'homelab-admit-project');
    mkdirSync(path.join(worktree, 'tools'), { recursive: true });
    writeFileSync(path.join(worktree, 'tools', 'setup-worktree.sh'), '');
    const { exec, calls } = fakeExec([
      [has('pr list'), { stdout: '[]' }],
      [has('rev-parse --abbrev-ref HEAD'), { stdout: 'fleet/admit-project\n' }],
      [has('diff --cached --quiet'), { status: 1 }],
      [
        has('pr create'),
        { stdout: 'https://github.com/jlapenna/homelab/pull/8\n' },
      ],
    ]);
    const run = createRunner({ exec, dryRun: false, log: quiet });
    expect(stepHomelab({ ...ctx, run, log: quiet }).status).toBe('done');
    const index = (predicate: (call: Call) => boolean) =>
      calls.findIndex(predicate);
    const setup = index((call) => call.command === 'tools/setup-worktree.sh');
    expect(setup).toBeGreaterThanOrEqual(0);
    expect(calls[setup].cwd).toBe(worktree);
    expect(setup).toBeLessThan(
      index((call) => call.command === 'bin/fleet-admit-repo.sh'),
    );
    expect(setup).toBeLessThan(
      index((call) => call.command === 'git' && call.args[0] === 'commit'),
    );
  });

  it('passes the fleet token command through and surfaces a pending invitation', () => {
    const ctx = context();
    const { exec, calls } = fakeExec([
      [
        has('fleet-onboard-github.mjs'),
        {
          status: 1,
          stdout: JSON.stringify({
            fact: 'collaborator:fleet-login',
            status: 'FAIL',
            detail: 'invitation 9 sent; accept it',
          }),
        },
      ],
    ]);
    const run = createRunner({ exec, dryRun: false, log: quiet });
    const result = stepGithub({
      ...ctx,
      run,
      log: quiet,
      copyFrom: ctx.spec.copyFrom,
      fleetTokenCommand: 'secrets get FLEET',
    });
    expect(calls.find(has('fleet-onboard-github.mjs'))?.args).toEqual(
      expect.arrayContaining(['--fleet-token-command', 'secrets get FLEET']),
    );
    expect(result.status).toBe('attention');
    expect(result.human[0]).toBe(
      'collaborator:fleet-login: invitation 9 sent; accept it',
    );
  });
});
