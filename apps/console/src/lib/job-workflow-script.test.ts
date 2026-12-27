import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';

import { parseWorkflowScript } from './job-workflow-script';
import {
  parseJobDefinition,
  renderHarnessJobPrompt,
  resolveJobParameters,
} from './repository-job-definition';

const script = `export const meta = {
  name: 'route-audit',
  description: 'Check every route',
  phases: [{ title: 'Check', detail: 'one agent per area' }, { title: 'Report' }],
}
phase('Check')
const found = await parallel(args.areas.split(' ').map((a) => () => agent(a)))
return found.join()
`;
const size = { cpu: 2, memory: '6Gi', storage: '24Gi' };

function define(
  overrides: {
    execution?: object;
    state?: object;
    inputs?: object;
    contract?: string;
  } = {},
  text = script,
) {
  return parseJobDefinition(
    'octo/repo',
    'a'.repeat(40),
    'route-audit',
    stringify({
      version: 1,
      description: 'Audit routes',
      triggers: { manual: true },
      execution: {
        harness: 'claude',
        workflow: './workflow.js',
        profile: 'repository',
        timeout: '60m',
        maxAttempts: 1,
        resources: { requests: { ...size }, limits: { ...size } },
        ...overrides.execution,
      },
      inputs: overrides.inputs ?? { mode: 'report' },
      parameters: [
        {
          key: 'areas',
          description: 'Areas',
          input_type: 'string',
          requirement: 'optional',
          default: 'api ui',
        },
      ],
      concurrency: { maxRuns: 1, overlap: 'skip' },
      state: overrides.state ?? { previousSuccessfulResult: false },
      result: {
        contract: overrides.contract ?? 'report-v1',
        requiredArtifacts: ['report.md'],
      },
    }),
    text,
  );
}

describe('workflow scripts', () => {
  it('reads meta without running the script', () => {
    expect(parseWorkflowScript(script)).toEqual({
      description: 'Check every route',
      phases: [
        { title: 'Check', detail: 'one agent per area' },
        { title: 'Report' },
      ],
    });
  });

  it.each([
    ['a syntax error', `${script}\nconst = 1`, /Unexpected token/],
    ['a later export', `${script}\nexport const y = 1`, /import.*export/],
    ['a later import', `${script}\nimport fs from 'fs'`, /import/],
    [
      'a dynamic import',
      `${script}\nawait import('./helper.js')`,
      /cannot import/,
    ],
    ['no meta', `const x = 1\n${script}`, /must start with/],
    [
      'a computed meta',
      `export const meta = { name: 'a', description: String(1) }`,
      /plain literal/,
    ],
    [
      'a spread in meta',
      `export const meta = { ...x, name: 'a', description: 'b' }`,
      /plain literal/,
    ],
    ['no description', `export const meta = { name: 'a' }`, /description/],
  ])('refuses %s', (_, text, message) => {
    expect(() => parseWorkflowScript(text)).toThrow(message);
  });
});

describe('workflow jobs', () => {
  it('runs the pinned script with inputs and parameters as args', () => {
    const definition = define();
    const text = renderHarnessJobPrompt(
      definition,
      resolveJobParameters(definition, { areas: 'x\n```\n{{ mode }}' }),
      null,
      '## Artifact outputs',
    );
    expect(text).toContain(
      `git show ${'a'.repeat(40)}:.lcars/jobs/route-audit/workflow.js >`,
    );
    const args = /```json\n(.*)\n```/u.exec(text)?.[1];
    expect(JSON.parse(args!)).toEqual({
      repository: 'octo/repo',
      areas: 'x\n```\n{{ mode }}',
      mode: 'report',
    });
    expect(text).not.toContain('export const meta');
    expect(text).toContain('## Artifact outputs');
  });

  it('drops artifact instructions that no longer fit an admitted brief', () => {
    const definition = define();
    const render = (areas: string, artifacts = '') =>
      renderHarnessJobPrompt(definition, { areas }, null, artifacts);
    let size = 250_000;
    const fits = (length: number) => {
      try {
        return Boolean(render('x'.repeat(length)));
      } catch {
        return false;
      }
    };
    while (fits(size + 100)) size += 100;
    expect(fits(size)).toBe(true);
    const text = render('x'.repeat(size), `## Artifact ${'y'.repeat(500)}`);
    expect(text).toBe(render('x'.repeat(size)));
  });

  it.each([
    ['both prompt and workflow', { execution: { prompt: './prompt.md' } }],
    ['neither', { execution: { workflow: undefined } }],
    ['another harness', { execution: { harness: 'codex' } }],
    ['a fallback', { execution: { fallbackHarnesses: ['codex'] } }],
    ['a baseline', { state: { previousSuccessfulResult: true } }],
    ['a pull request result', { contract: 'deliverable-v1' }],
    ['a reserved input', { inputs: { repository: 'x' } }],
  ])('refuses %s', (_, overrides) => {
    expect(() => define(overrides)).toThrow();
  });
});
