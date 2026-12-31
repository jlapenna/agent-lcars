// @vitest-environment node

import { readFileSync } from 'node:fs';
import path from 'node:path';

import type { Run } from '@agent-lcars/orchestrator';
import { beforeEach, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { jobProfileSchema } from './repository-job-definition';
import { hashRunToken } from './run-token';
import { createRunsHandler, type RunsContext } from './runs-router';

const mocks = vi.hoisted(() => ({ jobs: vi.fn() }));
vi.mock('./repository-jobs-runtime', () => ({ repositoryJobs: mocks.jobs }));
const workId = '01JOBS00000000000000000000';
const runId = `work:${workId}/r1`;
const now = new Date('2026-11-04T00:00:00Z');
let run: Run;
const authorize = vi.fn();
const credential = vi.fn();
const appToken = vi.fn();
const readOccurrence = vi.fn();
let context: RunsContext;
beforeEach(() => {
  vi.resetAllMocks();
  run = {
    runId,
    task: { workId },
    pipeline: 'goose',
    state: 'running',
    params: { jobOccurrence: 'b'.repeat(64) },
    leaseExpiresAt: '2026-11-04T01:00:00Z',
    queue: { tokenHash: hashRunToken('fixture-run-token') },
  } as Run;
  readOccurrence.mockResolvedValue({
    workId,
    definition: { repository: 'jlapenna/dev' },
    profile: {
      name: 'personal',
      credentialSet: { name: 'personal', revision: 1 },
    },
    secretSnapshot: {
      credentialSet: { name: 'personal', revision: 1 },
      versions: { 'github-jlapenna': '1' },
    },
  });
  authorize.mockReturnValue({
    credentialSet: { name: 'personal', revision: 1 },
    gitIdentity: { name: 'Joe LaPenna', email: 'joe@example.invalid' },
  });
  credential.mockResolvedValue({
    token: 'fixture-user-token',
    login: 'jlapenna',
    expiresAt: null,
    refreshAt: '2026-11-04T00:05:00Z',
  });
  mocks.jobs.mockReturnValue({
    deps: { store: { readOccurrence } },
    authorizeOccurrence: authorize,
  });
  context = {
    bearerToken: 'fixture-run-token',
    store: {
      readRun: async () => run,
      readTask: async () => ({
        task: { work: { spec: { target: { repo: 'jlapenna/dev' } } } },
      }),
    },
    now: () => now,
    checkoutTokens: { expiringTokenFor: appToken },
    jobCredentials: {
      refused: vi.fn(async () => undefined),
      github: credential,
      deliver: vi.fn(async () => ({ environment: {}, files: {} })),
    },
  } as unknown as RunsContext;
});
async function request(path = 'checkout-token') {
  const { response } = await createRunsHandler().handle(
    new Request(
      `https://console.test/api/work/v1/runs/${encodeURIComponent(runId)}/${path}`,
    ),
    { prefix: '/api/work/v1', context },
  );
  return { status: response!.status, body: await response!.json() };
}
it('vends the authorized occurrence identity to both runner credential consumers', async () => {
  const response = await request();
  expect(response.status).toBe(200);
  expect(response.body).toMatchObject({
    token: 'fixture-user-token',
    expiresAt: null,
    identity: {
      login: 'jlapenna',
      git: { name: 'Joe LaPenna', email: 'joe@example.invalid' },
    },
  });
  expect(credential).toHaveBeenCalledExactlyOnceWith(
    await readOccurrence(),
    (await readOccurrence()).secretSnapshot,
  );
  expect(appToken).not.toHaveBeenCalled();
});
it.each([
  'foreign-occurrence',
  'revoked-profile',
  'invalid-run-token',
  'expired-credential',
])('refuses %s without a bot fallback', async (failure) => {
  if (failure === 'foreign-occurrence')
    readOccurrence.mockResolvedValue({
      workId: 'foreign',
      definition: { repository: 'jlapenna/dev' },
    });
  if (failure === 'revoked-profile')
    authorize.mockImplementation(() => {
      throw new Error('Reserved execution profile changed');
    });
  if (failure === 'invalid-run-token') context.bearerToken = 'wrong';
  if (failure === 'expired-credential')
    credential.mockRejectedValue(new Error('fixture-private-error'));
  const response = await request();
  expect(response.status).toBe(
    failure === 'invalid-run-token'
      ? 401
      : failure === 'expired-credential'
        ? 409
        : 403,
  );
  expect(appToken).not.toHaveBeenCalled();
  expect(JSON.stringify(response.body)).not.toContain('fixture-private-error');
  expect(credential).toHaveBeenCalledTimes(
    failure === 'expired-credential' ? 1 : 0,
  );
  expect(context.jobCredentials?.refused).toHaveBeenCalledTimes(
    failure === 'expired-credential' ? 1 : 0,
  );
});
it.each(['checkout-token', 'job-secrets', 'codex-auth'])(
  'checks the running provider on %s before credential delivery',
  async (path) => {
    run.pipeline = 'codex';
    authorize.mockImplementation(() => {
      throw new Error('revoked');
    });
    expect((await request(path)).status).toBe(403);
    expect(authorize).toHaveBeenCalledExactlyOnceWith(
      await readOccurrence(),
      'codex',
    );
    expect(credential).not.toHaveBeenCalled();
    expect(context.jobCredentials?.deliver).not.toHaveBeenCalled();
  },
);

it('keeps ordinary Goose profiles on installation credentials', async () => {
  authorize.mockReturnValue({ name: 'repository' });
  appToken.mockResolvedValue({
    token: 'fixture-app-token',
    expiresAt: '2026-11-04T01:00:00Z',
  });
  const response = await request();
  expect(response.status).toBe(200);
  expect(response.body.token).toBe('fixture-app-token');
  expect(response.body.identity).toBeUndefined();
  expect(credential).not.toHaveBeenCalled();
});

it('uses leased Codex auth for the deployed eval profile with repository App checkout and only its Garage rclone file', async () => {
  const config = parseYaml(
    readFileSync(
      path.join(import.meta.dirname, '../../apphosting.yaml'),
      'utf8',
    ),
  ) as { env: { variable: string; value?: string }[] };
  const profiles = JSON.parse(
    config.env.find((entry) => entry.variable === 'AGENT_LCARS_JOB_PROFILES')!
      .value!,
  ) as { name: string }[];
  const profile = jobProfileSchema.parse(
    profiles.find((entry) => entry.name === 'skill-evals'),
  );
  run.params = { ...run.params, providerAuth: profile.providerAuth };
  authorize.mockReturnValue(profile);
  readOccurrence.mockResolvedValue({
    workId,
    definition: { repository: 'jlapenna/agent-lcars', name: 'skill-evals' },
    profile,
    secretSnapshot: {
      credentialSet: { name: 'skill-evals', revision: 2 },
      versions: { 'skill-evals-garage-rclone': '1' },
    },
  });
  expect(profile.credentialSet).toEqual({ name: 'skill-evals', revision: 2 });
  // The set has no GitHub binding, so checkout keeps the repository App.
  credential.mockResolvedValue(undefined);
  context.jobCredentials!.deliver = vi.fn(async () => ({
    environment: {},
    files: { 'garage-rclone': 'fixture-rclone-profile' },
  }));
  context.store.readTask = vi.fn(async () => ({
    task: { work: { spec: { target: { repo: 'jlapenna/agent-lcars' } } } },
  })) as typeof context.store.readTask;
  const reserve = vi.fn(async () => ({
    refused: true,
    reason: 'credential-operation-pending',
  }));
  context.store.transactRun = reserve;
  appToken.mockResolvedValue({
    token: 'fixture-app-token',
    expiresAt: '2026-11-04T01:00:00Z',
  });

  const delivered = await request('job-secrets');
  expect(delivered.status).toBe(200);
  expect(delivered.body).toEqual({
    environment: {},
    files: { 'garage-rclone': 'fixture-rclone-profile' },
  });
  expect(context.jobCredentials!.deliver).toHaveBeenCalledTimes(1);
  const checkout = await request();
  expect(checkout.status).toBe(200);
  expect(checkout.body.token).toBe('fixture-app-token');
  expect(checkout.body.identity).toBeUndefined();
  expect(appToken).toHaveBeenCalledExactlyOnceWith('jlapenna/agent-lcars');
  // A controlled refusal proves the real deployed profile reaches the shared
  // lease broker, without issuing credentials or performing provider work.
  const provider = await request('codex-auth');
  expect(provider.status).toBe(409);
  expect(reserve).toHaveBeenCalledTimes(1);
});

it.each([
  'ordinary',
  'forged-provider',
  'foreign-occurrence',
  'revoked-profile',
])(
  'refuses Codex auth for %s recipes before any credential store IO',
  async (failure) => {
    const read = vi.fn();
    context.codexAuth = { read } as unknown as RunsContext['codexAuth'];
    if (failure !== 'ordinary')
      run.params = { ...run.params, providerAuth: 'codex' };
    if (failure === 'foreign-occurrence')
      readOccurrence.mockResolvedValue({
        workId: 'foreign',
        definition: { repository: 'jlapenna/dev' },
      });
    if (failure === 'revoked-profile')
      authorize.mockImplementation(() => {
        throw new Error('revoked');
      });
    const response = await request('codex-auth');
    expect(response.status).toBe(failure === 'ordinary' ? 401 : 403);
    expect(read).not.toHaveBeenCalled();
  },
);

it('authorizes a Codex-enabled recipe before entering the existing lease broker', async () => {
  run.params = { ...run.params, providerAuth: 'codex' };
  authorize.mockReturnValue({ name: 'skill-evals', providerAuth: 'codex' });
  // A deliberate controlled broker refusal proves the request reached the
  // broker only after exact profile authorization; it vends no credentials.
  const reserve = vi.fn(async () => ({
    refused: true,
    reason: 'credential-operation-pending',
  }));
  context.store = {
    ...context.store,
    transactRun: reserve,
  } as unknown as RunsContext['store'];
  const response = await request('codex-auth');
  expect(response.status).toBe(409);
  expect(authorize).toHaveBeenCalled();
  expect(reserve).toHaveBeenCalled();
});

it('delivers job secrets to native harness jobs with jobOccurrence and refuses non-job coding runs', async () => {
  run.pipeline = 'codex';
  run.params = { mode: 'implement', jobOccurrence: 'b'.repeat(64) };
  authorize.mockReturnValue({
    name: 'artifacts-profile',
    credentialSet: { name: 'job-artifacts', revision: 1 },
  });
  context.jobCredentials!.deliver = vi.fn(async () => ({
    environment: { OUTLINE_AGENT_API_KEY: 'fixture-outline-key' },
    files: { 'garage-rclone': 'fixture-rclone-profile' },
  }));
  context.store.readTask = vi.fn(async () => ({
    task: { work: { spec: { target: { repo: 'jlapenna/dev' } } } },
  })) as typeof context.store.readTask;

  const allowed = await request('job-secrets');
  expect(allowed.status).toBe(200);
  expect(allowed.body).toEqual({
    environment: { OUTLINE_AGENT_API_KEY: 'fixture-outline-key' },
    files: { 'garage-rclone': 'fixture-rclone-profile' },
  });

  run.params = { mode: 'implement' };
  const refused = await request('job-secrets');
  expect(refused.status).toBe(403);
});

it('appends Outline artifact instructions to served Goose recipe briefs when provisioned', async () => {
  authorize.mockReturnValue({
    name: 'outline-profile',
    credentialSet: { name: 'outline-set', revision: 1 },
  });
  readOccurrence.mockResolvedValue({
    id: 'b'.repeat(64),
    workId,
    definition: {
      repository: 'jlapenna/dev',
      name: 'weekly-audit',
      revision: 'a'.repeat(40),
      digest: 'c'.repeat(64),
      job: { inputs: {} },
      parameters: [],
      recipeText: [
        'version: 1.0.0',
        'title: Weekly audit',
        'description: Audit',
        'instructions: Inspect repo.',
        'parameters:',
        '  - key: baseline',
        '    description: prior',
        '    input_type: string',
        '    requirement: required',
        'prompt: Check {{ baseline }}',
      ].join('\n'),
    },
    profile: {
      name: 'outline-profile',
      credentialSet: { name: 'outline-set', revision: 1 },
    },
    parameters: {},
  });
  context.jobCredentials!.readSet = vi.fn(async () => ({
    name: 'outline-set',
    revision: 1,
    environment: { OUTLINE_AGENT_API_KEY: 'outline-agent-api-key' },
    files: {},
  }));

  const response = await request('recipe');
  expect(response.status).toBe(200);
  expect(response.body.fileRecipeText).toContain('## Artifact outputs');
  expect(response.body.fileRecipeText).toContain(
    'lcars artifact publish outline',
  );
  expect(response.body.definition.recipeText).toContain(
    'lcars artifact publish outline',
  );
});

it('gives a read-only profile only the read-only App token', async () => {
  authorize.mockReturnValue({ readOnly: true });
  const readToken = vi.fn(async () => ({
    token: 'fixture-read-token',
    expiresAt: '2026-11-04T01:00:00Z',
  }));
  // Without the read-only provider the run gets no token, never a writer.
  expect((await request()).status).toBe(409);
  context.readOnlyCheckoutTokens = {
    expiringTokenFor: readToken,
  } as unknown as NonNullable<RunsContext['readOnlyCheckoutTokens']>;
  expect((await request()).body).toMatchObject({ token: 'fixture-read-token' });
  expect(readToken).toHaveBeenCalledExactlyOnceWith('jlapenna/dev');
  expect(appToken).not.toHaveBeenCalled();
});

it('refuses a read-only job that starts an agent, before any admission', async () => {
  const agents = vi.fn();
  const admit = vi.fn();
  Object.assign(context, {
    agents: new Proxy({}, { get: () => agents }),
    orchestrator: { request: admit },
  });
  const invoke = async () => {
    const { response } = await createRunsHandler().handle(
      new Request(
        `https://console.test/api/work/v1/runs/${encodeURIComponent(runId)}/agents/jlapenna/homelab/investigator`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ requestId: 'x', message: 'Why?' }),
        },
      ),
      { prefix: '/api/work/v1', context },
    );
    return { status: response!.status, body: await response!.json() };
  };
  authorize.mockReturnValue({ readOnly: true });
  expect(await invoke()).toMatchObject({
    status: 403,
    body: { message: 'A read-only job may not start an agent' },
  });
  expect(agents).not.toHaveBeenCalled();
  expect(admit).not.toHaveBeenCalled();
  // Any other job profile still reaches the agent's own admission.
  authorize.mockReturnValue({});
  await invoke();
  expect(agents).toHaveBeenCalled();
});
