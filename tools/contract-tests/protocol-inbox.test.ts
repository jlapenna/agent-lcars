import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { interactionSchema, invalidField } from '@agent-lcars/work';
import { assert, expect, it, vi } from 'vitest';

import {
  defaultWorkCommandDeps,
  executeWorkCommand,
} from '../../apps/telemetry-watcher/src/lib/work-command';

it('submits the worker guide’s Inbox choices through the CLI and Work schema', async () => {
  const guide = readFileSync(
    path.resolve(
      import.meta.dirname,
      '../../agents/shared/skills/agent-protocol/reference/implement.md',
    ),
    'utf8',
  );
  const example = guide
    .split('### Native Work questions')[1]
    ?.split('```json')[1]
    ?.split('```')[0];
  assert(example, 'Missing worker question example');
  const dir = mkdtempSync(path.join(tmpdir(), 'lcars-ask-'));
  try {
    const file = path.join(dir, 'question.json');
    writeFileSync(file, example);
    const runId = 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1';
    const deps = defaultWorkCommandDeps({
      LCARS_RUN_ID: runId,
      LCARS_RUN_TOKEN: 'test-run',
    });
    let body: unknown;
    deps.stdout = vi.fn();
    deps.fetchImpl = async (_, init) => {
      body = JSON.parse(String(init?.body));
      return Response.json({});
    };
    expect(await executeWorkCommand(['ask', '--file', file], deps)).toEqual({
      ok: true,
    });
    const input = interactionSchema.parse(body);
    if (input.op !== 'ask') throw new Error('Expected an Inbox question');
    expect(input.runId).toBe(runId);
    expect(guide).toContain(`lcars work inbox --ack ${input.form.requestId}`);
    const choice = input.form.fields.find(
      (f) => f.kind === 'choice' && f.required,
    );
    assert(choice?.options, 'Expected a required choice with options');
    expect(invalidField(input.form, {})).toBe(choice.id);
    for (const option of choice.options) {
      expect(invalidField(input.form, { [choice.id]: option })).toBeUndefined();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
