import { expect, it, vi } from 'vitest';

import { agentDirectory } from '../app/work/workflows/directory';
import type { WorkPrincipal } from './work-auth';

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
