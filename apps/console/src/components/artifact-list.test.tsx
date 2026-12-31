import type { ArtifactListing } from '@agent-lcars/work';
import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ArtifactList } from './artifact-list';

function listing(extra: Partial<ArtifactListing> = {}): ArtifactListing {
  return {
    id: 'plan',
    uri: 'lcars://artifact/outline/plan',
    provider: 'outline',
    externalId: 'plan',
    title: 'Plan',
    revision: 3,
    viewerUrl: 'https://outline.example/plan',
    totalFiles: 0,
    owner: { kind: 'session', host: 'pike', sessionId: 'a' },
    source: 'cli',
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-30T16:00:00.000Z',
    feedback: 'none',
    listening: 'none',
    ...extra,
  };
}

describe('ArtifactList', () => {
  it.each([true, false])(
    'shows feedback and listening (compact: %s)',
    (compact) => {
      render(
        <MantineProvider>
          <ArtifactList
            compact={compact}
            filter={{ kind: 'session', host: 'pike', sessionId: 'a' }}
            initialArtifacts={[
              listing({ feedback: 'new', listening: 'watching' }),
            ]}
          />
        </MantineProvider>,
      );
      expect(screen.getByRole('link', { name: 'Plan ↗' })).toBeVisible();
      expect(screen.getByText('New feedback')).toBeVisible();
      expect(screen.getByText('Listening: Listening')).toBeVisible();
    },
  );
});
