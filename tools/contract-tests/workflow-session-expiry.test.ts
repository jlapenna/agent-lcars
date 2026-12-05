import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

import { SESSION_EXPIRY_WORKFLOW_FILE } from '../../apps/console/src/lib/github-actions-oidc';

const workflow = parse(
  readFileSync(`.github/workflows/${SESSION_EXPIRY_WORKFLOW_FILE}`, 'utf8'),
);
const job = workflow.jobs.expire;
const steps: { id?: string; run?: string; env?: Record<string, string> }[] =
  job.steps;

describe('work session expiry workflow', () => {
  it('requests an OIDC bearer for the session-expiry verifier', () => {
    expect(steps.find((step) => step.id === 'expiry-token')?.run).toMatch(
      /&audience=agent-lcars-session-expiry"/,
    );
  });

  it('grants write access only to id-token at the workflow and job scopes', () => {
    const writes = (permissions: Record<string, string>) =>
      Object.entries(permissions).filter(([, access]) => access === 'write');

    expect(writes(workflow.permissions)).toEqual([['id-token', 'write']]);
    expect(writes(job.permissions ?? workflow.permissions)).toEqual([
      ['id-token', 'write'],
    ]);
  });

  it('passes the dispatched item and bearer to the expiry CLI', () => {
    expect(workflow.on.workflow_dispatch.inputs).toHaveProperty('item');
    const expiry = steps.find((step) =>
      step.run?.includes('apps/telemetry-watcher/bin/session-expiry.ts'),
    );
    expect(expiry?.env).toMatchObject({
      SESSION_EXPIRY_BEARER: '${{ steps.expiry-token.outputs.token }}',
      SESSION_EXPIRY_ITEM: '${{ inputs.item }}',
    });
  });
});
