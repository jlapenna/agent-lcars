import type { ArtifactListing, ArtifactSummary } from '@agent-lcars/work';

import type { OwnedArtifact } from '../../lib/artifacts-page';
import { DataTable } from '../data-table';

// A Map, because a tool may register under a name every object has, such as
// `constructor`.
const TOOL_NAMES: ReadonlyMap<string, string> = new Map([
  ['garage', 'Stored file'],
  ['labels', 'Labels'],
  ['outline', 'Outline'],
  ['public', 'Web page'],
  ['share-viewer', 'Share viewer'],
  ['x1c', 'Replicator'],
  ['x1c-workshop', 'Workshop'],
]);

export function toolName(provider: string): string {
  return TOOL_NAMES.get(provider) ?? provider;
}

// The zone is fixed so that the days on the server and in the page agree.
const TIME_ZONE = 'America/Los_Angeles';
const DAY_KEY = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE });
const DAY_NAME = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  weekday: 'long',
  month: 'long',
  day: 'numeric',
});
const TIME = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  hour: 'numeric',
  minute: '2-digit',
});

/** The calendar day before `key` (`2026-12-30`), across clock changes. */
function dayBefore(key: string): string {
  const day = new Date(`${key}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

export function dayLabel(at: string, now: Date): string {
  const key = DAY_KEY.format(new Date(at));
  const today = DAY_KEY.format(now);
  if (key === today) return 'Today';
  if (key === dayBefore(today)) return 'Yesterday';
  const name = DAY_NAME.format(new Date(at));
  const year = key.slice(0, 4);
  return year === today.slice(0, 4) ? name : `${name}, ${year}`;
}

/** Without a day heading above it, a time names its day unless it is today. */
function dayAndTime(at: string, now: Date): string {
  const day = dayLabel(at, now);
  const time = TIME.format(new Date(at));
  return day === 'Today' ? time : `${day} ${time}`;
}

const LISTENING: Record<ArtifactListing['listening'], string> = {
  watching: 'Listening',
  pending: 'Not listening yet',
  none: 'Nobody listening',
};

function ArtifactStatus({
  artifact,
  listening,
}: {
  artifact: ArtifactSummary;
  listening?: ArtifactListing['listening'];
}) {
  const copy = artifact.publicCopy;
  const outOfDate = copy ? copy.revision !== artifact.revision : false;
  return (
    <>
      {listening && (
        <span data-unheard={listening === 'none' ? '' : undefined}>
          {LISTENING[listening]}
        </span>
      )}
      {/* An unpublished item keeps its record with a null copy. */}
      {artifact.provider === 'public' && copy === undefined && (
        <span>Public</span>
      )}
      {copy && (
        <a
          href={copy.url}
          target="_blank"
          rel="noreferrer"
          className="artifact-table__copy"
          data-out-of-date={outOfDate ? '' : undefined}
        >
          {outOfDate
            ? `Public copy out of date (v${copy.revision})`
            : 'Public copy'}
        </a>
      )}
    </>
  );
}

function ArtifactRow({
  artifact,
  listening,
  time,
}: {
  artifact: OwnedArtifact;
  listening?: ArtifactListing['listening'];
  time: string;
}) {
  const madeBy = [artifact.repository?.split('/')[1], artifact.ownerTitle]
    .filter(Boolean)
    .join(' · ');
  return (
    <tr data-testid="artifact-list-item">
      <td>
        {artifact.viewerUrl ? (
          <a
            href={artifact.viewerUrl}
            target="_blank"
            rel="noreferrer"
            className="artifact-table__link"
          >
            {artifact.title}
          </a>
        ) : (
          artifact.title
        )}
      </td>
      <td className="artifact-table__status">
        <ArtifactStatus artifact={artifact} listening={listening} />
      </td>
      <td className="artifact-table__made-by">
        <span title={madeBy || undefined}>{madeBy}</span>
      </td>
      <td>
        {toolName(artifact.provider)} v{artifact.revision}
      </td>
      <td className="artifact-table__time">
        <time dateTime={artifact.updatedAt}>{time}</time>
      </td>
    </tr>
  );
}

function ArtifactHead({ status }: { status: string }) {
  return (
    <>
      <colgroup>
        <col />
        <col style={{ width: '17%' }} />
        <col style={{ width: '24%' }} />
        <col style={{ width: '12%' }} />
        <col style={{ width: '13%' }} />
      </colgroup>
      <thead>
        <tr>
          <th>Artifact</th>
          <th>{status}</th>
          <th>Made by</th>
          <th>Tool</th>
          <th className="artifact-table__time">Updated</th>
        </tr>
      </thead>
    </>
  );
}

/** Rows with new feedback: the only ones that say who is listening. */
export function FreshArtifactTable({
  artifacts,
  now,
}: {
  artifacts: readonly OwnedArtifact<ArtifactListing>[];
  now: Date;
}) {
  return (
    <DataTable
      className="artifact-table artifact-table--fresh"
      aria-label="New feedback"
      data-testid="artifact-table-fresh"
    >
      <ArtifactHead status="Listening" />
      <tbody>
        {artifacts.map((artifact) => (
          <ArtifactRow
            key={artifact.id}
            artifact={artifact}
            listening={artifact.listening}
            time={dayAndTime(artifact.updatedAt, now)}
          />
        ))}
      </tbody>
    </DataTable>
  );
}

/** Every other artifact, newest first, under a heading for each day. */
export function QuietArtifactTable({
  artifacts,
  now,
}: {
  artifacts: readonly OwnedArtifact[];
  now: Date;
}) {
  const days: { label: string; artifacts: OwnedArtifact[] }[] = [];
  for (const artifact of artifacts) {
    const label = dayLabel(artifact.updatedAt, now);
    const last = days.at(-1);
    if (last?.label === label) last.artifacts.push(artifact);
    else days.push({ label, artifacts: [artifact] });
  }
  return (
    <DataTable
      className="artifact-table"
      aria-label="Artifacts without new feedback"
      data-testid="artifact-table"
    >
      <ArtifactHead status="Public" />
      {days.map((day) => (
        <tbody key={day.label}>
          <tr className="artifact-table__day">
            <th colSpan={5} scope="rowgroup">
              {day.label}
            </th>
          </tr>
          {day.artifacts.map((artifact) => (
            <ArtifactRow
              key={artifact.id}
              artifact={artifact}
              time={TIME.format(new Date(artifact.updatedAt))}
            />
          ))}
        </tbody>
      ))}
    </DataTable>
  );
}
