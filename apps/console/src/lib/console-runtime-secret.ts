import 'server-only';

import { required } from '@agent-lcars/util-server';
import { GoogleAuth } from 'google-auth-library';
import { z } from 'zod';

let auth: GoogleAuth | undefined;
export async function readConsoleSecret(
  name: 'AGENT_LCARS_HOOK_SOURCES' | 'AGENT_LCARS_SLACK',
): Promise<string | undefined> {
  const configured = process.env[name];
  if (configured) return configured;
  auth ??= new GoogleAuth({
    scopes: ['https://www.googleapis.com/auth/cloud-platform'],
  });
  const client = await auth.getClient();
  let data: unknown;
  let failed: number | 'error' | undefined;
  try {
    ({ data } = await client.request({
      url: `https://secretmanager.googleapis.com/v1/projects/${required('PROJECT_ID')}/secrets/${name}/versions/latest:access`,
      timeout: 10_000,
      retry: false,
    }));
  } catch (error) {
    failed =
      (error as { response?: { status?: number } }).response?.status ??
      (error as { status?: number }).status ??
      'error';
  }
  // No container, or a container with no enabled version: nothing is
  // configured yet.
  if (failed === 404 || failed === 400) return undefined;
  // Only the status: an authenticated client error can carry headers.
  if (failed !== undefined)
    throw new Error(`Console secret read failed (${failed})`);
  const payload = z
    .object({ payload: z.object({ data: z.string() }) })
    .parse(data).payload.data;
  return Buffer.from(payload, 'base64').toString('utf8');
}
