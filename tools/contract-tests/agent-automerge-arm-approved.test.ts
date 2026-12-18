import { spawnSync } from 'node:child_process';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

// Runs reconcile-automerge's real arm script against a fake `gh` to pin who
// the App arms: agent-authored PRs, and any other same-repository PR once it
// is approved (jlapenna/homelab#3800 sat approved and unarmed because it was
// opened under the maintainer's login).

interface Step {
  name?: string;
  run?: string;
}

const workflow = parseYaml(
  readFileSync('.github/workflows/agent-automerge-reusable.yml', 'utf8'),
) as { jobs: Record<string, { steps?: Step[] }> };
const armScript = workflow.jobs['reconcile-automerge'].steps?.find((step) =>
  step.name?.startsWith('Arm ready open agent PRs'),
)?.run;
if (armScript === undefined) throw new Error('arm step not found');

// Answers exactly the gh calls the arm step makes, from fixtures in $STATE.
const FAKE_GH = String.raw`#!/usr/bin/env bash
set -euo pipefail
args="$*"
jq_prog=""
prev=""
for a in "$@"; do
  if [ "$prev" = --jq ]; then jq_prog="$a"; fi
  prev="$a"
done
is_armed() {
  local armed
  while IFS= read -r armed; do
    if [ "$armed" = "$1" ]; then return 0; fi
  done <"$STATE/armed"
  return 1
}
case "$args" in
  "api repos/o/r/labels/merge:workflow-permission-required")
    test -e "$STATE/label-created" ;;
  "api repos/o/r/labels --method POST"*)
    touch "$STATE/label-created" ;;
  "api repos/o/r/issues/"*"/labels --method POST"*)
    printf '%s\n' "$2" >>"$STATE/labeled" ;;
  "api repos/o/r/issues/"*"/labels/merge:workflow-permission-required --method DELETE")
    printf '%s\n' "$2" >>"$STATE/unlabeled" ;;
  "api --paginate repos/o/r/pulls/"*"/files?"*)
    pr="$(sed -E 's#.*/pulls/([0-9]+)/.*#\1#' <<<"$3")"
    jq -r --arg pr "$pr" '.[$pr] // [] | .[]' "$STATE/workflow-files.json" ;;
  "api --paginate repos/o/r/pulls?"*)
    jq -r "$jq_prog" "$STATE/pulls.json" ;;
  "pr merge "*"--disable-auto"*)
    echo "$3" >>"$STATE/disarmed"
    grep -vx "$3" "$STATE/armed" >"$STATE/armed.next" || true
    mv "$STATE/armed.next" "$STATE/armed" ;;
  "pr merge "*)
    [[ "$args" == *"--match-head-commit head-$3" ]] || exit 95
    if [ "$3" = "$REFUSED_PR" ]; then
      printf '%s\n' "$REFUSAL" >&2
      exit 1
    fi
    echo "$3" >>"$STATE/armed" ;;
  "pr view "*"--json autoMergeRequest"*)
    if is_armed "$3"; then
      out='{"autoMergeRequest":{"enabledBy":{"login":"app/agent-lcars"}}}'
    else
      out='{"autoMergeRequest":null}'
    fi
    if [ -n "$jq_prog" ]; then jq -e "$jq_prog" <<<"$out"; else echo "$out"; fi ;;
  "pr view "*"--json reviewDecision"*)
    jq -r --arg pr "$3" '.[$pr] // ""' "$STATE/decisions.json" ;;
  "pr view "*"--json state,autoMergeRequest"*)
    if is_armed "$3"; then
      out='{"state":"OPEN","autoMergeRequest":{"enabledBy":{"login":"app/agent-lcars"}}}'
    else
      out='{"state":"OPEN","autoMergeRequest":null}'
    fi
    out=$(jq --arg head "head-$3" --arg actor "$APP_ARM_ACTOR" --arg merge_state "$MERGE_STATE" \
      '.headRefOid = $head | .reviewDecision = "APPROVED" | .mergeStateStatus = $merge_state | if .autoMergeRequest then .autoMergeRequest.enabledBy.login = $actor else . end' <<<"$out")
    if [ -n "$jq_prog" ]; then jq -e "$jq_prog" <<<"$out"; else echo "$out"; fi ;;
  "api repos/o/r/pulls/"*"/requested_reviewers"*)
    pr="$(sed -E 's#.*/pulls/([0-9]+)/.*#\1#' <<<"$2")"
    echo "$pr" >>"$STATE/cleared"
    out='{"users":[],"teams":[]}'
    if [ -n "$jq_prog" ]; then jq -e "$jq_prog" <<<"$out" >/dev/null; else echo "$out"; fi ;;
  *) echo "unexpected gh call: $args" >&2; exit 99 ;;
esac
`;

const pull = (
  number: number,
  login: string,
  { draft = false, parked = false, fork = false, workflowBlocked = false } = {},
) => ({
  number,
  user: { login },
  draft,
  labels: [
    ...(parked ? [{ name: 'status:needs-human' }] : []),
    ...(workflowBlocked
      ? [{ name: 'merge:workflow-permission-required' }]
      : []),
  ],
  head: { repo: { full_name: fork ? 'someone/r' : 'o/r' } },
  base: { repo: { full_name: 'o/r' } },
});

function runArm(
  pulls: unknown[],
  decisions: Record<string, string>,
  prearmed: number[] = [],
  refusal?: { pr: number; output: string },
  workflowFiles: Record<string, string[]> = {},
  armedActor = 'app/agent-lcars',
  mergeState = 'CLEAN',
) {
  const state = mkdtempSync(path.join(tmpdir(), 'automerge-arm-'));
  const bin = path.join(state, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'gh'), FAKE_GH);
  chmodSync(path.join(bin, 'gh'), 0o755);
  writeFileSync(path.join(state, 'pulls.json'), JSON.stringify(pulls));
  writeFileSync(path.join(state, 'decisions.json'), JSON.stringify(decisions));
  writeFileSync(
    path.join(state, 'workflow-files.json'),
    JSON.stringify(workflowFiles),
  );
  writeFileSync(
    path.join(state, 'armed'),
    prearmed.map((pr) => `${pr}\n`).join(''),
  );
  const result = spawnSync('bash', ['-e', '-c', armScript ?? ''], {
    env: {
      ...process.env,
      PATH: `${bin}:${process.env.PATH}`,
      STATE: state,
      RUNNER_TEMP: state,
      REPO: 'o/r',
      APP_LOGIN: 'app/agent-lcars',
      APP_ARM_ACTOR: armedActor,
      MERGE_STATE: mergeState,
      REFUSED_PR: String(refusal?.pr ?? ''),
      REFUSAL: refusal?.output ?? '',
      AGENT_BOT_LOGINS: '["claude[bot]","agent-lcars[bot]"]',
    },
    encoding: 'utf8',
  });
  const lines = (file: string) => {
    try {
      const content = readFileSync(path.join(state, file), 'utf8').trim();
      return content === '' ? [] : content.split('\n');
    } catch {
      return [];
    }
  };
  return {
    result,
    armed: lines('armed'),
    cleared: lines('cleared'),
    disarmed: lines('disarmed'),
    labeled: lines('labeled'),
    unlabeled: lines('unlabeled'),
  };
}

describe('reconcile-automerge arm admission', () => {
  it('arms agent PRs and approved same-repository PRs', () => {
    const { result, armed, cleared } = runArm(
      [
        pull(1, 'claude[bot]'),
        pull(2, 'jlapenna'), // approved: homelab#3800
        pull(9, 'agent-lcars[bot]'), // the fleet App's own PR
      ],
      { '2': 'APPROVED' },
    );
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(armed).toEqual(['1', '2', '9']);
    expect(new Set(cleared)).toEqual(new Set(['1', '9']));
    expect(result.stdout).toContain(
      'Reconciliation checked=3 armed=3 failed=0',
    );
  });

  it('disarms parked PRs and skips unapproved, fork, dependency, and draft PRs', () => {
    const { result, armed, cleared, disarmed } = runArm(
      [
        pull(3, 'jlapenna'),
        pull(4, 'jlapenna', { fork: true }),
        pull(5, 'renovate[bot]'),
        pull(6, 'jlapenna', { draft: true }),
        pull(7, 'jlapenna', { parked: true }),
        pull(8, 'jlapenna'),
      ],
      {
        '3': 'REVIEW_REQUIRED',
        '4': 'APPROVED',
        '5': 'APPROVED',
        '6': 'APPROVED',
        '7': 'APPROVED',
        '8': 'CHANGES_REQUESTED',
      },
      [7],
    );
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(armed).toEqual([]);
    expect(disarmed).toEqual(['7']);
    expect(cleared).toEqual([]);
    expect(result.stdout).toContain(
      'Reconciliation checked=0 armed=0 failed=0',
    );
  });

  it('labels a workflow permission refusal, fails for alerting, and still arms other PRs', () => {
    const { result, armed, labeled } = runArm(
      [pull(1, 'jlapenna'), pull(2, 'jlapenna')],
      { '1': 'APPROVED', '2': 'APPROVED' },
      [],
      {
        pr: 1,
        output:
          'GraphQL: refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission (mergePullRequest)',
      },
    );
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(
      'Workflow merge requires operator action::https://github.com/o/r/pull/1',
    );
    expect(labeled).toEqual(['repos/o/r/issues/1/labels']);
    expect(armed).toEqual(['2']);
  });

  it('leaves an unrelated arm failure unlabeled and clears an old permission label after recovery', () => {
    const { result, labeled, unlabeled } = runArm(
      [pull(1, 'jlapenna'), pull(2, 'jlapenna', { workflowBlocked: true })],
      { '1': 'APPROVED', '2': 'APPROVED' },
      [],
      { pr: 1, output: 'GraphQL: Pull request head has changed' },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Pull request head has changed');
    expect(labeled).toEqual([]);
    expect(unlabeled).toEqual([
      'repos/o/r/issues/2/labels/merge:workflow-permission-required',
    ]);
  });

  it('warns about a ready PR GitHub refuses to queue and keeps the run green (#3820)', () => {
    const { result, armed, labeled } = runArm(
      [pull(1, 'jlapenna'), pull(2, 'jlapenna')],
      { '1': 'APPROVED', '2': 'APPROVED' },
      [],
      {
        pr: 1,
        output:
          'GraphQL: Pull request is in clean status (enablePullRequestAutoMerge)',
      },
    );
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain(
      '::warning title=Ready PR not armed::https://github.com/o/r/pull/1',
    );
    expect(result.stdout).not.toContain('::error::');
    expect(labeled).toEqual([]);
    expect(armed).toEqual(['2']);
    expect(result.stdout).toContain(
      'Reconciliation checked=2 armed=1 failed=0',
    );
  });

  it.each(['CLEAN', 'UNSTABLE', 'HAS_HOOKS'])(
    'surfaces a refused App-owned %s queue and preserves another actor’s queue',
    (mergeState) => {
      const refusal = {
        pr: 1,
        output:
          'GraphQL: refusing to allow a GitHub App to create or update workflow `.github/workflows/ci.yml` without `workflows` permission (mergePullRequest)',
      };
      const execute = (actor: string) =>
        runArm(
          [pull(1, 'jlapenna')],
          { '1': 'APPROVED' },
          [1],
          refusal,
          { '1': ['.github/workflows/ci.yml'] },
          actor,
          mergeState,
        );
      expect(execute('app/agent-lcars').labeled).toEqual([
        'repos/o/r/issues/1/labels',
      ]);
      const human = execute('jlapenna');
      expect(human.result.status).toBe(0);
      expect(human.labeled).toEqual([]);
    },
  );
});

describe('event-driven arm', () => {
  const eventArm = Object.values(workflow.jobs)
    .flatMap((job) => job.steps ?? [])
    .find((step) => step.name === 'Enable squash auto-merge')?.run;
  if (eventArm === undefined) throw new Error('event arm step not found');

  const runEventArm = (mergeExit: number, mergeOutput: string) => {
    const state = mkdtempSync(path.join(tmpdir(), 'automerge-event-'));
    const bin = path.join(state, 'bin');
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, 'gh'),
      String.raw`#!/usr/bin/env bash
case "$1 $2" in
  "pr merge") printf '%s\n' "$MERGE_OUTPUT" >&2; exit "$MERGE_EXIT" ;;
  "pr view") echo '{"state":"OPEN","autoMergeRequest":{}}' ;;
  *) echo "unexpected gh call: $*" >&2; exit 99 ;;
esac
`,
    );
    chmodSync(path.join(bin, 'gh'), 0o755);
    return spawnSync('bash', ['-e', '-c', eventArm], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        PR: '7',
        REPO: 'o/r',
        MERGE_EXIT: String(mergeExit),
        MERGE_OUTPUT: mergeOutput,
      },
      encoding: 'utf8',
    });
  };

  it('treats a clean-status refusal as a ready PR, not a failure (#3820)', () => {
    const result = runEventArm(
      1,
      'GraphQL: Pull request is in clean status (enablePullRequestAutoMerge)',
    );
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain(
      '::warning title=Ready PR not armed::https://github.com/o/r/pull/7',
    );
  });

  it('still fails on any other arm refusal', () => {
    const result = runEventArm(1, 'GraphQL: Pull request head has changed');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Pull request head has changed');
  });
});
