import { logger } from '@agent-lcars/logging';
import { afterEach, expect, it, vi } from 'vitest';
import { stringify } from 'yaml';

import {
  refreshJobCatalog,
  refreshJobCatalogs,
} from './repository-job-catalog';
import {
  jobKey,
  type JobProfile,
  parseJobDefinition,
} from './repository-job-definition';
import type { CatalogJob, JobStore } from './repository-job-store';
import { RepositoryJobs } from './repository-jobs';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const allocation = { cpu: 2, memory: '6Gi', storage: '24Gi' };
function catalogFiles(description = 'Audit', inputs = {}) {
  const manifest = stringify({
    version: 1,
    description,
    triggers: { manual: true },
    execution: {
      recipe: './recipe.yaml',
      profile: 'audit',
      timeout: '10m',
      maxAttempts: 1,
      resources: { requests: { ...allocation }, limits: { ...allocation } },
    },
    inputs,
    concurrency: { maxRuns: 1, overlap: 'skip' },
    state: { previousSuccessfulResult: false },
    result: {
      contract: 'json-v1',
      requiredArtifacts: ['report.md', 'result.json'],
    },
  });
  const recipe = stringify({
    version: '1.0.0',
    title: 'Audit',
    description: 'Audit',
    prompt: 'Report',
    parameters: [
      ...Object.keys(inputs).map((key) => ({
        key,
        description: key,
        input_type: 'string',
        requirement: 'required',
      })),
      {
        key: 'baseline',
        description: 'baseline',
        input_type: 'string',
        requirement: 'required',
      },
    ],
  });
  return { manifest, recipe };
}

class MemoryJobStore implements JobStore {
  rows = new Map<string, CatalogJob>();
  sources = new Map<string, string>();
  async list() {
    return [...this.rows.values()];
  }
  async readOccurrence() {
    return undefined;
  }
  async history() {
    return [];
  }
  async sourceRefreshes() {
    return new Map(this.sources);
  }
  async recordSourceRefresh(repository: string, refreshedAt: string) {
    this.sources.set(repository, refreshedAt);
  }
  async mutate(
    id: string,
    _: string | undefined,
    change: Parameters<JobStore['mutate']>[2],
  ) {
    const next = change(this.rows.get(id), undefined);
    if (next.job) this.rows.set(id, structuredClone(next.job));
    return next;
  }
}

/** A default-branch source: `jobs` maps job names to their files; undefined
 * models a repository without `.lcars/jobs`. Records each requested path. */
function github(
  sources: Record<
    string,
    | Record<
        string,
        {
          manifest: string;
          recipe?: string;
          prompt?: string;
          workflow?: string;
        }
      >
    | undefined
  >,
  requested: string[] = [],
) {
  const blobs = new Map<string, string>();
  return vi.fn(async (url: string) => {
    const [, repository, path = ''] =
      /^https:\/\/api\.github\.com\/repos\/([^/]+\/[^/]+)\/?(.*)$/u.exec(url)!;
    requested.push(`${repository} ${path}`);
    const jobs = sources[repository!];
    if (url.endsWith('/')) return new Response('Not Found', { status: 404 });
    if (path === '') return Response.json({ default_branch: 'main' });
    if (path.startsWith('commits/'))
      return Response.json({
        sha: 'a'.repeat(40),
        commit: { tree: { sha: 'root' } },
      });
    const tree = (entries: object[]) => Response.json({ tree: entries });
    const directory = (name: string) => ({
      path: name,
      mode: '040000',
      type: 'tree',
      sha: name.replace('.', ''),
    });
    if (path === 'git/trees/root')
      return tree([
        { path: 'README.md', mode: '100644', type: 'blob', sha: 'readme' },
        ...(jobs ? [directory('.lcars')] : []),
      ]);
    if (path === 'git/trees/lcars') return tree([directory('jobs')]);
    if (path === 'git/trees/jobs?recursive=1')
      return tree(
        Object.entries(jobs ?? {}).flatMap(([name, files]) =>
          (['manifest', 'recipe', 'prompt', 'workflow'] as const).flatMap(
            (kind) => {
              const content = files[kind];
              if (content === undefined) return [];
              const sha = `${repository}:${name}:${kind}:${blobs.size}`;
              blobs.set(sha, content);
              const filename =
                kind === 'manifest'
                  ? 'job.yaml'
                  : kind === 'recipe'
                    ? 'recipe.yaml'
                    : kind === 'workflow'
                      ? 'workflow.js'
                      : 'prompt.md';
              return [
                {
                  path: `${name}/${filename}`,
                  mode: '100644',
                  type: 'blob',
                  sha: encodeURIComponent(sha),
                  size: Buffer.byteLength(content),
                },
              ];
            },
          ),
        ),
      );
    if (path.startsWith('git/blobs/'))
      return new Response(
        blobs.get(decodeURIComponent(path.slice('git/blobs/'.length)))!,
      );
    return new Response('Not Found', { status: 404 });
  });
}

function automation(store: JobStore, principals = ['svc:scheduler']) {
  const profile: JobProfile = {
    name: 'audit',
    repositories: ['owner/jobs'],
    principals,
    allocation,
    inputSets: [{}],
  };
  const jobs = new RepositoryJobs({
    store,
    runtime: {} as never,
    profiles: () => [profile],
    granted: () => true,
    automationPrincipal: () => 'svc:scheduler',
    now: () => new Date(),
  });
  return (definition: Parameters<typeof jobs.automaticActivation>[0]) =>
    jobs.automaticActivation(definition);
}
const tokens = () => ({ tokenFor: async () => 'fixture' });

it('reads the job catalog once per refresh of every repository', async () => {
  const store = new MemoryJobStore();
  vi.stubGlobal(
    'fetch',
    github({
      'owner/jobs': { audit: catalogFiles() },
      'owner/other': { audit: catalogFiles() },
      'owner/empty': undefined,
    }),
  );
  const list = vi.spyOn(store, 'list');

  await refreshJobCatalogs(
    store,
    ['owner/jobs', 'owner/other', 'owner/empty'],
    tokens,
    Date.now() + 45_000,
    automation(store),
  );

  expect(list).toHaveBeenCalledOnce();
  expect([...store.rows.keys()].sort()).toEqual(
    [jobKey('owner/jobs', 'audit'), jobKey('owner/other', 'audit')].sort(),
  );
});

it('discovers jobs in a repository nobody installed and activates them on first sight', async () => {
  const store = new MemoryJobStore();
  const requested: string[] = [];
  vi.stubGlobal(
    'fetch',
    github(
      { 'owner/jobs': { audit: catalogFiles() }, 'owner/empty': undefined },
      requested,
    ),
  );
  const at = new Date();
  await refreshJobCatalogs(
    store,
    ['owner/jobs', 'owner/empty'],
    tokens,
    Date.now() + 45_000,
    automation(store),
  );
  const job = store.rows.get(jobKey('owner/jobs', 'audit'));
  expect(job).toMatchObject({
    enabled: true,
    enabledBy: 'svc:scheduler',
    vetoedBy: null,
  });
  expect(Date.parse(job!.activationFloor!)).toBeGreaterThanOrEqual(
    at.getTime(),
  );
  // A repository without `.lcars/jobs` is cheap, recorded, and not an error.
  expect(store.rows.size).toBe(1);
  expect(requested.filter((entry) => entry.startsWith('owner/empty '))).toEqual(
    ['owner/empty ', 'owner/empty commits/main', 'owner/empty git/trees/root'],
  );
  expect([...store.sources.keys()].sort()).toEqual([
    'owner/empty',
    'owner/jobs',
  ]);
});

it('discovers and activates a native harness job with prompt.md', async () => {
  const store = new MemoryJobStore();
  vi.stubGlobal(
    'fetch',
    github({
      'owner/jobs': {
        duty: {
          manifest: stringify({
            version: 1,
            description: 'Daily duty report',
            triggers: {
              manual: true,
              schedule: { cron: '0 15 * * *', timezone: 'UTC' },
            },
            execution: {
              harness: 'opencode',
              fallbackHarnesses: ['claude'],
              prompt: './prompt.md',
              profile: 'repository',
              timeout: '60m',
              maxAttempts: 2,
              resources: {
                requests: { ...allocation },
                limits: { ...allocation },
              },
            },
            inputs: {},
            concurrency: { maxRuns: 1, overlap: 'skip' },
            state: { previousSuccessfulResult: false },
            result: {
              contract: 'report-v1',
              requiredArtifacts: ['report.md'],
            },
          }),
          prompt: '# Daily Duty\n\nAudit cluster health.\n',
        },
      },
    }),
  );
  await refreshJobCatalog(
    store,
    'owner/jobs',
    tokens(),
    new Date('2026-10-27T12:00:00.000Z'),
    automation(store),
  );
  const job = store.rows.get(jobKey('owner/jobs', 'duty'));
  expect(job).toMatchObject({
    enabled: true,
    enabledBy: 'svc:scheduler',
    error: undefined,
  });
  expect(job?.definition?.recipeText).toContain('# Daily Duty');
});

it('discovers and activates a native harness job with workflow.js', async () => {
  const store = new MemoryJobStore();
  vi.stubGlobal(
    'fetch',
    github({
      'owner/jobs': {
        duty: {
          manifest: stringify({
            version: 1,
            description: 'Daily duty report',
            triggers: {
              manual: true,
              schedule: { cron: '0 15 * * *', timezone: 'UTC' },
            },
            execution: {
              harness: 'claude',
              workflow: './workflow.js',
              profile: 'repository',
              timeout: '60m',
              maxAttempts: 2,
              resources: {
                requests: { ...allocation },
                limits: { ...allocation },
              },
            },
            inputs: {},
            concurrency: { maxRuns: 1, overlap: 'skip' },
            state: { previousSuccessfulResult: false },
            result: {
              contract: 'report-v1',
              requiredArtifacts: ['report.md'],
            },
          }),
          workflow:
            "export const meta = { name: 'duty', description: 'Duty', phases: [{ title: 'Audit' }] }\nreturn agent('Audit')\n",
        },
      },
    }),
  );
  await refreshJobCatalog(
    store,
    'owner/jobs',
    tokens(),
    new Date('2026-10-27T12:00:00.000Z'),
    automation(store),
  );
  const job = store.rows.get(jobKey('owner/jobs', 'duty'));
  expect(job).toMatchObject({
    enabled: true,
    enabledBy: 'svc:scheduler',
    error: undefined,
  });
  expect(job?.definition?.workflow?.phases).toEqual([{ title: 'Audit' }]);
});

it('re-activates a changed definition at a new floor but honors a sticky operator veto', async () => {
  const store = new MemoryJobStore();
  const activate = automation(store);
  const id = jobKey('owner/jobs', 'audit');
  const refresh = async (description: string, at: string) => {
    vi.stubGlobal(
      'fetch',
      github({ 'owner/jobs': { audit: catalogFiles(description) } }),
    );
    await refreshJobCatalog(
      store,
      'owner/jobs',
      tokens(),
      new Date(at),
      activate,
    );
    return store.rows.get(id)!;
  };
  const first = await refresh('v1', '2026-10-27T12:00:00.000Z');
  expect(first.activationFloor).toBe('2026-10-27T12:00:00.000Z');
  // An unchanged definition keeps its original floor.
  expect(
    (await refresh('v1', '2026-10-27T12:05:00.000Z')).activationFloor,
  ).toBe('2026-10-27T12:00:00.000Z');
  const changed = await refresh('v2', '2026-10-27T12:10:00.000Z');
  expect(changed.definition?.digest).not.toBe(first.definition?.digest);
  expect(changed).toMatchObject({
    enabled: true,
    enabledBy: 'svc:scheduler',
    activationFloor: '2026-10-27T12:10:00.000Z',
  });

  const operator = new RepositoryJobs({
    store,
    runtime: {} as never,
    profiles: () => [],
    granted: () => true,
    now: () => new Date('2026-10-27T12:12:00.000Z'),
  });
  await operator.enable(id, changed.definition!.digest, 'user:joe', false);
  const vetoed = await refresh('v3', '2026-10-27T12:15:00.000Z');
  expect(vetoed).toMatchObject({ enabled: false, vetoedBy: 'user:joe' });
  // An explicit enable clears the veto; later merges activate again.
  vi.stubGlobal('fetch', github({}));
  const profiled = new RepositoryJobs({
    ...operator.deps,
    profiles: () => [
      {
        name: 'audit',
        repositories: ['owner/jobs'],
        principals: ['user:joe'],
        allocation,
        inputSets: [{}],
      },
    ],
  });
  await profiled.enable(id, vetoed.definition!.digest, 'user:joe', true);
  expect(store.rows.get(id)).toMatchObject({ enabled: true, vetoedBy: null });
  expect(await refresh('v4', '2026-10-27T12:20:00.000Z')).toMatchObject({
    enabled: true,
    enabledBy: 'svc:scheduler',
    activationFloor: '2026-10-27T12:20:00.000Z',
  });
});

it('leaves invalid and unauthorized definitions visible and disabled', async () => {
  const store = new MemoryJobStore();
  vi.stubGlobal(
    'fetch',
    github({
      'owner/jobs': {
        audit: catalogFiles('Unapproved inputs', { scope: 'all' }),
        broken: { manifest: 'version: [', recipe: 'title: x' },
      },
    }),
  );
  await refreshJobCatalog(
    store,
    'owner/jobs',
    tokens(),
    new Date(),
    automation(store),
  );
  const unauthorized = store.rows.get(jobKey('owner/jobs', 'audit'));
  expect(unauthorized?.definition).toBeDefined();
  expect(unauthorized).toMatchObject({ enabled: false, vetoedBy: null });
  expect(unauthorized?.enabledBy).toBeUndefined();
  const invalid = store.rows.get(jobKey('owner/jobs', 'broken'));
  expect(invalid?.error).toBeTruthy();
  expect(invalid?.enabled).toBe(false);
  // A profile that does not admit the scheduler never activates automatically.
  vi.stubGlobal('fetch', github({ 'owner/jobs': { audit: catalogFiles() } }));
  await refreshJobCatalog(
    store,
    'owner/jobs',
    tokens(),
    new Date(),
    automation(store, ['user:joe']),
  );
  expect(store.rows.get(jobKey('owner/jobs', 'audit'))?.enabled).toBe(false);
});

it('re-attributes an unchanged job to the moved automation principal at its original floor', async () => {
  const store = new MemoryJobStore();
  const id = jobKey('owner/jobs', 'audit');
  let scheduler = 'svc:telemetry-writer';
  let principals = ['user:joe', scheduler];
  const jobs = new RepositoryJobs({
    store,
    runtime: {} as never,
    profiles: () => [
      {
        name: 'audit',
        repositories: ['owner/jobs'],
        principals,
        allocation,
        inputSets: [{}],
      },
    ],
    granted: () => true,
    automationPrincipal: () => scheduler,
    now: () => new Date(),
  });
  const refresh = async (at: string) => {
    vi.stubGlobal('fetch', github({ 'owner/jobs': { audit: catalogFiles() } }));
    await refreshJobCatalog(
      store,
      'owner/jobs',
      tokens(),
      new Date(at),
      (definition) => jobs.automaticActivation(definition),
      (principal, definition) => jobs.authorizes(definition, principal),
    );
    return store.rows.get(id)!;
  };
  expect(await refresh('2026-10-27T12:00:00.000Z')).toMatchObject({
    enabled: true,
    enabledBy: 'svc:telemetry-writer',
    activationFloor: '2026-10-27T12:00:00.000Z',
  });
  // #3217: the profile and the goose work.cron grant move to the scheduler.
  scheduler = 'svc:job-scheduler';
  principals = ['user:joe', scheduler];
  expect(await refresh('2026-10-27T12:05:00.000Z')).toMatchObject({
    enabled: true,
    enabledBy: 'svc:job-scheduler',
    activationFloor: '2026-10-27T12:00:00.000Z',
  });
  // A still-authorized principal is never replaced.
  scheduler = 'svc:other';
  principals = ['user:joe', 'svc:job-scheduler', scheduler];
  expect((await refresh('2026-10-27T12:10:00.000Z')).enabledBy).toBe(
    'svc:job-scheduler',
  );
  // When the profile no longer admits automation, the record is left for an
  // operator; admission keeps failing closed under the stale principal.
  principals = ['user:joe'];
  expect(await refresh('2026-10-27T12:15:00.000Z')).toMatchObject({
    enabled: true,
    enabledBy: 'svc:job-scheduler',
  });
});

it('refreshes oldest repositories first within a bounded batch and advances on the next tick', async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-27T12:00:00Z'));
  const now = Date.now();
  const store = new MemoryJobStore();
  const repositories = Array.from({ length: 6 }, (_, i) => `owner/repo${i}`);
  // repo5 has never been refreshed; repo0 is the most recent. A tie
  // between equally old sources falls back to repository name.
  for (let i = 0; i < 5; i++)
    store.sources.set(
      `owner/repo${i}`,
      new Date(now - (i + 1) * 60_000).toISOString(),
    );
  const requested: string[] = [];
  let active = 0;
  let peak = 0;
  const slow = () => ({
    tokenFor: async (repository: string) => {
      requested.push(repository);
      active++;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 19_000));
      active--;
      return 'fixture';
    },
  });
  vi.stubGlobal(
    'fetch',
    github(
      Object.fromEntries(
        repositories.map((repository) => [
          repository,
          { audit: catalogFiles() },
        ]),
      ),
    ),
  );
  const first = refreshJobCatalogs(
    store,
    repositories,
    slow,
    now + 35_000,
    () => undefined,
  );
  await vi.advanceTimersByTimeAsync(19_000);
  await first;
  expect(requested).toEqual([
    'owner/repo5',
    'owner/repo4',
    'owner/repo3',
    'owner/repo2',
  ]);
  expect(peak).toBe(4);
  expect(Date.now()).toBeLessThan(now + 30_000);
  const next = refreshJobCatalogs(
    store,
    repositories,
    slow,
    Date.now() + 35_000,
    () => undefined,
  );
  await vi.advanceTimersByTimeAsync(19_000);
  await next;
  expect(requested.slice(4)).toEqual([
    'owner/repo1',
    'owner/repo0',
    'owner/repo2',
    'owner/repo3',
  ]);
});

it('reads and writes the jobs of one repository side by side, eight at most', async () => {
  let active = 0;
  let peak = 0;
  const together = async <T>(work: () => Promise<T>): Promise<T> => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 1));
    return work().finally(() => active--);
  };
  class SlowStore extends MemoryJobStore {
    override mutate(...args: Parameters<MemoryJobStore['mutate']>) {
      return together(() => super.mutate(...args));
    }
  }
  const names = Array.from({ length: 12 }, (_, i) => `job-${i}`);
  const fetchStub = github({
    'owner/repo': Object.fromEntries(
      names.map((name) => [name, catalogFiles()]),
    ),
  });
  vi.stubGlobal('fetch', (url: string) => together(() => fetchStub(url)));
  const store = new SlowStore();
  const refresh = () =>
    refreshJobCatalog(
      store,
      'owner/repo',
      tokens(),
      new Date(),
      () => undefined,
    );
  await refresh();
  expect(peak).toBe(8);
  expect([...store.rows.values()].map((row) => row.name).sort()).toEqual(
    [...names].sort(),
  );
  // One failed write still lets the others settle before the refresh fails.
  const mutate = vi
    .spyOn(store, 'mutate')
    .mockRejectedValueOnce(new Error('store unavailable'));
  await expect(refresh()).rejects.toThrow('store unavailable');
  expect(active).toBe(0);
  expect(mutate).toHaveBeenCalledTimes(names.length * 2);
  expect(
    [...store.rows.values()].every(
      (row) => !row.enabled && row.error === 'Source refresh failed',
    ),
  ).toBe(true);
});

it('leaves no new job enabled when a write beside it fails', async () => {
  const store = new MemoryJobStore();
  vi.stubGlobal(
    'fetch',
    github({
      'owner/repo': { first: catalogFiles(), second: catalogFiles() },
    }),
  );
  const refresh = () =>
    refreshJobCatalog(
      store,
      'owner/repo',
      tokens(),
      new Date(),
      () => 'user:joe',
    );
  vi.spyOn(store, 'mutate').mockRejectedValueOnce(
    new Error('store unavailable'),
  );
  await expect(refresh()).rejects.toThrow('store unavailable');
  expect([...store.rows.values()]).toMatchObject([
    { name: 'second', enabled: false, error: 'Source refresh failed' },
  ]);
  await refresh();
  expect([...store.rows.values()].map((row) => row.enabled)).toEqual([
    true,
    true,
  ]);
});

it('disables stored jobs when a job directory has an invalid name', async () => {
  const store = new MemoryJobStore();
  const refresh = (jobs: Parameters<typeof github>[0][string]) => {
    vi.stubGlobal('fetch', github({ 'owner/repo': jobs }));
    return refreshJobCatalog(
      store,
      'owner/repo',
      tokens(),
      new Date(),
      () => 'user:joe',
    );
  };
  await refresh({ audit: catalogFiles() });
  expect([...store.rows.values()]).toMatchObject([{ enabled: true }]);
  await expect(
    refresh({ 'Not Valid': catalogFiles(), audit: catalogFiles() }),
  ).rejects.toThrow();
  expect([...store.rows.values()]).toMatchObject([
    { name: 'audit', enabled: false, error: 'Source refresh failed' },
  ]);
});

it('names the enabled repositories a tick had no time to refresh', async () => {
  const warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
  const store = new MemoryJobStore();
  const id = jobKey('owner/enabled', 'audit');
  store.rows.set(id, {
    id,
    repository: 'owner/enabled',
    name: 'audit',
    enabled: true,
    refreshedAt: '2026-10-27T11:00:00.000Z',
  });
  const refresh = (repositories: string[], rows: MemoryJobStore) =>
    refreshJobCatalogs(
      rows,
      repositories,
      tokens,
      Date.now() + 20_000,
      () => undefined,
    );
  await refresh(['owner/enabled', 'owner/other'], store);
  expect(store.sources.size).toBe(0);
  expect(warn).toHaveBeenCalledExactlyOnceWith(
    expect.stringContaining('out of time'),
    'owner/enabled',
  );
  // Undiscovered repositories can wait for a later tick without a warning.
  await refresh(['owner/other'], new MemoryJobStore());
  expect(warn).toHaveBeenCalledOnce();
});

it('refreshes repositories with enabled jobs first and keeps stored repositories current', async () => {
  const store = new MemoryJobStore();
  const id = jobKey('owner/enabled', 'audit');
  const { manifest, recipe } = catalogFiles();
  store.rows.set(id, {
    id,
    repository: 'owner/enabled',
    name: 'audit',
    enabled: true,
    definition: parseJobDefinition(
      'owner/enabled',
      'a'.repeat(40),
      'audit',
      manifest,
      recipe,
    ),
    refreshedAt: '2026-10-27T11:00:00.000Z',
  });
  const dropped = jobKey('owner/dropped', 'audit');
  store.rows.set(dropped, {
    ...store.rows.get(id)!,
    id: dropped,
    repository: 'owner/dropped',
    enabled: false,
  });
  store.sources.set('owner/enabled', '2026-10-27T11:59:00.000Z');
  store.sources.set('owner/dropped', '2026-10-27T11:00:00.000Z');
  const order: string[] = [];
  const requested: string[] = [];
  vi.stubGlobal(
    'fetch',
    github({ 'owner/enabled': { audit: catalogFiles() } }, requested),
  );
  await refreshJobCatalogs(
    store,
    ['owner/a', 'owner/b', 'owner/c', 'owner/d', 'owner/enabled'],
    () => ({
      tokenFor: async (repository: string) => {
        order.push(repository);
        return 'fixture';
      },
    }),
    Date.now() + 45_000,
    automation(store),
  );
  // The recently refreshed enabled repository still leads the first batch.
  expect(order[0]).toBe('owner/enabled');
  expect(order).toHaveLength(6);
  // A repository outside the configured list with stored jobs is refreshed,
  // so its removed definition stops admission.
  expect(store.rows.get(dropped)).toMatchObject({
    enabled: false,
    error: 'Definition removed',
  });
});

it('records a failed refresh and disables admission until a successful one', async () => {
  const store = new MemoryJobStore();
  const id = jobKey('owner/jobs', 'audit');
  vi.stubGlobal('fetch', github({ 'owner/jobs': { audit: catalogFiles() } }));
  await refreshJobCatalog(
    store,
    'owner/jobs',
    tokens(),
    new Date(),
    automation(store),
  );
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('Unavailable', { status: 503 })),
  );
  await expect(
    refreshJobCatalog(
      store,
      'owner/jobs',
      tokens(),
      new Date(),
      automation(store),
    ),
  ).rejects.toThrow('Catalog source HTTP 503');
  expect(store.rows.get(id)).toMatchObject({
    enabled: false,
    error: 'Source refresh failed',
  });
  expect(store.sources.has('owner/jobs')).toBe(true);
  vi.stubGlobal('fetch', github({ 'owner/jobs': { audit: catalogFiles() } }));
  await refreshJobCatalog(
    store,
    'owner/jobs',
    tokens(),
    new Date(),
    automation(store),
  );
  expect(store.rows.get(id)).toMatchObject({ enabled: true });
  expect(store.rows.get(id)?.error).toBeUndefined();
});

it.each(['success', 'removal', 'failure'] as const)(
  'preserves a newer reviewed catalog when an older refresh finishes with %s',
  async (outcome) => {
    const repository = 'owner/repo';
    const id = jobKey(repository, 'audit');
    const { manifest, recipe } = catalogFiles();
    const store = new MemoryJobStore();
    store.rows.set(id, {
      id,
      repository,
      name: 'audit',
      enabled: true,
      definition: parseJobDefinition(
        repository,
        'a'.repeat(40),
        'audit',
        manifest,
        recipe,
      ),
      refreshedAt: '2026-10-27T11:59:00.000Z',
    });
    const source = github({ [repository]: { audit: catalogFiles() } });
    let releaseOlder!: () => void;
    let olderWaiting = false;
    const olderRead = new Promise<void>((resolve) => {
      releaseOlder = resolve;
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: RequestInit) => {
        const older =
          new Headers(init.headers).get('Authorization') === 'Bearer older';
        if (url.includes('commits/'))
          return Response.json({
            sha: (older ? 'a' : 'b').repeat(40),
            commit: { tree: { sha: 'root' } },
          });
        if (older && url.includes('git/trees/jobs')) {
          olderWaiting = true;
          await olderRead;
          if (outcome === 'failure')
            return new Response('Unavailable', { status: 503 });
          if (outcome === 'removal') return Response.json({ tree: [] });
        }
        return source(url);
      }),
    );
    const older = refreshJobCatalog(
      store,
      repository,
      { tokenFor: async () => 'older' },
      new Date('2026-10-27T12:00:00.000Z'),
      () => undefined,
    );
    await vi.waitFor(() => expect(olderWaiting).toBe(true));
    await refreshJobCatalog(
      store,
      repository,
      { tokenFor: async () => 'newer' },
      new Date('2026-10-27T12:00:01.000Z'),
      () => undefined,
    );
    // An operator can review and enable the newer result before the older
    // request resumes; neither old source nor old errors may undo that state.
    await store.mutate(id, undefined, (job) => ({
      job: { ...job!, enabled: true, enabledBy: 'user:joe' },
    }));
    const reviewed = structuredClone(store.rows.get(id));
    releaseOlder();
    const error = await older.then(
      () => undefined,
      (reason: Error) => reason.message,
    );
    expect(error).toBe(
      outcome === 'failure' ? 'Catalog source HTTP 503' : undefined,
    );
    expect(store.rows.get(id)).toEqual(reviewed);
    expect(store.rows.get(id)?.definition?.revision).toBe('b'.repeat(40));
    expect(store.rows.get(id)?.enabled).toBe(true);
  },
);

it('refreshes a repository with more than the former 50-job cap', async () => {
  const store = new MemoryJobStore();
  const jobs = Object.fromEntries(
    Array.from({ length: 60 }, (_, index) => [`job-${index}`, catalogFiles()]),
  );
  vi.stubGlobal('fetch', github({ 'owner/jobs': jobs }));
  await refreshJobCatalog(
    store,
    'owner/jobs',
    tokens(),
    new Date(),
    automation(store),
  );
  expect(store.rows.size).toBe(60);
  expect([...store.rows.values()].every((row) => row.definition)).toBe(true);
});

it('activates a built-in job from its manifest alone', async () => {
  const store = new MemoryJobStore();
  vi.stubGlobal(
    'fetch',
    github({
      'owner/jobs': {
        ci: {
          manifest: stringify({
            version: 1,
            uses: 'ci-times',
            with: { workflows: 'ci.yml' },
          }),
        },
        broken: { manifest: stringify({ version: 1, uses: 'nope' }) },
      },
    }),
  );
  await refreshJobCatalogs(
    store,
    ['owner/jobs'],
    tokens,
    Date.now() + 45_000,
    () => 'svc:scheduler',
  );
  expect(store.rows.get(jobKey('owner/jobs', 'ci'))).toMatchObject({
    enabled: true,
    definition: { builtin: 'ci-times', name: 'ci' },
  });
  expect(store.rows.get(jobKey('owner/jobs', 'broken'))).toMatchObject({
    enabled: false,
    error: expect.stringContaining('Unknown built-in job "nope"'),
  });
});
