import { describe, expect, it } from 'vitest';
import { stringify } from 'yaml';

import { builtinJobNames } from './builtin-jobs';
import {
  type JobDefinition,
  parseJobDefinition,
  renderHarnessJobPrompt,
  resolveJobParameters,
} from './repository-job-definition';

const required: Record<string, Record<string, string>> = {
  'ci-times': { workflows: 'ci.yml e2e.yml' },
  'hindsight-dream': { claims: 'API routes' },
};

function use(
  uses: string,
  extra: Record<string, unknown> = {},
  name = uses,
): JobDefinition {
  return parseJobDefinition(
    'octo/repo',
    'a'.repeat(40),
    name,
    stringify({ version: 1, uses, with: required[uses] ?? {}, ...extra }),
    undefined,
  );
}

function prompt(definition: JobDefinition, values = {}): string {
  return renderHarnessJobPrompt(
    definition,
    resolveJobParameters(definition, values),
    null,
  );
}

describe('built-in jobs', () => {
  it.each(builtinJobNames())('%s expands and renders completely', (name) => {
    const definition = use(name);
    expect(definition).toMatchObject({ name, builtin: name });
    const text = prompt(definition);
    expect(text).toContain('octo/repo');
    expect(text).not.toMatch(/\{\{|jlapenna\/agent-lcars|sprinkles/iu);
    // A declared parameter nothing renders is a setting that does nothing.
    for (const { key } of definition.parameters)
      expect(definition.recipeText).toContain(`{{ ${key} }}`);
  });

  it.each([
    ['ci-times', /regressed rows/i, /unfixed.*reason/i],
    ['dev-speed', /ranked table/i, /times it promises.*unfinished/i],
    ['session-review', /ranked patterns.*counts/i, /prevents.*unfinished/i],
  ] as const)(
    '%s carries PR findings into the next run',
    (name, findings, followUp) => {
      // Only the final message becomes the baseline. Instructions for the PR
      // body alone cannot carry outstanding work forward.
      const handoff = prompt(use(name))
        .split(/\n\s*\n/)
        .find((paragraph) => /final message/i.test(paragraph));
      expect(handoff, 'Missing final message instructions').toBeDefined();
      expect(handoff).toMatch(/next run/i);
      expect(handoff).toMatch(/PR link/i);
      expect(handoff).toMatch(findings);
      expect(handoff).toMatch(followUp);
    },
  );

  it.each(['ci-times', 'dev-speed', 'session-review'])(
    "%s does not park on another repository's problem",
    (name) => {
      // Every repository runs these, so one shared cause would otherwise ask
      // the maintainer the same question once per repository.
      expect(prompt(use(name))).toMatch(
        /belong to another repository are not a reason to park/,
      );
    },
  );

  it.each(['ci-times', 'dev-speed', 'session-review'])(
    '%s defaults to the proprietary pool and respects legacy lists',
    (name) => {
      expect(use(name).job.execution).toMatchObject({
        agent: { pool: 'proprietary' },
      });
      expect(
        use(name, { execution: { timeout: '40m' } }).job.execution,
      ).toMatchObject({
        agent: { pool: 'proprietary' },
        timeout: '40m',
      });
      expect(
        use(name, { execution: { fallbackAgents: [] } }).job.execution,
      ).toMatchObject({
        harness: 'codex',
        fallbackHarnesses: [],
      });
    },
  );

  it('skill-regressions parks a failed scan with an outcome Work records', () => {
    const text = prompt(use('skill-regressions'));
    expect(text).toMatch(/nonzero exit is a failed scan: park/);
    expect(text).not.toMatch(/failed native Work outcome/);
  });

  it.each(['hindsight-dream', 'skill-regressions'])(
    '%s keeps its OpenCode primary with or without a legacy list',
    (name) => {
      expect(use(name).job.execution).toMatchObject({ harness: 'opencode' });
      expect(
        use(name, { execution: { fallbackHarnesses: ['agy'] } }).job.execution,
      ).toMatchObject({
        harness: 'opencode',
        fallbackHarnesses: ['agy'],
      });
    },
  );

  it('replaces the built-in pool with the requested pool', () => {
    const { job } = use('ci-times', { execution: { agent: { pool: 'any' } } });
    expect(job.execution).toMatchObject({ agent: { pool: 'any' } });
    expect(job.execution).not.toHaveProperty('fallbackHarnesses');
  });

  it('applies parameters and overrides and keeps the rest', () => {
    const base = use('ci-times');
    const changed = use('ci-times', {
      description: 'Ours',
      triggers: { manual: true },
      execution: { harness: 'claude', profile: 'job-artifacts' },
      with: { workflows: 'build.yml', instructions: 'Skip nightlies.' },
    });
    expect(changed.job).toMatchObject({
      description: 'Ours',
      triggers: { manual: true },
      execution: {
        harness: 'claude',
        profile: 'job-artifacts',
        timeout: base.job.execution.timeout,
        resources: base.job.execution.resources,
      },
      result: base.job.result,
    });
    expect(changed.job.triggers.schedule).toBeUndefined();
    expect(changed.job.execution).not.toHaveProperty('fallbackHarnesses');
    expect(changed.digest).not.toBe(base.digest);
    expect(prompt(changed)).toContain('Skip nightlies.');
    // `with` sets defaults, so one manual run can still differ.
    expect(prompt(changed, { workflows: 'other.yml' })).toContain('other.yml');
  });

  it('pins an explicitly named agent without inheriting pool members', () => {
    const { job } = use('ci-times', { execution: { agent: 'pi' } });
    expect(job.execution).toMatchObject({ harness: 'pi' });
    expect(job.execution).not.toHaveProperty('fallbackHarnesses');
  });

  it.each([
    [{ agent: 'pi', fallbackAgents: ['claude'] }, 'pi', ['claude']],
    [{ fallbackAgents: ['agy', 'pi'] }, 'codex', ['agy', 'pi']],
    [{ fallbackHarnesses: ['agy'] }, 'codex', ['agy']],
  ] as const)(
    'merges %j with the built-in defaults',
    (execution, harness, fallbackHarnesses) => {
      expect(use('ci-times', { execution }).job.execution).toMatchObject({
        harness,
        fallbackHarnesses,
      });
    },
  );

  it.each([
    { agent: { pool: 'any' }, fallbackAgents: [] },
    { agent: 'planner', fallbackAgents: [] },
    { harness: 'planner' },
    { agent: 'claude', fallbackAgents: ['claude'] },
    { agent: 'claude', fallbackHarnesses: [] },
    { harness: 'pi', fallbackAgents: [] },
    { agent: 'pi', harness: 'claude' },
    { fallbackAgents: ['planner'] },
  ])('rejects invalid built-in selection %j', (execution) => {
    expect(() => use('hindsight-dream', { execution })).toThrow();
  });

  it('may be renamed, except the job other code knows by name', () => {
    expect(use('ci-times', {}, 'weekly')).toMatchObject({
      name: 'weekly',
      builtin: 'ci-times',
    });
    expect(() => use('hindsight-dream', {}, 'nightly')).toThrow(
      /must keep that name/,
    );
  });

  it.each([
    ['an unknown built-in', { uses: '../ci-times' }, /Unknown built-in job/],
    ['an unknown parameter', { with: { workflow: 'x' } }, /no parameter/],
    ['a missing required parameter', { with: {} }, /needs "workflows"/],
    ['a field the built-in owns', { inputs: {} }, /inputs/],
    [
      'an invalid override',
      { execution: { timeout: '900m' } },
      /timeout|execution/,
    ],
  ])('rejects %s', (_, extra, message) => {
    expect(() => use('ci-times', extra)).toThrow(message);
  });
});
