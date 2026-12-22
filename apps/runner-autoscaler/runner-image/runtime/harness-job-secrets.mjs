import { writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

import { applyJobSecrets } from './job-secret-environment.mjs';

const MAXIMUM_BYTES = 8 * 1024 * 1024;

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} required`);
  return value;
}

export function formatShellExports(environment) {
  return (
    Object.entries(environment)
      .map(
        ([key, value]) =>
          `export ${key}='${String(value).replaceAll("'", "'\\''")}'`,
      )
      .join('\n') + (Object.keys(environment).length ? '\n' : '')
  );
}

export async function fetchAndMaterializeJobSecrets({
  secretDir,
  consoleUrl = required('LCARS_CONSOLE_URL'),
  runId = required('LCARS_RUN_ID'),
  runToken = required('LCARS_RUN_TOKEN'),
  fetchImpl = fetch,
}) {
  const url = `${consoleUrl}/api/work/v1/runs/${encodeURIComponent(runId)}/job-secrets`;
  const response = await fetchImpl(url, {
    method: 'GET',
    headers: { Authorization: `Bearer ${runToken}` },
    signal: AbortSignal.timeout(10000),
    redirect: 'error',
  });
  if (!response.ok) throw new Error(`Job secrets HTTP ${response.status}`);
  let size = 0;
  const chunks = [];
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > MAXIMUM_BYTES)
      throw new Error('Job secrets response exceeds supported size');
    chunks.push(chunk);
  }
  const delivery = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const environment = {};
  await applyJobSecrets(delivery, environment, join(secretDir, 'files'));
  // Retain delivered env values in a private JSON file outside the job-visible
  // files directory so runner/sidecar redaction scrubs them from transcripts.
  if (Object.keys(delivery.environment).length > 0) {
    await writeFile(
      join(secretDir, 'redact-env.json'),
      JSON.stringify(delivery.environment),
      { mode: 0o600, flag: 'wx' },
    );
  }
  const envFile = join(secretDir, 'env.sh');
  await writeFile(envFile, formatShellExports(environment), {
    mode: 0o600,
    flag: 'wx',
  });
  return envFile;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  const secretDir = process.argv[2];
  if (!secretDir) {
    console.error('Usage: harness-job-secrets.mjs <secret-dir>');
    process.exit(1);
  }
  await fetchAndMaterializeJobSecrets({ secretDir });
}
