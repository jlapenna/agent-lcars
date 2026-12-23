#!/usr/bin/env node
// Prepare the target repository's auto-merge caller and this control plane's
// membership projections. GitHub-side admission is handled by fleet-onboard-github.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { parse as parseYaml } from 'yaml';

export const BASELINE_CHECKS = Object.freeze([
  'gitleaks',
  'validate / repository validation',
]);
const REPO_PATTERN = /^[\w.-]+\/[\w.-]+$/;
export const AUTOMERGE_CALLER = '.github/workflows/agent-automerge.yml';
// repo-adopt (jlapenna/repo-tools) is the caller's only source: it renders the
// same file everywhere and records the repository's values here, and
// repo-validation.yml fails a hand edit (docs/published-actions.md).
export const REPO_TOOLS_CONFIG = '.repo-tools.json';

export class OnboardError extends Error {}

export function parseRepo(value, flag = '--repo', ErrorClass = OnboardError) {
  if (!value || !REPO_PATTERN.test(value))
    throw new ErrorClass(`${flag} must be OWNER/NAME, got ${value ?? ''}`);
  const [owner, name] = value.split('/');
  return { full: value, owner, name };
}

// A comma list, a repeated option (array), or nothing.
function splitList(value) {
  return []
    .concat(value ?? [])
    .flatMap((item) => String(item).split(','))
    .map((item) => item.trim())
    .filter(Boolean);
}

// Required-check contexts are embedded in HCL strings, a bash loop, and a
// YAML scalar; reject the characters that would change meaning in any of them.
function validateContext(context) {
  const control = [...context].some((char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
  if (control || /["\\]/.test(context) || /[$%]\{/.test(context))
    throw new OnboardError(
      `check name ${JSON.stringify(context)} may not contain double quotes, backslashes, control characters, or \${ / %{`,
    );
  return context;
}

function validateRunnerLabel(label) {
  if (!/^[A-Za-z0-9][\w.-]*$/.test(label))
    throw new OnboardError(
      `--runner-label must be a scale-set name ([A-Za-z0-9][A-Za-z0-9_.-]*), got ${label}`,
    );
  return label;
}

/** Resolve the repository shape the generated files depend on. */
export function resolveSpec(options) {
  const repo = parseRepo(options.repo);
  const runnerLabel = options['runner-label']
    ? validateRunnerLabel(options['runner-label'])
    : null;
  const ciWorkflows = splitList(options['ci-workflow']);
  const ciChecks = splitList(options['ci-checks']).map(validateContext);
  if (ciChecks.length && !ciWorkflows.length)
    throw new OnboardError('--ci-checks requires --ci-workflow');
  for (const file of ciWorkflows)
    if (file !== path.basename(file) || !/\.ya?ml$/.test(file))
      throw new OnboardError(
        `--ci-workflow must be a file name under .github/workflows, got ${file}`,
      );
  const requiredChecks = [...new Set([...BASELINE_CHECKS, ...ciChecks])];
  const defaultBranch = options['default-branch'] || 'main';
  if (!/^[\w][\w./-]*$/.test(defaultBranch) || defaultBranch.includes('..'))
    throw new OnboardError(
      `--default-branch must be a branch name, got ${defaultBranch}`,
    );
  return {
    repo,
    alias: options.alias || repo.name,
    runnerLabel,
    ciWorkflows,
    ciChecks,
    requiredChecks,
    defaultBranch,
  };
}

// The caller subscribes to pushes to main, like every fleet caller.
function requireMain(spec) {
  if (spec.defaultBranch !== 'main')
    throw new OnboardError(
      `the fleet auto-merge caller reconciles on pushes to main; ${spec.repo.full} uses ${spec.defaultBranch}`,
    );
}

/** repo-adopt arguments that install the fleet conventions and caller. */
export function adoptArgs(spec, target, { check = false } = {}) {
  return [
    '--target',
    target,
    '--with',
    'agent-automerge',
    '--automerge-runner',
    spec.runnerLabel ?? 'ubuntu-slim',
    ...(check ? ['--check'] : []),
  ];
}

function runAdopt(spawn, args) {
  const result = spawn('repo-adopt', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.error)
    throw new OnboardError(
      'repo-adopt is not installed; install jlapenna/repo-tools (it owns the auto-merge caller)',
    );
  if (result.status !== 0 && result.status !== 1)
    throw new OnboardError(
      `repo-adopt failed: ${(result.stderr || `exit ${result.status}`).trim().split('\n')[0]}`,
    );
  // TSV: action<TAB>file, then note<TAB>text.
  const rows = result.stdout
    .split('\n')
    .filter(Boolean)
    .map((line) => line.split('\t'));
  const changed = rows
    .filter(([action]) => ['create', 'update', 'force-update'].includes(action))
    .map(([, file]) => file);
  // Exit 1 is drift only when repo-adopt names files to write; otherwise it is
  // an error (an invalid .repo-tools.json, a locally owned file) to surface.
  if (result.status === 1 && !changed.length) {
    const reason =
      result.stderr.trim() ||
      rows
        .filter(([action]) => !['unchanged', 'keep', 'note'].includes(action))
        .map((row) => row.join(' '))
        .join('; ') ||
      'exit 1';
    throw new OnboardError(`repo-adopt failed: ${reason.split('\n')[0]}`);
  }
  return { status: result.status, changed };
}

export function planScaffold(target, spec, { spawn = spawnSync } = {}) {
  requireMain(spec);
  const { changed } = runAdopt(spawn, adoptArgs(spec, target, { check: true }));
  return {
    spec,
    action: changed.length ? 'create' : 'unchanged',
    files: changed,
  };
}

export function applyScaffold(target, plan, { spawn = spawnSync } = {}) {
  if (plan.action !== 'create') return [];
  const { status, changed } = runAdopt(spawn, adoptArgs(plan.spec, target));
  if (status !== 0) throw new OnboardError('repo-adopt reported a failure');
  if (
    !changed.includes(AUTOMERGE_CALLER) &&
    !existsSync(path.join(target, AUTOMERGE_CALLER))
  )
    throw new OnboardError(`repo-adopt did not render ${AUTOMERGE_CALLER}`);
  return changed;
}

// --- admit: this repository's own projections -----------------------------

const PROJECTIONS = {
  labels: 'config/github-labels.json',
  apphosting: 'apps/console/apphosting.yaml',
  audit: '.github/workflows/label-contract-audit.yml',
  variables: 'config/github-variables.json',
};

export const ADMIT_FILES = Object.freeze(Object.values(PROJECTIONS));

function envValue(text, variable) {
  const env = parseYaml(text).env ?? [];
  const entry = env.find((item) => item.variable === variable);
  if (!entry || typeof entry.value !== 'string')
    throw new OnboardError(`${variable} is missing from apphosting.yaml`);
  return entry.value;
}

/** Parse every membership projection from its file text. */
export function parseMembership(text) {
  const labels = Object.keys(JSON.parse(text.labels).repositories ?? {});
  const variables = Object.values(JSON.parse(text.variables).profiles).flatMap(
    (profile) => profile.repositories,
  );
  const controlPlane = envValue(
    text.apphosting,
    'AGENT_LCARS_CONTROL_PLANE_REPOSITORIES',
  )
    .split(',')
    .filter(Boolean);
  const watchedEntries = JSON.parse(
    envValue(text.apphosting, 'AGENT_LCARS_WATCHED_REPOS'),
  );
  const watched = watchedEntries.map((repo) => `${repo.owner}/${repo.name}`);
  const audit = (
    parseYaml(text.audit).jobs?.audit?.strategy?.matrix?.include ?? []
  ).map((entry) => entry.full_name);
  return {
    text,
    labels,
    controlPlane,
    watched,
    watchedEntries,
    audit,
    variables,
  };
}

/** Read every membership projection from the control plane's own files. */
export function readMembership(root) {
  return parseMembership(
    Object.fromEntries(
      Object.entries(PROJECTIONS).map(([key, file]) => [
        key,
        readFileSync(path.join(root, file), 'utf8'),
      ]),
    ),
  );
}

/** Repositories missing from at least one projection, keyed by projection. */
export function membershipGaps(membership) {
  const sets = {
    labels: membership.labels,
    controlPlane: membership.controlPlane,
    watched: membership.watched,
    audit: membership.audit,
    variables: membership.variables,
  };
  const union = new Set(Object.values(sets).flat());
  const gaps = {};
  for (const [name, list] of Object.entries(sets)) {
    const missing = [...union].filter((repo) => !list.includes(repo));
    if (missing.length) gaps[name] = missing;
  }
  return gaps;
}

// Brace depth of one line with string contents blanked out.
function braceDelta(line) {
  const bare = line.replace(/"(?:[^"\\]|\\.)*"/g, '""');
  let delta = 0;
  for (const char of bare) {
    if (char === '{' || char === '[') delta++;
    else if (char === '}' || char === ']') delta--;
  }
  return delta;
}

const LABEL_LAYOUT_HINT =
  'copy the template entry by hand in config/github-labels.json (one "OWNER/NAME": { ... } entry per line-delimited block under "repositories")';

/**
 * Copy one repository's block under "repositories" to a new key, preserving
 * the file's formatting. The manifest is prettier-formatted JSON whose short
 * arrays are inline, so a parse/re-serialize round trip would reformat it;
 * instead the copy is line-based and then verified structurally.
 */
function copyLabelEntry(text, like, repo) {
  const parsed = JSON.parse(text);
  const repositories = parsed.repositories ?? {};
  if (!(like in repositories))
    throw new OnboardError(
      `${like} has no entry in config/github-labels.json (pass --like with an onboarded repository)`,
    );
  const lines = text.split('\n');
  const open = lines.findIndex((line) =>
    /^\s*"repositories":\s*\{\s*$/.test(line),
  );
  if (open === -1)
    throw new OnboardError(
      `Unexpected label manifest layout; ${LABEL_LAYOUT_HINT}`,
    );
  const entries = [];
  let depth = 0;
  let close = -1;
  let current = null;
  for (let index = open; index < lines.length; index++) {
    const line = lines[index];
    const key =
      depth === 1 && line.match(/^(\s*)"((?:[^"\\]|\\.)*)":\s*\{\s*$/);
    if (key) current = { key: key[2], indent: key[1], start: index };
    depth += braceDelta(line);
    if (depth === 1 && current && index > current.start) {
      entries.push({ ...current, end: index });
      current = null;
    }
    if (depth === 0) {
      close = index;
      break;
    }
  }
  const template = entries.find((entry) => entry.key === like);
  const last = entries.at(-1);
  if (close === -1 || !template || !last)
    throw new OnboardError(
      `Unexpected label manifest layout; ${LABEL_LAYOUT_HINT}`,
    );
  const block = lines.slice(template.start, template.end + 1);
  block[0] = `${template.indent}"${repo}": {`;
  block[block.length - 1] = block[block.length - 1].replace(/,\s*$/, '');
  if (!/,\s*$/.test(lines[last.end])) lines[last.end] = `${lines[last.end]},`;
  lines.splice(last.end + 1, 0, ...block);
  const merged = lines.join('\n');
  let check;
  try {
    check = JSON.parse(merged);
  } catch {
    throw new OnboardError(
      `Label manifest edit did not parse as JSON; ${LABEL_LAYOUT_HINT}`,
    );
  }
  const expected = {
    ...parsed,
    repositories: { ...repositories, [repo]: repositories[like] },
  };
  if (JSON.stringify(check) !== JSON.stringify(expected))
    throw new OnboardError(
      `Label manifest edit changed more than the new entry; ${LABEL_LAYOUT_HINT}`,
    );
  return merged;
}

function appendApphosting(text, spec) {
  const control = envValue(text, 'AGENT_LCARS_CONTROL_PLANE_REPOSITORIES');
  const watched = envValue(text, 'AGENT_LCARS_WATCHED_REPOS');
  const nextControl = `${control},${spec.repo.full}`;
  const nextWatched = JSON.stringify([
    ...JSON.parse(watched),
    { owner: spec.repo.owner, name: spec.repo.name, alias: spec.alias },
  ]);
  const replaceValue = (source, previous, next) => {
    const needle = `value: '${previous}'`;
    const parts = source.split(needle);
    if (parts.length !== 2)
      throw new OnboardError(
        parts.length === 1
          ? 'apphosting.yaml value is not single-quoted'
          : 'apphosting.yaml value appears more than once',
      );
    // Join rather than String.replace: a replacement string would interpret
    // `$&`, `$1`, and `$'` sequences inside the JSON.
    return parts.join(`value: '${next}'`);
  };
  return replaceValue(
    replaceValue(text, control, nextControl),
    watched,
    nextWatched,
  );
}

function appendAuditMatrix(text, spec) {
  const lines = text.split('\n');
  let last = -1;
  lines.forEach((line, index) => {
    if (/^ {10}- full_name: /.test(line)) last = index;
  });
  if (last === -1 || !/^ {12}repository: /.test(lines[last + 2] ?? ''))
    throw new OnboardError('Unexpected label-contract-audit matrix layout');
  lines.splice(
    last + 3,
    0,
    `          - full_name: ${spec.repo.full}`,
    `            owner: ${spec.repo.owner}`,
    `            repository: ${spec.repo.name}`,
  );
  return lines.join('\n');
}

export function planAdmit(root, spec, like) {
  const membership = readMembership(root);
  const { text } = membership;
  const next = { ...text };
  const edits = [];
  if (!membership.labels.includes(spec.repo.full)) {
    next.labels = copyLabelEntry(text.labels, like, spec.repo.full);
    edits.push({ file: PROJECTIONS.labels, desired: next.labels });
  }
  const inControl = membership.controlPlane.includes(spec.repo.full);
  const inWatched = membership.watched.includes(spec.repo.full);
  if (inControl !== inWatched)
    throw new OnboardError(
      `${spec.repo.full} is in only one of the two apphosting.yaml lists`,
    );
  // Aliases must stay unique across the watched list; an already watched
  // repository keeps whatever alias it has.
  const collision = membership.watchedEntries.find(
    (entry) =>
      entry.alias === spec.alias &&
      `${entry.owner}/${entry.name}` !== spec.repo.full,
  );
  if (!inControl && collision)
    throw new OnboardError(
      `alias ${spec.alias} is already used by ${collision.owner}/${collision.name}; pass a distinct --alias`,
    );
  if (!inControl) {
    next.apphosting = appendApphosting(text.apphosting, spec);
    edits.push({ file: PROJECTIONS.apphosting, desired: next.apphosting });
  }
  if (!membership.audit.includes(spec.repo.full)) {
    next.audit = appendAuditMatrix(text.audit, spec);
    edits.push({ file: PROJECTIONS.audit, desired: next.audit });
  }
  if (!membership.variables.includes(spec.repo.full)) {
    const manifest = JSON.parse(text.variables);
    const repositories = manifest.profiles?.['fleet-member']?.repositories;
    if (!Array.isArray(repositories))
      throw new OnboardError(
        'github-variables.json has no fleet-member repository list',
      );
    repositories.push(spec.repo.full);
    next.variables = `${JSON.stringify(manifest, null, 2)}\n`;
    edits.push({ file: PROJECTIONS.variables, desired: next.variables });
  }
  // Every edit is textual; prove the result still parses and now agrees.
  const gaps = membershipGaps(parseMembership(next));
  if (Object.keys(gaps).length)
    throw new OnboardError(
      `admit would leave projections disagreeing: ${JSON.stringify(gaps)}`,
    );
  return edits;
}

export function applyAdmit(root, edits, { check = false }) {
  if (!check)
    for (const edit of edits)
      writeFileSync(path.join(root, edit.file), edit.desired);
  return edits.map((edit) => edit.file);
}

// --- plan: the steps this tool cannot perform -----------------------------

export function renderPlan(spec) {
  const lane = spec.runnerLabel;
  const code = (value) => `\`${value}\``;
  const checks = spec.requiredChecks.map(code).join(', ');
  const parts = [
    `# Remaining onboarding steps for ${spec.repo.full}`,
    '',
    'Generated by tools/fleet-onboard.mjs. docs/onboarding-repo.md is the',
    'runbook; this list carries its repository-specific values.',
    '',
    '## 1. Target repository pull request',
    '',
  ];
  parts.push(
    `- Configure the repository’s validation and ruleset. Verify required contexts: ${checks}.`,
    '- Use Copier and jlapenna/service-template for shared service repository files.',
    `- Review the files repo-adopt rendered (the agent-automerge caller on ${code(spec.runnerLabel ?? 'ubuntu-slim')}) and commit them with ${code(REPO_TOOLS_CONFIG)}.`,
  );
  parts.push(
    '- Set the repository variables and secret from the approved credential',
    '  environment (docs/fleet-credentials.md); never paste values into a log:',
    '',
    '  ```sh',
    `  gh variable set AGENT_BOT_LOGINS -R ${spec.repo.full} --body '<json array of bot logins>'`,
    `  gh variable set AGENT_FLEET_LOGIN -R ${spec.repo.full} --body '<fleet claim login>'`,
    `  gh variable set AGENT_LCARS_CLIENT_ID -R ${spec.repo.full} --body '<fleet App client id>'`,
    `  gh secret set AGENT_LCARS_PRIVATE_KEY -R ${spec.repo.full} < <private key file>`,
    '  ```',
    '',
    '## 2. GitHub App installations (maintainer, GitHub UI)',
    '',
    `- Add ${spec.repo.full} to the fleet App installation and the autoscaler`,
    '  App installation while retaining every existing repository.',
    '',
    '## 3. Homelab pull request (jlapenna/homelab)',
    '',
    '- In a worktree prepared by `tools/setup-worktree.sh`, run',
    `  \`bin/fleet-admit-repo.sh ${spec.repo.full}${lane ? ` --lane ${lane}` : ''}\`. It adds the`,
    "  repository to the GitHub Actions exporter's `GITHUB_REPOSITORIES`.",
    '- Declare the repository in `terraform/github_rulesets.tf` with its',
    '  required checks (homelab terraform/README.md).',
  );
  if (lane)
    parts.push(
      `- \`ansible/deploy_k3s.yml\`: add the \`${lane}\` ARC lane (next free`,
      '  node_port), then the matching Prometheus listener job, the',
      '  `ArcListenerMissing` alert term, and the installer-budget lane list.',
    );
  else
    parts.push(
      '- No dedicated ARC lane: glue and validation jobs run GitHub-hosted. Add',
      '  a lane later only when measured workload demands it.',
    );
  parts.push(
    "- After merge, Homelab's deploy creates the Protect main ruleset.",
    '',
    '## 4. Agent LCARS pull request (this repository)',
    '',
    `- \`node tools/fleet-onboard.mjs admit --repo ${spec.repo.full}\` (already`,
    '  applied if you ran it); merge after step 1 has landed on the target',
    "  repository's main. The console deploys from green CI on main.",
    '',
    '## 5. Audit, then prove with real work',
    '',
    '  ```sh',
    `  node tools/verify-onboarding.mjs --repo=${spec.repo.full}`,
    '  ```',
    '',
    '- Apply exactly one `agent:*` label to a real, suitably scoped issue and',
    '  follow docs/onboarding-repo.md section 6 for the evidence to record.',
    '',
  );
  return parts.join('\n');
}

// --- CLI -------------------------------------------------------------------

const USAGE = `usage:
  fleet-onboard.mjs scaffold --repo OWNER/NAME --target DIR [--runner-label L]
      [--ci-workflow FILE[,FILE] --ci-checks "A,B"] [--default-branch NAME] [--check]
      Runs repo-adopt --with agent-automerge: the repo-tools conventions, the
      auto-merge caller and .repo-tools.json.
  fleet-onboard.mjs admit --repo OWNER/NAME [--alias NAME] [--like OWNER/NAME] [--check]
  fleet-onboard.mjs plan --repo OWNER/NAME [--runner-label L]
      [--ci-workflow FILE --ci-checks "A,B"]
  fleet-onboard.mjs check          # every membership projection agrees

--ci-workflow may be repeated or comma-separated; it names the workflows whose
--ci-checks the ruleset requires. Exit codes: 0 ok, 1 drift (--check) or conflicts, 2 usage
or input error, 64 unknown command.`;

const SCAFFOLD_OPTIONS = Object.freeze({
  repo: { type: 'string' },
  'runner-label': { type: 'string' },
  'ci-workflow': { type: 'string', multiple: true },
  'ci-checks': { type: 'string' },
  'default-branch': { type: 'string' },
});

export function parseCli(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      ...SCAFFOLD_OPTIONS,
      target: { type: 'string' },
      alias: { type: 'string' },
      like: { type: 'string', default: 'jlapenna/sync-padd' },
      check: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  });
  return { command: positionals[0], options: values };
}

export function main(argv, { root, log = console.log, spawn } = {}) {
  const { command, options } = parseCli(argv);
  if (options.help || !command) {
    log(USAGE);
    return options.help ? 0 : 64;
  }
  if (command === 'check') {
    const gaps = membershipGaps(readMembership(root));
    if (!Object.keys(gaps).length) {
      log('fleet membership projections agree');
      return 0;
    }
    for (const [projection, repos] of Object.entries(gaps))
      log(`MISSING\t${projection}\t${repos.join(',')}`);
    return 1;
  }
  if (command === 'scaffold') {
    if (!options.target) throw new OnboardError('--target is required');
    const target = path.resolve(options.target);
    if (!existsSync(target))
      throw new OnboardError(`target directory does not exist: ${target}`);
    const plan = planScaffold(target, resolveSpec(options), { spawn });
    if (options.check) {
      for (const file of plan.files) log(`create\t${file}`);
      if (!plan.files.length) log(`unchanged\t${AUTOMERGE_CALLER}`);
      return plan.action === 'create' ? 1 : 0;
    }
    const written = applyScaffold(target, plan, { spawn });
    for (const file of written) log(`create\t${file}`);
    if (!written.length) log(`unchanged\t${AUTOMERGE_CALLER}`);
    log(`\n${renderPlan(plan.spec)}`);
    return 0;
  }
  const spec = resolveSpec(options);
  if (command === 'admit') {
    const edits = planAdmit(root, spec, options.like);
    for (const file of applyAdmit(root, edits, options))
      log(`${options.check ? 'missing' : 'update'}\t${file}`);
    if (!edits.length) log(`${spec.repo.full} is already admitted`);
    return options.check && edits.length ? 1 : 0;
  }
  if (command === 'plan') {
    log(renderPlan(spec));
    return 0;
  }
  log(USAGE);
  return 64;
}

function invokedDirectly() {
  if (!process.argv[1]) return false;
  try {
    return (
      realpathSync(process.argv[1]) ===
      realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  try {
    process.exitCode = main(process.argv.slice(2), { root });
  } catch (error) {
    if (error instanceof OnboardError) {
      console.error(`fleet-onboard: ${error.message}`);
      process.exitCode = 2;
    } else throw error;
  }
}
