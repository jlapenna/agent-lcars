import type { Session } from 'next-auth';
import { describe, expect, it, vi } from 'vitest';

const { request } = vi.hoisted(() => ({ request: vi.fn() }));
vi.mock('./deployment', () => ({
  controlPlaneRepository: () => 'jlapenna/agent-lcars',
  isAdminGithubLogin: (login: unknown) => login === 'jlapenna',
  maintainerLogin: () => 'jlapenna',
}));
vi.mock('./github-client', () => ({ getGithubClient: () => ({ request }) }));

import { consoleViewer } from './console-viewer';
import type { WorkPrincipal } from './work-auth';

const bearer = (
  scopes: WorkPrincipal['scopes'],
  extra: Partial<WorkPrincipal> = {},
): WorkPrincipal => ({
  principal: 'svc:x',
  subject: 'x',
  scopes,
  pipelines: ['claude'],
  via: 'google',
  ...extra,
});
const session = (user: object) => ({ user }) as Session;

describe('consoleViewer', () => {
  it('admits a bearer only with console.admin and no repository binding', () => {
    expect(
      consoleViewer(bearer(new Set(['work.operator'])), undefined),
    ).toBeUndefined();
    expect(
      consoleViewer(
        bearer(new Set(['console.admin']), {
          via: 'oidc',
          sourceRepository: 'jlapenna/homelab',
        }),
        undefined,
      ),
    ).toBeUndefined();
    expect(consoleViewer(undefined, undefined)).toBeUndefined();
  });

  it("acts on the maintainer's snoozes for a bearer, retrying a failed lookup", async () => {
    const viewer = consoleViewer(bearer(new Set(['console.admin'])), undefined);
    request.mockRejectedValueOnce(new Error('down'));
    await expect(viewer?.userId()).rejects.toThrow('down');
    request.mockResolvedValue({ data: { id: 42 } });
    expect(await viewer?.userId()).toBe('42');
    expect(await viewer?.userId()).toBe('42');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('checks a signed-in login against the admin list as it is now', async () => {
    const admin = consoleViewer(
      undefined,
      session({ id: '7', login: 'jlapenna', isAdmin: true }),
    );
    expect(await admin?.userId()).toBe('7');
    for (const user of [
      { id: '8', login: 'removed', isAdmin: true },
      { id: '7', login: 'jlapenna', isAdmin: false },
      { login: 'jlapenna', isAdmin: true },
    ])
      expect(consoleViewer(undefined, session(user))).toBeUndefined();
  });
});
