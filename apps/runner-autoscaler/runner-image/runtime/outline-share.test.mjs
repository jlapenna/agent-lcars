/* eslint-disable vitest/no-import-node-test -- runner helper contracts execute with node --test. */
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const script = join(
  dirname(fileURLToPath(import.meta.url)),
  'outline-share.py',
);

async function startMockOutline() {
  const calls = [];
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    if (req.url === '/upload') {
      calls.push({ method: 'upload', size: body.length });
      res.writeHead(204);
      res.end();
      return;
    }
    assert.equal(req.headers.authorization, 'Bearer test-outline-key');
    const parsed = JSON.parse(body || '{}');
    calls.push({ method: req.url, body: parsed });
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/attachments.create') {
      res.end(
        JSON.stringify({
          data: {
            uploadUrl: '/upload',
            form: { key: 'att-1' },
            attachment: { id: 'att-uuid-1' },
          },
        }),
      );
      return;
    }
    if (req.url === '/api/collections.list') {
      res.end(
        JSON.stringify({
          data: [{ id: 'col-shares', name: 'Shares' }],
        }),
      );
      return;
    }
    if (req.url === '/api/documents.create') {
      res.end(
        JSON.stringify({
          data: {
            id: '11111111-2222-3333-4444-555555555555',
            url: '/doc/job-report-abc',
          },
        }),
      );
      return;
    }
    if (req.url === '/api/documents.update') {
      res.end(
        JSON.stringify({
          data: {
            id: parsed.id,
            url: '/doc/job-report-abc',
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

test('outline-share fails when OUTLINE_AGENT_API_KEY is missing', async () => {
  await assert.rejects(
    execFileAsync('python3', [script, '--title', 'Test'], {
      env: { PATH: process.env.PATH },
    }),
    /OUTLINE_AGENT_API_KEY is required/,
  );
});

test('outline-share uploads attachments, creates Shares doc, and prints URL', async () => {
  const mock = await startMockOutline();
  const dir = await mkdtemp(join(tmpdir(), 'outline-share-'));
  try {
    const summaryFile = join(dir, 'summary.md');
    const dataFile = join(dir, 'results.json');
    await writeFile(summaryFile, '# Report\nAll checks green.\n');
    await writeFile(dataFile, '{"ok":true}\n');
    const { stdout } = await execFileAsync(
      'python3',
      [
        script,
        '--title',
        'nightly-audit · jlapenna/agent-lcars',
        '--summary-file',
        summaryFile,
        dataFile,
      ],
      {
        env: {
          PATH: process.env.PATH,
          OUTLINE_URL: mock.url,
          OUTLINE_AGENT_API_KEY: 'test-outline-key',
        },
      },
    );
    assert.equal(stdout.trim(), `${mock.url}/doc/job-report-abc`);
    assert.equal(
      mock.calls.some((entry) => entry.method === 'upload'),
      true,
    );
    const update = mock.calls.find(
      (entry) => entry.method === '/api/documents.update',
    );
    assert.ok(update);
    assert.match(update.body.text, /All checks green/);
    assert.match(update.body.text, /results\.json/);
  } finally {
    await mock.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('outline-share --doc appends to an existing document', async () => {
  const mock = await startMockOutline();
  try {
    const docId = '11111111-2222-3333-4444-555555555555';
    const { stdout } = await execFileAsync(
      'python3',
      [script, '--doc', docId, '--summary', 'Follow-up note'],
      {
        env: {
          PATH: process.env.PATH,
          OUTLINE_URL: mock.url,
          OUTLINE_AGENT_API_KEY: 'test-outline-key',
        },
      },
    );
    assert.equal(stdout.trim(), `${mock.url}/doc/job-report-abc`);
    const update = mock.calls.find(
      (entry) => entry.method === '/api/documents.update',
    );
    assert.deepEqual(update.body, {
      id: docId,
      text: 'Follow-up note',
      append: true,
    });
  } finally {
    await mock.close();
  }
});
