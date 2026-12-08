import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  AUDITED_APPS,
  auditApp,
  auditApps,
} from '../verify-app-registrations.mjs';

const permissions = { contents: 'write', metadata: 'read' };
const expected = {
  key: 'fleet',
  slug: 'example-app',
  clientId: 'Iv1.example',
  owner: { login: 'example', type: 'User' },
  permissions,
  installations: [
    { id: 1, account: 'example', repositorySelection: 'all' },
    {
      id: 2,
      account: 'example-org',
      repositorySelection: 'selected',
      repositories: ['example-org/one'],
    },
  ],
};
const fleetRepositories = ['example/project', 'example-org/one'];

function fixture(overrides: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const responses: Record<string, unknown> = {
    'GET /app': {
      slug: 'example-app',
      client_id: 'Iv1.example',
      owner: { login: 'example', type: 'User' },
      permissions,
    },
    'GET /app/installations?per_page=100&page=1': [
      {
        id: 1,
        account: { login: 'example' },
        repository_selection: 'all',
        permissions,
      },
      {
        id: 2,
        account: { login: 'example-org' },
        repository_selection: 'selected',
        permissions,
      },
    ],
    'POST /app/installations/2/access_tokens': { token: 'installation-token' },
    'GET /installation/repositories?per_page=100&page=1': {
      repositories: [{ full_name: 'example-org/one' }],
    },
    'DELETE /installation/token': null,
    'GET /repos/example/project/installation': { id: 1 },
    'GET /repos/example-org/one/installation': { id: 2 },
    ...overrides,
  };
  const github = async (path: string, token: string, method = 'GET') => {
    calls.push(`${method} ${path} ${token}`);
    return responses[`${method} ${path}`];
  };
  return { calls, github };
}

function audit(overrides: Record<string, unknown> = {}) {
  const { calls, github } = fixture(overrides);
  return auditApp({ expected, jwt: 'jwt', fleetRepositories, github }).then(
    (result) => ({ ...result, calls }),
  );
}

describe('GitHub App registration audit', () => {
  it('audits Apps the model declares', () => {
    const model = JSON.parse(
      readFileSync('tools/iam-contract/model.json', 'utf8'),
    );
    const keys = model.githubApps.map((app: { key: string }) => app.key);
    for (const key of Object.keys(AUDITED_APPS)) expect(keys).toContain(key);
  });

  it('reports nothing when the App matches the model', async () => {
    const result = await audit();
    expect(result.findings).toEqual([]);
    expect(result.covered).toEqual(fleetRepositories);
  });

  it('lists a selected installation with a read-only token and revokes it', async () => {
    const { calls } = await audit();
    expect(calls).toContain('POST /app/installations/2/access_tokens jwt');
    expect(calls).toContain('DELETE /installation/token installation-token');
    expect(calls).not.toContain('POST /app/installations/1/access_tokens jwt');
  });

  it('reports a registration permission the model does not expect', async () => {
    const { findings } = await audit({
      'GET /app': {
        slug: 'example-app',
        client_id: 'Iv1.example',
        owner: { login: 'example', type: 'User' },
        permissions: { ...permissions, administration: 'write' },
      },
    });
    expect(findings).toEqual([
      {
        check: 'github-app example-app permissions',
        expected: permissions,
        actual: { ...permissions, administration: 'write' },
      },
    ]);
  });

  it('reports installation drift: ids, selection, granted permissions and repositories', async () => {
    const { findings } = await audit({
      'GET /app/installations?per_page=100&page=1': [
        {
          id: 2,
          account: { login: 'example-org' },
          repository_selection: 'selected',
          permissions: { metadata: 'read' },
        },
        {
          id: 3,
          account: { login: 'stranger' },
          repository_selection: 'all',
          permissions,
        },
      ],
      'GET /installation/repositories?per_page=100&page=1': {
        repositories: [
          { full_name: 'example-org/one' },
          { full_name: 'example-org/two' },
        ],
      },
    });
    expect(findings.map((finding) => finding.check)).toEqual([
      'github-app example-app installation ids',
      'github-app example-app installation 2 (example-org) permissions',
      'github-app example-app installation 2 (example-org) repositories',
    ]);
  });

  it('reports a fleet repository no audited App is installed on', async () => {
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const { github } = fixture({
      'GET /repos/example-org/one/installation': undefined,
    });
    const findings = await auditApps({
      model: {
        fleetRepositories,
        githubApps: [expected, { ...expected, key: 'reviewer' }],
      },
      privateKeys: { fleet: pem, reviewer: pem },
      github: (path: string, _token: string, method?: string) =>
        github(path, 'jwt', method),
    });
    expect(findings).toEqual([
      {
        check: 'fleet coverage example-org/one',
        expected: 'covered by an installation of an audited App',
        actual: 'not installed on this repository',
      },
    ]);
  });
});
