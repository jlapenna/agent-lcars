import {
  type ArtifactListing,
  type ArtifactRecord,
  type ArtifactSummary,
  type ArtifactUpsertInput,
  DEFAULT_ARTIFACT_LIST_LIMIT,
} from '@agent-lcars/work';

import {
  callEventsAgent,
  eventsSocketPath,
  type LocalCallResult,
} from '../events/local-protocol';
import { resolveSessionId } from '../session-id';

export interface ArtifactTransportDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl?: typeof fetch;
  readonly callSocket?: (
    socketPath: string,
    request: Parameters<typeof callEventsAgent>[1],
  ) => Promise<LocalCallResult>;
}

export type ArtifactUpsertResult =
  | {
      readonly ok: true;
      readonly artifact: ArtifactSummary;
      readonly canWatch: boolean;
    }
  | { readonly ok: false; readonly error: string };

export type ArtifactListResult =
  | { readonly ok: true; readonly artifacts: readonly ArtifactSummary[] }
  | { readonly ok: false; readonly error: string };

export type ArtifactGetResult =
  | { readonly ok: true; readonly artifact: ArtifactRecord | null }
  | { readonly ok: false; readonly error: string };

export interface ArtifactListQuery {
  readonly sessionId?: string;
  readonly host?: string;
  readonly workId?: string;
  readonly jobOccurrence?: string;
  readonly limit?: number;
}

export interface ArtifactListAllQuery {
  readonly feedback?: 'new';
  readonly provider?: string;
  readonly publicOnly?: boolean;
  readonly limit?: number;
  readonly cursor?: string;
}

export type ArtifactListAllResult =
  | {
      readonly ok: true;
      readonly artifacts: readonly ArtifactListing[];
      readonly next?: string;
    }
  | { readonly ok: false; readonly error: string };

export interface ArtifactTransport {
  readonly mode: 'run' | 'session' | 'operator' | 'none';
  upsert(input: ArtifactUpsertInput): Promise<ArtifactUpsertResult>;
  list(query?: ArtifactListQuery): Promise<ArtifactListResult>;
  /** `uri` lets the Console find a record it has not merged yet (§12). */
  get(id: string, uri?: string): Promise<ArtifactGetResult>;
}

function apiOrigin(env: NodeJS.ProcessEnv): string | undefined {
  const raw = (env['LCARS_API_URL'] ?? env['LCARS_CONSOLE_URL'] ?? '').trim();
  return raw ? raw.replace(/\/+$/u, '') : undefined;
}

async function readJsonError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: string; error?: string };
    return body.message ?? body.error ?? `HTTP ${res.status}`;
  } catch {
    return `HTTP ${res.status}`;
  }
}

/** The whole list is an operator read: no session or run credential grants
 * it. */
export async function listEveryArtifact(
  deps: Pick<ArtifactTransportDeps, 'env' | 'fetchImpl'>,
  query: ArtifactListAllQuery,
): Promise<ArtifactListAllResult> {
  const origin = apiOrigin(deps.env);
  const token = deps.env['LCARS_API_TOKEN']?.trim();
  if (!origin || !token) {
    return {
      ok: false,
      error:
        'Listing every artifact requires LCARS_API_URL and LCARS_API_TOKEN',
    };
  }
  const params = new URLSearchParams();
  if (query.feedback) params.set('feedback', query.feedback);
  if (query.provider) params.set('provider', query.provider);
  if (query.publicOnly) params.set('public', 'true');
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  if (query.cursor) params.set('cursor', query.cursor);
  try {
    const res = await (deps.fetchImpl ?? fetch)(
      `${origin}/api/work/v1/artifacts?${params.toString()}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    if (!res.ok) return { ok: false, error: await readJsonError(res) };
    const data = (await res.json()) as {
      artifacts: ArtifactListing[];
      next?: string;
    };
    return { ok: true, artifacts: data.artifacts, next: data.next };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function createArtifactTransport(
  deps: ArtifactTransportDeps,
): ArtifactTransport {
  const { env } = deps;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const callSocket = deps.callSocket ?? callEventsAgent;

  const runId = env['LCARS_RUN_ID']?.trim();
  const runToken = env['LCARS_RUN_TOKEN']?.trim();
  const origin = apiOrigin(env);

  // 1. Dispatched runner mode
  if (runId && runToken && origin) {
    const base = `${origin}/api/work/v1/runs/${encodeURIComponent(runId)}/artifacts`;
    const headers = {
      authorization: `Bearer ${runToken}`,
      'content-type': 'application/json',
    };
    return {
      mode: 'run',
      async upsert(artifact) {
        try {
          const res = await fetchImpl(base, {
            method: 'POST',
            headers,
            body: JSON.stringify({ artifact }),
          });
          if (!res.ok) return { ok: false, error: await readJsonError(res) };
          const data = (await res.json()) as {
            artifact: ArtifactSummary;
            canWatch: boolean;
          };
          return { ok: true, artifact: data.artifact, canWatch: data.canWatch };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
      async list(query) {
        try {
          const limit = query?.limit ?? DEFAULT_ARTIFACT_LIST_LIMIT;
          const res = await fetchImpl(`${base}?limit=${limit}`, { headers });
          if (!res.ok) return { ok: false, error: await readJsonError(res) };
          const data = (await res.json()) as { artifacts: ArtifactSummary[] };
          return { ok: true, artifacts: data.artifacts };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
      async get(id, uri) {
        try {
          const params = new URLSearchParams({ id, ...(uri && { uri }) });
          const res = await fetchImpl(`${base}?${params.toString()}`, {
            headers,
          });
          if (!res.ok) return { ok: false, error: await readJsonError(res) };
          const data = (await res.json()) as {
            artifact: ArtifactRecord | null;
          };
          return { ok: true, artifact: data.artifact };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    };
  }

  // 2. Workstation local socket mode (with operator API fallback for cross-owner queries)
  const socketPath = eventsSocketPath(env);
  const resolvedSession = resolveSessionId(env);
  const operatorToken = env['LCARS_API_TOKEN']?.trim();

  async function operatorList(
    query: ArtifactListQuery,
  ): Promise<ArtifactListResult> {
    if (!origin || !operatorToken) {
      return {
        ok: false,
        error:
          'Cross-owner artifact queries require LCARS_API_URL and LCARS_API_TOKEN',
      };
    }
    const params = new URLSearchParams();
    if (query.workId) params.set('workId', query.workId);
    if (query.jobOccurrence) params.set('jobOccurrence', query.jobOccurrence);
    if (query.host) params.set('host', query.host);
    if (query.sessionId) params.set('sessionId', query.sessionId);
    if (query.limit !== undefined) params.set('limit', String(query.limit));
    try {
      const res = await fetchImpl(
        `${origin}/api/work/v1/artifacts?${params.toString()}`,
        { headers: { authorization: `Bearer ${operatorToken}` } },
      );
      if (!res.ok) return { ok: false, error: await readJsonError(res) };
      const data = (await res.json()) as { artifacts: ArtifactSummary[] };
      return { ok: true, artifacts: data.artifacts };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  if (socketPath && resolvedSession.ok) {
    const sessionId = resolvedSession.sessionId;
    return {
      mode: 'session',
      async upsert(artifact) {
        const res = await callSocket(socketPath, {
          version: 1,
          op: 'artifact-upsert',
          sessionId,
          artifact,
        });
        if (!res.ok)
          return { ok: false, error: `events socket error: ${res.reason}` };
        if (!res.response.ok) return { ok: false, error: res.response.message };
        if ('artifact' in res.response && res.response.artifact !== null) {
          return {
            ok: true,
            artifact: res.response.artifact as ArtifactSummary,
            canWatch: true,
          };
        }
        return { ok: false, error: 'Unexpected socket response' };
      },
      async list(query) {
        if (query?.workId || query?.jobOccurrence || query?.host) {
          return operatorList(query);
        }
        const targetSession = query?.sessionId ?? sessionId;
        const res = await callSocket(socketPath, {
          version: 1,
          op: 'artifact-list',
          sessionId: targetSession,
          ...(query?.limit === undefined ? {} : { limit: query.limit }),
        });
        if (!res.ok)
          return { ok: false, error: `events socket error: ${res.reason}` };
        if (!res.response.ok) return { ok: false, error: res.response.message };
        if ('artifacts' in res.response) {
          return { ok: true, artifacts: res.response.artifacts };
        }
        return { ok: false, error: 'Unexpected socket response' };
      },
      async get(id, uri) {
        const res = await callSocket(socketPath, {
          version: 1,
          op: 'artifact-get',
          sessionId,
          id,
          ...(uri && { uri }),
        });
        if (!res.ok)
          return { ok: false, error: `events socket error: ${res.reason}` };
        if (!res.response.ok) return { ok: false, error: res.response.message };
        if ('artifact' in res.response) {
          return {
            ok: true,
            artifact: res.response.artifact as ArtifactRecord | null,
          };
        }
        return { ok: false, error: 'Unexpected socket response' };
      },
    };
  }

  // 3. Operator read-only mode
  if (origin && operatorToken) {
    return {
      mode: 'operator',
      async upsert() {
        return {
          ok: false,
          error:
            'No active LCARS session socket or runner token available for artifact registration',
        };
      },
      list: (query = {}) => operatorList(query),
      async get(id) {
        try {
          const res = await fetchImpl(
            `${origin}/api/work/v1/artifacts/${encodeURIComponent(id)}`,
            { headers: { authorization: `Bearer ${operatorToken}` } },
          );
          if (res.status === 404) return { ok: true, artifact: null };
          if (!res.ok) return { ok: false, error: await readJsonError(res) };
          const data = (await res.json()) as { artifact: ArtifactRecord };
          return { ok: true, artifact: data.artifact };
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
      },
    };
  }

  return {
    mode: 'none',
    async upsert() {
      return {
        ok: false,
        error:
          'No LCARS events socket, runner token, or operator API credentials configured',
      };
    },
    async list() {
      return {
        ok: false,
        error:
          'No LCARS events socket, runner token, or operator API credentials configured',
      };
    },
    async get() {
      return {
        ok: false,
        error:
          'No LCARS events socket, runner token, or operator API credentials configured',
      };
    },
  };
}
