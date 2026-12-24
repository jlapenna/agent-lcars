import type { ItemView } from '@agent-lcars/work/derive';
import { MantineProvider } from '@mantine/core';
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { ActionItem } from '../../lib/action-items';
import { withConsoleReplyMarker } from '../../lib/console-reply-marker';
import { continueGithubWork } from '../actions';
import { parkedQuestion } from './parked-handoff';
import { AnswerAgent, ParkedQuestion } from './parked-question';

vi.mock('../actions', () => ({ continueGithubWork: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
const item = {
  repo: { owner: 'org', name: 'repo' },
  kind: 'pr',
  number: 12,
  title: 'Update database',
  actionTypes: ['needs-human'],
  lastCommentAuthor: 'Joe',
  lastCommentBody: withConsoleReplyMarker('Keep the data.'),
  lastCommentCreatedAt: '2026-12-24T11:00:00Z',
} as ActionItem;
const run = {
  runId: 'org/repo#12/r1',
  pipeline: 'claude',
  state: 'finished',
  updatedAt: '2026-12-24T10:00:00Z',
  result: {
    ok: true,
    summary: 'park',
    message:
      'The work is finished.\n\nHuman ask: Which upgrade path? The new release cannot read the old data.\n\nHuman option: Upgrade in stages\nHuman option: Start fresh\nHuman option: Wait\n\nMore details.',
  },
};
const history = { state: 'parked', runs: [run] } as ItemView;

it('leads with the full question, plain options and a separate posted comment', () => {
  const question = parkedQuestion(item, history, 'joe')!;
  render(
    <ParkedQuestion question={question} label="Pull request #12 · draft" />,
  );
  expect(
    screen.getByText(
      'Which upgrade path? The new release cannot read the old data.',
    ),
  ).toBeVisible();
  expect(screen.getAllByRole('listitem').map((el) => el.textContent)).toEqual([
    'Upgrade in stages',
    'Start fresh',
    'Wait',
  ]);
  expect(screen.getByText('Keep the data.')).toBeVisible();
  expect(
    screen.queryByText(/Human ask|work is finished|agent-lcars:console/),
  ).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});
it('never repurposes another author’s comment, old text or an unmarked reply', () => {
  for (const change of [
    { lastCommentAuthor: 'someone' },
    { lastCommentCreatedAt: run.updatedAt },
    { lastCommentCreatedAt: undefined },
    { lastCommentBody: 'Keep the data.' },
  ])
    expect(
      parkedQuestion({ ...item, ...change }, history, 'joe')?.comment,
    ).toBeUndefined();
});
it('retires the prompt when work resumes or no longer needs a human', () => {
  expect(
    parkedQuestion(item, { ...history, state: 'running' }, 'joe'),
  ).toBeUndefined();
  expect(
    parkedQuestion({ ...item, actionTypes: [] }, history, 'joe'),
  ).toBeUndefined();
});
it('reviews a posted comment in a dialog, keeps edits on refusal and sends only on confirmation', async () => {
  vi.mocked(continueGithubWork)
    .mockResolvedValueOnce({ ok: false, message: 'Decision changed' })
    .mockResolvedValueOnce({ ok: true, note: 'Reply admitted' });
  const question = parkedQuestion(item, history, 'joe')!;
  render(
    <MantineProvider>
      <AnswerAgent item={item} question={question} />
    </MantineProvider>,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Answer agent' }));
  const text = await screen.findByRole('textbox');
  expect(text).toHaveValue('Keep the data.');
  expect(continueGithubWork).not.toHaveBeenCalled();
  fireEvent.change(text, { target: { value: 'Upgrade in stages.' } });
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Send to agent' }));
  });
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Decision changed',
  );
  expect(text).toHaveValue('Upgrade in stages.');
  expect(continueGithubWork).toHaveBeenCalledWith(
    item.repo,
    12,
    run.runId,
    'Upgrade in stages.',
    false,
  );
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name: 'Send to agent' }));
  });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByRole('status')).toHaveTextContent('Reply admitted');
});
