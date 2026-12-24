import { describe, expect, it } from 'vitest';

import { antigravityAdapter } from './antigravity-transcript-adapter';
import { codexAdapter } from './codex-transcript-adapter';
import { opencodeAdapter } from './opencode-transcript-adapter';
import {
  classifyPlanFilePath,
  classifyProofFilePath,
  parseMarkdownPlan,
  parseProofReport,
} from './plan-parser';
import { reduceTranscript } from './reducer';
import { buildSessionDoc, parseSessionDoc } from './session-doc';
import {
  buildSessionPlan,
  MAX_SESSION_PLAN_PROOFS,
  MAX_SESSION_PLAN_STEPS,
  mergeSessionPlans,
  normalizePlanPath,
  parseSessionPlan,
} from './session-plan';

describe('session-plan', () => {
  it('normalizes paths without leaking workstation home directories', () => {
    expect(
      normalizePlanPath(
        '/home/jlapenna/p/agent-lcars/openspec/changes/add-plans/tasks.md',
        '/home/jlapenna/p/agent-lcars',
      ),
    ).toBe('openspec/changes/add-plans/tasks.md');

    expect(normalizePlanPath('/home/jlapenna/.claude/plans/shiny-fox.md')).toBe(
      '~/.claude/plans/shiny-fox.md',
    );

    expect(normalizePlanPath('/home/jlapenna/.codex/plans/rollout.md')).toBe(
      '~/.codex/plans/rollout.md',
    );

    expect(
      normalizePlanPath(
        '/home/jlapenna/.gemini/antigravity-cli/brain/abc/egm_lite_checklist.md',
      ),
    ).toBe('egm_lite_checklist.md');
  });

  it('parses EGM-Lite checklists with spec review and assumption proofs', () => {
    const markdown = [
      '# EGM-Lite Checklist: Native Plans',
      '',
      '**Spec Review Status:** [✅ LGTM] Zero blockers',
      '',
      '## Implementation',
      '- [x] Add [session-plan.ts](file:///home/jlapenna/p/agent-lcars/libs/telemetry/src/lib/session-plan.ts)',
      '- [/] Wire hook discovery [⏳ ACK]',
      '- [ ] Render UI panel [⚠️ UNVERIFIED]',
      '',
      '---',
      '### 🔍 Assumption Lifecycle Legend:',
      '- `[⚠️ UNVERIFIED]`: Siloed external contract.',
      '- `[⏳ ACK]`: Acknowledged assumption.',
    ].join('\n');

    const plan = parseMarkdownPlan(markdown, {
      filePath: '/home/jlapenna/p/agent-lcars/egm_lite_checklist.md',
      cwd: '/home/jlapenna/p/agent-lcars',
    });

    expect(plan).toBeDefined();
    expect(plan?.format).toBe('egm-lite');
    expect(plan?.title).toBe('EGM-Lite Checklist: Native Plans');
    expect(plan?.sourcePath).toBe('egm_lite_checklist.md');
    expect(plan?.totalSteps).toBe(3);
    expect(plan?.completedSteps).toBe(1);
    expect(plan?.inProgressSteps).toBe(1);
    expect(plan?.steps[0]).toEqual({
      title: 'Add session-plan.ts',
      status: 'completed',
      section: 'Implementation',
    });
    expect(plan?.proofs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          label: 'Spec Review',
          kind: 'spec-review',
          status: 'passed',
        }),
        expect.objectContaining({
          label: 'Unverified Assumptions',
          status: 'pending',
          detail: '1 unverified',
        }),
        expect.objectContaining({
          label: 'Empirical Tests',
          status: 'pending',
          detail: '1 scheduled',
        }),
      ]),
    );
  });

  it('parses OpenSpec tasks.md bundles with sections', () => {
    const markdown = [
      '# Tasks: add-oauth-login',
      '',
      '## 1. Backend',
      '- [x] 1.1 Add token exchange route',
      '- [x] 1.2 Add unit tests',
      '',
      '## 2. UI',
      '- [ ] 2.1 Render sign-in button',
    ].join('\n');

    const plan = parseMarkdownPlan(markdown, {
      filePath: '/repo/openspec/changes/add-oauth-login/tasks.md',
      cwd: '/repo',
    });

    expect(plan?.format).toBe('egm-openspec');
    expect(plan?.sourcePath).toBe('openspec/changes/add-oauth-login/tasks.md');
    expect(plan?.totalSteps).toBe(3);
    expect(plan?.completedSteps).toBe(2);
    expect(plan?.steps[2]?.section).toBe('2. UI');
  });

  it('parses EGM Classic design docs with Detailed Implementation Plan and Verification Plan', () => {
    const markdown = [
      '# Native EGM Support',
      '',
      '## Overview',
      'Summary text.',
      '',
      '## Detailed Implementation Plan',
      '',
      '#### 1. `libs/telemetry/src/lib/session-plan.ts` (Create)',
      '#### 2. `apps/console/src/app/sessions/[id]/session-plan-panel.tsx` (Create)',
      '',
      '### Verification Plan',
      '- [x] Unit tests pass',
      '- [x] Console build smoke passes',
      '',
      '*Drafted with EGM*',
    ].join('\n');

    const plan = parseMarkdownPlan(markdown, {
      filePath: '/repo/docs/designs/egm-support.md',
      cwd: '/repo',
    });

    expect(plan?.format).toBe('egm-classic');
    expect(plan?.title).toBe('Native EGM Support');
    expect(plan?.sourcePath).toBe('docs/designs/egm-support.md');
    expect(plan?.proofs).toContainEqual({
      label: 'Verification Plan',
      kind: 'verification',
      status: 'passed',
      detail: '2/2 verified',
    });
  });

  it('classifies popular plan and proof paths', () => {
    expect(classifyPlanFilePath('docs/superpowers/plans/2026-12-23-x.md')).toBe(
      'superpowers-plan',
    );
    expect(classifyPlanFilePath('/home/u/.claude/plans/foo.md')).toBe(
      'claude-plan',
    );
    expect(classifyPlanFilePath('/home/u/.codex/plans/bar.md')).toBe(
      'codex-plan',
    );
    expect(classifyPlanFilePath('PLAN.md')).toBe('markdown-plan');
    expect(classifyPlanFilePath('docs/designs/README.md')).toBeUndefined();

    expect(classifyProofFilePath('goldfish_review_report.md')?.kind).toBe(
      'goldfish-review',
    );
    expect(classifyProofFilePath('critic_report.md')?.kind).toBe('spec-review');
    expect(classifyProofFilePath('2026-12-23_DRIFT_REPORT.md')?.kind).toBe(
      'drift-report',
    );
    expect(classifyProofFilePath('proof.md')?.kind).toBe('verification');
  });

  it('parses EGM proof reports with blockers and LGTM verdicts', () => {
    const failed = parseProofReport(
      '# Goldfish Review\n\n- [Blocker] Missing bounds check\n- [Major] Unclear error path\n',
      '/repo/goldfish_review_report.md',
      '/repo',
    );
    expect(failed).toEqual({
      label: 'Goldfish Review',
      kind: 'goldfish-review',
      status: 'failed',
      path: 'goldfish_review_report.md',
      detail: '1 blocker, 1 major',
    });

    const passed = parseProofReport(
      '# Critic Review\n\nVerdict: [✅ LGTM]\n',
      '/repo/critic_report.md',
      '/repo',
    );
    expect(passed).toEqual({
      label: 'Critic Review',
      kind: 'spec-review',
      status: 'passed',
      path: 'critic_report.md',
      detail: 'LGTM',
    });
  });

  it('truncates plans beyond MAX_SESSION_PLAN_STEPS while preserving exact counts', () => {
    const steps = Array.from(
      { length: MAX_SESSION_PLAN_STEPS + 12 },
      (_, i) => ({
        title: `Step ${i + 1}`,
        status: i < 20 ? ('completed' as const) : ('pending' as const),
      }),
    );
    const plan = buildSessionPlan({ format: 'markdown-plan', steps });
    expect(plan.totalSteps).toBe(MAX_SESSION_PLAN_STEPS + 12);
    expect(plan.completedSteps).toBe(20);
    expect(plan.steps).toHaveLength(MAX_SESSION_PLAN_STEPS);
    expect(plan.truncated).toBe(true);
    expect(parseSessionPlan(plan)).toEqual(plan);
  });

  it('merges EGM classic design doc proofs with live tool-call steps', () => {
    const egmFilePlan = buildSessionPlan({
      format: 'egm-classic',
      title: 'Auth Redesign',
      sourcePath: 'docs/designs/auth.md',
      steps: [],
      proofs: [
        { label: 'Goldfish Review', kind: 'goldfish-review', status: 'passed' },
      ],
    });
    const toolPlan = buildSessionPlan({
      format: 'claude-plan',
      steps: [
        { title: 'Add schema', status: 'completed' },
        { title: 'Wire UI', status: 'in_progress' },
      ],
    });
    const merged = mergeSessionPlans(egmFilePlan, toolPlan);
    expect(merged?.format).toBe('egm-classic');
    expect(merged?.sourcePath).toBe('docs/designs/auth.md');
    expect(merged?.totalSteps).toBe(2);
    expect(merged?.completedSteps).toBe(1);
    expect(merged?.proofs).toHaveLength(1);
  });

  it('keeps step counters of a plan over the step cap when merging proofs', () => {
    const steps = Array.from({ length: 80 }, (_, i) => ({
      title: `Step ${i}`,
      status: i < 30 ? ('completed' as const) : ('pending' as const),
    }));
    const filePlan = buildSessionPlan({ format: 'egm-lite', steps });
    const proofPlan = buildSessionPlan({
      format: 'egm-lite',
      steps: [],
      proofs: [{ label: 'Proof', kind: 'verification', status: 'passed' }],
    });
    for (const merged of [
      mergeSessionPlans(filePlan, undefined, proofPlan.proofs),
      mergeSessionPlans(filePlan, proofPlan),
    ]) {
      expect(merged?.totalSteps).toBe(80);
      expect(merged?.completedSteps).toBe(30);
      expect(merged?.truncated).toBe(true);
      expect(merged?.steps).toHaveLength(50);
      expect(merged?.proofs).toHaveLength(1);
    }
  });

  it('prefers the latest proof status when duplicate proofs share kind, label, and path', () => {
    const filler = Array.from(
      { length: MAX_SESSION_PLAN_PROOFS - 1 },
      (_, i) => ({
        label: `Check ${i + 1}`,
        kind: 'verification' as const,
        status: 'passed' as const,
      }),
    );
    const plan = buildSessionPlan({
      format: 'egm-lite',
      steps: [{ title: 'Ship fix', status: 'completed' }],
      proofs: [
        {
          label: 'Goldfish Review',
          kind: 'goldfish-review',
          status: 'failed',
          path: 'goldfish_review_report.md',
          detail: '1 blocker',
        },
        ...filler,
        {
          label: 'Goldfish Review',
          kind: 'goldfish-review',
          status: 'passed',
          path: 'goldfish_review_report.md',
          detail: 'LGTM',
        },
        {
          label: 'Overflow Proof',
          kind: 'verification',
          status: 'passed',
        },
      ],
    });

    expect(plan.proofs).toHaveLength(MAX_SESSION_PLAN_PROOFS);
    expect(plan.proofs?.[0]).toEqual({
      label: 'Goldfish Review',
      kind: 'goldfish-review',
      status: 'passed',
      path: 'goldfish_review_report.md',
      detail: 'LGTM',
    });
    expect(plan.proofs?.some((proof) => proof.label === 'Overflow Proof')).toBe(
      false,
    );
  });

  it('lets freshly read file and companion proofs override stale existing proofs on merge', () => {
    const existingPlan = buildSessionPlan({
      format: 'egm-lite',
      sourcePath: 'egm_lite_checklist.md',
      steps: [{ title: 'Step 1', status: 'in_progress' }],
      proofs: [
        {
          label: 'Spec Review',
          kind: 'spec-review',
          status: 'failed',
          detail: '1 blocker',
        },
        {
          label: 'Goldfish Review',
          kind: 'goldfish-review',
          status: 'failed',
          path: 'goldfish_review_report.md',
          detail: '1 blocker',
        },
      ],
    });
    const freshFilePlan = buildSessionPlan({
      format: 'egm-lite',
      sourcePath: 'egm_lite_checklist.md',
      steps: [{ title: 'Step 1', status: 'completed' }],
      proofs: [
        {
          label: 'Spec Review',
          kind: 'spec-review',
          status: 'passed',
          detail: 'LGTM',
        },
      ],
    });
    const freshExtraProofs = [
      {
        label: 'Goldfish Review',
        kind: 'goldfish-review' as const,
        status: 'passed' as const,
        path: 'goldfish_review_report.md',
        detail: 'LGTM',
      },
    ];

    const merged = mergeSessionPlans(
      freshFilePlan,
      existingPlan,
      freshExtraProofs,
    );
    expect(merged?.proofs).toEqual([
      {
        label: 'Spec Review',
        kind: 'spec-review',
        status: 'passed',
        detail: 'LGTM',
      },
      {
        label: 'Goldfish Review',
        kind: 'goldfish-review',
        status: 'passed',
        path: 'goldfish_review_report.md',
        detail: 'LGTM',
      },
    ]);

    const mergedToolOnly = mergeSessionPlans(
      undefined,
      existingPlan,
      freshExtraProofs,
    );
    expect(
      mergedToolOnly?.proofs?.find(
        (proof) => proof.label === 'Goldfish Review',
      ),
    ).toEqual(freshExtraProofs[0]);
  });

  it('keeps a new file proof when the existing plan already fills every slot', () => {
    const existingPlan = buildSessionPlan({
      format: 'egm-lite',
      steps: [{ title: 'Step 1', status: 'completed' }],
      proofs: Array.from({ length: MAX_SESSION_PLAN_PROOFS }, (_, i) => ({
        label: `Check ${i + 1}`,
        kind: 'verification' as const,
        status: 'passed' as const,
      })),
    });
    const failed = {
      label: 'Spec Review',
      kind: 'spec-review' as const,
      status: 'failed' as const,
    };
    const filePlan = buildSessionPlan({
      format: 'egm-lite',
      steps: [{ title: 'Step 1', status: 'completed' }],
      proofs: [failed],
    });

    for (const merged of [
      mergeSessionPlans(filePlan, existingPlan),
      mergeSessionPlans(undefined, existingPlan, [failed]),
    ]) {
      expect(merged?.proofs).toHaveLength(MAX_SESSION_PLAN_PROOFS);
      expect(merged?.proofs).toContainEqual(failed);
    }
  });

  it('drops malformed plan on parseSessionDoc without breaking session read', () => {
    const summary = {
      sessionId: 'sess-1',
      source: 'cli' as const,
      agent: 'claude-code' as const,
      startedAt: '2026-12-23T15:00:00.000Z',
      lastActivityAt: '2026-12-23T15:05:00.000Z',
      turns: 1,
      toolCallCounts: {},
      tokens: {
        inputTokens: 10,
        outputTokens: 5,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
      },
      deliverables: { prNumbers: [], commitShas: [] },
    };
    const doc = buildSessionDoc(summary, 'live');
    const parsed = parseSessionDoc({ ...doc, plan: { format: 'bogus' } });
    expect(parsed.plan).toBeUndefined();
  });

  it('extracts TodoWrite and inline EGM files from Claude transcripts', () => {
    const lines = [
      JSON.stringify({
        type: 'assistant',
        sessionId: 'claude-plan-1',
        cwd: '/repo',
        timestamp: '2026-12-23T15:00:00.000Z',
        message: {
          id: 'm1',
          role: 'assistant',
          content: [
            {
              type: 'tool_use',
              id: 't1',
              name: 'TodoWrite',
              input: {
                todos: [
                  { content: 'Write spec', status: 'completed' },
                  { content: 'Implement parser', status: 'in_progress' },
                ],
              },
            },
            {
              type: 'tool_use',
              id: 't2',
              name: 'Write',
              input: {
                file_path: '/repo/egm_lite_checklist.md',
                content:
                  '# EGM Plan\n- [x] Step A\n- [ ] Step B\n**Spec Review Status:** LGTM\n',
              },
            },
            {
              type: 'tool_use',
              id: 't3',
              name: 'Write',
              input: {
                file_path: '/repo/goldfish_review_report.md',
                content: '# Review\nLGTM\n',
              },
            },
          ],
        },
      }),
    ].join('\n');

    const [summary] = reduceTranscript(lines);
    expect(summary?.plan?.format).toBe('egm-lite');
    expect(summary?.plan?.totalSteps).toBe(2);
    expect(summary?.plan?.completedSteps).toBe(1);
    expect(summary?.plan?.proofs).toHaveLength(2);
  });

  it('extracts update_plan from Codex transcripts', () => {
    const lines = [
      JSON.stringify({
        type: 'session_meta',
        timestamp: '2026-12-23T15:00:00.000Z',
        payload: {
          id: 'codex-plan-1',
          originator: 'codex_cli_rs',
          cwd: '/repo',
        },
      }),
      JSON.stringify({
        type: 'response_item',
        timestamp: '2026-12-23T15:01:00.000Z',
        payload: {
          type: 'function_call',
          call_id: 'c1',
          name: 'update_plan',
          arguments: JSON.stringify({
            explanation: 'Roll out plans',
            plan: [
              { step: 'Add types', status: 'completed' },
              { step: 'Add UI', status: 'in_progress' },
            ],
          }),
        },
      }),
    ];

    const [summary] = codexAdapter.reduce(lines);
    expect(summary?.plan?.format).toBe('codex-plan');
    expect(summary?.plan?.title).toBe('Roll out plans');
    expect(summary?.plan?.completedSteps).toBe(1);
    expect(summary?.plan?.inProgressSteps).toBe(1);
  });

  it('extracts update_steps from Antigravity transcripts', () => {
    const lines = [
      JSON.stringify({
        step_index: 0,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        conversationId: 'agy-plan-1',
        created_at: '2026-12-23T15:00:00.000Z',
        tool_calls: [
          {
            name: 'update_steps',
            args: {
              steps: [
                { title: 'Draft spec', status: 'done' },
                { title: 'Build UI', status: 'in_progress' },
                { title: 'Verify', status: 'pending' },
              ],
            },
          },
        ],
      }),
    ];

    const [summary] = antigravityAdapter.reduce(lines);
    expect(summary?.plan?.format).toBe('antigravity-plan');
    expect(summary?.plan?.totalSteps).toBe(3);
    expect(summary?.plan?.completedSteps).toBe(1);
    expect(summary?.plan?.inProgressSteps).toBe(1);
  });

  it('extracts todowrite from OpenCode v2 exports', () => {
    const payload = JSON.stringify({
      info: { id: 'oc-plan-1', time: { created: 1766502000000 } },
      messages: [
        {
          id: 'm1',
          type: 'assistant',
          time: { created: 1766502010000 },
          content: [
            {
              type: 'tool',
              name: 'todowrite',
              input: {
                todos: [
                  { content: 'Check schema', status: 'completed' },
                  { content: 'Run tests', status: 'pending' },
                ],
              },
            },
          ],
        },
      ],
    });

    const [summary] = opencodeAdapter.reduce([payload]);
    expect(summary?.plan?.format).toBe('opencode-plan');
    expect(summary?.plan?.totalSteps).toBe(2);
    expect(summary?.plan?.completedSteps).toBe(1);
  });
});
