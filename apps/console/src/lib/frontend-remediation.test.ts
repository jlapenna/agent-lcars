import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { FirestoreStore, Orchestrator } from '@agent-lcars/orchestrator';
import { workflowViewSchema } from '@agent-lcars/work';
import { Firestore } from '@google-cloud/firestore';
import { afterEach, expect, it, vi } from 'vitest';

import { scheduleRepairs } from './frontend-remediation';
import { jobKey, parseJobDefinition } from './repository-job-definition';
import { validateJobResult } from './repository-job-result';
import { FirestoreJobStore } from './repository-job-store';
import { RepositoryJobs } from './repository-jobs';
import type { WorkGrant } from './work-grants';
import { runWorkflow } from './workflow-engine';

const directory = join(
  existsSync('.lcars') ? '.' : '../..',
  '.lcars/jobs/frontend-performance-quality',
);
const repository = 'jlapenna/agent-lcars';
const name = 'frontend-performance-quality';
const definition = parseJobDefinition(
  repository,
  'a'.repeat(40),
  name,
  readFileSync(join(directory, 'job.yaml'), 'utf8'),
  readFileSync(join(directory, 'recipe.yaml'), 'utf8'),
);
const candidate = {
  area: 'work',
  finding: 'Slow first navigation in Work',
  evidence: 'LCP 4s over three cold loads',
  reproduce: 'Open /work in a fresh browser',
};
const row = { app: 'console', status: 'complete', routes: ['/work'], gaps: [] };
const data = {
  coverage: [row],
  measurements: [{ app: 'console', url: '/work', metrics: { lcp: 4000 } }],
  remediations: [candidate],
};
const result = { report: 'Measured the console', complete: true, data };
const owner = 'svc:job-scheduler';
const grants: WorkGrant[] = [
  {
    principal: owner,
    subjects: ['scheduler'],
    pipelines: ['goose', 'codex'],
    scopes: ['work.cron'],
  },
];
afterEach(() => vi.unstubAllEnvs());

it('rejects incomplete coverage and unsafe handoffs on otherwise successful audits', () => {
  for (const patch of [
    { coverage: [] },
    { coverage: [{ ...row, gaps: ['missing mobile'] }] },
    { measurements: [] },
    { remediations: [candidate, candidate] },
    { remediations: [{ ...candidate, area: 'members' }] },
    { remediations: [{ ...candidate, pipeline: 'claude' }] },
    { remediations: [{ ...candidate, area: 'shared' }, candidate] },
    { remediations: [{ ...candidate, evidence: ' ' }] },
  ])
    expect(() =>
      validateJobResult(definition, { ...result, data: { ...data, ...patch } }),
    ).toThrow();
  expect(
    validateJobResult(definition, {
      ...result,
      complete: false,
      data: { coverage: [] },
    }).successful,
  ).toBe(false);
  expect(
    validateJobResult(definition, {
      ...result,
      data: { ...data, remediations: [] },
    }).successful,
  ).toBe(true);
});

const emulatorHost = process.env['FIRESTORE_EMULATOR_HOST'];
it.skipIf(!emulatorHost)(
  'commits a single scheduled parent with the baseline and releases it through the existing engine',
  async () => {
    vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES', repository);
    vi.stubEnv(
      'AGENT_LCARS_WATCHED_REPOS',
      JSON.stringify([{ owner: 'jlapenna', name: 'agent-lcars' }]),
    );
    const projectId = 'demo-audit-' + Date.now();
    const database = new Firestore({
      projectId,
      host: emulatorHost,
      ssl: false,
    });
    const store = new FirestoreJobStore(database);
    const native = new FirestoreStore({
      projectId,
      databaseId: '(default)',
      emulatorHost,
    });
    const now = new Date('2026-12-22T14:00:00.000Z');
    const orchestrator = new Orchestrator(native, {
      now: () => now.toISOString(),
    });
    const id = jobKey(repository, name);
    const jobs = new RepositoryJobs({
      store,
      profiles: () => [
        {
          name: 'job-artifacts',
          principals: [owner],
          repositories: [repository],
          allocation: definition.job.execution.resources.requests,
          inputSets: [definition.job.inputs],
        },
      ],
      automationPrincipal: () => owner,
      granted: () => true,
      now: () => now,
      runtime: {
        store: native,
        orchestrator,
        drain: async () => ({ dispatched: [], reported: [], failed: [] }),
      },
    });
    try {
      await store.mutate(id, undefined, () => ({
        job: {
          id,
          name,
          repository,
          definition,
          enabled: true,
          enabledBy: owner,
          activationFloor: '2026-12-21T00:00:00.000Z',
          refreshedAt: now.toISOString(),
        },
      }));
      const occurrence = await jobs.admit(
        id,
        now.toISOString(),
        owner,
        'schedule',
        definition.digest,
      );
      const artifact = validateJobResult(definition, result);
      await jobs.stage(occurrence, artifact);
      const scan = { ...occurrence, artifact };
      const [active] = await store.list();
      expect(
        scheduleRepairs(active!, { ...scan, trigger: 'manual' }, jobs),
      ).toEqual({});
      expect(
        scheduleRepairs({ ...active!, enabled: false }, scan, jobs).withheld,
      ).toBeTruthy();
      expect(
        scheduleRepairs(
          active!,
          scan,
          new RepositoryJobs({ ...jobs.deps, granted: () => false }),
        ).withheld,
      ).toBeTruthy();
      expect(
        scheduleRepairs(
          active!,
          {
            ...scan,
            artifact: validateJobResult(definition, {
              ...result,
              data: { ...data, remediations: [] },
            }),
          },
          jobs,
        ),
      ).toEqual({});
      expect(
        scheduleRepairs(
          active!,
          scan,
          new RepositoryJobs({ ...jobs.deps, profiles: () => [] }),
        ).withheld,
      ).toContain('profile');
      const apps = ['members', 'onecake', 'primes'];
      const sprinkles = {
        ...definition,
        repository: 'supersprinklesracing/sprinkles',
        job: {
          ...definition.job,
          inputs: { scope: apps.join(','), mode: 'analyze-and-fix' },
        },
      };
      const multi = validateJobResult(sprinkles, {
        ...result,
        data: {
          coverage: apps.map((app) => ({ ...row, app })),
          measurements: apps.map((app) => ({ ...data.measurements[0], app })),
          remediations: apps.map((area) => ({ ...candidate, area })),
        },
      });
      const split = scheduleRepairs(
        { ...active!, definition: sprinkles, repository: sprinkles.repository },
        {
          ...scan,
          definition: sprinkles,
          artifact: multi,
          profile: jobs.authorize(sprinkles, owner, 'repository'),
        },
        jobs,
      );
      const plan = workflowViewSchema.parse(split.workflow?.view).plan;
      expect(plan.parallelism).toBe(2);
      expect(
        plan.steps.filter((s) => s.when === 'merged').map((s) => s.needs),
      ).toEqual(apps.map((app) => ['fix-' + app]));
      expect(
        plan.steps.every((s) => s.spec?.target.repo === sprinkles.repository),
      ).toBe(true);
      expect(plan.steps.at(-1)?.needs).toHaveLength(6);
      const [run] = await native.listRuns({ workId: occurrence.workId });
      await orchestrator.report(run!.runId, {
        ok: true,
        ref: 'job-result:' + artifact.digest,
      });
      const [job] = await store.list();
      await Promise.all([jobs.reconcile(job!), jobs.reconcile(job!)]);
      expect((await store.list())[0]?.baseline?.occurrence).toBe(occurrence.id);
      const parents = await native.recentWorkflows(owner);
      expect(parents).toHaveLength(1);
      expect(await native.recentWorkflows({ scheduled: true })).toEqual(
        parents,
      );
      const parent = parents[0]!;
      expect(await store.readOccurrence(occurrence.id)).toMatchObject({
        workflowId: parent.id,
        successful: true,
      });
      const view = workflowViewSchema.parse(parent.view);
      expect(view.plan.steps.map((s) => [s.key, s.when, s.needs])).toEqual([
        ['fix-work', 'success', []],
        ['verify-work', 'merged', ['fix-work']],
        ['report', 'settled', ['fix-work', 'verify-work']],
      ]);
      const blocked = await runWorkflow(native, {
        id: parent.id,
        grants: [],
        now,
      });
      expect(blocked.state).toBe('blocked');
      const started = await runWorkflow(native, { id: parent.id, grants, now });
      expect(started.steps.map((s) => s.state)).toEqual([
        'running',
        'waiting',
        'waiting',
      ]);
      expect(
        (await native.readTask({ workId: started.steps[0]!.workId! }))?.task
          .work,
      ).toMatchObject({
        origin: { principal: owner, channel: 'cron' },
        spec: {
          pipeline: 'codex',
          priority: 'background',
          target: { repo: repository },
        },
      });
    } finally {
      await database.terminate();
    }
  },
);
