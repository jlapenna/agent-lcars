import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { WorkSubnav } from './work-subnav';

describe('WorkSubnav', () => {
  it('links the Work sub-pages in order and marks the current one', () => {
    render(<WorkSubnav current="jobs" />);
    const nav = screen.getByRole('navigation', { name: 'Work pages' });
    const links = within(nav).getAllByRole('link');
    expect(
      links.map((link) => [link.textContent, link.getAttribute('href')]),
    ).toEqual([
      ['Home', '/work'],
      ['Items', '/work?view=items'],
      ['Workflows', '/work/workflows'],
      ['Schedules', '/work/schedules'],
      ['Jobs', '/work/jobs'],
      ['Issue sources', '/work/issues'],
      ['Performance', '/work/performance'],
    ]);
    expect(
      links.filter((link) => link.getAttribute('aria-current') === 'page'),
    ).toEqual([within(nav).getByRole('link', { name: 'Jobs' })]);
  });
});
