import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';

import { StatusSummary } from './status-summary';

it('retains the complete update beyond the old truncation boundary', () => {
  const text =
    'Progress recorded. '.repeat(30) + 'Not verified: fleet deployment.';
  const { container } = render(
    <StatusSummary
      label="What changed"
      preview="Progress recorded."
      text={text}
    />,
  );
  const details = container.querySelector('details');
  expect(screen.getByText(/Not verified: fleet deployment/)).toHaveTextContent(
    text,
  );
  expect(details?.open).toBe(false);
  fireEvent.click(screen.getByText('Show full update'));
  expect(details?.open).toBe(true);
  fireEvent.click(screen.getByText('Show less'));
  expect(details?.open).toBe(false);
  expect(container.querySelector('.desk-summary__body')).not.toBeVisible();
});
