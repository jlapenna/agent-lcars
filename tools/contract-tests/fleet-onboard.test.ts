import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import {
  ADMIT_FILES,
  applyAdmit,
  AUTOMERGE_CALLER,
  COPIER_ANSWERS,
  main,
  membershipGaps,
  OnboardError,
  planAdmit,
  readMembership,
  resolveSpec,
  TEMPLATE_SOURCE,
} from '../fleet-onboard.mjs';
import { assertVariables, auditRepository } from '../verify-onboarding.mjs';

const repoRoot = path.resolve(import.meta.dirname, '../..');
const PROJECTIONS = [
  'config/github-labels.json',
  'apps/console/apphosting.yaml',
  '.github/workflows/label-contract-audit.yml',
  'config/github-variables.json',
];

function scratch(prefix: string) {
  return mkdtempSync(path.join(tmpdir(), `${prefix}-`));
}

function write(root: string, file: string, content: string) {
  const full = path.join(root, file);
  mkdirSync(path.dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function read(root: string, file: string) {
  return readFileSync(path.join(root, file), 'utf8');
}

function spec(overrides: Record<string, string> = {}) {
  return resolveSpec({
    repo: 'example/project',
    ...overrides,
  });
}

function run(argv: string[], root = repoRoot) {
  const log: string[] = [];
  const code = main(argv, { root, log: (line: string) => log.push(line) });
  return { code, log };
}

describe('plan', () => {
  it.each([
    { runner: [], suffix: '' },
    { runner: ['--runner-label', 'project-ci'], suffix: ' --lane project-ci' },
  ])(
    'uses the Homelab membership helper with lane suffix "$suffix"',
    ({ runner, suffix }) => {
      const result = run(['plan', '--repo', 'example/project', ...runner]);
      expect(result.code).toBe(0);
      expect(result.log.join('\n')).toContain(
        `\`bin/fleet-admit-repo.sh example/project${suffix}\``,
      );
    },
  );
});

describe('fleet membership projections', () => {
  // docs/onboarding-repo.md: a manifest entry without a matrix entry is never
  // reconciled, and the console fails closed when its two lists disagree.
  // Every projection of fleet membership must therefore name the same set.
  it('name the same repositories everywhere', () => {
    const membership = readMembership(repoRoot);
    expect(membership.controlPlane.length).toBeGreaterThan(0);
    expect(membershipGaps(membership)).toEqual({});
  });

  it('report the projection a repository is missing from', () => {
    expect(
      membershipGaps({
        labels: ['a/b', 'c/d'],
        controlPlane: ['a/b'],
        watched: ['a/b'],
        audit: ['a/b', 'c/d'],
        variables: ['a/b', 'c/d'],
      }),
    ).toEqual({ controlPlane: ['c/d'], watched: ['c/d'] });
  });
});

describe('admit', () => {
  function copyProjections() {
    const root = scratch('fleet-onboard-root');
    for (const file of PROJECTIONS) write(root, file, read(repoRoot, file));
    return root;
  }

  it('names every projection it may write in ADMIT_FILES', () => {
    expect([...ADMIT_FILES].sort()).toEqual([...PROJECTIONS].sort());
    const root = copyProjections();
    const written = applyAdmit(
      root,
      planAdmit(root, spec(), 'jlapenna/sync-padd'),
      {},
    );
    for (const file of written) expect(ADMIT_FILES).toContain(file);
    expect(written).toContain('config/github-variables.json');
  });

  it('admits a repository that the onboarding audit recognizes, once', async () => {
    const root = copyProjections();
    const edits = planAdmit(
      root,
      spec({ alias: 'proj' }),
      'jlapenna/sync-padd',
    );
    applyAdmit(root, edits, {});

    const membership = readMembership(root);
    expect(membershipGaps(membership)).toEqual({});
    expect(membership.audit).toContain('example/project');
    const labels = JSON.parse(read(root, PROJECTIONS[0])).repositories;
    expect(labels['example/project']).toEqual(labels['jlapenna/sync-padd']);
    const watched = JSON.parse(
      parseYaml(read(root, PROJECTIONS[1])).env.find(
        (entry: { variable: string }) =>
          entry.variable === 'AGENT_LCARS_WATCHED_REPOS',
      ).value,
    );
    expect(watched.at(-1)).toEqual({
      owner: 'example',
      name: 'project',
      alias: 'proj',
    });

    expect(planAdmit(root, spec(), 'jlapenna/sync-padd')).toEqual([]);
    const facts = await auditRepository({
      repo: 'example/project',
      token: 'fixture-token',
      fleetLogin: 'fleet',
      labels: JSON.parse(read(root, 'config/github-labels.json')),
      profiles: JSON.parse(read(root, 'config/github-variables.json')).profiles,
      checkVariables: assertVariables,
      api: async (route: string) => {
        if (route.includes('/actions/variables?'))
          return {
            variables: [
              { name: 'AGENT_FLEET_LOGIN', value: 'fleet' },
              { name: 'AGENT_LCARS_CLIENT_ID', value: 'Iv1.client' },
              { name: 'AGENT_BOT_LOGINS', value: '["agent-lcars[bot]"]' },
            ],
          };
        throw new Error('Unrelated fact unavailable in this metadata fixture');
      },
    });
    expect(
      facts.find((fact: { fact: string }) => fact.fact === 'variables'),
    ).toMatchObject({
      status: 'pass',
      detail: 'required fleet-member variables present',
    });
    const log: string[] = [];
    expect(main(['check'], { root, log: (line) => log.push(line) })).toBe(0);
  });

  it('refuses a repository present in only one console list', () => {
    const root = copyProjections();
    const file = PROJECTIONS[1];
    write(
      root,
      file,
      // Append to the control-plane list regardless of which member is last.
      read(root, file).replace(
        /(AGENT_LCARS_CONTROL_PLANE_REPOSITORIES\n\s+value: '[^']*)'/,
        "$1,example/project'",
      ),
    );
    expect(() => planAdmit(root, spec(), 'jlapenna/sync-padd')).toThrow(
      OnboardError,
    );
  });

  it('keeps the manifest formatting and refuses an unexpected layout', () => {
    const root = copyProjections();
    const before = read(root, PROJECTIONS[0]);
    applyAdmit(root, planAdmit(root, spec(), 'jlapenna/sync-padd'), {});
    const after = read(root, PROJECTIONS[0]);
    // Prettier keeps short arrays inline; the copy must not reflow them.
    expect(after).toContain('"bug": ["type:bug"]');
    expect(
      after.startsWith(before.slice(0, before.indexOf('"repositories"'))),
    ).toBe(true);
    expect(after.endsWith('\n')).toBe(true);
    expect(() =>
      planAdmit(root, spec({ repo: 'other/repo' }), 'nobody/here'),
    ).toThrow(/nobody\/here has no entry/);

    const minified = scratch('fleet-onboard-root');
    for (const file of PROJECTIONS) write(minified, file, read(root, file));
    write(
      minified,
      PROJECTIONS[0],
      JSON.stringify(JSON.parse(read(root, PROJECTIONS[0]))),
    );
    expect(() =>
      planAdmit(minified, spec({ repo: 'other/repo' }), 'jlapenna/sync-padd'),
    ).toThrow(/label manifest layout/);
  });

  it('refuses an alias already used by another repository', () => {
    const root = copyProjections();
    // supersprinklesracing/sprinkles already owns the alias `sprinkles`.
    expect(() =>
      planAdmit(
        root,
        spec({ repo: 'jlapenna/sprinkles' }),
        'jlapenna/sync-padd',
      ),
    ).toThrow(
      /alias sprinkles is already used by supersprinklesracing\/sprinkles/,
    );
    const edits = planAdmit(
      root,
      spec({ repo: 'jlapenna/sprinkles', alias: 'jl-sprinkles' }),
      'jlapenna/sync-padd',
    );
    applyAdmit(root, edits, {});
    expect(readMembership(root).watchedEntries).toContainEqual({
      owner: 'jlapenna',
      name: 'sprinkles',
      alias: 'jl-sprinkles',
    });
  });

  it('completes a repository present in only some projections', () => {
    const root = copyProjections();
    const all = planAdmit(root, spec(), 'jlapenna/sync-padd');
    const labelsOnly = all.filter((edit) => edit.file === PROJECTIONS[0]);
    applyAdmit(root, labelsOnly, {});
    const rest = planAdmit(root, spec(), 'jlapenna/sync-padd');
    applyAdmit(root, rest, {});
    expect(membershipGaps(readMembership(root))).toEqual({});
    expect(planAdmit(root, spec(), 'jlapenna/sync-padd')).toEqual([]);
  });

  it('treats apphosting values literally when appending', () => {
    const root = copyProjections();
    const file = PROJECTIONS[1];
    // `$&` and `$1` are String.replace replacement patterns; an existing
    // alias containing them must survive untouched.
    write(
      root,
      file,
      read(root, file).replace(
        '"alias":"sync-padd"}',
        () => '"alias":"sync$&pa$1dd"}',
      ),
    );
    applyAdmit(root, planAdmit(root, spec(), 'jlapenna/sync-padd'), {});
    const after = read(root, file);
    expect(after.split('"alias":"sync$&pa$1dd"')).toHaveLength(2);
    expect(readMembership(root).watched).toContain('example/project');
  });

  it('check mode reports gaps without writing', () => {
    const root = copyProjections();
    const before = PROJECTIONS.map((file) => read(root, file));
    const log: string[] = [];
    expect(
      main(['admit', '--repo', 'example/project', '--check'], {
        root,
        log: (line) => log.push(line),
      }),
    ).toBe(1);
    expect(log).toContain('missing\tconfig/github-variables.json');
    expect(PROJECTIONS.map((file) => read(root, file))).toEqual(before);
  });
});

describe('auto-merge caller', () => {
  // Stands in for uvx: records the Copier invocation and renders what the
  // auto-merge-only profile renders.
  function fakeCopier(calls: string[][]) {
    return (command: string, args: string[]) => {
      calls.push([command, ...args]);
      const target = args.at(-1) as string;
      write(target, AUTOMERGE_CALLER, 'name: Agent PR Auto-Merge\n');
      write(target, COPIER_ANSWERS, '_commit: v1.0.20\n');
      return { status: 0, stdout: '', stderr: '' };
    };
  }

  function runWith(argv: string[], spawn: unknown) {
    const log: string[] = [];
    const code = main(argv, {
      root: repoRoot,
      log: (line: string) => log.push(line),
      spawn,
    });
    return { code, log };
  }

  it('renders only the caller and its answers from service-template', () => {
    const target = scratch('fleet-onboard-target');
    const existing = {
      '.github/workflows/ci.yml': 'name: Build, Test\non: [pull_request]\n',
      'AGENTS.md': '# Existing agent guide\n',
    };
    for (const [file, text] of Object.entries(existing))
      write(target, file, text);
    const entries = readdirSync(target, { recursive: true, encoding: 'utf8' });
    const calls: string[][] = [];
    const args = [
      'scaffold',
      '--repo',
      'example/project',
      '--target',
      target,
      '--runner-label',
      'project-ci',
    ];
    expect(runWith([...args, '--check'], fakeCopier(calls)).code).toBe(1);
    expect(calls).toEqual([]);
    expect(runWith(args, fakeCopier(calls)).code).toBe(0);
    expect(calls).toEqual([
      [
        'uvx',
        'copier',
        'copy',
        '--defaults',
        '--quiet',
        '--data',
        'service_name=project',
        '--data',
        'automerge_only=true',
        '--data',
        'check_runner=project-ci',
        TEMPLATE_SOURCE,
        target,
      ],
    ]);
    expect(
      readdirSync(target, { recursive: true, encoding: 'utf8' }).sort(),
    ).toEqual(
      [...entries, '.github/workflows/agent-automerge.yml', COPIER_ANSWERS]
        .filter((entry, index, all) => all.indexOf(entry) === index)
        .sort(),
    );
    expect(runWith([...args, '--check'], fakeCopier(calls)).code).toBe(0);
    expect(calls).toHaveLength(1);
    for (const [file, text] of Object.entries(existing))
      expect(read(target, file)).toBe(text);
  });

  it('reports a caller that Copier does not own without replacing it', () => {
    const target = scratch('fleet-onboard-target');
    const content = 'name: Existing auto-merge\n';
    write(target, AUTOMERGE_CALLER, content);
    const calls: string[][] = [];
    const result = runWith(
      ['scaffold', '--repo', 'example/project', '--target', target],
      fakeCopier(calls),
    );
    expect(result.code).toBe(1);
    expect(result.log).toContain(
      `conflict\t${AUTOMERGE_CALLER}\t${AUTOMERGE_CALLER} exists without ${COPIER_ANSWERS}; render the caller from jlapenna/service-template with Copier (docs/onboarding-repo.md)`,
    );
    expect(calls).toEqual([]);
    expect(read(target, AUTOMERGE_CALLER)).toBe(content);
  });

  it('fails when Copier fails or renders nothing', () => {
    const target = scratch('fleet-onboard-target');
    const args = ['scaffold', '--repo', 'example/project', '--target', target];
    expect(() =>
      runWith(args, () => ({ status: 1, stdout: '', stderr: 'no network\n' })),
    ).toThrow('uvx copier copy failed: no network');
    expect(() =>
      runWith(args, () => ({ status: 0, stdout: '', stderr: '' })),
    ).toThrow(`copier did not render ${AUTOMERGE_CALLER}`);
  });

  it('refuses a repository whose default branch is not main', () => {
    const target = scratch('fleet-onboard-target');
    expect(() =>
      runWith(
        [
          'scaffold',
          '--repo',
          'example/project',
          '--target',
          target,
          '--default-branch',
          'trunk',
        ],
        fakeCopier([]),
      ),
    ).toThrow('reconciles on pushes to main; example/project uses trunk');
  });

  it('rejects invalid target options', () => {
    expect(() => resolveSpec({ repo: 'nope' })).toThrow(OnboardError);
    expect(() => resolveSpec({ repo: 'a/b', 'ci-checks': 'Build' })).toThrow(
      '--ci-checks requires --ci-workflow',
    );
    expect(() =>
      resolveSpec({ repo: 'a/b', 'ci-workflow': '../ci.yml' }),
    ).toThrow('must be a file name');
    expect(() =>
      resolveSpec({ repo: 'a/b', 'runner-label': 'bad label' }),
    ).toThrow('must be a scale-set name');
    expect(() =>
      resolveSpec({ repo: 'a/b', 'default-branch': 'bad branch' }),
    ).toThrow('must be a branch name');
  });
});
