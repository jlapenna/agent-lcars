import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  compilePresentation,
  compileScreen,
  interactionSchema,
  invalidField,
  sayUpdateSchema,
  screenQuestionSchema,
} from '@agent-lcars/work';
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
    .split('### Questions for a person')[1]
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
    assert('fields' in input.form, 'Expected a form');
    const { form } = input;
    const choice = form.fields.find((f) => f.kind === 'choice' && f.required);
    assert(choice?.options, 'Expected a required choice with options');
    expect(invalidField(form, {})).toBe(choice.id);
    for (const option of choice.options) {
      expect(invalidField(form, { [choice.id]: option })).toBeUndefined();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  [
    'agents/shared/skills/agent-protocol/reference/implement.md',
    '### Questions for a person',
    2,
  ],
  ['docs/work-interactions.md', '## Interactive screens', 1],
])('documents a valid interactive screen in %s', (file, heading, nth) => {
  const guide = readFileSync(
    path.resolve(import.meta.dirname, '../..', file),
    'utf8',
  );
  const section = guide.split(heading)[1] ?? '';
  const example = section.split('```json')[nth]?.split('```')[0];
  assert(example, 'Missing screen example');
  const form = compileScreen(screenQuestionSchema.parse(JSON.parse(example)));
  expect(form.actions).toHaveLength(2);
});

it('tells the agent what is wrong with a screen before sending it', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'lcars-ask-'));
  try {
    const file = path.join(dir, 'question.json');
    writeFileSync(
      file,
      JSON.stringify({
        requestId: 'bad',
        prompt: 'Bad?',
        surface: {
          version: '1.0',
          createSurface: {
            surfaceId: 'bad',
            catalogId: 'lcars.jlapenna.net:question/v1',
            components: [{ id: 'root', component: 'Text', text: 'No button' }],
          },
        },
      }),
    );
    const deps = defaultWorkCommandDeps({
      LCARS_RUN_ID: 'work:01J5Z3K9QX8F0N2B4V6C8D1E3G/r1',
      LCARS_RUN_TOKEN: 'test-run',
    });
    const errors: string[] = [];
    deps.stderr = (line) => errors.push(line);
    deps.fetchImpl = vi.fn();
    const result = await executeWorkCommand(['ask', '--file', file], deps);
    expect(result.ok).toBe(false);
    expect(errors.join()).toContain('Use one to four buttons.');
    expect(deps.fetchImpl).not.toHaveBeenCalled();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('submits the documented A2UI presentation surface and rejects invalid updates locally', async () => {
  const spec = readFileSync(
    path.resolve(import.meta.dirname, '../../docs/work-interactions.md'),
    'utf8',
  );
  const example = spec
    .split('## Public update content')[1]
    ?.split('```json')[1]
    ?.split('```')[0];
  assert(example, 'Missing A2UI presentation example');
  const parsed = sayUpdateSchema.parse(JSON.parse(example));
  assert(parsed.surface, 'Expected a presentation surface');
  expect(compilePresentation(parsed.surface).components.length).toBeGreaterThan(
    1,
  );

  const dir = mkdtempSync(path.join(tmpdir(), 'lcars-say-'));
  try {
    const file = path.join(dir, 'update.json');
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
    expect(await executeWorkCommand(['say', '--file', file], deps)).toEqual({
      ok: true,
    });
    const input = interactionSchema.parse(body);
    expect(input).toMatchObject({ op: 'say', runId, requestId: 'result' });

    const badFile = path.join(dir, 'bad-update.json');
    writeFileSync(badFile, JSON.stringify({ requestId: 'empty' }));
    const errors: string[] = [];
    deps.stderr = (line) => errors.push(line);
    deps.fetchImpl = vi.fn();
    await expect(
      executeWorkCommand(['say', '--file', badFile], deps),
    ).resolves.toMatchObject({ ok: false });
    expect(errors.join()).toContain(
      'Provide Markdown text or an A2UI surface.',
    );
    expect(deps.fetchImpl).not.toHaveBeenCalled();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
