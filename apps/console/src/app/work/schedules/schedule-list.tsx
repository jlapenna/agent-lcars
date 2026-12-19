import type { WorkSpec } from '@agent-lcars/work';
import {
  Anchor,
  Badge,
  Group,
  Stack,
  Table,
  TableScrollContainer,
  TableTbody,
  TableTd,
  TableTh,
  TableThead,
  TableTr,
  Text,
} from '@mantine/core';

import { StateMark } from '../../ops-primitives';
import { repositoryGroups } from '../repository-groups';
import { type ScheduleAction, ScheduleActions } from './schedule-actions';
import { type UpdateScheduleAction } from './schedule-create-form';
import { ScheduleTime } from './schedule-time';

export interface ScheduleView {
  id: string;
  cron: string;
  // Optional: a stored spec that no longer validates (see `viewSafe`,
  // `schedule-router.ts`) is omitted by the server rather than 500ing the
  // whole page -- the row below still renders the rest of the schedule so
  // an operator can find and disable it.
  spec?: WorkSpec;
  enabled: boolean;
  revision: number;
  disabledReason?: 'grant-revoked' | 'operator' | 'invalid';
  nextDueAt?: string;
  pendingItemId?: string;
  lastItemId?: string;
  lastClosedSlotAt?: string;
}

const DISABLED_REASON_COPY = {
  operator: 'Disabled by an operator',
  'grant-revoked': 'Creator grant revoked or repository unavailable',
  invalid: 'Invalid schedule; edit to repair',
} as const;

function ScheduleStatusNotes({ schedule }: { schedule: ScheduleView }) {
  if (
    !schedule.disabledReason &&
    !schedule.lastClosedSlotAt &&
    !schedule.pendingItemId
  ) {
    return null;
  }
  return (
    <Stack gap={2}>
      {schedule.disabledReason && (
        <Text size="xs" c="dimmed">
          {DISABLED_REASON_COPY[schedule.disabledReason]}
        </Text>
      )}
      {schedule.lastClosedSlotAt && (
        <Text size="xs" c="dimmed">
          A prior occurrence was closed for future admission. Work admitted
          earlier may still finish.
        </Text>
      )}
      {schedule.pendingItemId && (
        <Text size="xs">An admitted occurrence is still settling.</Text>
      )}
    </Stack>
  );
}

/** One schedule laid out for phones below `sm` rather than scrolled sideways
 *  across an 8-column table (same "cards below `sm`" split WorkList uses). */
function ScheduleCard({
  schedule,
  enable,
  disable,
  update,
  remove,
}: {
  schedule: ScheduleView;
  enable: ScheduleAction;
  disable: ScheduleAction;
  update: UpdateScheduleAction;
  remove: ScheduleAction;
}) {
  return (
    <article
      className="work-schedules-card"
      data-testid={`schedule-card-${schedule.id}`}
    >
      <Stack gap={6}>
        <Group justify="space-between" align="flex-start" gap={8} wrap="wrap">
          <Text size="sm" fw={600} className="work-schedules-card__title">
            {schedule.spec?.title ?? '—'}
          </Text>
          <StateMark tone={schedule.enabled ? 'ok' : 'idle'}>
            {schedule.enabled ? 'Enabled' : 'Disabled'}
          </StateMark>
        </Group>
        <Group
          align="center"
          wrap="wrap"
          gap={8}
          className="work-schedules-card__meta"
        >
          <code>{schedule.cron}</code>
          <Badge variant="default" size="xs">
            {schedule.spec?.pipeline ?? '—'}
          </Badge>
        </Group>
        <ScheduleStatusNotes schedule={schedule} />
        <dl className="work-schedules-card__details">
          <div>
            <dt>Next occurrence</dt>
            <dd>
              <ScheduleTime value={schedule.nextDueAt} />
            </dd>
          </div>
          <div>
            <dt>Last item</dt>
            <dd>
              {schedule.lastItemId ? (
                <Anchor
                  href={`/work/${schedule.lastItemId}`}
                  size="xs"
                  className="work-schedules-card__id"
                >
                  {schedule.lastItemId}
                </Anchor>
              ) : (
                <Text c="dimmed" size="xs">
                  never
                </Text>
              )}
            </dd>
          </div>
        </dl>
        <div className="work-schedules-card__actions">
          <ScheduleActions
            schedule={schedule}
            enable={enable}
            disable={disable}
            update={update}
            remove={remove}
          />
        </div>
      </Stack>
    </article>
  );
}

/** The `/work/schedules` list: server-safe (no hooks), so the page can render
 *  it directly from the server-fetched `listSchedules` result. Renders grouped
 *  cards below `sm` and the grouped table from `sm` upward. */
export function ScheduleList({
  schedules,
  enable,
  disable,
  update,
  remove,
}: {
  schedules: ScheduleView[];
  enable: ScheduleAction;
  disable: ScheduleAction;
  update: UpdateScheduleAction;
  remove: ScheduleAction;
}) {
  if (schedules.length === 0) {
    return (
      <Text c="dimmed" size="sm">
        No schedules yet.
      </Text>
    );
  }

  const groups = repositoryGroups(
    schedules,
    (schedule) => schedule.spec?.target.repo,
  );

  return (
    <>
      <Stack
        gap={0}
        hiddenFrom="sm"
        data-testid="schedule-cards"
        className="work-schedules-cards"
      >
        {groups.map(({ repository: repo, entries }) => (
          <section
            key={repo}
            aria-label={repo}
            className="work-schedules-group"
          >
            <h3 className="work-schedules-group__repo">{repo}</h3>
            {entries.map((schedule) => (
              <ScheduleCard
                key={schedule.id}
                schedule={schedule}
                enable={enable}
                disable={disable}
                update={update}
                remove={remove}
              />
            ))}
          </section>
        ))}
      </Stack>

      <TableScrollContainer
        minWidth={640}
        visibleFrom="sm"
        className="work-schedules-table-scroll"
      >
        <Table striped highlightOnHover verticalSpacing="xs" fz="sm">
          <TableThead>
            <TableTr>
              <TableTh>Repo</TableTh>
              <TableTh>Title</TableTh>
              <TableTh>Cron</TableTh>
              <TableTh>Pipeline</TableTh>
              <TableTh>Enabled</TableTh>
              <TableTh>Next occurrence</TableTh>
              <TableTh>Last item</TableTh>
              <TableTh />
            </TableTr>
          </TableThead>
          {groups.map(({ repository: repo, entries }) => (
            <TableTbody key={repo} aria-label={repo}>
              {entries.map((schedule, index) => (
                <TableTr key={schedule.id}>
                  {index === 0 && (
                    <TableTh
                      scope="rowgroup"
                      rowSpan={entries.length}
                      style={{
                        verticalAlign: 'top',
                        whiteSpace: 'normal',
                        overflowWrap: 'anywhere',
                        textTransform: 'none',
                        letterSpacing: 'normal',
                        fontFamily: 'inherit',
                        fontSize: 'inherit',
                        color: 'inherit',
                      }}
                    >
                      {repo}
                    </TableTh>
                  )}
                  <TableTd>{schedule.spec?.title ?? '—'}</TableTd>
                  <TableTd>
                    <code>{schedule.cron}</code>
                  </TableTd>
                  <TableTd>{schedule.spec?.pipeline ?? '—'}</TableTd>
                  <TableTd>
                    <Stack gap={2}>
                      <Text size="xs">{schedule.enabled ? 'yes' : 'no'}</Text>
                      <ScheduleStatusNotes schedule={schedule} />
                    </Stack>
                  </TableTd>
                  <TableTd>
                    <ScheduleTime value={schedule.nextDueAt} />
                  </TableTd>
                  <TableTd>
                    {schedule.lastItemId ? (
                      <Anchor href={`/work/${schedule.lastItemId}`} size="sm">
                        {schedule.lastItemId}
                      </Anchor>
                    ) : (
                      <Text c="dimmed" size="sm">
                        never
                      </Text>
                    )}
                  </TableTd>
                  <TableTd>
                    <ScheduleActions
                      schedule={schedule}
                      enable={enable}
                      disable={disable}
                      update={update}
                      remove={remove}
                    />
                  </TableTd>
                </TableTr>
              ))}
            </TableTbody>
          ))}
        </Table>
      </TableScrollContainer>
    </>
  );
}
