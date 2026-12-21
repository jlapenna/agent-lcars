import { spawnSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

interface Step {
  id?: string;
  'continue-on-error'?: boolean;
  name?: string;
  env?: Record<string, string>;
  run?: string;
  uses?: string;
  with?: Record<string, string>;
}

interface Workflow {
  jobs: Record<string, { if?: string; needs?: string; steps?: Step[] }>;
}

const REFRESH_JOB = 'refresh-repo-tools';

const readReusable = async () =>
  parseYaml(
    await readFile('.github/workflows/agent-automerge-reusable.yml', 'utf8'),
  ) as Workflow;

describe('agent auto-merge App identity trust boundary', () => {
  it('rejects false or omitted App mode before any mutation job can run', async () => {
    const workflow = await readReusable();
    const validation = workflow.jobs['validate-configuration'];
    const script = validation.steps?.find(
      (step) => step.name === 'Require explicit App merge identity',
    )?.run;
    if (script === undefined) throw new Error('App identity gate not found');
    expect(validation.steps?.[0].env?.APP_TOKEN_ENABLED).toBe(
      '${{ inputs.app-token-enabled }}',
    );
    for (const enabled of ['', 'false', 'true']) {
      const result = spawnSync('bash', ['-e', '-c', script], {
        env: { ...process.env, APP_TOKEN_ENABLED: enabled },
        encoding: 'utf8',
      });
      expect(result.status).toBe(enabled === 'true' ? 0 : 1);
      if (enabled !== 'true') {
        expect(result.stdout).toContain(
          'Legacy GITHUB_TOKEN merge mode is retired',
        );
      }
    }
    // The gate starts a runner only when misconfigured; every other job
    // carries the same admission itself, so none can run without App mode.
    expect(validation.if).toBe('inputs.app-token-enabled != true');
    for (const [name, job] of Object.entries(workflow.jobs)) {
      if (name !== 'validate-configuration') {
        expect(job.needs).toBeUndefined();
        expect(job.if?.trimStart()).toMatch(/^inputs\.app-token-enabled &&/);
      }
    }
    expect(workflow.jobs['automerge'].if).toContain(
      "github.event_name == 'pull_request_target'",
    );
    for (const name of ['automerge', 'reconcile-automerge']) {
      const mint = workflow.jobs[name].steps?.find((step) => step.uses);
      expect(mint?.with?.['private-key']).toBe(
        '${{ secrets.APP_PRIVATE_KEY }}',
      );
      for (const step of workflow.jobs[name].steps ?? []) {
        if (step.env?.GH_TOKEN === undefined) continue;
        expect(step.env.GH_TOKEN).toBe(
          (name === 'reconcile-automerge' &&
            step.name?.startsWith('Arm ready')) ||
            (name === 'automerge' && step.name === 'Enable squash auto-merge')
            ? '${{ steps.mint-workflow-merge-token.outputs.token || steps.mint-app-token.outputs.token }}'
            : '${{ steps.mint-app-token.outputs.token }}',
        );
      }
    }
  });

  it.each(['automerge', 'reconcile-automerge'])(
    'requests the workflow grant for the %s arm, with the existing App token as fallback',
    async (name) => {
      const steps = (await readReusable()).jobs[name].steps;
      const elevated = steps?.find(
        (step) => step.id === 'mint-workflow-merge-token',
      );
      expect(elevated?.with).toMatchObject({
        'private-key': '${{ secrets.APP_PRIVATE_KEY }}',
        repositories: '${{ github.event.repository.name }}',
        'permission-workflows': 'write',
      });
      expect(elevated?.['continue-on-error']).toBe(true);
      expect(
        steps?.find((step) => step.id === 'mint-app-token')?.with?.[
          'permission-workflows'
        ],
      ).toBeUndefined();
    },
  );

  it('admits only successful same-repository PR runs to the App private key', async () => {
    const reconcileIf =
      (await readReusable()).jobs['reconcile-automerge'].if ?? '';
    // Evaluate the workflow's equality and boolean operators against event fixtures.
    const filter = reconcileIf
      .replaceAll('github.', '.github.')
      .replaceAll('inputs.app-token-enabled', '.inputs["app-token-enabled"]')
      .replaceAll("'", '"')
      .replaceAll('&&', ' and ')
      .replaceAll('||', ' or ');
    for (const [event, name, conclusion, origin, enabled, admit] of [
      ['pull_request', 'CI', 'success', 'upstream', true, true],
      // No other event's run is admitted, whatever it is named.
      ['pull_request_review', 'CI', 'success', 'upstream', true, false],
      ['push', 'CI', 'success', 'upstream', true, false],
      ['pull_request', 'CI', 'success', 'fork', true, false],
      ['pull_request', 'CI', 'failure', 'upstream', true, false],
      ['pull_request', 'CI', 'success', 'upstream', false, false],
    ]) {
      const context = {
        github: {
          event_name: 'workflow_run',
          repository: 'upstream',
          event: {
            workflow_run: {
              event,
              name,
              conclusion,
              head_repository: { full_name: origin },
            },
          },
        },
        inputs: { 'app-token-enabled': enabled },
      };
      const result = spawnSync('jq', ['-c', filter], {
        input: JSON.stringify(context),
        encoding: 'utf8',
      });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout), JSON.stringify(context)).toBe(admit);
    }
  });

  it('never runs PR content in any job, and mints only repository-scoped tokens', async () => {
    for (const [name, job] of Object.entries((await readReusable()).jobs)) {
      const steps = job.steps ?? [];
      const actions = steps.flatMap((step) => (step.uses ? [step] : []));
      // The only actions are the pinned, repository-scoped App token mint
      // and, for the repo-tools refresh, a pinned Node setup for repo-adopt.
      const allowed =
        name === REFRESH_JOB
          ? /^actions\/(create-github-app-token|setup-node)@[0-9a-f]{40}$/
          : /^actions\/create-github-app-token@[0-9a-f]{40}$/;
      expect(actions.map((step) => step.uses)).toEqual(
        actions.map(() => expect.stringMatching(allowed)),
      );
      const mints = actions.filter((step) =>
        step.uses?.startsWith('actions/create-github-app-token@'),
      );
      for (const mint of mints) {
        expect(mint.with?.repositories).toBe(
          '${{ github.event.repository.name }}',
        );
        expect(
          Object.keys(mint.with ?? {}).filter((key) =>
            key.startsWith('permission-'),
          ),
        ).not.toHaveLength(0);
      }
      const scripts = steps.map((step) => step.run ?? '');
      // Event values reach scripts only through env, never `${{ }}`, and no
      // script but the repo-tools refresh fetches or checks out repository
      // content (that job's own test pins how it reads it).
      expect(scripts.filter((run) => run.includes('${{'))).toEqual([]);
      if (name === REFRESH_JOB) continue;
      expect(
        scripts.filter((run) =>
          /\bgh (pr checkout|repo clone)\b|\bgit (clone|fetch|checkout|switch)\b/.test(
            run,
          ),
        ),
      ).toEqual([]);
    }
  });
});

describe('repo-tools refresh on Renovate PRs', () => {
  const refresh = async () => {
    const job = (await readReusable()).jobs[REFRESH_JOB];
    const steps = job.steps ?? [];
    return {
      job,
      steps,
      run: (id: string) => steps.find((s) => s.id === id)?.run ?? '',
    };
  };

  it('admits only events renovate[bot] sent on its own same-repository PRs', async () => {
    const { job } = await refresh();
    const condition = String(job.if);
    for (const clause of [
      'inputs.app-token-enabled',
      "github.event_name == 'pull_request_target'",
      "github.event.pull_request.user.login == 'renovate[bot]'",
      "github.event.sender.login == 'renovate[bot]'",
      'github.event.pull_request.head.repo.full_name == github.repository',
    ])
      expect(condition).toContain(clause);
    expect(job.permissions).toEqual({
      contents: 'read',
      'pull-requests': 'read',
    });
  });

  it('checks commit provenance and allows only a higher version change', async () => {
    const inspect = (await refresh()).run('inspect');
    expect(inspect).toContain('.commit.verification.verified != true');
    expect(inspect).toContain('["renovate[bot]", "agent-lcars[bot]"]');
    expect(inspect).toContain('sort -V | tail -1)" != "$new"');
    expect(inspect).toContain("jq -cS 'del(.version)'");
    // Judged against the merge base, so an older branch is not a downgrade.
    expect(inspect).toContain('compare/$BASE_SHA...$HEAD_SHA');
    expect(inspect).toContain('old_config=$(config "$fork_point")');
  });

  it('reads only regular owned files as data and pins the release commit', async () => {
    const inspect = (await refresh()).run('inspect');
    // No checkout or clone: owned blobs come through the API, and anything
    // but a regular file (symlink 120000, gitlink 160000) is refused.
    expect(inspect).not.toMatch(/\bgit (clone|fetch|checkout|switch|init)\b/);
    expect(inspect).toContain('100644 | 100755) ;;');
    expect(inspect).toContain('is not a regular file');
    // The tag resolves to a commit that is a published release on main.
    expect(inspect).toContain('repos/jlapenna/repo-tools/git/ref/tags/v$new');
    expect(inspect).toContain('repos/jlapenna/repo-tools/releases/tags/v$new');
    expect(inspect).toContain('repos/jlapenna/repo-tools/compare/$sha...main');
  });

  it('runs only adopt.mjs at the pinned commit, with no token in reach', async () => {
    const { steps, run } = await refresh();
    const render = steps.find((s) => s.id === 'render');
    expect(Object.keys(render?.env ?? {})).toEqual(['REPO_TOOLS_SHA']);
    expect(run('render')).toContain(
      'https://github.com/jlapenna/repo-tools/archive/$REPO_TOOLS_SHA.tar.gz',
    );
    expect(run('render')).toContain(
      'node "$work/repo-tools/bin/adopt.mjs" --target "$work/repo"',
    );
    expect(run('render')).toContain('left a symlink');
    expect(run('render')).not.toMatch(
      /\b(npm|pnpm|npx|yarn|make|uv|pip|pre-commit|source|eval)\b/,
    );
    // Tokens are minted only after rendering, and only when it changed files.
    const renderIndex = steps.indexOf(render!);
    steps.forEach((step, index) => {
      if (step.uses?.startsWith('actions/create-github-app-token@')) {
        expect(index).toBeGreaterThan(renderIndex);
        expect(String(step.if)).toContain(
          "steps.render.outputs.changed == 'true'",
        );
      }
    });
  });

  it('commits atomically against the rendered head, and never cancels a run', async () => {
    const { job, steps } = await refresh();
    // A stale run must not cancel the current one; expectedHeadOid decides.
    expect(job.concurrency).toBeUndefined();
    const commit = steps.at(-1)!;
    expect(commit.run).toContain('createCommitOnBranch');
    expect(commit.run).toContain('expectedHeadOid: $head');
    expect(commit.run).not.toMatch(/git\/refs|force|push/);
  });

  it('fails instead of skipping when the config cannot be read', async () => {
    const inspect = (await refresh()).run('inspect');
    expect(inspect).toContain("404) echo '{}' ;;");
    expect(inspect).toContain('returned HTTP $status');
    expect(inspect).not.toContain('|| true');
  });
});

describe('published App token permission admission', () => {
  it('requires explicit permissions before native token issuance', async () => {
    const action = parseYaml(
      await readFile('.github/actions/mint-agent-token/action.yml', 'utf8'),
    ) as { runs: { steps: Step[] } };
    const [guard, mint] = action.runs.steps;
    expect(guard.run).toContain('require-explicit-permissions.sh');
    expect(guard.env).toEqual(
      Object.fromEntries(
        [
          'issues',
          'contents',
          'pull-requests',
          'actions',
          'metadata',
          'workflows',
        ].map((name) => [
          `PERMISSION_${name.toUpperCase().replaceAll('-', '_')}`,
          `\${{ inputs.permission-${name} }}`,
        ]),
      ),
    );
    expect(mint.uses).toMatch(
      /^actions\/create-github-app-token@[0-9a-f]{40}$/,
    );
    expect(mint.with?.repositories).toBe('${{ inputs.repositories }}');
    expect(mint.with?.owner).toBe('${{ inputs.owner }}');
  });
});
