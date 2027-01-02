import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runInNewContext } from 'node:vm';

import { describe, expect, it, vi } from 'vitest';
import { parse } from 'yaml';

interface Step {
  id?: string;
  name?: string;
  uses?: string;
  if?: string;
  run?: string;
}
interface Concurrency {
  group?: string;
  queue?: unknown;
  'cancel-in-progress'?: unknown;
}
const workflow = parse(
  readFileSync('.github/workflows/deploy-console.yml', 'utf8'),
) as {
  concurrency?: Concurrency;
  jobs: Record<string, { steps: Step[]; concurrency?: Concurrency }>;
};
const BASE = '0'.repeat(40);
const OLD = 'a'.repeat(40),
  NEW = 'b'.repeat(40);
const guard = workflow.jobs.deploy.steps.find((step) => step.id === 'source');
// Each decision takes under a second alone. These only stop a hang, so they
// leave room for a runner that is busy with other jobs.
const SOURCE_DECISION_TIMEOUT = 20_000;
vi.setConfig({ testTimeout: 60_000 });

interface Rollout {
  source?: string;
  created?: string;
  start?: string;
  updated?: string;
  end?: string;
  conclusion?: string;
  verify?: string;
  marker?: string;
  attempts?: Rollout[];
  missingStart?: boolean;
  missingSteps?: boolean;
  /** Latest attempt start; defaults to absent like older API fixtures. */
  started?: string;
  /** Registers no jobs route, so any jobs read fails the guard. */
  noJobs?: boolean;
}
function sourceDecision(
  source: string,
  main: string,
  event = 'workflow_run',
  fail = false,
  deliveryMode = '',
  rollouts: Rollout[] = [{ source: NEW }],
  incomplete = false,
  concurrent: { newer: number; race?: boolean } | undefined = undefined,
  history = 0,
  clock: { local: string; server: string } | undefined = undefined,
  edit: (program: string) => string = (program) => program,
) {
  if (guard === undefined) return { status: 0, output: 'true', calls: '' };
  const dir = mkdtempSync(path.join(os.tmpdir(), 'deploy-source-fence-'));
  const output = path.join(dir, 'output'),
    calls = path.join(dir, 'calls');
  const time = '2026-10-13T01:00:00Z';
  const routes: Record<string, unknown> = {
    'git/ref/heads/main': { object: { sha: main } },
  };
  const rows = rollouts.map((run, i) => {
    const jobs = (run.attempts ?? [run]).map((attempt, j) => ({
      id: i * 10 + j + 1,
      name: 'deploy',
      started_at: '2026-10-13T00:00:00Z',
      ...(run.missingSteps
        ? {}
        : {
            steps: [
              {
                name: 'Deploy with managed App Hosting build',
                status: 'completed',
                conclusion: attempt.conclusion ?? 'success',
                started_at: attempt.missingStart
                  ? undefined
                  : (attempt.start ??
                    new Date(
                      new Date(attempt.end ?? time).getTime() - 60000,
                    ).toISOString()),
                completed_at: attempt.end ?? time,
              },
              {
                name: 'Verify the deployed console is serving',
                status: 'completed',
                conclusion: attempt.verify ?? 'success',
              },
            ],
          }),
    }));
    if (!run.noJobs)
      routes[`actions/runs/${i + 1}/jobs?filter=all&per_page=100`] = {
        total_count: jobs.length,
        jobs,
      };
    return {
      id: i + 1,
      created_at: run.created ?? '2026-10-13T00:30:00Z',
      updated_at: run.updated ?? time,
      ...(run.started ? { run_started_at: run.started } : {}),
      // Displayed workflow SHA intentionally differs from effect source.
      head_sha: main,
      display_title:
        run.marker ?? `Deploy console [source:${run.source ?? NEW}]`,
      conclusion: 'success',
    };
  });
  // Older history: runs updated before every rollout above, so the reader
  // counts them but never needs their jobs.
  for (let i = 0; i < history; i++) {
    rows.push({
      id: 100000 + i,
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-01-01T00:00:00Z',
      head_sha: main,
      display_title: 'Deploy console (skipped PR)',
      conclusion: 'skipped',
    });
  }
  const total = rows.length + Number(incomplete);
  // Rows created after the reader's ceiling, newest first: skipped PR runs
  // created during discovery, the condition observed in production.
  const newer = Array.from({ length: concurrent?.newer ?? 0 }, (_, i) => ({
    id: 1000 + i,
    created_at: '2999-01-01T00:00:00Z',
    updated_at: '2999-01-01T00:00:00Z',
    display_title: 'Deploy console (skipped PR)',
    conclusion: 'skipped',
  }));
  writeFileSync(
    path.join(dir, 'runs'),
    JSON.stringify({ rows, newer, total, race: concurrent?.race }),
  );
  writeFileSync(output, '');
  writeFileSync(path.join(dir, 'slept'), '');
  writeFileSync(path.join(dir, 'routes'), JSON.stringify(routes));
  writeFileSync(
    path.join(dir, 'gh'),
    `#!/usr/bin/env python3
import datetime, json, os, sys, time
from email.utils import formatdate
from urllib.parse import unquote
args=sys.argv[1:]
with open(os.environ['FIXTURE_CALLS'], 'a') as f: f.write(' '.join(args)+'\\n')
if os.environ['FIXTURE_FAIL']=='true': sys.exit(1)
route=args[1].removeprefix('repos/jlapenna/agent-lcars/')
with open(os.environ['FIXTURE_ROUTES']) as f: routes=json.load(f)
if '--include' in sys.argv:
    # The server clock advances only by the guard's (virtual) sleeps, so a
    # decision never depends on how fast a loaded runner executes it.
    with open(os.environ['FIXTURE_SLEPT']) as f: slept=sum(float(line) for line in f if line.strip())
    epoch=float(os.environ['FIXTURE_SERVER_EPOCH'])+int(slept)
    print('HTTP/2.0 200 OK\\nDate: '+formatdate(epoch, usegmt=True)+'\\nAge: 0\\n')
if route.startswith('compare/'):
    base, head = route.removeprefix('compare/').split('...')
    order=[os.environ['FIXTURE_BASE'], os.environ['FIXTURE_OLD'], os.environ['FIXTURE_NEW']]
    status='identical' if base==head else ('ahead' if base in order and head in order and order.index(base)<order.index(head) else ('behind' if base in order and head in order else 'diverged'))
    print(json.dumps({'status': status}))
elif route.startswith('actions/workflows/deploy-console.yml/runs?'):
    with open(os.environ['FIXTURE_RUNS']) as f: runs=json.load(f)
    query=dict(p.split('=',1) for p in route.split('?',1)[1].split('&'))
    created=query.get('created')
    if runs.get('race'):
        # Review race on #2641. Until the world settles, unfiltered pages miss
        # the oldest row (a run created mid-scan shifted it), the total grows
        # by one after the first read, and the newer count already includes a
        # second run, so total minus newer still equals the rows seen.
        state_path=os.environ['FIXTURE_RUNS']+'.state'
        state=json.load(open(state_path)) if os.path.exists(state_path) else {'calls': 0, 'stable': False}
        if not state['stable']:
            if created is not None:
                state['stable']=True
                rows, total = runs['newer'], len(runs['newer'])
            else:
                rows, total = runs['rows'][1:], runs['total'] + min(state['calls'], 1)
                state['calls']+=1
                state['stable']=state['calls']>=3
            json.dump(state, open(state_path,'w'))
            print(json.dumps({'total_count': total, 'workflow_runs': rows}))
            sys.exit(0)
    all_rows = runs['newer'] + runs['rows']
    if created is None:
        rows = all_rows
        total = runs['total'] + len(runs['newer'])
    else:
        expression=unquote(created)
        def stamp(value): return datetime.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
        if expression.startswith('>'):
            rows=[row for row in all_rows if stamp(row['created_at']) > stamp(expression[1:])]
        else:
            rows=[row for row in all_rows if stamp(row['created_at']) <= stamp(expression[2:])]
        total=len(rows)
        rows=rows[:1000]
    page=int(query.get('page','1'))
    print(json.dumps({'total_count': total, 'workflow_runs': rows[(page-1)*100:page*100]}))
else: print(json.dumps(routes[route]))
`,
    { mode: 0o755 },
  );
  const entry = "python3 - <<'PY_SOURCE'\n";
  if (!guard.run!.includes(entry))
    throw new Error('Missing guard clock boundary');
  // The guard's own sleeps are virtual: they advance the fixture's GitHub
  // clock without spending wall time, so the second-closure wait stays
  // exercised however slowly a loaded runner executes the guard. Only the
  // guard's calls are rewritten; patching time.sleep globally would also
  // count subprocess's internal wait polling as server time.
  if (!guard.run!.includes('time.sleep('))
    throw new Error('Missing guard sleep boundary');
  let program = edit(guard.run!)
    .replaceAll('time.sleep(', '_fixture_sleep(')
    .replace(
      entry,
      entry +
        `import os as _fixture_os
def _fixture_sleep(seconds):
    with open(_fixture_os.environ['FIXTURE_SLEPT'], 'a') as slept:
        slept.write(f'{seconds}\\n')
`,
    );
  if (clock) {
    program = program.replace(
      entry,
      entry +
        `import time as _fixture_time
import datetime as _fixture_datetime
_fixture_real_time = _fixture_time.time
_fixture_origin = _fixture_real_time()
class _FixtureDateTime(_fixture_datetime.datetime):
    @classmethod
    def now(cls, tz=None):
        return cls.fromtimestamp(${Date.parse(clock.local) / 1000} + _fixture_real_time() - _fixture_origin, tz)
_fixture_datetime.datetime = _FixtureDateTime
`,
    );
  }
  try {
    const result = spawnSync('bash', ['-c', program], {
      encoding: 'utf8',
      timeout: SOURCE_DECISION_TIMEOUT,
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        EVENT_NAME: event,
        DELIVERY_MODE: deliveryMode,
        SOURCE_SHA: source,
        GITHUB_REPOSITORY: 'jlapenna/agent-lcars',
        GITHUB_RUN_ID: '999',
        GITHUB_OUTPUT: output,
        GH_TOKEN: 'fixture-only',
        FIXTURE_CALLS: calls,
        FIXTURE_ROUTES: path.join(dir, 'routes'),
        FIXTURE_RUNS: path.join(dir, 'runs'),
        FIXTURE_FAIL: String(fail),
        FIXTURE_SERVER_EPOCH: String(
          clock
            ? Date.parse(clock.server) / 1000
            : Math.floor(Date.now() / 1000),
        ),
        FIXTURE_SLEPT: path.join(dir, 'slept'),
        FIXTURE_BASE: BASE,
        FIXTURE_OLD: OLD,
        FIXTURE_NEW: NEW,
      },
    });
    // A killed guard writes no output; name the timeout instead of letting
    // it read as a refused source.
    if (result.error || result.signal)
      throw new Error(
        `Guard subprocess did not finish: ${result.error?.message ?? result.signal}`,
      );
    return {
      status: result.status,
      output: readFileSync(output, 'utf8').match(/^deploy_current=(.*)$/m)?.[1],
      calls: existsSync(calls) ? readFileSync(calls, 'utf8') : '',
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function executes(
  step: Step,
  current: string | undefined,
  version = 'build-123',
) {
  return (
    step.if === undefined ||
    runInNewContext(
      step.if,
      {
        steps: {
          source: { outputs: { deploy_current: current } },
          release: { outputs: { version } },
        },
      },
      { timeout: 100 },
    ) === true
  );
}

describe('serialized automatic deployment source fence', () => {
  it('retains latest B behind active X when delayed eligible A arrives', () => {
    // GitHub defaults to replacing a single pending job. queue:max retains
    // up to 100, FIFO by admission time. X owns the active slot throughout
    // both admissions; neither later job can run its guard before X ends.
    const concurrency = workflow.jobs.deploy.concurrency!;
    const pending: string[] = [];
    const canceled: string[] = [];
    for (const source of [NEW, OLD]) {
      if (concurrency.queue !== 'max') canceled.push(...pending.splice(0));
      pending.push(source);
    }
    expect(canceled).toEqual([]);
    const delivered = pending.filter(
      (source) => sourceDecision(source, NEW).output === 'true',
    );
    expect(delivered).toEqual([NEW]);
    expect(concurrency.group).toBe('deploy-console');
    expect(concurrency['cancel-in-progress']).toBe(false);
  });

  it('enforces the supported queue syntax covered by the narrow actionlint compatibility exception', () => {
    // The pinned linter predates concurrency.queue. Required contracts own
    // validation of this new key for the exceptional workflows only: every
    // workflow that sets it is listed here, and each is checked.
    const exceptional = [
      '.github/workflows/deploy-console.yml',
      '.github/workflows/publish-workstation-cli.yml',
    ];
    const queued: string[] = [];
    for (const name of readdirSync('.github/workflows').sort()) {
      if (!/\.ya?ml$/.test(name)) continue;
      const file = `.github/workflows/${name}`;
      const parsed = parse(readFileSync(file, 'utf8')) as typeof workflow;
      for (const concurrency of [
        parsed.concurrency,
        ...Object.values(parsed.jobs ?? {}).map((job) => job.concurrency),
      ]) {
        if (
          concurrency === undefined ||
          typeof concurrency !== 'object' ||
          !('queue' in concurrency)
        )
          continue;
        if (!queued.includes(file)) queued.push(file);
        expect(['single', 'max']).toContain(concurrency.queue);
        expect(
          concurrency.queue === 'max' &&
            ![undefined, false].includes(
              concurrency['cancel-in-progress'] as undefined | boolean,
            ),
        ).toBe(false);
      }
    }
    expect(queued).toEqual(exceptional);
    const config = parse(readFileSync('.github/actionlint.yaml', 'utf8'));
    expect(config.paths).toEqual(
      Object.fromEntries(
        exceptional.map((file) => [
          file,
          {
            ignore: [
              '^unexpected key "queue" for "concurrency" section\\. expected one of "cancel-in-progress", "group"$',
            ],
          },
        ]),
      ),
    );
  });

  it.each([
    ['current', NEW, 'true'],
    ['older', OLD, 'false'],
  ])(
    'gates the %s source after a newer source deployed',
    (_name, source, output) => {
      expect(sourceDecision(source, NEW)).toMatchObject({ status: 0, output });
    },
  );

  it('allows a tip source and preserves explicit manual old-source semantics', () => {
    expect(workflow.jobs.deploy.steps[0]?.id).toBe('source');
    expect(sourceDecision(NEW, NEW)).toMatchObject({
      status: 0,
      output: 'true',
    });
    expect(sourceDecision(OLD, NEW, 'workflow_dispatch', true)).toEqual({
      status: 0,
      output: 'true',
      calls: '',
    });
  });

  it('deploys a validated ancestor while newer main is still waiting for CI', () => {
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [{ source: BASE }]),
    ).toMatchObject({ status: 0, output: 'true' });
  });

  it('rejects an old automatic source after a newer manual rollout even when serving verification failed', () => {
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [
        { source: NEW, verify: 'failure' },
      ]),
    ).toMatchObject({ status: 0, output: 'false' });
  });

  it('treats a failed rollout command as a possible production effect', () => {
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [
        { source: NEW, conclusion: 'failure' },
      ]),
    ).toMatchObject({ status: 0, output: 'false' });
  });

  it('retains a newer cancelled possible effect after an older successful rollout', () => {
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [
        { source: OLD },
        {
          source: NEW,
          conclusion: 'cancelled',
          updated: '2026-10-13T02:00:00Z',
          end: '2026-10-13T02:00:00Z',
        },
      ]),
    ).toMatchObject({ status: 0, output: 'false' });
  });

  it('ignores successful skipped workflows and their misleading displayed main SHA', () => {
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [
        { source: NEW, conclusion: 'skipped' },
        { source: OLD },
      ]),
    ).toMatchObject({ status: 0, output: 'true' });
  });

  it('reads newer rollback evidence beyond the first 100 history records', () => {
    const earlier = Array.from({ length: 100 }, () => ({
      source: OLD,
      updated: '2026-10-12T23:00:00Z',
      end: '2026-10-12T23:00:00Z',
    }));
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [
        ...earlier,
        { source: NEW },
      ]),
    ).toMatchObject({ status: 0, output: 'false' });
  });

  it('skips months-old runs whose updated_at retention cleanup advanced', () => {
    // An August run whose logs expired reports a December updated_at. Its
    // last attempt started beyond GitHub's 35-day run limit before the
    // newest rollout, so the guard must not need its jobs.
    expect(
      sourceDecision(NEW, NEW, 'workflow_run', false, '', [
        { source: NEW, started: '2026-10-13T00:58:00Z' },
        {
          source: OLD,
          created: '2026-06-01T00:00:00Z',
          started: '2026-06-01T00:00:00Z',
          updated: '2026-10-13T02:00:00Z',
          noJobs: true,
        },
      ]),
    ).toMatchObject({ status: 0, output: 'true' });
  });

  it('still reads a recently started run that updated after the rollout', () => {
    expect(
      sourceDecision(NEW, NEW, 'workflow_run', false, '', [
        { source: NEW, started: '2026-10-13T00:58:00Z' },
        {
          source: OLD,
          started: '2026-10-12T00:00:00Z',
          updated: '2026-10-13T02:00:00Z',
          noJobs: true,
        },
      ]).status,
    ).not.toBe(0);
  });

  it('includes actual rollout evidence from older rerun attempts', () => {
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [
        {
          source: NEW,
          attempts: [{ conclusion: 'success' }, { conclusion: 'skipped' }],
        },
      ]),
    ).toMatchObject({ status: 0, output: 'false' });
  });

  it('fails closed for incomplete history, unknown effect provenance and incomparable sources', () => {
    expect(
      sourceDecision(
        NEW,
        NEW,
        'workflow_run',
        false,
        '',
        [{ source: OLD }],
        true,
      ).status,
    ).not.toBe(0);
    expect(
      sourceDecision(NEW, NEW, 'workflow_run', false, '', [
        { marker: 'legacy no source' },
      ]).status,
    ).not.toBe(0);
    expect(
      sourceDecision(NEW, NEW, 'workflow_run', false, '', [
        { source: 'c'.repeat(40) },
      ]).status,
    ).not.toBe(0);
    expect(sourceDecision('c'.repeat(40), NEW).status).not.toBe(0);
  }, 20000);

  it.each([
    [
      'inclusive entry second',
      '2026-10-13T16:00:01.250Z',
      '2026-10-13T16:00:01.250Z',
    ],
    [
      'local wall clock behind GitHub',
      '2026-10-13T16:00:00Z',
      '2026-10-13T16:00:03Z',
    ],
  ])('retains a completed newer rollout at the %s', (_name, local, server) => {
    expect(
      sourceDecision(
        OLD,
        NEW,
        'workflow_run',
        false,
        '',
        [
          {
            source: NEW,
            created: '2026-10-13T16:00:01Z',
            start: '2026-10-13T16:00:01Z',
            updated: '2026-10-13T16:00:01.100Z',
            end: '2026-10-13T16:00:01.100Z',
          },
        ],
        false,
        undefined,
        0,
        { local, server },
      ),
    ).toMatchObject({ status: 0, output: 'false' });
  });

  it('refuses when the guard reads its second clock without waiting for the pinned second to close', () => {
    // Fixture time passes only through the guard's sleeps, so removing the
    // closure wait must leave the discovery second open.
    const wait = 'time.sleep(1)\nclosed_second, _ = server_clock()';
    const call = sourceDecision(
      NEW,
      NEW,
      'workflow_run',
      false,
      '',
      [{ source: NEW }],
      false,
      undefined,
      0,
      undefined,
      (program) => {
        if (!program.includes(wait))
          throw new Error('Missing guard closure wait');
        return program.replace(wait, 'closed_second, _ = server_clock()');
      },
    );
    expect(call.status).not.toBe(0);
    expect(call.output).toBeUndefined();
  });

  it('reads history at a creation ceiling so concurrent new runs cannot change the scan', () => {
    const call = sourceDecision(
      OLD,
      NEW,
      'workflow_run',
      false,
      '',
      [{ source: NEW }],
      false,
      { newer: 150 },
    );
    expect(call).toMatchObject({ status: 0, output: 'false' });
  });

  it('retries a scan whose total changed, even when total minus newer still matches', () => {
    // Without the before/after total bracket, the first scan admits OLD
    // because it never saw the newer NEW rollout.
    const call = sourceDecision(
      OLD,
      NEW,
      'workflow_run',
      false,
      '',
      [{ source: NEW }],
      false,
      { newer: 2, race: true },
    );
    expect(call).toMatchObject({ status: 0, output: 'false' });
  }, 20000);

  it('reads complete history beyond the 1,000-result cap of a filtered listing', () => {
    // Run 38438235710: `created=<=` returned 1,000 of 2,500 runs, so every
    // scan was incomplete and each automatic deployment refused.
    const call = sourceDecision(
      OLD,
      NEW,
      'workflow_run',
      false,
      '',
      [{ source: NEW }],
      false,
      { newer: 3 },
      1200,
    );
    expect(call).toMatchObject({ status: 0, output: 'false' });
  });

  it('refuses terminal rollout evidence without its start or step inventory', () => {
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [
        { source: NEW, missingStart: true },
      ]).status,
    ).not.toBe(0);
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [
        { source: NEW, missingSteps: true },
      ]).status,
    ).not.toBe(0);
  });

  it('excludes earlier legacy evidence only after a proved later successful rollout', () => {
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [
        { source: OLD },
        {
          marker: 'legacy unknown',
          updated: '2026-10-12T23:00:00Z',
          end: '2026-10-12T23:00:00Z',
        },
      ]),
    ).toMatchObject({ status: 0, output: 'true' });
    // Equality is not an earlier bound: retain unknown evidence at T.
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [
        { source: OLD },
        { marker: 'legacy unknown' },
      ]).status,
    ).not.toBe(0);
  });

  it('parses timestamps by instant and refuses a run timestamp older than its effect', () => {
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [
        { source: OLD, updated: '2026-10-13T03:00:00+02:00' },
      ]),
    ).toMatchObject({ status: 0, output: 'true' });
    expect(
      sourceDecision(OLD, NEW, 'workflow_run', false, '', [
        { source: OLD, updated: '2026-10-13T00:59:59Z' },
      ]).status,
    ).not.toBe(0);
  });

  it.each(['', 'not-a-sha', 'c'.repeat(39)])(
    'fails closed for unreadable main %j',
    (main) => {
      const result = sourceDecision(NEW, main);
      expect(result.status).not.toBe(0);
      expect(result.output).not.toBe('true');
    },
  );

  it.each([
    ['the clock', 'git/ref/heads/main'],
    ['a history page', '&page=2'],
    ['a comparison', 'compare/'],
  ])(
    'retries %s read that times out, and refuses when it keeps timing out',
    (_, read) => {
      const timingOut = (times: number) =>
        sourceDecision(
          NEW,
          NEW,
          'workflow_run',
          false,
          '',
          [{ source: NEW }],
          false,
          undefined,
          150,
          undefined,
          (program) =>
            program.replace(
              "python3 - <<'PY_SOURCE'\n",
              (entry) => `${entry}import subprocess as _fixture_subprocess
_fixture_run = _fixture_subprocess.run
_fixture_timeouts = [None] * ${times}
def _fixture_slow_run(args, **options):
    if '${read}' in args[2] and _fixture_timeouts:
        _fixture_timeouts.pop()
        raise _fixture_subprocess.TimeoutExpired(args, options['timeout'])
    return _fixture_run(args, **options)
_fixture_subprocess.run = _fixture_slow_run
`,
            ),
        );
      expect(timingOut(1)).toMatchObject({ status: 0, output: 'true' });
      const refused = timingOut(4);
      expect(refused.status).not.toBe(0);
      expect(refused.output).toBeUndefined();
    },
  );

  it.each([
    [
      'a dropped connection',
      'Get "https://api.github.com/repos/x/jobs": net/http: TLS handshake timeout',
      true,
    ],
    ['an unreachable host', 'error connecting to api.github.com', true],
    ['a refused request', 'gh: Not Found (HTTP 404)', false],
  ])('after %s, retries a read only when unanswered', (_, stderr, retried) => {
    const failing = (times: number) =>
      sourceDecision(
        NEW,
        NEW,
        'workflow_run',
        false,
        '',
        [{ source: NEW }],
        false,
        undefined,
        150,
        undefined,
        (program) =>
          program.replace(
            "python3 - <<'PY_SOURCE'\n",
            (entry) => `${entry}import subprocess as _fixture_subprocess
_fixture_run = _fixture_subprocess.run
_fixture_failures = [None] * ${times}
def _fixture_failing_run(args, **options):
    if 'compare/' in args[2] and _fixture_failures:
        _fixture_failures.pop()
        return _fixture_subprocess.CompletedProcess(args, 1, '', ${JSON.stringify(stderr)})
    return _fixture_run(args, **options)
_fixture_subprocess.run = _fixture_failing_run
`,
          ),
      );
    if (retried) {
      expect(failing(1)).toMatchObject({ status: 0, output: 'true' });
    }
    const refused = failing(retried ? 4 : 1);
    expect(refused.status).not.toBe(0);
    expect(refused.output).toBeUndefined();
  });

  it('fails closed for a main API error and malformed automatic source', () => {
    expect(sourceDecision(NEW, NEW, 'workflow_run', true).status).not.toBe(0);
    expect(sourceDecision('bad-source', NEW).output).not.toBe('true');
  });

  it('fences automatic recovered-ci dispatches while ordinary manual dispatch bypasses the lookup', () => {
    expect(
      sourceDecision(OLD, NEW, 'workflow_dispatch', false, 'recovered-ci'),
    ).toMatchObject({ status: 0, output: 'false' });
    expect(
      sourceDecision(NEW, NEW, 'workflow_dispatch', false, 'recovered-ci'),
    ).toMatchObject({ status: 0, output: 'true' });
    expect(
      sourceDecision(NEW, NEW, 'workflow_dispatch', true, 'recovered-ci')
        .status,
    ).not.toBe(0);
  });

  it.each(['false', undefined])(
    'skips every later step for source output %s',
    (output) => {
      const later =
        guard === undefined
          ? workflow.jobs.deploy.steps
          : workflow.jobs.deploy.steps.slice(1);
      expect(later.length).toBeGreaterThan(0);
      for (const step of later) {
        expect({
          step: step.name ?? step.uses,
          executes: executes(step, output),
        }).toMatchObject({ executes: false });
      }
    },
  );

  it('admits the prebuilt image and annotates only a known release after admission', () => {
    const steps = workflow.jobs.deploy.steps;
    const prebuilt = steps.find((step) => step.id === 'prebuilt')!;
    const annotation = steps.find((step) => step.name?.startsWith('Annotate'))!;
    expect(executes(prebuilt, 'true')).toBe(true);
    expect(executes(annotation, 'true', '')).toBe(false);
    expect(executes(annotation, 'true', 'build-123')).toBe(true);
  });
});
