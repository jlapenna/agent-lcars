import { describe, expect, it } from 'vitest';

import { authenticateWorkRequest, type WorkAuthDeps } from './work-auth';
import { parseWorkGrants, type WorkGrant } from './work-grants';

const grants = parseWorkGrants(
  JSON.stringify([
    {
      principal: 'user:jlapenna',
      subjects: ['sa@example.iam.gserviceaccount.com', 'github:jlapenna'],
      pipelines: ['claude'],
      scopes: ['work.operator'],
    },
  ]),
);
function deps(over: Partial<WorkAuthDeps> = {}): WorkAuthDeps {
  return {
    verifyGoogleIdToken: async () => ({
      email: 'sa@example.iam.gserviceaccount.com',
      emailVerified: true,
    }),
    verifySessionExpiryOidcToken: async () => {
      throw new Error('not a session-expiry token');
    },
    verifyGithubActionsWorkOidcToken: async () => {
      throw new Error('not a GitHub Actions Work API token');
    },
    jobRunSubject: async () => undefined,
    session: async () => null,
    grants: () => grants,
    ...over,
  };
}
const req = (headers: Record<string, string> = {}) =>
  new Request('https://lcars.test/api/work/v1/items', { headers });

describe('authenticateWorkRequest', () => {
  it('judges a request that names its run only on the run token', async () => {
    const headers = {
      authorization: 'Bearer t',
      'x-lcars-run-id': 'work:W/r1',
    };
    // The Google verifier would accept this bearer; it must not be asked.
    expect(await authenticateWorkRequest(req(headers), deps())).toBeUndefined();
    const adminGrants = parseWorkGrants(
      JSON.stringify([
        {
          principal: 'svc:lcars-admin-job',
          subjects: ['job-profile:lcars-admin'],
          pipelines: ['claude'],
          scopes: ['console.admin'],
        },
      ]),
    );
    const as = (profile: string) =>
      authenticateWorkRequest(
        req(headers),
        deps({
          jobRunSubject: async (token, runId) =>
            token === 't' && runId === 'work:W/r1'
              ? `job-profile:${profile}`
              : undefined,
          grants: () => adminGrants,
        }),
      );
    expect(await as('lcars-admin')).toMatchObject({
      principal: 'svc:lcars-admin-job',
      via: 'job',
    });
    expect(await as('repository')).toBeUndefined();
  });
  it('maps a verified Google service-account token to its principal', async () => {
    const p = await authenticateWorkRequest(
      req({ authorization: 'Bearer t' }),
      deps(),
    );
    expect(p).toMatchObject({
      principal: 'user:jlapenna',
      via: 'google',
      pipelines: ['claude'],
    });
    expect(p?.scopes.has('work.operator')).toBe(true);
  });
  it('refuses an unverified email and an unknown subject', async () => {
    expect(
      await authenticateWorkRequest(
        req({ authorization: 'Bearer t' }),
        deps({
          verifyGoogleIdToken: async () => ({
            email: 'sa@example.iam.gserviceaccount.com',
            emailVerified: false,
          }),
        }),
      ),
    ).toBeUndefined();
    expect(
      await authenticateWorkRequest(
        req({ authorization: 'Bearer t' }),
        deps({
          verifyGoogleIdToken: async () => ({
            email: 'other@x.io',
            emailVerified: true,
          }),
        }),
      ),
    ).toBeUndefined();
  });
  it('refuses a Google token without a verified email', async () => {
    expect(
      await authenticateWorkRequest(
        req({ authorization: 'Bearer t' }),
        deps({
          verifyGoogleIdToken: async () => ({
            email: '',
            emailVerified: false,
          }),
        }),
      ),
    ).toBeUndefined();
  });
  it('returns undefined when the token fails verification', async () => {
    expect(
      await authenticateWorkRequest(
        req({ authorization: 'Bearer bad' }),
        deps({
          verifyGoogleIdToken: async () => {
            throw new Error('bad');
          },
        }),
      ),
    ).toBeUndefined();
  });
  it('maps an Auth.js session to github:<login>', async () => {
    const p = await authenticateWorkRequest(
      req(),
      deps({ session: async () => ({ user: { login: 'jlapenna' } }) }),
    );
    expect(p).toMatchObject({
      principal: 'user:jlapenna',
      via: 'session',
      subject: 'github:jlapenna',
    });
  });
  it('a bearer header wins over a session and never falls back to it', async () => {
    const p = await authenticateWorkRequest(
      req({ authorization: 'Bearer t' }),
      deps({
        verifyGoogleIdToken: async () => {
          throw new Error('bad');
        },
        session: async () => ({ user: { login: 'jlapenna' } }),
      }),
    );
    expect(p).toBeUndefined();
  });
  it('falls through to the session-expiry verifier when the bearer is not a Google token', async () => {
    const p = await authenticateWorkRequest(
      req({ authorization: 'Bearer t' }),
      deps({
        verifyGoogleIdToken: async () => {
          throw new Error('not Google');
        },
        verifySessionExpiryOidcToken: async () => ({ ok: true }),
      }),
    );
    expect(p).toMatchObject({
      principal: 'session:expiry',
      subject: 'session:expiry',
      via: 'oidc',
    });
    expect(p?.scopes.has('work.reaper')).toBe(true);
  });
  it('maps a verified GitHub Actions identity through its ordinary Work grant', async () => {
    const oidcGrants = parseWorkGrants(
      JSON.stringify([
        {
          principal: 'workflow:member-automation',
          subjects: ['github-actions:other-org/other-repo'],
          pipelines: ['claude', 'codex', 'opencode'],
          scopes: ['work.operator'],
        },
      ]),
    );
    const p = await authenticateWorkRequest(
      req({ authorization: 'Bearer t' }),
      deps({
        verifyGoogleIdToken: async () => {
          throw new Error('not Google');
        },
        verifyGithubActionsWorkOidcToken: async () => ({
          repository: 'other-org/other-repo',
          subject: 'github-actions:other-org/other-repo',
        }),
        grants: () => oidcGrants,
      }),
    );
    expect(p).toMatchObject({
      principal: 'workflow:member-automation',
      subject: 'github-actions:other-org/other-repo',
      sourceRepository: 'other-org/other-repo',
      via: 'oidc',
    });
    expect(p?.scopes.has('work.operator')).toBe(true);
  });
  it('refuses a bearer no verifier accepts', async () => {
    const p = await authenticateWorkRequest(
      req({ authorization: 'Bearer t' }),
      deps({
        verifyGoogleIdToken: async () => {
          throw new Error('not Google');
        },
        verifySessionExpiryOidcToken: async () => {
          throw new Error('not session-expiry either');
        },
        verifyGithubActionsWorkOidcToken: async () => {
          throw new Error('not Work API OIDC either');
        },
      }),
    );
    expect(p).toBeUndefined();
  });
  it('an operator bearer does not satisfy work.cron', async () => {
    const p = await authenticateWorkRequest(
      req({ authorization: 'Bearer t' }),
      deps(),
    );
    expect(p?.scopes.has('work.cron')).toBe(false);
  });
  it('a cron-scoped Google principal does not satisfy work.operator', async () => {
    const cronGrants = parseWorkGrants(
      JSON.stringify([
        {
          principal: 'svc:telemetry-writer',
          subjects: ['telemetry-writer@agent-lcars.iam.gserviceaccount.com'],
          pipelines: ['claude', 'codex', 'opencode'],
          scopes: ['work.cron'],
        },
      ]),
    );
    const p = await authenticateWorkRequest(
      req({ authorization: 'Bearer t' }),
      deps({
        verifyGoogleIdToken: async () => ({
          email: 'telemetry-writer@agent-lcars.iam.gserviceaccount.com',
          emailVerified: true,
        }),
        grants: () => cronGrants,
      }),
    );
    expect(p?.scopes.has('work.cron')).toBe(true);
    expect(p?.scopes.has('work.operator')).toBe(false);
  });
  it('maps only explicitly granted scopes onto the principal', async () => {
    const executorGrants = parseWorkGrants(
      JSON.stringify([
        {
          principal: 'svc:telemetry-writer',
          subjects: ['telemetry-writer@agent-lcars.iam.gserviceaccount.com'],
          pipelines: ['claude'],
          scopes: ['work.executor'],
        },
      ]),
    );
    const principal = await authenticateWorkRequest(
      req({ authorization: 'Bearer tok' }),
      deps({
        verifyGoogleIdToken: async () => ({
          email: 'telemetry-writer@agent-lcars.iam.gserviceaccount.com',
          emailVerified: true,
        }),
        grants: () => executorGrants,
      }),
    );
    expect(principal?.scopes.has('work.executor')).toBe(true);
    expect(principal?.scopes.has('work.operator')).toBe(false);
  });
  it("threads a grant's declared channel onto the principal", async () => {
    const slackGrants = parseWorkGrants(
      JSON.stringify([
        {
          principal: 'svc:sprinkles-lcars-bot',
          subjects: ['sprinkles-lcars-bot@example.iam.gserviceaccount.com'],
          pipelines: ['claude'],
          scopes: ['work.operator'],
          channel: 'slack',
        },
      ]),
    );
    const p = await authenticateWorkRequest(
      req({ authorization: 'Bearer t' }),
      deps({
        verifyGoogleIdToken: async () => ({
          email: 'sprinkles-lcars-bot@example.iam.gserviceaccount.com',
          emailVerified: true,
        }),
        grants: () => slackGrants,
      }),
    );
    expect(p?.channel).toBe('slack');
  });

  it('carries no channel field at all when the grant declares none (regression)', async () => {
    const p = await authenticateWorkRequest(
      req({ authorization: 'Bearer t' }),
      deps(),
    );
    expect(p).not.toHaveProperty('channel');
  });

  it('does not synthesize work.operator if an invalid injected grant loses scopes at runtime', async () => {
    const missingScopes = [
      {
        principal: 'svc:telemetry-writer',
        subjects: ['telemetry-writer@agent-lcars.iam.gserviceaccount.com'],
        pipelines: ['claude'],
      },
    ] as unknown as WorkGrant[];
    const principal = await authenticateWorkRequest(
      req({ authorization: 'Bearer tok' }),
      deps({
        verifyGoogleIdToken: async () => ({
          email: 'telemetry-writer@agent-lcars.iam.gserviceaccount.com',
          emailVerified: true,
        }),
        grants: () => missingScopes,
      }),
    );
    expect(principal?.scopes.has('work.operator')).toBe(false);
    expect(principal?.scopes.size).toBe(0);
  });
});
