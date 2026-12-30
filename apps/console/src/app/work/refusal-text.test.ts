import { expect, it } from 'vitest';

import { inPlainWords, refusalText } from './refusal-text';

it('explains admission codes and keeps written messages', () => {
  expect(refusalText('task-busy')).toContain('in progress');
  expect(refusalText('params-too-large')).toBe(
    'The request was refused (params-too-large). Refresh and try again.',
  );
  expect(refusalText('Submit the open form first.')).toBe(
    'Submit the open form first.',
  );
  expect(
    inPlainWords([{ message: 'task-closed' }, undefined] as const)[0],
  ).toEqual({ message: 'This item is closed and takes no more runs.' });
});
