import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ItemPaths } from './item-paths';

describe('Continue work', () => {
  it('changes state without losing scope or reusing a stale page cursor', () => {
    render(
      <ItemPaths
        query={{
          repo: 'octo/app',
          q: 'fix login',
          state: 'failed',
          cursor: 'older',
        }}
        inbox={{ repo: 'octo/app' }}
      />,
    );
    expect(screen.getByRole('link', { name: 'Failed' })).toHaveAttribute(
      'aria-current',
      'page',
    );
    expect(screen.getByRole('link', { name: 'In progress' })).toHaveAttribute(
      'href',
      '/work?repo=octo%2Fapp&q=fix+login&state=running',
    );
    expect(screen.getByRole('link', { name: 'All states' })).toHaveAttribute(
      'href',
      '/work?repo=octo%2Fapp&q=fix+login',
    );
    expect(
      screen.getByRole('link', { name: /Answer decisions/ }),
    ).toHaveAttribute('href', '/inbox?repo=octo%2Fapp');
  });

  it('leaves a Work-only operator a way to follow up without offering the admin Inbox', () => {
    render(<ItemPaths query={{}} />);
    expect(screen.getByRole('link', { name: 'Parked' })).toHaveAttribute(
      'href',
      '/work?state=parked',
    );
    expect(screen.queryByRole('link', { name: /Answer decisions/ })).toBeNull();
  });
});
