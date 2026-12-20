import { describe, expect, it } from 'vitest';

import { backendUnreachable as clawBackendUnreachable } from '../../apps/runner-autoscaler/claw-image/openclaw-harness.mjs';
import { backendUnreachable as opencodeBackendUnreachable } from '../../apps/runner-autoscaler/runner-image/opencode-litellm-proxy.mjs';

// The claw image cannot import the runner image's OpenCode proxy, so it
// carries its own copy of the proxy's rule for a model backend that did not
// answer (docs/lifecycle-systems.md). The two must give the same answer.
describe('claw backend-unreachable rule', () => {
  const details = [
    'litellm.InternalServerError: InternalServerError: OpenAIException - Connection error.. Received Model Group=default',
    'litellm.InternalServerError: model crashed',
    'APIConnectionError',
    'ConnectError',
    'ECONNREFUSED',
    'EHOSTUNREACH',
    'ENETUNREACH',
    'litellm.Timeout: Request timed out',
    '',
  ];
  it.each([400, 429, 500, 501, 502, 503, 504, 529])(
    'answers HTTP %i as the OpenCode proxy does',
    (status) => {
      for (const detail of details)
        expect(clawBackendUnreachable(status, detail)).toBe(
          opencodeBackendUnreachable(status, detail),
        );
    },
  );
});
