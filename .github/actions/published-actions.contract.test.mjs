// Guards the published-action surface documented in
// docs/published-actions.md: every Published-tier action's inputs (name,
// requiredness, default) and outputs are asserted against the manifest
// below. A failing run means the surface changed - removing/renaming an
// input or output, flipping optional->required, or changing a default is
// a breaking change for any consumer repo that resolves these actions
// cross-repo (all track `@main`), and must be a deliberate edit to this
// manifest, called out in review. Removing a deprecated surface outright
// is fine once nothing references it - see docs/published-actions.md.
//
// Line-based parsing, no YAML dependency: action.yml files here are
// prettier-formatted two-space YAML, which this parser assumes.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const tests = [];
function test(name, run) {
  tests.push({ name, run });
}

const actionsDirectory = path.resolve('.github/actions');

// name -> { inputs: { name: { required, default? } }, outputs: [names] }.
// `default` is asserted only when present here (multi-line defaults are
// asserted by requiredness alone).
const PUBLISHED = {
  'setup-repo-checks': {
    inputs: {
      tool: { required: true },
      'tool-source': { required: false, default: 'install' },
      'actionlint-version': { required: false, default: '' },
    },
    outputs: [],
  },
  'mint-agent-token': {
    inputs: {
      'client-id': { required: true },
      'private-key': { required: true },
      owner: { required: false, default: '' },
      repositories: { required: false, default: '' },
      'permission-issues': { required: false, default: '' },
      'permission-contents': { required: false, default: '' },
      'permission-pull-requests': { required: false, default: '' },
      'permission-actions': { required: false, default: '' },
      // Permission inputs remain optional individually; the composite requires
      // at least one explicit permission before delegating the native mint.
      'permission-metadata': { required: false, default: '' },
      'permission-workflows': { required: false, default: '' },
    },
    // installation-id added deliberately (#868): additive, alongside
    // token/app-slug - an existing consumer that only reads those two is
    // unaffected by an output it never asked for.
    outputs: ['token', 'app-slug', 'installation-id'],
  },
  'merge-live-base': {
    inputs: { 'base-ref': { required: true } },
    outputs: ['original_head', 'live_base', 'tested_head'],
  },
  'assert-repo-vars': {
    inputs: {
      profile: { required: false, default: '' },
      vars: { required: true },
    },
    outputs: [],
  },
  // Promoted from Internal when sprinkles retired its independent rebuild
  // of the same self-hosted-cache-guard logic and adopted this copy
  // (fleet survey finding #7, agent-lcars#1206). Contract: `url` empty =>
  // no-op, `write-token` empty => notice-and-skip; fork PRs receive no
  // cache capability.
  'setup-nx-remote-cache': {
    inputs: {
      url: { required: false, default: '' },
      'write-token': { required: false, default: '' },
    },
    outputs: [],
  },
  // Post-deploy smoke verification (#1340 D4): the curl-until-below-500
  // loop from sprinkles deploy.yml's smoke block, published so the
  // fleet's private reimplementations converge. deployment-id/
  // annotate-sha empty => the optional reporting steps no-op.
  'deploy-verify': {
    inputs: {
      url: { required: true },
      'max-attempts': { required: false, default: '10' },
      interval: { required: false, default: '15' },
      'deployment-id': { required: false, default: '' },
      'annotate-sha': { required: false, default: '' },
      token: { required: false, default: '${{ github.token }}' },
    },
    outputs: ['status-code', 'result'],
  },
  // The fleet's one OIDC-mint-then-POST transport (#1340 A-R3/D7):
  // consumers are sprinkles' pr-heal/visual-refresh/
  // post-deploy-verify. Exactly one
  // of payload/payloads may be set; `payloads` (newline-delimited compact
  // JSON, one POST per line under a single minted token) is the
  // mint-once-reuse batch shape post-deploy-verify's per-issue loop needs,
  // and both empty means a bodyless POST.
  'oidc-post': {
    inputs: {
      endpoint: { required: true },
      audience: { required: true },
      payload: { required: false, default: '' },
      payloads: { required: false, default: '' },
      'timeout-seconds': { required: false, default: '60' },
    },
    outputs: ['response'],
  },
  // Shared notice/summary surface for an engaged CI control flag
  // (docs/ci-control-flags.md). Consumed cross-repo by sprinkles'
  // e2e.yml (two jobs), in addition to this repo's own ci.yml.
  'control-flag': {
    inputs: {
      name: { required: true },
      lane: { required: true },
      'restore-command': { required: true },
    },
    outputs: [],
  },
};

// Minimal indentation-scoped parser for prettier-formatted action.yml:
// returns { inputs, outputs } in the manifest's shape. Only top-level
// `inputs:`/`outputs:` sections are read; `runs:` ends them.
function parseActionSurface(source) {
  const inputs = {};
  const outputs = [];
  let section = null;
  let currentInput = null;
  for (const line of source.split(/\r?\n/gu)) {
    const top = /^([a-z-]+):\s*$/u.exec(line);
    if (top) {
      section = ['inputs', 'outputs'].includes(top[1]) ? top[1] : null;
      currentInput = null;
      continue;
    }
    if (!section) continue;
    const key = /^ {2}([A-Za-z0-9_-]+):\s*$/u.exec(line);
    if (key) {
      if (section === 'inputs') {
        currentInput = { required: false };
        inputs[key[1]] = currentInput;
      } else {
        outputs.push(key[1]);
      }
      continue;
    }
    if (section === 'inputs' && currentInput) {
      const required = /^ {4}required:\s*(true|false)\s*$/u.exec(line);
      if (required) currentInput.required = required[1] === 'true';
      const dflt = /^ {4}default:\s*(.*?)\s*$/u.exec(line);
      if (dflt && dflt[1] !== '|' && dflt[1] !== '>-' && dflt[1] !== '>') {
        currentInput.default = dflt[1].replace(/^'(.*)'$/u, '$1');
      }
    }
  }
  return { inputs, outputs };
}

for (const [name, expected] of Object.entries(PUBLISHED)) {
  test(`published action surface: ${name}`, async () => {
    const file = path.join(actionsDirectory, name, 'action.yml');
    const source = await fs.readFile(file, 'utf8');
    const actual = parseActionSurface(source);

    assert.deepEqual(
      Object.keys(actual.inputs).sort(),
      Object.keys(expected.inputs).sort(),
      `${name}: input set changed`,
    );
    for (const [input, spec] of Object.entries(expected.inputs)) {
      assert.equal(
        actual.inputs[input].required,
        spec.required,
        `${name}.${input}: requiredness changed`,
      );
      if ('default' in spec) {
        assert.equal(
          actual.inputs[input].default ?? '',
          spec.default,
          `${name}.${input}: default changed`,
        );
      }
    }
    assert.deepEqual(
      actual.outputs.sort(),
      [...expected.outputs].sort(),
      `${name}: output set changed`,
    );
  });
}

test('every Published action directory exists', async () => {
  for (const name of Object.keys(PUBLISHED)) {
    await fs.access(path.join(actionsDirectory, name, 'action.yml'));
  }
});

// Exercise the public shell entry point with installers forbidden. This runs
// in the existing published-interface merge gate, without network access.
test('setup-repo-checks baked tools validate exact versions without installation', async () => {
  const scratch = await fs.mkdtemp(
    path.join(os.tmpdir(), 'baked-repo-checks-'),
  );
  const bin = path.join(scratch, 'bin');
  await fs.mkdir(bin);
  const write = async (name, body) =>
    fs.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  try {
    for (const name of [
      'curl',
      'python3',
      'pip',
      'apt-get',
      'sudo',
      'mktemp',
    ]) {
      await write(name, 'echo forbidden-installer >&2; exit 97');
    }
    for (const name of ['uname', 'head', 'awk', 'sed', 'dirname']) {
      await fs.symlink(`/usr/bin/${name}`, path.join(bin, name));
    }
    // An image built before a pin bump on main: baked mode checks the pins
    // the image carries, not this action's newer ones.
    const versions = {
      gitleaks: '8.18.2',
      actionlint: 'v1.7.11',
      shellcheck: 'version: 0.10.0',
      pyflakes: '3.2.0 Python 3.12.0 on Linux',
    };
    const pins = path.join(scratch, 'repo-checks.env');
    await fs.writeFile(
      pins,
      'GITLEAKS_VERSION=8.18.2\nSHELLCHECK_VERSION=0.10.0\nPYFLAKES_VERSION=3.2.0\n',
    );
    await fs.writeFile(path.join(scratch, 'actionlint-version'), '1.7.11\n');
    const invoke = (tool, extra = {}) =>
      spawnSync(
        '/bin/bash',
        [path.join(actionsDirectory, 'setup-repo-checks/install.sh')],
        {
          encoding: 'utf8',
          env: {
            PATH: bin,
            CHECK_TOOL: tool,
            TOOL_SOURCE: 'baked',
            AGENT_LCARS_REPO_CHECKS_PINS: pins,
            ...extra,
          },
        },
      );
    for (const [name, version] of Object.entries(versions))
      await write(name, `echo '${version}'`);
    for (const tool of ['gitleaks', 'actionlint']) {
      const result = invoke(tool);
      assert.equal(result.status, 0, result.stderr);
    }
    for (const name of Object.keys(versions)) {
      const tool = name === 'gitleaks' ? name : 'actionlint';
      await write(name, 'echo wrong');
      let result = invoke(tool);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /version mismatch/);
      assert.doesNotMatch(result.stderr, /forbidden-installer/);
      await fs.unlink(path.join(bin, name));
      result = invoke(tool);
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /is missing/);
      assert.doesNotMatch(result.stderr, /forbidden-installer/);
      await write(name, `echo '${versions[name]}'`);
    }
    let result = invoke('actionlint', { ACTIONLINT_VERSION: '1.7.8' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /expected 1.7.8/);
    await write('actionlint', "echo 'v1.7.8'");
    assert.equal(
      invoke('actionlint', { ACTIONLINT_VERSION: '1.7.8' }).status,
      0,
    );
    await fs.rm(path.join(scratch, 'actionlint-version'));
    result = invoke('actionlint');
    assert.equal(result.status, 1);
    assert.match(result.stderr, /baked actionlint pin is missing/);
    result = invoke('gitleaks', {
      AGENT_LCARS_REPO_CHECKS_PINS: path.join(scratch, 'absent.env'),
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /baked scanner pins are missing/);
    result = invoke('gitleaks', { TOOL_SOURCE: 'automatic' });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /tool-source must be baked or install/);
    assert.doesNotMatch(result.stderr, /forbidden-installer/);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test('setup-repo-checks default install verifies the reviewed release lock and extracts it on x64 and arm64', async () => {
  const releases = JSON.parse(
    await fs.readFile(
      'apps/runner-autoscaler/runner-image/runtime-releases.json',
      'utf8',
    ),
  ).releases;
  const gitleaksRelease = releases.find(
    (entry) => entry.repository === 'gitleaks/gitleaks',
  );
  assert.ok(gitleaksRelease, 'missing Gitleaks release lock');
  const version = gitleaksRelease.version.replace(/^v/, '');
  const assetName = (arch) => `gitleaks_${version}_linux_${arch}.tar.gz`;
  const scratch = await fs.mkdtemp(
    path.join(os.tmpdir(), 'install-repo-checks-'),
  );
  const bin = path.join(scratch, 'bin');
  const assets = path.join(scratch, 'assets');
  await fs.mkdir(bin);
  await fs.mkdir(assets);
  const write = async (name, body) =>
    fs.writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  try {
    await fs.writeFile(
      path.join(assets, 'gitleaks'),
      `#!/bin/sh\necho ${version}\n`,
      { mode: 0o755 },
    );
    for (const arch of ['x64', 'arm64']) {
      const asset = assetName(arch);
      assert.equal(
        spawnSync('tar', [
          '-czf',
          path.join(assets, asset),
          '-C',
          assets,
          'gitleaks',
        ]).status,
        0,
      );
    }
    // Gitleaks installs from reviewed runtime-releases.json locks; point the
    // shared installer at a fixture manifest for the fake release archives.
    const manifest = path.join(scratch, 'runtime-releases.json');
    const digest = (name) =>
      spawnSync('sha256sum', [path.join(assets, name)], {
        encoding: 'utf8',
      }).stdout.split(' ')[0];
    await fs.writeFile(
      manifest,
      JSON.stringify({
        releases: [
          ['amd64', 'x64'],
          ['arm64', 'arm64'],
        ].map(([architecture, arch]) => ({
          repository: 'gitleaks/gitleaks',
          version: `v${version}`,
          asset: `gitleaks_{version}_linux_${arch}.tar.gz`,
          sha256: digest(assetName(arch)),
          architecture,
          member: 'gitleaks',
        })),
      }),
    );
    await write(
      'uname',
      'if [ "$1" = -s ]; then echo Linux; else echo "$MACHINE"; fi',
    );
    await write(
      'curl',
      `for argument do case "$argument" in https://*) url="$argument";; esac; done
case "$url" in https://github.com/gitleaks/gitleaks/releases/download/v${version}/*) ;; *) exit 96;; esac
while [ "$1" != -o ] && [ "$1" != --output ]; do shift; done
cp "$ASSETS/$(basename "$url")" "$2"`,
    );
    for (const mode of [undefined, 'install']) {
      for (const machine of ['x86_64', 'aarch64']) {
        const githubPath = path.join(scratch, 'github-path');
        await fs.writeFile(githubPath, '');
        const env = {
          PATH: `${bin}:/usr/bin:/bin`,
          CHECK_TOOL: 'gitleaks',
          RUNNER_TEMP: scratch,
          GITHUB_PATH: githubPath,
          MACHINE: machine,
          ASSETS: assets,
          RUNTIME_RELEASES: manifest,
        };
        if (mode) env.TOOL_SOURCE = mode;
        const result = spawnSync(
          '/bin/bash',
          [path.join(actionsDirectory, 'setup-repo-checks/install.sh')],
          { env, encoding: 'utf8' },
        );
        assert.equal(result.status, 0, result.stderr);
        const installedBin = (await fs.readFile(githubPath, 'utf8')).trim();
        assert.equal(
          spawnSync(path.join(installedBin, 'gitleaks'), ['version'], {
            encoding: 'utf8',
          }).stdout.trim(),
          version,
        );
      }
    }
    // A tampered release must be rejected by the real sha256sum before extraction.
    await fs.appendFile(path.join(assets, assetName('x64')), 'tampered');
    const result = spawnSync(
      '/bin/bash',
      [path.join(actionsDirectory, 'setup-repo-checks/install.sh')],
      {
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          CHECK_TOOL: 'gitleaks',
          RUNNER_TEMP: scratch,
          GITHUB_PATH: path.join(scratch, 'rejected-path'),
          MACHINE: 'x86_64',
          ASSETS: assets,
          RUNTIME_RELEASES: manifest,
        },
        encoding: 'utf8',
      },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /SHA-256 does not match/);
    await assert.rejects(fs.access(path.join(scratch, 'rejected-path')));
    // An empty actionlint-version downloads the fleet pin, not a literal.
    const pin = (
      await fs.readFile(
        path.join(
          actionsDirectory,
          '../../apps/runner-autoscaler/runner-image/actionlint-version',
        ),
        'utf8',
      )
    ).trim();
    await write(
      'curl',
      'for a do case "$a" in https://*) echo "$a" >> "$ASSETS/urls";; esac; done; exit 96',
    );
    spawnSync(
      '/bin/bash',
      [path.join(actionsDirectory, 'setup-repo-checks/install.sh')],
      {
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          CHECK_TOOL: 'actionlint',
          ACTIONLINT_VERSION: '',
          RUNNER_TEMP: scratch,
          MACHINE: 'x86_64',
          ASSETS: assets,
        },
        encoding: 'utf8',
      },
    );
    assert.equal(
      (await fs.readFile(path.join(assets, 'urls'), 'utf8')).split('\n')[0],
      `https://github.com/rhysd/actionlint/releases/download/v${pin}/actionlint_${pin}_linux_amd64.tar.gz`,
    );
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test('repo-validation requires xz without privilege in both tool modes', async () => {
  const workflow = await fs.readFile(
    '.github/workflows/repo-validation.yml',
    'utf8',
  );
  assert.match(workflow, /tool-source:\n(?:.*\n){0,5} {8}default: 'install'/);
  assert.match(workflow, /tool-source: \$\{\{ inputs.tool-source \}\}/);
  const block = workflow.match(
    /- name: Validate tool source and xz\n[\s\S]*? {8}run: \|\n((?: {10}.*\n)+)/,
  )?.[1];
  assert.ok(block, 'workflow prerequisite validation step must exist');
  const script = block
    .split('\n')
    .map((line) => line.slice(10))
    .join('\n');
  const scratch = await fs.mkdtemp(
    path.join(os.tmpdir(), 'repo-validation-xz-'),
  );
  try {
    for (const name of ['sudo', 'apt-get', 'curl', 'python3', 'mktemp']) {
      await fs.writeFile(
        path.join(scratch, name),
        '#!/bin/sh\necho forbidden-installer >&2; exit 97\n',
        { mode: 0o755 },
      );
    }
    const invoke = (mode) =>
      spawnSync('/bin/bash', ['-c', script], {
        env: { PATH: scratch, TOOL_SOURCE: mode },
        encoding: 'utf8',
      });
    for (const mode of ['install', 'baked']) {
      const result = invoke(mode);
      assert.equal(result.status, 1);
      assert.match(result.stdout, /requires xz already/);
      assert.doesNotMatch(result.stderr, /forbidden-installer/);
    }
    await fs.writeFile(path.join(scratch, 'xz'), '#!/bin/sh\nexit 0\n', {
      mode: 0o755,
    });
    for (const mode of ['install', 'baked']) {
      const result = invoke(mode);
      assert.equal(result.status, 0);
      assert.doesNotMatch(result.stderr, /forbidden-installer/);
    }
    const result = invoke('invalid');
    assert.equal(result.status, 1);
    assert.match(result.stdout, /tool-source must be baked or install/);
    assert.doesNotMatch(result.stderr, /forbidden-installer/);
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
});

test('repo-validation pins REPO_TOOLS_SHA to the @jlapenna/repo-tools commit in pnpm-lock.yaml and Renovate tracks both', async () => {
  const [workflow, lockfile, packageJsonRaw, renovateRaw] = await Promise.all([
    fs.readFile('.github/workflows/repo-validation.yml', 'utf8'),
    fs.readFile('pnpm-lock.yaml', 'utf8'),
    fs.readFile('package.json', 'utf8'),
    fs.readFile('renovate.json', 'utf8'),
  ]);
  const lockMatch =
    /https:\/\/codeload\.github\.com\/jlapenna\/repo-tools\/tar\.gz\/([0-9a-f]{40})/u.exec(
      lockfile,
    );
  assert.ok(
    lockMatch,
    'expected @jlapenna/repo-tools commit hash in pnpm-lock.yaml',
  );
  const expectedSha = lockMatch[1];
  const workflowShas = [
    ...workflow.matchAll(/REPO_TOOLS_SHA:\s*([0-9a-f]{40})/gu),
  ].map((match) => match[1]);
  assert.equal(
    workflowShas.length,
    1,
    'expected the validate job to pin REPO_TOOLS_SHA once',
  );
  assert.deepEqual(workflowShas, [expectedSha]);

  const packageJson = JSON.parse(packageJsonRaw);
  const specifier = packageJson.devDependencies?.['@jlapenna/repo-tools'];
  const tagMatch = /^github:jlapenna\/repo-tools#(v\d+\.\d+\.\d+)$/u.exec(
    specifier ?? '',
  );
  assert.ok(
    tagMatch,
    `expected @jlapenna/repo-tools tag specifier in package.json, got ${specifier}`,
  );
  const expectedTag = tagMatch[1];

  const renovate = JSON.parse(renovateRaw);
  const managers = (renovate.customManagers ?? []).filter(
    (manager) =>
      manager.depNameTemplate === '@jlapenna/repo-tools' &&
      manager.packageNameTemplate === 'jlapenna/repo-tools' &&
      manager.datasourceTemplate === 'github-tags' &&
      (manager.managerFilePatterns ?? []).some((pattern) =>
        new RegExp(pattern.slice(1, -1), 'u').test(
          '.github/workflows/repo-validation.yml',
        ),
      ),
  );
  assert.equal(
    managers.length,
    1,
    'expected renovate.json customManagers entry for REPO_TOOLS_SHA in repo-validation.yml',
  );
  const extracted = managers[0].matchStrings.flatMap((matchString) =>
    [...workflow.matchAll(new RegExp(matchString, 'gu'))].map((match) => ({
      digest: match.groups?.currentDigest,
      value: match.groups?.currentValue,
    })),
  );
  assert.deepEqual(extracted, [{ digest: expectedSha, value: expectedTag }]);
});

let failures = 0;
for (const { name, run } of tests) {
  try {
    await run();
    process.stdout.write(`ok - ${name}\n`);
  } catch (error) {
    failures += 1;
    process.stderr.write(`not ok - ${name}\n${error.stack}\n`);
  }
}
if (failures > 0) process.exitCode = 1;
