import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';

import { formAnswer } from '../form-answer';
import { HumanReply } from './human-reply';

it('shows a question, action and human values instead of an answer envelope', () => {
  const text = JSON.stringify({
    question: 'Release the hold?',
    action: 'approve_plan',
    values: {
      hold: 'Release the hold and let it merge',
      keepAudit: false,
      count: 0,
      regions: ['West', 'East'],
      notes: '<script>no execution</script>',
    },
  });
  const { container } = render(<HumanReply text={text} />);
  expect(screen.getByText('Release the hold?')).toBeVisible();
  expect(screen.getByText('Approve plan')).toBeVisible();
  expect(screen.getByText('Release the hold and let it merge')).toBeVisible();
  expect(screen.getByText('Keep Audit')).toBeVisible();
  expect(screen.getByText('No')).toBeVisible();
  expect(screen.getByText('0')).toBeVisible();
  expect(screen.getByText('West, East')).toBeVisible();
  expect(container.querySelector('script')).toBeNull();
  expect(container.textContent).not.toContain('"values"');
});

it('keeps ordinary Markdown replies readable', () => {
  render(<HumanReply text="Read the [runbook](https://example.org/docs)." />);
  expect(screen.getByRole('link', { name: 'runbook' })).toHaveAttribute(
    'href',
    'https://example.org/docs',
  );
});

it.each([
  '{broken JSON',
  '{"count":2}',
  '{"question":"","values":{}}',
  '{"question":"Choose?","values":{"config":{"nested":true}}}',
  '{"question":"Choose?","values":{},"other":"authored JSON"}',
])('leaves unrelated or malformed payloads intact: %s', (text) => {
  expect(formAnswer(text)).toBeUndefined();
  const { container } = render(<HumanReply text={text} />);
  expect(container.textContent).toBe(text);
});
