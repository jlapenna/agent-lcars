import type { ArtifactListing, ArtifactSummary } from '@agent-lcars/work';
import { MantineProvider } from '@mantine/core';
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import {
  dayLabel,
  FreshArtifactTable,
  QuietArtifactTable,
  toolName,
} from './artifact-table';

// 9:00 AM on December 30 in Pacific time.
const NOW = new Date('2026-12-30T17:00:00.000Z');

function summary(
  id: string,
  extra: Partial<ArtifactSummary> = {},
): ArtifactSummary {
  return {
    id,
    uri: `lcars://artifact/outline/${id}`,
    provider: 'outline',
    externalId: id,
    title: id,
    revision: 3,
    viewerUrl: `https://outline.example/${id}`,
    totalFiles: 0,
    owner: { kind: 'work', workId: '01J00000000000000000000001' },
    source: 'cli',
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-30T16:00:00.000Z',
    ...extra,
  };
}

const copy = (id: string, revision: number) => ({
  name: id,
  url: `https://pub.example/${id}/`,
  revision,
});

const row = (title: string) =>
  within(screen.getByRole('link', { name: title }).closest('tr')!);

describe('dayLabel', () => {
  it.each([
    ['2026-12-30T08:00:00.000Z', 'Today'],
    // 11:59 PM on December 29 in Pacific time, already the 30th in UTC.
    ['2026-12-30T07:59:00.000Z', 'Yesterday'],
    ['2026-12-29T07:00:00.000Z', 'Monday, December 28'],
    ['2025-12-30T20:00:00.000Z', 'Tuesday, December 30, 2025'],
  ])('names the Pacific day of %s %s', (at, label) => {
    expect(dayLabel(at, NOW)).toBe(label);
  });
});

describe('toolName', () => {
  it.each([
    ['x1c', 'Replicator'],
    ['new-tool', 'new-tool'],
    ['constructor', 'constructor'],
  ])('names %s %s', (provider, name) => {
    expect(toolName(provider)).toBe(name);
  });
});

describe('QuietArtifactTable', () => {
  it('groups rows by day and marks only what is public', () => {
    render(
      <MantineProvider>
        <QuietArtifactTable
          now={NOW}
          artifacts={[
            {
              ...summary('plain', { repository: 'octo/widget' }),
              ownerTitle: 'Build it',
            },
            summary('same', { publicCopy: copy('same', 3) }),
            summary('moved', {
              publicCopy: copy('moved', 2),
              updatedAt: '2026-12-29T17:00:00.000Z',
            }),
            summary('site', {
              provider: 'public',
              updatedAt: '2026-12-29T16:00:00.000Z',
            }),
            summary('gone', {
              provider: 'public',
              publicCopy: null,
              updatedAt: '2026-12-29T15:00:00.000Z',
            }),
          ]}
        />
      </MantineProvider>,
    );

    expect(
      screen.getAllByRole('rowheader').map((head) => head.textContent),
    ).toEqual(['Today', 'Yesterday']);
    const cells = (title: string) =>
      row(title)
        .getAllByRole('cell')
        .map((cell) => cell.textContent);
    expect(cells('plain')).toEqual([
      'plain',
      '',
      'widget · Build it',
      'Outline v3',
      '8:00 AM',
    ]);
    expect(
      row('same')
        .getByRole('link', { name: 'Public copy' })
        .getAttribute('href'),
    ).toBe('https://pub.example/same/');
    expect(
      row('moved')
        .getByRole('link', { name: 'Public copy out of date (v2)' })
        .getAttribute('href'),
    ).toBe('https://pub.example/moved/');
    expect(cells('site')[1]).toBe('Public');
    expect(cells('gone')[1]).toBe('');
  });
});

describe('FreshArtifactTable', () => {
  it('says who is listening and names the day of an older time', () => {
    const listing = (
      id: string,
      listening: ArtifactListing['listening'],
      updatedAt: string,
    ) => ({
      ...summary(id, { updatedAt }),
      feedback: 'new' as const,
      listening,
    });
    render(
      <MantineProvider>
        <FreshArtifactTable
          now={NOW}
          artifacts={[
            listing('alone', 'none', '2026-12-29T17:00:00.000Z'),
            listing('heard', 'watching', '2026-12-30T16:00:00.000Z'),
          ]}
        />
      </MantineProvider>,
    );

    const alone = row('alone').getByText('Nobody listening');
    expect(alone.hasAttribute('data-unheard')).toBe(true);
    expect(row('alone').getByText('Yesterday 9:00 AM')).toBeTruthy();
    const heard = row('heard').getByText('Listening');
    expect(heard.hasAttribute('data-unheard')).toBe(false);
    expect(row('heard').getByText('8:00 AM')).toBeTruthy();
  });
});
