import type { ArtifactListing } from '@agent-lcars/work';
import { MantineProvider } from '@mantine/core';
import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { ArtifactList } from './artifact-list';

function listing(id: string, revision: number): ArtifactListing {
  return {
    id,
    uri: `lcars://artifact/outline/${id}`,
    provider: 'outline',
    externalId: id,
    title: id,
    revision,
    totalFiles: 0,
    owner: { kind: 'work', workId: '01J00000000000000000000001' },
    source: 'cli',
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
    feedback: 'none',
    listening: 'none',
    publicCopy: {
      name: id,
      url: `https://pub.jlapenna.net/${id}/`,
      revision: 2,
    },
  };
}

describe('ArtifactList public copy', () => {
  it('links the copy and says whether it was made from the current version', () => {
    render(
      <MantineProvider>
        <ArtifactList
          filter={{ kind: 'all' }}
          initialArtifacts={[listing('same', 2), listing('moved', 3)]}
        />
      </MantineProvider>,
    );

    expect(
      screen.getByRole('link', { name: 'Current ↗' }).getAttribute('href'),
    ).toBe('https://pub.jlapenna.net/same/');
    expect(
      screen
        .getByRole('link', { name: 'Out of date (v2) ↗' })
        .getAttribute('href'),
    ).toBe('https://pub.jlapenna.net/moved/');
  });
});
