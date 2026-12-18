/* eslint-disable vitest/no-import-node-test -- the runner image build runs this test with node --test, where Vitest is not installed. */
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gzipSync } from 'node:zlib';

import {
  backendUnreachable,
  connectFailureCode,
  createLiteLLMProxy,
  resolvePhysicalModel,
} from './opencode-litellm-proxy.mjs';

async function listen(server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  return `http://127.0.0.1:${address.port}`;
}

test('maps the selected LiteLLM deployment to its canonical physical model', () => {
  const data = [
    {
      model_name: 'qwen3.8-flash-next',
      litellm_params: { model: 'openai/qwen3.8-flash-next' },
      model_info: { id: 'deployment-1' },
    },
    {
      model_name: 'default',
      litellm_params: { model: 'openai/default' },
      model_info: { id: 'deployment-1' },
    },
  ];
  assert.equal(
    resolvePhysicalModel({ data }, 'deployment-1'),
    'qwen3.8-flash-next',
  );
});

test('fails closed when a deployment maps ambiguously', () => {
  const data = [
    {
      model_name: 'route-a',
      litellm_params: { model: 'openai/model-a' },
      model_info: { id: 'deployment-1' },
    },
    {
      model_name: 'route-b',
      litellm_params: { model: 'openai/model-b' },
      model_info: { id: 'deployment-1' },
    },
  ];
  assert.equal(resolvePhysicalModel({ data }, 'deployment-1'), undefined);
});

test('records the deployment selected on an authenticated response', async () => {
  const root = await mkdtemp(join(tmpdir(), 'opencode-litellm-proxy-'));
  const outputFile = join(root, 'resolved-model');
  const upstream = createServer((request, response) => {
    assert.equal(request.headers.authorization, 'Bearer virtual-key');
    if (request.url === '/model/info') {
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          data: [
            {
              model_name: 'qwen3.8-flash-next',
              litellm_params: { model: 'openai/qwen3.8-flash-next' },
              model_info: { id: 'deployment-1' },
            },
            {
              model_name: 'default',
              litellm_params: { model: 'openai/default' },
              model_info: { id: 'deployment-1' },
            },
          ],
        }),
      );
      return;
    }
    response.setHeader('x-litellm-model-id', 'deployment-1');
    response.end('{"ok":true}');
  });
  const upstreamURL = await listen(upstream);
  const proxy = createLiteLLMProxy({ upstream: upstreamURL, outputFile });
  const proxyURL = await listen(proxy);

  try {
    const response = await fetch(`${proxyURL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer virtual-key',
        'content-type': 'application/json',
      },
      body: '{"model":"default"}',
    });
    assert.equal(response.status, 200);
    assert.equal(await readFile(outputFile, 'utf8'), 'qwen3.8-flash-next\n');
  } finally {
    await Promise.all([
      new Promise((resolve) => upstream.close(resolve)),
      new Promise((resolve) => proxy.close(resolve)),
    ]);
    await rm(root, { recursive: true, force: true });
  }
});

test('preserves inference when deployment metadata is unavailable', async () => {
  const root = await mkdtemp(join(tmpdir(), 'opencode-litellm-proxy-'));
  const outputFile = join(root, 'resolved-model');
  const upstream = createServer((request, response) => {
    if (request.url === '/model/info') {
      response.end('not json');
      return;
    }
    response.setHeader('x-litellm-model-id', 'deployment-1');
    response.end('{"ok":true}');
  });
  const upstreamURL = await listen(upstream);
  const proxy = createLiteLLMProxy({ upstream: upstreamURL, outputFile });
  const proxyURL = await listen(proxy);

  try {
    const response = await fetch(`${proxyURL}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: 'Bearer virtual-key' },
      body: '{"model":"default"}',
    });
    assert.equal(response.status, 200);
    assert.equal(await response.text(), '{"ok":true}');
  } finally {
    await Promise.all([
      new Promise((resolve) => upstream.close(resolve)),
      new Promise((resolve) => proxy.close(resolve)),
    ]);
    await rm(root, { recursive: true, force: true });
  }
});

test('strips upstream content-encoding and content-length when streaming decoded gzip bodies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'opencode-litellm-proxy-'));
  const outputFile = join(root, 'resolved-model');
  const payload = JSON.stringify({
    id: 'chatcmpl-1',
    choices: [{ message: { content: 'decoded-ok' } }],
  });
  const compressed = gzipSync(Buffer.from(payload, 'utf8'));
  const upstream = createServer((request, response) => {
    if (request.url === '/model/info') {
      response.writeHead(404);
      response.end();
      return;
    }
    response.writeHead(200, {
      'Content-Encoding': 'gzip',
      'Content-Length': String(compressed.byteLength),
      'Content-Type': 'application/json',
      'x-litellm-model-id': 'deployment-1',
    });
    response.end(compressed);
  });
  const upstreamURL = await listen(upstream);
  const proxy = createLiteLLMProxy({ upstream: upstreamURL, outputFile });
  const proxyURL = await listen(proxy);

  try {
    const response = await fetch(`${proxyURL}/v1/chat/completions`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer virtual-key',
        'content-type': 'application/json',
      },
      body: '{"model":"default"}',
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-encoding'), null);
    assert.equal(response.headers.get('content-length'), null);
    assert.deepEqual(await response.json(), JSON.parse(payload));
  } finally {
    await Promise.all([
      new Promise((resolve) => upstream.close(resolve)),
      new Promise((resolve) => proxy.close(resolve)),
    ]);
    await rm(root, { recursive: true, force: true });
  }
});

const SPARK_DOWN =
  "litellm.InternalServerError: InternalServerError: OpenAIException - Connection error.\n\nLiteLLM: model group 'default' failed with the error above and no fallback model group was found for it.";

test('classifies only gateway statuses and connection failures as an unreachable backend', () => {
  assert.equal(backendUnreachable(500, SPARK_DOWN.split('\n')[0]), true);
  assert.equal(backendUnreachable(503, 'anything'), true);
  assert.equal(
    backendUnreachable(500, 'litellm.InternalServerError: model crashed'),
    false,
  );
  assert.equal(
    backendUnreachable(400, 'litellm.BadRequestError: Connection error'),
    false,
  );
  assert.equal(backendUnreachable(504, 'Gateway Timeout'), false);
  assert.equal(backendUnreachable(504, 'Connection error.'), false);
  assert.equal(
    backendUnreachable(
      500,
      'litellm.Timeout: APITimeoutError - Request timed out.',
    ),
    false,
  );
});

test('retains backend-unreachable events until an inference succeeds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'opencode-litellm-proxy-'));
  const outputFile = join(root, 'resolved-model');
  const failureFile = join(root, 'backend-failures');
  let sparkDown = true;
  const upstream = createServer((request, response) => {
    if (request.url === '/model/info') {
      response.writeHead(404);
      response.end();
      return;
    }
    if (sparkDown) {
      response.writeHead(500, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify({ error: { message: SPARK_DOWN, code: '500' } }),
      );
      return;
    }
    response.end('{"ok":true}');
  });
  const upstreamURL = await listen(upstream);
  const proxy = createLiteLLMProxy({
    upstream: upstreamURL,
    outputFile,
    failureFile,
  });
  const proxyURL = await listen(proxy);
  const infer = () =>
    fetch(`${proxyURL}/v1/chat/completions`, {
      method: 'POST',
      body: '{"model":"default"}',
    });

  try {
    const failed = await infer();
    assert.equal(failed.status, 500);
    assert.equal((await failed.json()).error.message, SPARK_DOWN);
    await (await infer()).text();
    const event =
      'LiteLLM model backend unreachable: HTTP 500: litellm.InternalServerError: InternalServerError: OpenAIException - Connection error.\n';
    assert.equal(await readFile(failureFile, 'utf8'), event + event);

    sparkDown = false;
    assert.equal(await (await infer()).text(), '{"ok":true}');
    assert.equal(await readFile(failureFile, 'utf8'), '');
  } finally {
    await Promise.all([
      new Promise((resolve) => upstream.close(resolve)),
      new Promise((resolve) => proxy.close(resolve)),
    ]);
    await rm(root, { recursive: true, force: true });
  }
});

test('records an unreachable LiteLLM edge as a backend failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'opencode-litellm-proxy-'));
  const failureFile = join(root, 'backend-failures');
  const closed = createServer();
  const closedURL = await listen(closed);
  await new Promise((resolve) => closed.close(resolve));
  const proxy = createLiteLLMProxy({
    upstream: closedURL,
    outputFile: join(root, 'resolved-model'),
    failureFile,
  });
  const proxyURL = await listen(proxy);

  try {
    const response = await fetch(`${proxyURL}/v1/chat/completions`, {
      method: 'POST',
      body: '{}',
    });
    assert.equal(response.status, 502);
    await response.text();
    assert.equal(
      await readFile(failureFile, 'utf8'),
      'LiteLLM model backend unreachable: proxy could not reach LiteLLM (ECONNREFUSED)\n',
    );
  } finally {
    await new Promise((resolve) => proxy.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
});

test('counts only a failure to connect, never a response timeout', () => {
  const failure = (code) =>
    Object.assign(new TypeError('fetch failed'), { cause: { code } });
  assert.equal(connectFailureCode(failure('ECONNREFUSED')), 'ECONNREFUSED');
  assert.equal(
    connectFailureCode(failure('UND_ERR_CONNECT_TIMEOUT')),
    'UND_ERR_CONNECT_TIMEOUT',
  );
  assert.equal(
    connectFailureCode(failure('UND_ERR_HEADERS_TIMEOUT')),
    undefined,
  );
  assert.equal(connectFailureCode(failure('UND_ERR_BODY_TIMEOUT')), undefined);
  assert.equal(connectFailureCode(new Error('aborted')), undefined);
});
