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

// Runs the real arm scripts against a fake `gh` to pin who the App arms:
// every non-draft, unparked PR that is agent-authored or from the same
// repository, whoever opened it and before any approval. GitHub's auto-merge
// then waits for the ruleset's approval, thread resolution and checks
// (homelab#4695 and x1c#190 sat approved and unarmed behind an
// approval-gated sweep).

interface Step {
  name?: string;
  run?: string;
}

const workflow = parseYaml(
  readFileSync('.github/workflows/agent-automerge-reusable.yml', 'utf8'),
) as { jobs: Record<string, { if?: string; steps?: Step[] }> };
const armScript = workflow.jobs['reconcile-automerge'].steps?.find((step) =>
  step.name?.startsWith('Arm ready open PRs'),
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
  "api repos/o/r --jq .default_branch")
    echo main ;;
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
    # The listed labels, unless the PR was released after the listing.
    out=$(jq --argjson pr "$3" --slurpfile pulls "$STATE/pulls.json" --slurpfile late "$STATE/late-labels.json" \
      '.labels = (if ($late[0].released // [] | index($pr)) != null then [] else [$pulls[0][] | select(.number == $pr) | .labels[]] end)' <<<"$out")
    if [ -n "$jq_prog" ]; then jq -e "$jq_prog" <<<"$out"; else echo "$out"; fi ;;
  "pr view "*"--json state,autoMergeRequest"*)
    if is_armed "$3"; then
      out='{"state":"OPEN","autoMergeRequest":{"enabledBy":{"login":"app/agent-lcars"}}}'
    else
      out='{"state":"OPEN","autoMergeRequest":null}'
    fi
    # Labels added after the open-PR list was read: "live" at once,
    # "armed" only once the PR is armed.
    late=live
    if is_armed "$3"; then late='live,armed'; fi
    out=$(jq --arg head "head-$3" --arg actor "$APP_ARM_ACTOR" --arg merge_state "$MERGE_STATE" \
      --arg pr "$3" --arg late "$late" --slurpfile labels "$STATE/late-labels.json" \
      'if $late == "live,armed" and ($labels[0].merged // [] | index($pr | tonumber)) != null then .state = "MERGED" | .autoMergeRequest = null else . end | .headRefOid = $head | .reviewDecision = "APPROVED" | .mergeStateStatus = $merge_state | .labels = [($late | split(",")[]) as $when | $labels[0][$when][$pr] // empty | {name: .}] | if .autoMergeRequest then .autoMergeRequest.enabledBy.login = $actor else . end' <<<"$out")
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
  {
    draft = false,
    parked = false,
    blocked = false,
    fork = false,
    workflowBlocked = false,
    base = 'main',
  } = {},
) => ({
  number,
  user: { login },
  draft,
  labels: [
    ...(parked ? [{ name: 'status:needs-human' }] : []),
    ...(blocked ? [{ name: 'status:blocked' }] : []),
    ...(workflowBlocked
      ? [{ name: 'merge:workflow-permission-required' }]
      : []),
  ],
  head: { repo: { full_name: fork ? 'someone/r' : 'o/r' } },
  base: { ref: base, repo: { full_name: 'o/r' } },
});

function runArm(
  pulls: unknown[],
  prearmed: number[] = [],
  refusal?: { pr: number; output: string },
  workflowFiles: Record<string, string[]> = {},
  armedActor = 'app/agent-lcars',
  mergeState = 'CLEAN',
  lateLabels: {
    live?: Record<string, string>;
    armed?: Record<string, string>;
    released?: number[];
    /** Mergeable at the arm: the arm call merges them at once. */
    merged?: number[];
  } = {},
) {
  const state = mkdtempSync(path.join(tmpdir(), 'automerge-arm-'));
  const bin = path.join(state, 'bin');
  mkdirSync(bin);
  writeFileSync(path.join(bin, 'gh'), FAKE_GH);
  chmodSync(path.join(bin, 'gh'), 0o755);
  writeFileSync(path.join(state, 'pulls.json'), JSON.stringify(pulls));
  writeFileSync(
    path.join(state, 'workflow-files.json'),
    JSON.stringify(workflowFiles),
  );
  writeFileSync(
    path.join(state, 'armed'),
    prearmed.map((pr) => `${pr}\n`).join(''),
  );
  writeFileSync(
    path.join(state, 'late-labels.json'),
    JSON.stringify(lateLabels),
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
  it('arms agent PRs and every other same-repository PR without waiting for approval', () => {
    const { result, armed, cleared } = runArm([
      pull(1, 'claude[bot]'),
      pull(2, 'jlapenna'), // unapproved: the ruleset, not the arm, gates it
      pull(9, 'agent-lcars[bot]'), // the fleet App's own PR
    ]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(armed).toEqual(['1', '2', '9']);
    expect(new Set(cleared)).toEqual(new Set(['1', '9']));
    expect(result.stdout).toContain(
      'Reconciliation checked=3 armed=3 failed=0',
    );
  });

  it('disarms parked PRs and skips fork, dependency, draft and stacked PRs', () => {
    const { result, armed, cleared, disarmed } = runArm(
      [
        pull(4, 'jlapenna', { fork: true }),
        pull(5, 'renovate[bot]'),
        pull(6, 'jlapenna', { draft: true }),
        pull(7, 'jlapenna', { parked: true }),
        pull(8, 'dependabot[bot]'),
        pull(10, 'jlapenna', { base: 'feature' }), // stacked: no review gate
        // A merge hold that asks nobody: no approval is missing, yet it
        // must not merge (supersprinklesracing/sprinkles#7551).
        pull(11, 'jlapenna', { blocked: true }),
        pull(12, 'claude[bot]', { blocked: true }),
      ],
      [7, 11],
    );
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(armed).toEqual([]);
    expect(disarmed).toEqual(['7', '11']);
    expect(cleared).toEqual([]);
    expect(result.stdout).toContain(
      'Reconciliation checked=0 armed=0 failed=0',
    );
  });

  it.each(['status:blocked', 'status:needs-human'])(
    'holds a PR that gains %s after the open PRs were listed',
    (label) => {
      // Checks are still pending, so an arm only queues: 1 is unarmed, 2 is
      // armed, 3 gains the label while it is being armed.
      const { result, armed, disarmed } = runArm(
        [pull(1, 'jlapenna'), pull(2, 'jlapenna'), pull(3, 'jlapenna')],
        [2],
        undefined,
        {},
        'app/agent-lcars',
        'BLOCKED',
        { live: { 1: label, 2: label }, armed: { 3: label } },
      );
      expect(result.status).toBe(0);
      expect(armed).toEqual([]);
      expect(disarmed).toEqual(['2', '3']);
      expect(result.stdout).toContain('armed=0 failed=0');
    },
  );

  it('cannot undo an arm that merged a mergeable PR at once', () => {
    // The label read sits before the arm call, not inside it. A hold that
    // lands in between is only reversible while the arm is pending.
    const { result, disarmed } = runArm(
      [pull(3, 'jlapenna')],
      [],
      undefined,
      {},
      'app/agent-lcars',
      'CLEAN',
      { armed: { 3: 'status:blocked' }, merged: [3] },
    );
    expect(result.status).toBe(0);
    expect(disarmed).toEqual([]);
    expect(result.stdout).toContain('armed=1 failed=0');
  });

  it('admits a PR whose last hold was removed after the open PRs were listed', () => {
    // The unlabeled event may already have re-armed 2, and nothing else
    // arms it before the next sweep: a stale listing must not disarm it.
    const { result, armed, disarmed } = runArm(
      [
        pull(1, 'jlapenna', { blocked: true }),
        pull(2, 'jlapenna', { parked: true }),
      ],
      [2],
      undefined,
      {},
      'app/agent-lcars',
      'BLOCKED',
      { released: [1, 2] },
    );
    expect(result.status).toBe(0);
    expect(disarmed).toEqual([]);
    expect(armed).toEqual(['2', '1']);
    expect(result.stdout).toContain('checked=2 armed=1 failed=0');
  });

  it('labels a workflow permission refusal, fails for alerting, and still arms other PRs', () => {
    const { result, armed, labeled } = runArm(
      [pull(1, 'jlapenna'), pull(2, 'jlapenna')],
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
  const job = workflow.jobs['automerge'];
  const eventArm = job.steps?.find(
    (step) => step.name === 'Enable squash auto-merge',
  )?.run;
  if (eventArm === undefined) throw new Error('event arm step not found');

  // Evaluates the job's `if:` with jq. The two GitHub functions it uses are
  // rewritten to their jq equivalents; anything else fails the rewrite check.
  const admits = (
    login: string,
    {
      draft = false,
      parked = false,
      fork = false,
      state = 'open',
      event = 'pull_request_target',
    } = {},
  ) => {
    const rewrites: [string, string][] = [
      [
        'contains(fromJSON(inputs.bot-logins), github.event.pull_request.user.login)',
        '(.github.event.pull_request.user.login as $l | .bots | index($l) != null)',
      ],
    ];
    let filter = job.if ?? '';
    for (const [from, to] of rewrites) {
      expect(filter).toContain(from);
      filter = filter.replaceAll(from, to);
    }
    filter = filter
      .replaceAll('inputs.app-token-enabled', 'true')
      .replace(/(?<![.\w])github\./g, '.github.')
      .replaceAll("'", '"')
      .replaceAll('&&', ' and ')
      .replaceAll('||', ' or ');
    expect(filter).not.toMatch(/\b(contains|fromJSON|startsWith)\(/);
    const context = {
      bots: ['claude[bot]', 'agent-lcars[bot]'],
      github: {
        event_name: event,
        repository: 'o/r',
        event: {
          pull_request: {
            state,
            draft,
            user: { login },
            labels: parked ? [{ name: 'status:needs-human' }] : [],
            head: { repo: { full_name: fork ? 'someone/r' : 'o/r' } },
          },
        },
      },
    };
    const result = spawnSync('jq', ['-c', filter], {
      input: JSON.stringify(context),
      encoding: 'utf8',
    });
    expect(result.status, `${filter}\n${result.stderr}`).toBe(0);
    return JSON.parse(result.stdout) as boolean;
  };

  it('admits agent and same-repository PRs, whoever opened them', () => {
    expect(admits('claude[bot]')).toBe(true);
    expect(admits('jlapenna')).toBe(true);
    expect(admits('someone')).toBe(true);
  });

  it('runs on a parked PR so the live label can disarm it', () => {
    expect(admits('jlapenna', { parked: true })).toBe(true);
    expect(admits('claude[bot]', { parked: true })).toBe(true);
  });

  it.each([
    ['a draft', admits.bind(null, 'jlapenna', { draft: true })],
    ['a fork', admits.bind(null, 'someone', { fork: true })],
    ['a closed PR', admits.bind(null, 'jlapenna', { state: 'closed' })],
    ['Renovate', admits.bind(null, 'renovate[bot]')],
    ['Dependabot', admits.bind(null, 'dependabot[bot]')],
    [
      'a pull_request event',
      admits.bind(null, 'jlapenna', { event: 'pull_request' }),
    ],
  ])('does not arm %s', (_, admitted) => {
    expect(admitted()).toBe(false);
  });

  it('claims and clears review requests only on unparked agent-authored PRs', () => {
    for (const name of [
      'Claim the PR as the fleet login',
      'Clear outstanding review requests',
    ]) {
      expect(
        (
          job.steps?.find((step) => step.name === name) as { if?: string }
        )?.if?.trim(),
      ).toBe(
        "contains(fromJSON(inputs.bot-logins), github.event.pull_request.user.login) && !contains(github.event.pull_request.labels.*.name, 'status:needs-human')",
      );
    }
  });

  const PARKED = { labels: [{ name: 'status:needs-human' }] };
  const BLOCKED = { labels: [{ name: 'status:blocked' }] };
  const ARMED = { autoMergeRequest: { enabledBy: { login: 'jlapenna' } } };

  // Each `gh pr view` returns the next live state in `views` (the last one
  // repeats); `gh pr merge` calls are logged.
  const runEventArm = (
    views: Record<string, unknown>[],
    { mergeExit = 0, mergeOutput = 'armed', script = eventArm } = {},
  ) => {
    const state = mkdtempSync(path.join(tmpdir(), 'automerge-event-'));
    const bin = path.join(state, 'bin');
    mkdirSync(bin);
    views.forEach((view, index) =>
      writeFileSync(
        path.join(state, `view-${index}.json`),
        JSON.stringify({
          state: 'OPEN',
          isDraft: false,
          labels: [],
          autoMergeRequest: null,
          baseRefName: 'main',
          ...view,
        }),
      ),
    );
    writeFileSync(
      path.join(bin, 'gh'),
      String.raw`#!/usr/bin/env bash
jq_prog=""
prev=""
for a in "$@"; do
  if [ "$prev" = --jq ]; then jq_prog="$a"; fi
  prev="$a"
done
case "$1 $2" in
  "pr merge")
    if [[ "$*" == *--disable-auto* ]]; then
      echo disarm >>"$STATE/calls"
      echo '{"autoMergeRequest":null}' >"$STATE/override.json"
      exit 0
    fi
    echo arm >>"$STATE/calls"
    printf '%s\n' "$MERGE_OUTPUT" >&2; exit "$MERGE_EXIT" ;;
  "pr view")
    n=$(cat "$STATE/n" 2>/dev/null || echo 0)
    f="$STATE/view-$n.json"
    [ -e "$f" ] && echo $((n + 1)) >"$STATE/n" || f="$STATE/view-$((n - 1)).json"
    out=$(cat "$f")
    if [ -e "$STATE/override.json" ]; then out=$(jq -s '.[0] * .[1]' <(echo "$out") "$STATE/override.json"); fi
    if [ -n "$jq_prog" ]; then jq -e "$jq_prog" <<<"$out"; else echo "$out"; fi ;;
  *) echo "unexpected gh call: $*" >&2; exit 99 ;;
esac
`,
    );
    chmodSync(path.join(bin, 'gh'), 0o755);
    const result = spawnSync('bash', ['-e', '-c', script], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        STATE: state,
        PR: '7',
        REPO: 'o/r',
        DEFAULT_BRANCH: 'main',
        MERGE_EXIT: String(mergeExit),
        MERGE_OUTPUT: mergeOutput,
      },
      encoding: 'utf8',
    });
    let calls: string[] = [];
    try {
      calls = readFileSync(path.join(state, 'calls'), 'utf8')
        .trim()
        .split('\n');
    } catch {
      calls = [];
    }
    return { result, calls };
  };

  it('arms an unarmed open PR and verifies the arm', () => {
    const { result, calls } = runEventArm([{}, ARMED]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(calls).toEqual(['arm']);
  });

  it('fails when the arm does not stick', () => {
    const { result, calls } = runEventArm([{}, {}]);
    expect(result.status).not.toBe(0);
    expect(calls).toEqual(['arm']);
  });

  it.each([
    ['an existing arm', ARMED],
    ['a parked PR', PARKED],
    ['a blocked PR', BLOCKED],
    ['a return to draft', { isDraft: true }],
    ['a closed PR', { state: 'CLOSED' }],
    // Only the default branch carries the ruleset's review gate, so a PR
    // stacked on another branch would merge into it unreviewed.
    ['a PR stacked on another branch', { baseRefName: 'feature' }],
  ])('does not arm %s', (_, live) => {
    const { result, calls } = runEventArm([live]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(calls).toEqual([]);
    expect(result.stdout).toContain('Not arming PR #7');
  });

  it.each([
    ['parked', PARKED],
    ['blocked', BLOCKED],
  ])('disarms a %s PR that is still armed', (_, held) => {
    const { result, calls } = runEventArm([{ ...held, ...ARMED }]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(calls).toEqual(['disarm']);
  });

  it('disarms a stacked PR that is still armed', () => {
    const { result, calls } = runEventArm([
      { baseRefName: 'feature', ...ARMED },
    ]);
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(calls).toEqual(['disarm']);
  });

  it.each([
    ['park', PARKED],
    ['block', BLOCKED],
  ])(
    'undoes an arm when a %s lands between the read and the arm',
    (_, held) => {
      const { result, calls } = runEventArm([{}, { ...held, ...ARMED }]);
      expect(result.status, result.stderr + result.stdout).toBe(0);
      expect(calls).toEqual(['arm', 'disarm']);
    },
  );

  describe('label event', () => {
    const script = workflow.jobs['cancel-parked-automerge'].steps?.[0]?.run;
    if (script === undefined) throw new Error('label disarm step not found');

    it.each([
      ['parked', PARKED],
      ['blocked', BLOCKED],
    ])('disarms an armed PR that is still %s', (_, held) => {
      const { result, calls } = runEventArm([{ ...held, ...ARMED }], {
        script,
      });
      expect(result.status).toBe(0);
      expect(calls).toEqual(['disarm']);
    });

    it('leaves a PR armed when the label was removed before the run started', () => {
      // The unlabeled run re-armed it; a late disarm would strand it.
      const { result, calls } = runEventArm([ARMED], { script });
      expect(result.status).toBe(0);
      expect(calls).toEqual([]);
      expect(result.stdout).toContain('no longer carries a hold label');
    });
  });

  it('disarms at once when either hold label is added', () => {
    // The label event's own job: GitHub evaluates this expression, so it is
    // asserted as written.
    expect(workflow.jobs['cancel-parked-automerge'].if).toContain(
      `contains(fromJSON('["status:needs-human", "status:blocked"]'), github.event.label.name)`,
    );
  });

  it('treats a clean-status refusal as a ready PR, not a failure (#3820)', () => {
    const { result } = runEventArm([{}], {
      mergeExit: 1,
      mergeOutput:
        'GraphQL: Pull request is in clean status (enablePullRequestAutoMerge)',
    });
    expect(result.status, result.stderr + result.stdout).toBe(0);
    expect(result.stdout).toContain(
      '::warning title=Ready PR not armed::https://github.com/o/r/pull/7',
    );
  });

  it('still fails on any other arm refusal', () => {
    const { result } = runEventArm([{}], {
      mergeExit: 1,
      mergeOutput: 'GraphQL: Pull request head has changed',
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Pull request head has changed');
  });
});
