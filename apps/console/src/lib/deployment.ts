import 'server-only';

import { isHerdrPaneId, type SessionLiveness } from '@agent-lcars/telemetry';
import { optional, required } from '@agent-lcars/util-server';

import { repoKey } from './watched-repo';
import { getWatchedRepos } from './watched-repos-config';

/**
 * Every value that describes *this particular deployment* of the console
 * rather than the console itself — who the maintainer is, what the agent
 * fleet claims work as, where artifacts are served from.
 *
 * These used to be `const`s scattered through the modules that happened to
 * need them (`MAINTAINER_LOGIN` in action-items.ts, the share host inlined
 * in format.ts's URL template), which made "what would someone forking this
 * have to change?" a grep-and-hope question. Collecting them here makes the
 * boundary between the app and one instance of it a file boundary.
 *
 * The identity variables ({@link maintainerLogin}, {@link consoleUrl},
 * {@link artifactShareBaseUrl},
 * {@link consoleRepositoryUrl}) are `required()`: there is no fallback to
 * this deployment's own values, so a fork that forgets to set one fails
 * loudly instead of silently inheriting this fleet's identity (#1731).
 * {@link validateDeploymentIdentity} calls every one of them eagerly from
 * `instrumentation.ts`'s `register()`, so a missing variable fails at
 * process startup with a clear message rather than on whichever request
 * happens to touch it first. `apphosting.yaml` is the one place this
 * deployment's concrete values live now.
 *
 * Server-only: `@agent-lcars/util-server` must never reach a client bundle. Client
 * components that need one of these take it as a prop from a server
 * component — see `shareArtifactUrl`'s callers.
 */

/** The human this console serves. Review requests are matched against this
 * login. Console authorization is configured separately by
 * {@link adminGithubLogins}, so adding another operator does not change whose
 * review queue the console curates. */
export function maintainerLogin(): string {
  return required('AGENT_LCARS_ADMIN_GITHUB_LOGIN');
}

/** GitHub logins authorized to operate this console. The plural setting is
 * intentionally separate from {@link maintainerLogin}: multiple people may
 * operate the console while its queue remains owned by one maintainer.
 *
 * Falling back to the maintainer login preserves the original single-admin
 * behavior for local development and deployments that have not set the new
 * list. GitHub logins are case-insensitive, so the parsed values are
 * canonicalized before comparison. */
export function adminGithubLogins(): string[] {
  const raw = optional('AGENT_LCARS_ADMIN_GITHUB_LOGINS') ?? maintainerLogin();
  const logins = raw
    .split(',')
    .map((login) => login.trim().toLowerCase())
    .filter((login) => login.length > 0);

  if (logins.length === 0) {
    throw new Error(
      'AGENT_LCARS_ADMIN_GITHUB_LOGINS must list at least one GitHub login when set',
    );
  }

  return [...new Set(logins)];
}

export function isAdminGithubLogin(login: unknown): boolean {
  return (
    typeof login === 'string' &&
    adminGithubLogins().includes(login.toLowerCase())
  );
}

/** The machine user the agent fleet claims work as. Direct workers assign it
 * to the anchor issue at run start, and agent-authored PR handling assigns it
 * to PRs, so "assigned to
 * this login" is the fleet's ownership marker (see agent-protocol.md §10 —
 * the bot App identity itself is not assignable, which is why a real
 * account stands in for it). */
export function agentFleetLogin(): string {
  return optional('AGENT_LCARS_FLEET_GITHUB_LOGIN') ?? 'agent-lcars-bot';
}

/**
 * Copy identifying this console deployment in metadata and auth surfaces.
 * Deliberately `optional()`, not `required()`: `layout.tsx`'s static
 * `export const metadata` object evaluates this at module load, which runs
 * during `next build` itself (confirmed empirically -- a `required()` read
 * here fails the production build, not just a request, before any runtime
 * env is available to satisfy it). The generic fallback names the product,
 * never a specific deployment, so an unconfigured fork still builds and
 * gets a truthful-if-generic description rather than another fleet's name.
 */
export function consoleDescription(): string {
  return (
    optional('AGENT_LCARS_CONSOLE_DESCRIPTION') ??
    'Agent LCARS — multi-agent issue activity'
  );
}

/**
 * Repository that contains and deploys this console. Derived from
 * {@link controlPlaneRepository} -- "the repository whose controller this
 * backend hosts" is exactly "the repository that deploys this console" --
 * rather than a second, redundant env var. Unlike {@link consoleDescription},
 * this is safe as `required()`: every caller renders inside the console's
 * dynamic (cookie/header-gated) render tree, never from build-time static
 * metadata (confirmed empirically alongside the above).
 */
export function consoleRepositoryUrl(): string {
  return `https://github.com/${controlPlaneRepository()}`;
}

/**
 * This console deployment's own public base URL -- used to build a link
 * back to itself for something that has no other way to know its own
 * origin (`runs-router.ts`'s `brief` handler embeds it in
 * `anchor.html_url`, the URL a direct worker follows to view a native work
 * item). Final-review fix: this used to
 * be an inline, unregistered `process.env['AGENT_LCARS_CONSOLE_URL']` read
 * in `runs-router.ts` itself -- moved here to match every other instance-
 * identity value's home, per this file's own doc comment above.
 */
export function consoleUrl(): string {
  return required('AGENT_LCARS_CONSOLE_URL');
}

/** Repository whose controller this backend hosts. GitHub Actions OIDC
 * callers must carry this exact repository claim, and reconciliation only
 * scans this repository. */
export function controlPlaneRepository(): string {
  return required('AGENT_LCARS_CONTROL_PLANE_REPOSITORY');
}

/** `owner/name`: one non-empty owner segment, one non-empty name segment,
 * no embedded `/`. Matches GitHub's own full-name shape. */
const OWNER_NAME_PATTERN = /^[^/\s]+\/[^/\s]+$/u;

/**
 * Repositories this backend is willing to admit as control-plane callers —
 * webhook deliveries, completion/task-state lookups (see
 * {@link isControlPlaneRepository}). Parsed from
 * `AGENT_LCARS_CONTROL_PLANE_REPOSITORIES` (a comma-separated `owner/name`
 * list), and validated at boot by `validateStartupConfiguration` (#2033). It must exactly match `AGENT_LCARS_WATCHED_REPOS`: accepting an
 * anchor whose durable projection the queue will not render is an invalid
 * deployment, not a degraded single-repository mode.
 *
 * Misconfiguration throws rather than silently admitting the world: a typo'd
 * or empty entry here is a security-relevant bug, not a degrade-gracefully
 * case (mirrors `github-client.ts`'s `parseWatchedReposJson`).
 */
export function controlPlaneRepositories(): string[] {
  const raw = required('AGENT_LCARS_CONTROL_PLANE_REPOSITORIES');

  const entries = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) {
    throw new Error(
      'AGENT_LCARS_CONTROL_PLANE_REPOSITORIES must list at least one owner/name repository',
    );
  }
  for (const entry of entries) {
    if (!OWNER_NAME_PATTERN.test(entry)) {
      throw new Error(
        `AGENT_LCARS_CONTROL_PLANE_REPOSITORIES entry ${JSON.stringify(entry)} is not a valid owner/name repository`,
      );
    }
  }
  const watched = getWatchedRepos().map(repoKey);
  if (
    entries.length !== watched.length ||
    entries.some((entry) => !watched.includes(entry))
  ) {
    throw new Error(
      'AGENT_LCARS_CONTROL_PLANE_REPOSITORIES must exactly match AGENT_LCARS_WATCHED_REPOS',
    );
  }
  return entries;
}

/** Exact, case-sensitive membership check against
 * {@link controlPlaneRepositories} — GitHub full names are case-preserving,
 * so this deliberately does not case-fold or substring-match. */
export function isControlPlaneRepository(fullName: string): boolean {
  return controlPlaneRepositories().includes(fullName);
}

/** Command used to restore archived Claude transcripts: the fleet-tools
 * PATH bin (agent-lcars#1328) — installed on workstations and baked into
 * the runner image, so it is checkout-independent. */
export function agentSessionResumeScript(): string {
  return 'fleet-claude-agent-session';
}

/**
 * GCS object path holding the one centrally-owned Codex subscription
 * credential. The Console owns the one rotating Codex subscription
 * lineage; target repositories are authorized by the broker-bound run
 * token, not by choosing a different credential object per repository (see
 * `codex-auth-store.ts`'s doc comment for the rest of the storage
 * contract). `required()`, no jlapenna-shaped fallback (#1731, #1751): a
 * fork that forgets to set this fails closed at startup instead of quietly
 * reading and writing this fleet's own bucket object.
 */
export function codexCentralAuthObject(): string {
  return required('AGENT_LCARS_CODEX_CENTRAL_AUTH_OBJECT');
}

/**
 * Base URL the share-media skill's files are served from. Files land at
 * `~/share/<conversation-id>/<filename>` on the originating host and are
 * served under `<base>/<host>/...` (LAN/Tailscale-only, behind Authelia).
 *
 * `required()`, not a jlapenna-shaped fallback (#1731): an unconfigured
 * fork should fail closed at startup, not silently link every shared
 * artifact at this fleet's share host.
 */
export function artifactShareBaseUrl(): string {
  return required('AGENT_LCARS_ARTIFACT_SHARE_BASE_URL');
}

/**
 * Builds the URL for one artifact. Lives here rather than in `format.ts`
 * because that module is imported by client components
 * (`refresh-button.tsx`, `action-item-card.tsx`) and this reads server-only
 * config; both of this function's callers are server components.
 */
export function shareArtifactUrl(
  host: string,
  sessionId: string,
  filename: string,
): string {
  return `${artifactShareBaseUrl()}/${host}/${sessionId}/${filename}`;
}

/** The id Ovis gives a PC it reaches through herdr-core (`hc-<id>`), or any
 * other id it may hand out: a short token with nothing to escape. */
const OVIS_MACHINE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u;

/**
 * Where each host's terminals can be opened: a JSON object from the host
 * name a session reports (`CliSessionDoc.host`) to an Ovis base URL. A host
 * that serves Ovis lists its own. A host that serves none, but that another
 * host's Ovis shows as a PC, lists that Ovis with the PC's id as
 * `?machine=`, the one query parameter allowed.
 *
 * `optional()`, with no fallback to this fleet's hosts: a deployment that
 * runs no Ovis, or a host that has none, simply gets no live link. A value
 * that is set but malformed fails at startup, like a missing required one.
 */
export function ovisUrlByHost(): ReadonlyMap<string, string> {
  const name = 'AGENT_LCARS_OVIS_URL_BY_HOST';
  const raw = optional(name);
  if (raw === undefined || raw.trim() === '') return new Map();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`${name} must be a JSON object of host to URL`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${name} must be a JSON object of host to URL`);
  }
  const urls = new Map<string, string>();
  for (const [host, value] of Object.entries(parsed)) {
    let url: URL | undefined;
    try {
      url = typeof value === 'string' ? new URL(value) : undefined;
    } catch {
      url = undefined;
    }
    const query = url ? [...url.searchParams.entries()] : [];
    const machineOnly =
      query.length === 0 ||
      (query.length === 1 &&
        query[0]?.[0] === 'machine' &&
        OVIS_MACHINE_ID.test(query[0][1]));
    if (!url || url.protocol !== 'https:' || !machineOnly || url.hash) {
      throw new Error(
        `${name} needs a plain https URL for host ${host}, with no query but an optional machine id`,
      );
    }
    urls.set(host, url.toString());
  }
  return urls;
}

/**
 * The address of one session's own pane in its host's Ovis, or `undefined`
 * when there is nothing live to open: the session is not live or idle, it
 * did not report a herdr terminal, or its host has no configured Ovis. A
 * configured `machine` stays in the address, so the terminal opens on that
 * PC in the Ovis that shows it.
 *
 * The browser opens this address itself, in a new tab. Session content
 * goes from the host to the browser over the LAN or the VPN and never
 * through this console.
 */
export function sessionLiveViewUrl(session: {
  liveness: SessionLiveness;
  host?: string;
  herdrPaneId?: string;
}): string | undefined {
  if (session.liveness !== 'live' && session.liveness !== 'idle') {
    return undefined;
  }
  if (!session.host || !session.herdrPaneId) return undefined;
  if (!isHerdrPaneId(session.herdrPaneId)) return undefined;
  const base = ovisUrlByHost().get(session.host);
  if (!base) return undefined;
  const url = new URL(base);
  url.searchParams.set('pane', session.herdrPaneId);
  url.searchParams.set('view', 'chat');
  return url.toString();
}

/**
 * Eagerly reads every `required()` deployment-identity variable once at
 * process startup (`instrumentation.ts`'s `register()`), so a missing one
 * fails the boot with a clear `process.env.<NAME> not defined` message
 * instead of surfacing later on whichever request happens to touch it
 * first (#1731). `consoleDescription` is intentionally excluded: it is
 * `optional()` with a generic, deployment-neutral fallback (see its own
 * doc comment) precisely because it is evaluated at build time, before any
 * runtime env is available to validate.
 */
export function validateDeploymentIdentity(): void {
  maintainerLogin();
  consoleUrl();
  artifactShareBaseUrl();
  consoleRepositoryUrl();
  codexCentralAuthObject();
  // Optional, but a malformed value must not wait for a session page.
  ovisUrlByHost();
}
