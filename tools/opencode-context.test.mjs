import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import contextLifecycle from '../agents/opencode/context-lifecycle/index.js';

const directory = await mkdtemp(join(tmpdir(), 'opencode-context-test-'));
try {
  const root = join(directory, 'AGENTS.md');
  // Exercise the `setup(ctx)` context + compaction + delete hooks.
  await writeFile(root, 'AUTHORITATIVE ROOT\n');
  const registered = new Map();
  let history = [];
  const cleanup = await contextLifecycle.setup({
    session: {
      context: async () => history,
      hook: (name, fn) => registered.set(name, fn),
    },
    event: {
      subscribe: async function* () {
        // Keep idle in unit fixture.
      },
    },
  });
  const context = registered.get('context');
  const exhausted = {
    type: 'assistant',
    finish: 'length',
    tokens: { output: 0, reasoning: 8192 },
    content: [{ type: 'reasoning' }],
  };
  const again = { type: 'synthetic' };
  const reasoningPair = [
    { role: 'assistant', content: exhausted.content },
    { role: 'user' },
  ];
  async function effort(turns) {
    history = turns;
    const options = { maxTokens: 8192 };
    await context({
      sessionID: 'probe',
      options,
      messages: [...reasoningPair, ...reasoningPair],
    });
    return options.reasoningEffort;
  }
  assert.equal(await effort([exhausted, again, exhausted, again]), 'none');
  assert.equal(await effort([exhausted, again]), undefined);
  assert.equal(
    await effort([exhausted, again, exhausted, { type: 'user' }]),
    undefined,
  );
  for (const productive of [
    { finish: 'stop' },
    { tokens: { output: 1, reasoning: 8191 } },
    { content: [{ type: 'tool-call' }] },
  ]) {
    assert.equal(
      await effort([exhausted, again, { ...exhausted, ...productive }, again]),
      undefined,
    );
  }
  const rootSystem = [
    {
      type: 'text',
      text: `System header\nInstructions from: ${root}\nAUTHORITATIVE ROOT\n`,
    },
  ];
  const readPair = (id, filePath, content) => [
    {
      id: `asst_${id}`,
      role: 'assistant',
      content: [
        {
          type: 'tool-call',
          id: `call_${id}`,
          name: 'read',
          input: { path: filePath, offset: 1, limit: 200 },
        },
      ],
    },
    {
      role: 'tool',
      content: [
        {
          type: 'tool-result',
          id: `call_${id}`,
          name: 'read',
          result: { type: 'text', value: content },
        },
      ],
    },
  ];
  const instructionMessage = (text) => ({
    role: 'user',
    metadata: {
      instruction: {
        paths: ['/worktree/app/AGENTS.md', '/worktree/AGENTS.md'],
      },
    },
    content: [{ type: 'text', text }],
  });
  const child = 'Instructions from: /worktree/app/AGENTS.md\nUNIQUE CHILD';
  const duplicate =
    'Instructions from: /worktree/AGENTS.md\nAUTHORITATIVE ROOT\n';

  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'Start task' }] },
    ...readPair('old', '/worktree/source.ts', 'OLD SOURCE'.repeat(20000)),
    instructionMessage(`${child}\n\n\n${duplicate}`),
    // Required protocol documents and working notes must not be sacrificed
    // to the source-code history budget.
    ...readPair(
      'protocol',
      '/protocol/agent-protocol.md',
      'KEEP MD'.repeat(20000),
    ),
    ...readPair('recent1', '/worktree/recent1.ts', 'RECENT1'.repeat(20000)),
    ...readPair('recent2', '/worktree/recent2.ts', 'RECENT2'),
  ];
  await context({
    sessionID: 'ses',
    system: rootSystem,
    messages,
    options: {},
  });
  assert(
    !messages[2].content[0].result.value.includes('OLD SOURCE'),
    'old source read should be evicted',
  );
  assert(
    messages[2].content[0].result.value.includes('retained in session history'),
  );
  assert(
    !messages[3].content[0].text.includes('AUTHORITATIVE ROOT'),
    'duplicate root instructions should be stripped from synthetic message',
  );
  assert(messages[3].content[0].text.includes('UNIQUE CHILD'));
  assert(messages[5].content[0].result.value.includes('KEEP MD'));
  assert(messages[7].content[0].result.value.includes('RECENT1'));

  // A summary request has no root system instructions; continuation still
  // deduplicates a newly loaded root copy without deleting a scoped override.
  const continuation = [instructionMessage(`${child}\n\n\n${duplicate}`)];
  await context({
    sessionID: 'ses',
    system: [{ type: 'text', text: 'Summary system' }],
    messages: continuation,
    options: {},
  });
  assert(!continuation[0].content[0].text.includes('AUTHORITATIVE ROOT'));
  assert(continuation[0].content[0].text.includes('UNIQUE CHILD'));

  // Prefix matches, different sessions, and changed root files must retain
  // their instructions. A changed worktree copy is not an equivalent root.
  const changedCopy = [instructionMessage(`${duplicate}EXTRA RULE`)];
  await context({ sessionID: 'ses', messages: changedCopy, options: {} });
  assert(
    changedCopy[0].content[0].text.includes('AUTHORITATIVE ROOT\nEXTRA RULE'),
  );
  const otherSession = [instructionMessage(duplicate)];
  await context({ sessionID: 'other', messages: otherSession, options: {} });
  assert(otherSession[0].content[0].text.includes('AUTHORITATIVE ROOT'));
  await writeFile(root, 'UPDATED ROOT');
  const changedRoot = [instructionMessage(duplicate)];
  await context({ sessionID: 'ses', messages: changedRoot, options: {} });
  assert(changedRoot[0].content[0].text.includes('AUTHORITATIVE ROOT'));

  const compaction = {
    sessionID: 'ses',
    system: [{ type: 'text', text: 'Summarizer' }],
    messages: [
      { role: 'user', content: [{ type: 'text', text: '<template>' }] },
    ],
    options: { maxTokens: 8192 },
  };
  await registered.get('compaction')(compaction);
  assert.equal(compaction.options.maxTokens, 4096);
  assert.equal(compaction.options.reasoningEffort, 'none');
  assert(JSON.stringify(compaction.messages).includes('next concrete action'));
  const smaller = {
    sessionID: 'ses',
    messages: [],
    options: { maxTokens: 1000 },
  };
  await registered.get('compaction')(smaller);
  assert.equal(smaller.options.maxTokens, 1000);
  assert(JSON.stringify(smaller.messages).includes('next concrete action'));
  cleanup?.();

  console.log(
    'OpenCode request context: instruction identity, continuation, history retention, and summary budget OK',
  );
} finally {
  await rm(directory, { recursive: true, force: true });
}
