import { beforeEach, expect, it, vi } from 'vitest';

import { GoogleJobSecretBackend } from './job-secret-backend';

const mocks = vi.hoisted(() => ({
  read: vi.fn(),
  write: vi.fn(),
  impersonate: vi.fn(),
  token: vi.fn(),
}));
vi.mock('google-auth-library', () => ({
  GoogleAuth: class {
    async getClient() {
      return { request: mocks.read };
    }
  },
  Impersonated: class {
    constructor(options: unknown) {
      mocks.impersonate(options);
    }
    request = mocks.write;
    getAccessToken = mocks.token;
  },
}));
let backend: GoogleJobSecretBackend;
beforeEach(() => {
  vi.resetAllMocks();
  backend = new GoogleJobSecretBackend(
    'lcars-job-secrets',
    'job-secret-writer@lcars-job-secrets.iam.gserviceaccount.com',
  );
});
it.each(['lcars-job-secrets', '123456789'])(
  'accepts canonical project %s while using a separate upload identity',
  async (canonicalProject) => {
    mocks.read
      .mockResolvedValueOnce({
        data: { labels: { application: 'lcars-job-secrets' } },
      })
      .mockResolvedValueOnce({
        data: {
          payload: { data: Buffer.from('fixture-secret').toString('base64') },
        },
      })
      .mockResolvedValueOnce({
        data: { name: `projects/${canonicalProject}/secrets/example` },
      });
    mocks.write.mockResolvedValue({
      data: { name: `projects/${canonicalProject}/secrets/example/versions/2` },
    });
    await backend.checkContainer('example');
    expect(await backend.readVersion('example', '1')).toBe('fixture-secret');
    expect(await backend.addVersion('example', 'fixture-next')).toBe('2');
    expect(mocks.read.mock.calls.map(([input]) => input.url)).toEqual([
      'https://secretmanager.googleapis.com/v1/projects/lcars-job-secrets/secrets/example',
      'https://secretmanager.googleapis.com/v1/projects/lcars-job-secrets/secrets/example/versions/1:access',
      'https://secretmanager.googleapis.com/v1/projects/lcars-job-secrets/secrets/example',
    ]);
    expect(mocks.write).toHaveBeenCalledOnce();
  },
);
it.each([
  ['other/project', '1'],
  ['example', 'latest'],
  ['example', '../1'],
  ['example', 'reader@supersprinklesracing.iam.gserviceaccount.com'],
  ['https://foreign.example', '1'],
])('rejects caller-controlled resource %s %s', async (name, version) => {
  await expect(backend.readVersion(name!, version!)).rejects.toThrow();
  expect(mocks.read).not.toHaveBeenCalled();
});
it('rejects unowned containers and sanitizes credential-bearing SDK failures', async () => {
  mocks.read.mockResolvedValueOnce({
    data: { labels: { application: 'homelab' } },
  });
  await expect(backend.checkContainer('example')).rejects.toThrow(
    'not provisioned',
  );
  mocks.read.mockRejectedValue(
    new Error('Authorization: Bearer fixture-private-token'),
  );
  await expect(backend.readVersion('example', '1')).rejects.toThrow(
    /^LCARS secret backend operation failed$/u,
  );
  mocks.read.mockResolvedValue({
    data: { name: 'projects/123456789/secrets/example' },
  });
  mocks.write.mockRejectedValue(new Error('payload fixture-private-token'));
  await expect(
    backend.addVersion('example', 'fixture-private-token'),
  ).rejects.toThrow(/^LCARS secret backend operation failed$/u);
});

it.each([
  'projects/987654321/secrets/example/versions/2',
  'projects/123456789/secrets/other-secret/versions/2',
])(
  'rejects a returned version outside the canonical container: %s',
  async (name) => {
    mocks.read.mockResolvedValue({
      data: { name: 'projects/123456789/secrets/example' },
    });
    mocks.write.mockResolvedValue({ data: { name } });
    await expect(backend.addVersion('example', 'fixture-next')).rejects.toThrow(
      'Unexpected secret version resource',
    );
  },
);

const account =
  'claude-agent-readonly@supersprinklesracing.iam.gserviceaccount.com';
it('mints one cloud-platform token for the exact account and bounded lifetime', async () => {
  mocks.token.mockResolvedValue({ token: 'fixture-access-token' });
  expect(await backend.mintAccessToken(account, 1800)).toBe(
    'fixture-access-token',
  );
  expect(mocks.impersonate).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      targetPrincipal: account,
      targetScopes: ['https://www.googleapis.com/auth/cloud-platform'],
      lifetime: 1800,
    }),
  );
  expect(mocks.token).toHaveBeenCalledOnce();
});
it.each([
  ['user@example.com', 1800],
  [account, 3601],
  [account, 0],
  [account, 1.5],
])(
  'refuses account %s or lifetime %s before minting',
  async (email, lifetime) => {
    await expect(backend.mintAccessToken(email, lifetime)).rejects.toThrow();
    expect(mocks.impersonate).not.toHaveBeenCalled();
    expect(mocks.token).not.toHaveBeenCalled();
  },
);
it('sanitizes mint failures and refuses an empty token', async () => {
  mocks.token.mockRejectedValueOnce(
    new Error('Authorization: Bearer fixture-private-token'),
  );
  await expect(backend.mintAccessToken(account, 600)).rejects.toThrow(
    /^LCARS secret backend operation failed$/u,
  );
  mocks.token.mockResolvedValueOnce({ token: null });
  await expect(backend.mintAccessToken(account, 600)).rejects.toThrow();
});
