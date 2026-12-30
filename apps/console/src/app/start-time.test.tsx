import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';

import { StartTime } from './start-time';

it('shows a scheduled start on the Pacific calendar date after mount', () => {
  const iso = '2026-07-01T01:30:00Z';
  render(<StartTime iso={iso} />);
  expect(
    screen.getByText('Jun 30, 2026, 6:30 PM PDT', { selector: 'time' }),
  ).toHaveAttribute('datetime', iso);
});
