import { MantineProvider } from '@mantine/core';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import { createItem } from '../work/actions';
import { inspectAcceptance } from './acceptance-action';
import { AcceptancePanel } from './acceptance-panel';

vi.mock('./acceptance-action', () => ({ inspectAcceptance: vi.fn() }));
vi.mock('../work/actions', () => ({ createItem: vi.fn() }));
it('checks evidence and confirms a minimal regression request with safe retry', async () => {
  const head = 'a'.repeat(40);
  vi.mocked(inspectAcceptance).mockResolvedValue({
    head,
    regressionId: '01M8CE6BS51XFPGFHJ5P5E6AWM',
    history: [
      {
        id: 7,
        commit: head,
        dismissed: false,
        stale: false,
        rows: [
          {
            criterion: 'Mobile navigation',
            status: 'passed',
            evidence: 'sensitive reviewer detail',
            checkId: undefined,
          },
        ],
      },
    ],
  });
  vi.mocked(createItem).mockRejectedValue(new Error('lost response'));
  render(
    <MantineProvider env="test">
      <AcceptancePanel repo="o/r" number={5} workId="source" />
    </MantineProvider>,
  );
  fireEvent.click(screen.getByText('Check evidence'));
  expect(await screen.findByText('1 of 1 verified')).toBeVisible();
  expect(inspectAcceptance).toHaveBeenCalledWith('o/r', 5, 'source');
  const button = screen.getByRole('button', {
    name: 'Save as regression case',
  });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(createItem).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByText('Create regression work'));
  await screen.findByRole('alert');
  const retry = screen.getByRole('button', { name: 'Create regression work' });
  await waitFor(() => expect(retry).toBeEnabled());
  fireEvent.click(retry);
  await waitFor(() => expect(createItem).toHaveBeenCalledTimes(2));
  const [first, second] = vi.mocked(createItem).mock.calls;
  expect(first).toEqual(second);
  expect(first?.[0].id).toBe('01M8CE6BS51XFPGFHJ5P5E6AWM');
  expect(first?.[0].spec.description).toContain(head);
  expect(first?.[0].spec.description).not.toContain(
    'sensitive reviewer detail',
  );
});

it('leaves the PR link to the enclosing Delivery section', () => {
  render(
    <MantineProvider>
      <a href="https://github.com/o/r/pull/9420">o/r#9420</a>
      <AcceptancePanel repo="o/r" number={9420} inDelivery />
    </MantineProvider>,
  );
  expect(screen.getByRole('link', { name: /#9420/ })).toHaveAttribute(
    'href',
    'https://github.com/o/r/pull/9420',
  );
  expect(screen.getByRole('button', { name: 'Check evidence' })).toBeVisible();
});

it('shows requirement identity, scope, relationships and unreconciled gaps in the count', async () => {
  const head = 'a'.repeat(40);
  vi.mocked(inspectAcceptance).mockResolvedValue({
    head,
    regressionId: undefined,
    history: [
      {
        id: 8,
        commit: head,
        dismissed: false,
        stale: false,
        rows: [
          {
            id: 'report.new',
            scope: 'source',
            criterion: 'New report',
            status: 'passed',
            evidence: 'Inspected assertions',
            reconciles: ['report.original'],
            checkId: undefined,
          },
          {
            id: 'report.original',
            scope: 'deployment',
            criterion: 'Deployed report',
            status: 'unknown',
            evidence: 'Reconciliation missing',
            carriedForward: true,
            checkId: undefined,
          },
        ],
      },
    ],
  });
  render(
    <MantineProvider env="test">
      <AcceptancePanel repo="o/r" number={5} />
    </MantineProvider>,
  );
  fireEvent.click(screen.getByText('Check evidence'));
  expect(await screen.findByText('1 of 2 verified')).toBeVisible();
  expect(
    screen.getByText('passed · report.new · source · New report'),
  ).toBeVisible();
  expect(
    screen.getByText(
      'unknown · report.original · deployment · Deployed report',
    ),
  ).toBeVisible();
  expect(
    screen.getByText('Unreconciled requirement · omitted from this review'),
  ).toBeVisible();
  expect(
    screen.getByText('Related requirements · report.original'),
  ).toBeVisible();
});
