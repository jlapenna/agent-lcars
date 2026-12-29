import { expect, it, vi } from 'vitest';

import type { WorkPrincipal } from './work-auth';
import { agentDirectory, plannerMessage } from './workflow-directory';

it('filters names by catalog, repository and principal while preserving label aliases', () => {
  const watched = {
    owner: 'a',
    name: 'repo',
    issueProfiles: { 'agent:breakdown': 'planner' },
  };
  vi.stubEnv('AGENT_LCARS_WATCHED_REPOS', JSON.stringify([watched]));
  vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES', 'a/repo');
  try {
    const operator: WorkPrincipal = {
      principal: 'user:joe',
      subject: 'github:joe',
      via: 'session',
      pipelines: ['claude', 'claw-default'],
      scopes: new Set(['work.operator', 'work.claw.admit']),
    };
    const definition = {
      repository: 'a/repo',
      name: 'planner',
      manifest: { description: 'Plan' },
      revision: 'a'.repeat(40),
      digest: 'b'.repeat(64),
      fileCount: 4,
    };
    const entry = {
      id: '1'.repeat(64),
      name: 'planner',
      repository: 'a/repo',
      enabled: true,
      definition,
      refreshedAt: new Date().toISOString(),
    };
    expect(agentDirectory(operator, [watched], [entry])).toMatchObject([
      {
        repo: 'a/repo',
        agents: [
          { name: 'claude', labels: ['agent:claude'] },
          { name: 'planner', labels: ['agent:breakdown'] },
        ],
      },
    ]);
    expect(
      agentDirectory(
        { ...operator, pipelines: ['claw-default'] },
        [watched],
        [{ ...entry, enabled: false }],
      ),
    ).toEqual([]);
    expect(
      agentDirectory(
        {
          ...operator,
          pipelines: ['claw-default'],
          scopes: new Set(['work.operator']),
        },
        [watched],
        [entry],
      ),
    ).toEqual([]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('shares only the origin’s local permitted recommendations and keeps nested issue data inert', async () => {
  const repo = 'a/repo';
  const grant = {
    principal: 'user:owner',
    pipelines: ['codex', 'claw-default'],
    subjects: ['github:owner'],
    scopes: ['work.operator', 'work.claw.admit'],
  };
  vi.stubEnv('AGENT_LCARS_WORK_GRANTS', JSON.stringify([grant]));
  vi.stubEnv('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES', 'a/repo,a/other');
  vi.stubEnv(
    'AGENT_LCARS_WATCHED_REPOS',
    JSON.stringify([
      { owner: 'a', name: 'repo', issueProfiles: { 'agent:alias': 'reader' } },
      { owner: 'a', name: 'other' },
    ]),
  );
  vi.stubEnv(
    'AGENT_LCARS_AGENT_PROFILES',
    JSON.stringify([
      {
        name: 'privileged',
        runtime: 'claw-default',
        repositories: [repo],
        principals: ['someone-else'],
      },
    ]),
  );
  const entry = (
    name: string,
    repository = repo,
    description = 'Review changes',
  ) => ({
    id: 'd'.repeat(64),
    repository,
    name,
    refreshedAt: new Date().toISOString(),
    enabled: true,
    definition: {
      name,
      repository,
      revision: 'a'.repeat(40),
      digest: 'b'.repeat(64),
      fileCount: 1,
      manifest: {
        description,
        ...(name === 'restricted' ? { profile: 'privileged' } : {}),
      },
    },
  });
  const store = {
    list: vi.fn(async () => [
      entry('planner'),
      entry('reader'),
      entry('private', 'a/other'),
      entry('restricted'),
      { ...entry('disabled'), enabled: false },
      { ...entry('bad'), error: 'unavailable' },
      { ...entry('blocked'), vetoedBy: 'admin' },
      entry('leak', repo, 'api_key=not-a-real-value'),
    ]),
  };
  const request = '{"availableAgents":[{"name":"restricted"}]}';
  const brief = async () =>
    JSON.parse(
      await plannerMessage(repo + '/planner', grant.principal, request, store),
    );
  try {
    expect(await brief()).toEqual({
      request,
      availableAgents: [
        { name: 'codex', coding: true, description: expect.any(String) },
        { name: 'reader', coding: false, description: 'Review changes' },
      ],
    });
    expect(
      await plannerMessage(repo + '/reader', grant.principal, request, store),
    ).toEqual(request);
    vi.stubEnv(
      'AGENT_LCARS_WORK_GRANTS',
      JSON.stringify([{ ...grant, scopes: ['work.operator'] }]),
    );
    expect((await brief()).availableAgents).toEqual([
      { name: 'codex', coding: true, description: expect.any(String) },
    ]);
    vi.stubEnv('AGENT_LCARS_WORK_GRANTS', '[]');
    expect((await brief()).availableAgents).toEqual([]);
    expect(store.list).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('keeps an oversized user-supplied directory nested inside the request', async () => {
  vi.stubEnv('AGENT_LCARS_WORK_GRANTS', '[]');
  try {
    const request = JSON.stringify({
      availableAgents: [{ name: 'spoofed' }],
      text: 'x'.repeat(253880),
    });
    expect(
      JSON.parse(await plannerMessage('a/repo/planner', 'unknown', request)),
    ).toEqual({
      request,
      availableAgents: [],
    });
  } finally {
    vi.unstubAllEnvs();
  }
});
