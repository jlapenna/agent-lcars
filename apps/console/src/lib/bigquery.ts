import 'server-only';

import { required } from '@agent-lcars/util-server';
import { GoogleAuth } from 'google-auth-library';
import { z } from 'zod';

export type QueryParameter = string | number | readonly string[];
export type QueryRow = readonly (string | null)[];

export interface BigQueryQuery {
  sql: string;
  parameters: Record<string, QueryParameter>;
  maximumBytesBilled: number;
  timeoutMs: number;
}

/** What went wrong, without the query or its parameters: they hold transcript
 * text. */
export class BigQueryError extends Error {
  constructor(readonly reason: string) {
    super(`BigQuery request failed: ${reason}`);
    this.name = 'BigQueryError';
  }
}

const answer = z.object({
  jobComplete: z.boolean(),
  jobReference: z.object({ jobId: z.string() }).optional(),
  rows: z
    .array(z.object({ f: z.array(z.object({ v: z.string().nullable() })) }))
    .optional(),
  pageToken: z.string().optional(),
});

/** One call may wait this long before it must ask again. */
const WAIT_MS = 30_000;

const auth = new GoogleAuth({
  scopes: ['https://www.googleapis.com/auth/cloud-platform'],
});

function failure(error: unknown): BigQueryError {
  const response = (
    error as {
      response?: {
        status?: number;
        data?: { error?: { errors?: { reason?: unknown }[] } };
      };
    }
  ).response;
  const reason = response?.data?.error?.errors?.[0]?.reason;
  return new BigQueryError(
    typeof reason === 'string' && /^[a-zA-Z]+$/u.test(reason)
      ? reason
      : response?.status
        ? `HTTP ${response.status}`
        : 'unavailable',
  );
}

const queryParameter = (name: string, value: QueryParameter) =>
  typeof value === 'object'
    ? {
        name,
        parameterType: { type: 'ARRAY', arrayType: { type: 'STRING' } },
        parameterValue: { arrayValues: value.map((item) => ({ value: item })) },
      }
    : {
        name,
        parameterType: { type: typeof value === 'number' ? 'INT64' : 'STRING' },
        parameterValue: { value: String(value) },
      };

/** Runs one statement in the transcripts dataset and returns its rows. */
export async function runBigQuery(query: BigQueryQuery): Promise<QueryRow[]> {
  const base = `https://bigquery.googleapis.com/bigquery/v2/projects/${required('PROJECT_ID')}/queries`;
  const until = Date.now() + query.timeoutMs;
  const wait = () => Math.max(1, Math.min(WAIT_MS, until - Date.now()));
  try {
    let { data } = await auth.request<unknown>({
      url: base,
      method: 'POST',
      data: {
        query: query.sql,
        useLegacySql: false,
        location: 'US',
        defaultDataset: { datasetId: 'transcripts' },
        parameterMode: 'NAMED',
        queryParameters: Object.entries(query.parameters).map(([name, value]) =>
          queryParameter(name, value),
        ),
        maximumBytesBilled: String(query.maximumBytesBilled),
        timeoutMs: wait(),
      },
      timeout: WAIT_MS + 10_000,
      // A statement that writes must not run twice unnoticed.
      retry: false,
    });
    for (;;) {
      const result = answer.parse(data);
      if (result.jobComplete) {
        if (result.pageToken) throw new BigQueryError('tooManyRows');
        return (result.rows ?? []).map(({ f }) => f.map(({ v }) => v));
      }
      if (Date.now() >= until || !result.jobReference)
        throw new BigQueryError('timeout');
      ({ data } = await auth.request<unknown>({
        url: `${base}/${encodeURIComponent(result.jobReference.jobId)}`,
        params: { location: 'US', timeoutMs: wait() },
        timeout: WAIT_MS + 10_000,
      }));
    }
  } catch (error) {
    throw error instanceof BigQueryError ? error : failure(error);
  }
}
