import { PIPELINES } from '@agent-lcars/work';
import { Stack, Text } from '@mantine/core';
import { redirect } from 'next/navigation';
import { cache } from 'react';

import { auth } from '@/auth';
import { controlPlaneRepository } from '@/lib/deployment';
import { getWatchedRepos } from '@/lib/github-client';
import { resolvePrincipal, workGrants } from '@/lib/work-grants';

import { ConsoleCommandUtilities } from '../../console-command-utilities';
import { NavSuspense } from '../../nav-suspense';
import { OpsPanel } from '../../ops-primitives';
import { NavPageLoading, PageLoading } from '../../page-loading';
import { withConsolePageShell } from '../../with-console-page-shell';
import { WorkSubnav } from '../work-subnav';
import { WorkReadWarnings, WorkWorkspace } from '../work-workspace';
import {
  createSchedule,
  deleteSchedule,
  disableSchedule,
  enableSchedule,
  listSchedules,
  updateSchedule,
} from './actions';
import { ScheduleCreateButton } from './schedule-create-button';
import { ScheduleList } from './schedule-list';

/** One schedules read per request, shared by the body and the band. */
const readSchedules = cache(() => listSchedules({ limit: 200 }));

async function SchedulesBody() {
  const [err, data] = await readSchedules();
  if (err) {
    return (
      <div className="work-workspace__empty">
        <Text c="dimmed" size="sm">
          {err.code === 'UNAUTHORIZED'
            ? 'Your GitHub login has no work grant.'
            : `Could not load schedules: ${err.message}`}
        </Text>
      </div>
    );
  }
  return (
    <Stack gap={28} className="work-panels">
      <OpsPanel
        title="All schedules"
        count={data.schedules.length}
        meta={`${data.schedules.filter((schedule) => schedule.enabled).length} enabled`}
      >
        <ScheduleList
          schedules={data.schedules}
          enable={enableSchedule}
          disable={disableSchedule}
          update={updateSchedule}
          remove={deleteSchedule}
        />
      </OpsPanel>
    </Stack>
  );
}

function SchedulesViewContent({ canCreateWork }: SchedulesViewProps) {
  return (
    <>
      <WorkSubnav current="schedules" />
      <WorkWorkspace
        ariaLabel="Work schedules"
        warnings={
          <WorkReadWarnings
            read={() =>
              readSchedules().then(([err]) =>
                err ? { error: err } : { stoppedOn: undefined },
              )
            }
          />
        }
        toolbar={
          canCreateWork ? (
            <div className="console-toolbar">
              <div className="console-toolbar__primary">
                <ScheduleCreateButton
                  create={createSchedule}
                  defaultRepo={controlPlaneRepository()}
                  pipelines={PIPELINES}
                />
              </div>
            </div>
          ) : undefined
        }
      >
        <NavSuspense fallback={<PageLoading rows={4} header={false} />}>
          <SchedulesBody />
        </NavSuspense>
      </WorkWorkspace>
    </>
  );
}

interface SchedulesViewProps {
  watchedRepos: ReturnType<typeof getWatchedRepos>;
  /** Native creation requires the same work.operator grant as this route's
   * schedule operations. */
  canCreateWork: boolean;
}

const SchedulesView = withConsolePageShell(
  SchedulesViewContent,
  ({ watchedRepos, canCreateWork }: SchedulesViewProps) => ({
    className: 'work-schedules-page-shell',
    current: 'work',
    title: 'Schedules',
    subtitle: 'Recurring native work',
    utilities: (
      <>
        <div className="work-utilities work-utilities--desktop console-utilities--desktop">
          <ConsoleCommandUtilities
            watchedRepos={watchedRepos}
            includeQuickTask={canCreateWork}
          />
        </div>
        <div className="work-utilities work-utilities--mobile console-utilities--mobile">
          <ConsoleCommandUtilities
            watchedRepos={watchedRepos}
            includeNavigation
            includeQuickTask={canCreateWork}
          />
        </div>
      </>
    ),
  }),
);

async function SchedulesPageShell() {
  const session = await auth();
  if (!session) redirect('/login');
  return (
    <SchedulesView
      watchedRepos={getWatchedRepos()}
      canCreateWork={
        session.user?.login !== undefined &&
        resolvePrincipal(
          `github:${session.user.login}`,
          workGrants(),
        )?.scopes.includes('work.operator') === true
      }
    />
  );
}

export default function SchedulesPage() {
  return (
    <NavSuspense
      fallback={
        <NavPageLoading
          current="work"
          title="Schedules"
          className="work-schedules-page-shell"
          rows={4}
        />
      }
    >
      <SchedulesPageShell />
    </NavSuspense>
  );
}
