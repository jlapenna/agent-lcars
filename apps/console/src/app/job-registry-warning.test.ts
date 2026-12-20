import { beforeEach, describe, expect, it, vi } from 'vitest';

const { context, listFor } = vi.hoisted(() => ({
  context: vi.fn(),
  listFor: vi.fn(),
}));
vi.mock('./work/context', () => ({ context }));
vi.mock('../lib/repository-jobs-runtime', () => ({
  repositoryJobs: () => ({ listFor }),
}));

import {
  JOB_REGISTRY_UNAVAILABLE,
  jobRegistryWarning,
} from './job-registry-warning';

const gooseOperator = {
  principal: { scopes: new Set(['work.operator']), pipelines: ['goose'] },
  runtime: {},
};

describe('jobRegistryWarning', () => {
  beforeEach(() => {
    context.mockReset();
    listFor.mockReset();
  });

  it('warns when the job registry read fails', async () => {
    context.mockResolvedValue(gooseOperator);
    listFor.mockRejectedValue(new Error('firestore down'));
    expect(await jobRegistryWarning()).toBe(JOB_REGISTRY_UNAVAILABLE);
  });

  it('reads nothing when the Work context cannot name the login', async () => {
    context.mockRejectedValue(new Error('no runtime'));
    expect(await jobRegistryWarning()).toBeUndefined();
    expect(listFor).not.toHaveBeenCalled();
  });

  it('says nothing when the registry reads', async () => {
    context.mockResolvedValue(gooseOperator);
    listFor.mockResolvedValue([{ id: 'job' }]);
    expect(await jobRegistryWarning()).toBeUndefined();
    expect(listFor).toHaveBeenCalledTimes(1);
  });

  it('reads nothing for a login that cannot open Jobs', async () => {
    for (const principal of [
      { scopes: new Set(['work.operator']), pipelines: ['claude'] },
      { scopes: new Set(['work.viewer']), pipelines: ['goose'] },
      undefined,
    ]) {
      context.mockResolvedValue({ principal, runtime: {} });
      expect(await jobRegistryWarning()).toBeUndefined();
    }
    expect(listFor).not.toHaveBeenCalled();
  });
});
