import { appendFile, chmod, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_ERROR_BODY_BYTES = 1024 * 1024;
const MAX_FAILURE_DETAIL_CHARS = 500;
/** Prefix of every retained event; direct-runner.sh classifies on it. */
export const BACKEND_UNREACHABLE_EVENT = 'LiteLLM model backend unreachable';
// A gateway timeout (504) or a LiteLLM request timeout can be a reachable
// backend still generating, so neither counts.
const UNREACHABLE_STATUSES = new Set([502, 503]);
const CONNECTION_FAILURE =
  /Connection error|APIConnectionError|ConnectError|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH/u;
// Failures to open a connection to LiteLLM. A header or body timeout means
// LiteLLM accepted the request and is still working, so it is not one.
const CONNECT_FAILURE_CODES = new Set([
  'ECONNREFUSED',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'ENOTFOUND',
  'EAI_AGAIN',
  'UND_ERR_CONNECT_TIMEOUT',
]);
const SAFE_MODEL = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u;
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const DECODED_UPSTREAM_HEADERS = new Set([
  ...HOP_BY_HOP,
  'content-encoding',
  'content-length',
]);

async function readBounded(stream, limit) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of stream) {
    const buffer = Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > limit) throw new Error(`body exceeded ${limit} bytes`);
    chunks.push(buffer);
  }
  return Buffer.concat(chunks, bytes);
}

function providerModel(value) {
  if (typeof value !== 'string') return undefined;
  const separator = value.indexOf('/');
  const model = separator >= 0 ? value.slice(separator + 1) : value;
  return SAFE_MODEL.test(model) ? model : undefined;
}

export function resolvePhysicalModel(modelInfo, deploymentId) {
  if (!Array.isArray(modelInfo?.data) || typeof deploymentId !== 'string') {
    return undefined;
  }
  const matches = modelInfo.data.filter(
    (entry) => entry?.model_info?.id === deploymentId,
  );
  const canonical = matches
    .filter(
      (entry) =>
        providerModel(entry?.litellm_params?.model) === entry?.model_name,
    )
    .map((entry) => entry.model_name)
    .filter((model) => SAFE_MODEL.test(model));
  if (new Set(canonical).size === 1) return canonical[0];

  const configured = [
    ...new Set(
      matches
        .map((entry) => providerModel(entry?.litellm_params?.model))
        .filter(Boolean)
        .filter((model) => !['default', 'big'].includes(model)),
    ),
  ];
  return configured.length === 1 ? configured[0] : undefined;
}

async function recordResolvedModel(
  upstream,
  authorization,
  deploymentId,
  outputFile,
) {
  if (!authorization || !deploymentId) return;
  const response = await fetch(new URL('/model/info', upstream), {
    headers: { authorization },
    redirect: 'error',
    signal: AbortSignal.timeout(2_000),
  });
  if (!response.ok || !response.body) return;
  const body = await readBounded(
    Readable.fromWeb(response.body),
    MAX_METADATA_BYTES,
  );
  const model = resolvePhysicalModel(
    JSON.parse(body.toString('utf8')),
    deploymentId,
  );
  if (!model) return;
  const temporary = `${outputFile}.tmp-${process.pid}`;
  await writeFile(temporary, `${model}\n`, { mode: 0o600 });
  await chmod(temporary, 0o600);
  await rename(temporary, outputFile);
}

function errorDetail(body) {
  let message = body.toString('utf8');
  try {
    const parsed = JSON.parse(message);
    if (typeof parsed?.error?.message === 'string') {
      message = parsed.error.message;
    }
  } catch {
    // A non-JSON error body is kept as text.
  }
  const firstLine = message.trim().split('\n', 1)[0] ?? '';
  return firstLine.slice(0, MAX_FAILURE_DETAIL_CHARS);
}

/** Whether an inference response shows the model backend behind LiteLLM is
 * unreachable, as opposed to a request the backend refused or a slow
 * generation. Only bad-gateway/unavailable statuses and LiteLLM's own
 * connection-failure errors count. */
export function backendUnreachable(status, detail) {
  if (UNREACHABLE_STATUSES.has(status)) return true;
  return status >= 500 && status !== 504 && CONNECTION_FAILURE.test(detail);
}

/** The error code when `fetch` failed to open a connection to LiteLLM;
 * `undefined` for any other failure, including a header or body timeout. */
export function connectFailureCode(error) {
  const code = error?.cause?.code;
  return CONNECT_FAILURE_CODES.has(code) ? code : undefined;
}

/** Keeps the backend-unreachable responses observed since the last
 * successful inference response, one event per line. A successful response
 * empties the file, so a non-empty file at the end of a round means the
 * backend stayed unreachable through the provider's own retries. Each write
 * settles before the response is answered, so the runner reads it complete
 * once the provider exits. */
function failureRecorder(failureFile) {
  const record = async (write) => {
    if (!failureFile) return;
    try {
      await write();
    } catch {
      // Diagnostics are best-effort and never alter the proxied response.
    }
  };
  return {
    unreachable: (detail) =>
      record(() =>
        appendFile(failureFile, `${BACKEND_UNREACHABLE_EVENT}: ${detail}\n`, {
          mode: 0o600,
        }),
      ),
    reachable: () => record(() => writeFile(failureFile, '', { mode: 0o600 })),
  };
}

function forwardedHeaders(upstreamResponse) {
  return Object.fromEntries(
    [...upstreamResponse.headers].filter(
      ([name]) => !DECODED_UPSTREAM_HEADERS.has(name.toLowerCase()),
    ),
  );
}

export function createLiteLLMProxy({ upstream, outputFile, failureFile }) {
  const upstreamOrigin = new URL(upstream);
  const failures = failureRecorder(failureFile);
  return createServer(async (request, response) => {
    // OpenCode's only POSTs are inference requests.
    const inference = request.method === 'POST';
    try {
      const body = await readBounded(request, MAX_REQUEST_BYTES);
      const headers = { ...request.headers, host: upstreamOrigin.host };
      for (const header of HOP_BY_HOP) delete headers[header];
      const requestUrl = new URL(request.url ?? '/', 'http://loopback');
      const target = new URL(upstreamOrigin);
      target.pathname = requestUrl.pathname;
      target.search = requestUrl.search;
      let upstreamResponse;
      try {
        upstreamResponse = await fetch(target, {
          method: request.method,
          headers,
          body:
            request.method === 'GET' || request.method === 'HEAD'
              ? undefined
              : body,
          redirect: 'manual',
        });
      } catch (error) {
        const code = connectFailureCode(error);
        if (inference && code !== undefined) {
          await failures.unreachable(`proxy could not reach LiteLLM (${code})`);
        }
        throw error;
      }
      if (inference && upstreamResponse.status >= 500) {
        const errorBody = upstreamResponse.body
          ? await readBounded(
              Readable.fromWeb(upstreamResponse.body),
              MAX_ERROR_BODY_BYTES,
            )
          : Buffer.alloc(0);
        const detail = errorDetail(errorBody);
        if (backendUnreachable(upstreamResponse.status, detail)) {
          await failures.unreachable(
            `HTTP ${upstreamResponse.status}: ${detail}`,
          );
        }
        response.writeHead(
          upstreamResponse.status,
          forwardedHeaders(upstreamResponse),
        );
        response.end(errorBody);
        return;
      }
      if (inference && upstreamResponse.ok) await failures.reachable();
      try {
        await recordResolvedModel(
          upstream,
          request.headers.authorization,
          upstreamResponse.headers.get('x-litellm-model-id'),
          outputFile,
        );
      } catch {
        // Telemetry is best-effort and must never replace a valid inference
        // response when model metadata is unavailable or malformed.
      }
      response.writeHead(
        upstreamResponse.status,
        forwardedHeaders(upstreamResponse),
      );
      if (upstreamResponse.body) {
        await pipeline(Readable.fromWeb(upstreamResponse.body), response);
      } else {
        response.end();
      }
    } catch {
      if (!response.headersSent) response.writeHead(502);
      response.end('upstream request failed\n');
    }
  });
}

if (process.argv[1] === new URL(import.meta.url).pathname) {
  const upstream = process.env.OPENCODE_PROXY_UPSTREAM;
  const outputFile = process.env.OPENCODE_PROXY_RESOLVED_MODEL_FILE;
  const portFile = process.env.OPENCODE_PROXY_PORT_FILE;
  const failureFile = process.env.OPENCODE_PROXY_FAILURE_FILE;
  if (!upstream || !outputFile || !portFile) process.exit(2);
  const server = createLiteLLMProxy({ upstream, outputFile, failureFile });
  server.listen(0, '127.0.0.1', async () => {
    const address = server.address();
    if (!address || typeof address === 'string') process.exit(2);
    await writeFile(portFile, `${address.port}\n`, { mode: 0o600 });
  });
}
