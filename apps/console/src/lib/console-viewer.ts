import 'server-only';

import type { Session } from 'next-auth';

import type { ConsoleViewer } from './console-router';
import {
  controlPlaneRepository,
  isAdminGithubLogin,
  maintainerLogin,
} from './deployment';
import { REPO_HEADER } from './github-app-tokens';
import { getGithubClient } from './github-client';
import type { WorkPrincipal } from './work-auth';

let maintainer: Promise<string> | undefined;

/** The maintainer's numeric GitHub id, the key their browser's snoozes use.
 * An id never changes, so one successful read serves the instance. */
function maintainerUserId(): Promise<string> {
  maintainer ??= getGithubClient()
    .request('GET /users/{username}', {
      username: maintainerLogin(),
      headers: { [REPO_HEADER]: controlPlaneRepository() },
    })
    .then(({ data }) => String(data.id))
    .catch((error: unknown) => {
      maintainer = undefined;
      throw error;
    });
  return maintainer;
}

/** Who may use the Console API (docs/console-api.md): a bearer holding
 * `console.admin`, acting on the maintainer's Inbox, or a signed-in login on
 * the admin list as it is now. The session's own admin claim dates from
 * sign-in. */
export function consoleViewer(
  principal: WorkPrincipal | undefined,
  session: Session | null | undefined,
): ConsoleViewer | undefined {
  if (principal !== undefined && principal.via !== 'session')
    return principal.scopes.has('console.admin') &&
      principal.sourceRepository === undefined
      ? { userId: maintainerUserId }
      : undefined;
  const user = session?.user;
  if (!user?.isAdmin || !user.id || !isAdminGithubLogin(user.login))
    return undefined;
  const { id } = user;
  return { userId: async () => id };
}
