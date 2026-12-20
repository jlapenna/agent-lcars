import { beforeEach, describe, expect, it, vi } from 'vitest';

const { context, listFor } = vi.hoisted(() => ({
  context: vi.fn(),
  listFor: vi.fn(),
}));
vi.mock('./work/context', () => ({ context }));
vi.mock('../lib/repository-jobs-runtime', () => ({
  repositoryJobs: () => ({ listFor }),
}));

import { JOB_REGISTRY_UNAVAILABLE, jobsSummary } from './jobs-summary';

const gooseOperator = {
  principal: { scopes: new Set(['work.operator']), pipelines: ['goose'] },
  runtime: {},
};

describe('jobsSummary', () => {
  beforeEach(() => {
    context.mockReset();
    listFor.mockReset();
  });

  it('warns when the job registry read fails', async () => {
    context.mockResolvedValue(gooseOperator);
    listFor.mockRejectedValue(new Error('firestore down'));
    expect(await jobsSummary()).toEqual({
      detail: 'Job registry unavailable',
      warning: JOB_REGISTRY_UNAVAILABLE,
    });
  });

  it('reads nothing when the Work context cannot name the login', async () => {
    context.mockRejectedValue(new Error('no runtime'));
    expect(await jobsSummary()).toEqual({
      detail: 'Job registry unavailable',
      warning: JOB_REGISTRY_UNAVAILABLE,
    });
    expect(listFor).not.toHaveBeenCalled();
  });

  it('counts the jobs and the enabled ones with one read', async () => {
    context.mockResolvedValue(gooseOperator);
    listFor.mockResolvedValue([
      { id: 'a', enabled: true },
      { id: 'b', enabled: false },
    ]);
    expect(await jobsSummary()).toEqual({
      count: 2,
      detail: '1 enabled · all permitted repos',
    });
    expect(listFor).toHaveBeenCalledTimes(1);
  });

  it('reads nothing for a login that cannot open Jobs', async () => {
    for (const principal of [
      { scopes: new Set(['work.operator']), pipelines: ['claude'] },
      { scopes: new Set(['work.viewer']), pipelines: ['goose'] },
      undefined,
    ]) {
      context.mockResolvedValue({ principal, runtime: {} });
      expect(await jobsSummary()).toEqual({
        detail: 'Goose operator grant required',
      });
    }
    expect(listFor).not.toHaveBeenCalled();
  });
});
