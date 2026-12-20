import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { FilterToolbar } from './filter-toolbar';

const repos = [
  { owner: 'example', name: 'console' },
  { owner: 'example', name: 'worker' },
];

function optionText(select: HTMLElement) {
  return within(select)
    .getAllByRole('option')
    .map((option) => option.textContent);
}

describe('FilterToolbar', () => {
  afterEach(() => cleanup());

  it('draws the shared controls with one set of names, labels and options', () => {
    render(
      <FilterToolbar
        action="/work"
        preserve={{ sel: 'parked:1', gone: undefined }}
        repo={{ value: 'example/worker', repos }}
        agent={{ value: 'goose', agents: ['claude', 'goose'] }}
        window={{
          value: '24h',
          options: [
            { value: '1h', label: '1h' },
            { value: '24h', label: '24h' },
            { value: '', label: 'all' },
          ],
        }}
        find={{ value: 'flake', placeholder: 'title, repo, work id' }}
      />,
    );
    const form = screen.getByRole('search', { name: 'Filters' });
    expect(form).toHaveAttribute('action', '/work');
    expect(form).toHaveAttribute('method', 'get');

    const repo = screen.getByRole('combobox', { name: 'Repository' });
    expect(repo).toHaveAttribute('name', 'repo');
    expect(repo).toHaveValue('example/worker');
    expect(optionText(repo)).toEqual([
      'All repositories (2)',
      'example/console',
      'example/worker',
    ]);

    const agent = screen.getByRole('combobox', { name: 'Agent' });
    expect(agent).toHaveAttribute('name', 'agent');
    expect(optionText(agent)).toEqual(['All agents', 'claude', 'goose']);

    const window = screen.getByRole('radiogroup', { name: 'Window' });
    expect(within(window).getByRole('radio', { name: '24h' })).toBeChecked();
    expect(within(window).getByRole('radio', { name: '24h' })).toHaveAttribute(
      'name',
      'window',
    );

    const find = screen.getByRole('searchbox', { name: 'Find' });
    expect(find).toHaveAttribute('name', 'q');
    expect(find).toHaveValue('flake');

    expect(form.querySelector('input[type=hidden][name=sel]')).toHaveValue(
      'parked:1',
    );
    expect(form.querySelector('input[name=gone]')).toBeNull();
    // Repository and agent narrow the view: the phone toggle counts them.
    expect(screen.getByText('Filters · 2')).toBeInTheDocument();
  });

  it('omits the controls a page does not honour and adds its own', () => {
    render(
      <FilterToolbar
        action="/sessions"
        agent={{ agents: ['codex'] }}
        window={{
          name: 'days',
          value: '7',
          options: [{ value: '7', label: '7d' }],
        }}
        more={{
          active: 1,
          children: (
            <select name="source" aria-label="Source" defaultValue="cli">
              <option value="cli">CLI</option>
            </select>
          ),
        }}
        trailing={<a href="/sessions">Clear repository</a>}
        primary={<button type="button">Export ledger</button>}
      />,
    );
    expect(screen.queryByRole('combobox', { name: 'Repository' })).toBeNull();
    expect(screen.queryByRole('searchbox', { name: 'Find' })).toBeNull();
    expect(screen.getByRole('radio', { name: '7d' })).toHaveAttribute(
      'name',
      'days',
    );
    expect(screen.getByText('More filters · 1')).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'Clear repository' }),
    ).toBeInTheDocument();
    // The primary action sits outside the form, so it never submits filters.
    const form = screen.getByRole('search', { name: 'Filters' });
    expect(
      within(form).queryByRole('button', { name: 'Export ledger' }),
    ).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Export ledger' }),
    ).toBeInTheDocument();
  });
});
