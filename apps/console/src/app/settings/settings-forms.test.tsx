import { MantineProvider } from '@mantine/core';
import type { ReactNode } from 'react';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./review-policy-actions', () => ({ saveReviewPolicy: vi.fn() }));
vi.mock('./agent-dispatch-actions', () => ({ saveAgentDispatch: vi.fn() }));

import { AgentDispatchForm } from './agent-dispatch-form';
import { ReviewPolicyForm } from './review-policy-form';

/** Every select and checkbox tag in the HTML the server sends. */
function serverControls(form: ReactNode): string[] {
  const html = renderToString(<MantineProvider>{form}</MantineProvider>);
  return html.match(/<select[^>]*>|<input[^>]*type="checkbox"[^>]*>/gu) ?? [];
}

describe('Settings forms before the page is interactive', () => {
  it.each([
    [
      'Coding agents',
      5,
      <AgentDispatchForm
        key="agents"
        initial={{
          off: ['pi'],
          onSince: {},
          revision: 0,
          updatedAt: null,
          updatedBy: null,
        }}
      />,
    ],
    [
      'Review policy',
      3,
      <ReviewPolicyForm
        key="policy"
        labels={[]}
        initial={{
          available: true,
          automaticModelReviewsEnabled: true,
          manualReviewLabelsEnabled: true,
          automaticApprovalEnabled: false,
          automaticReviewsEnabledSince: null,
          revision: 0,
          updatedAt: null,
          updatedBy: null,
        }}
      />,
    ],
  ])('%s takes no choice React would miss', (_name, count, form) => {
    const controls = serverControls(form);
    expect(controls).toHaveLength(count);
    for (const control of controls) expect(control).toContain('disabled=""');
  });
});
