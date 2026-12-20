import { PIPELINES } from '@agent-lcars/work';
import { Stack, Text } from '@mantine/core';
import { cache } from 'react';

import { controlPlaneRepository } from '@/lib/deployment';
import { resolvePrincipal, workGrants } from '@/lib/work-grants';

import { consolePage } from '../../console-page';
import { ConsoleWorkspace } from '../../console-workspace';
import { NavSuspense } from '../../nav-suspense';
import { OpsPanel } from '../../ops-primitives';
import { PageLoading } from '../../page-loading';
import { WorkReadWarnings } from '../work-read-warnings';
import { WorkSubnav } from '../work-subnav';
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
      <div className="console-workspace__empty">
        <Text c="dimmed" size="sm">
          {err.code === 'UNAUTHORIZED'
            ? 'Your GitHub login has no work grant.'
            : `Could not load schedules: ${err.message}`}
        </Text>
      </div>
    );
  }
  return (
    <Stack gap={28} className="lcars-panel-stack">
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
      <ConsoleWorkspace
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
      </ConsoleWorkspace>
    </>
  );
}

interface SchedulesViewProps {
  /** Native creation requires the same work.operator grant as this route's
   * schedule operations. */
  canCreateWork: boolean;
}

export default consolePage({
  current: 'work',
  title: 'Schedules',
  loadingRows: 4,
  access: 'signed-in',
  render({ session }) {
    const canCreateWork =
      session.user?.login !== undefined &&
      resolvePrincipal(
        `github:${session.user.login}`,
        workGrants(),
      )?.scopes.includes('work.operator') === true;
    return {
      subtitle: 'Recurring native work',
      utilities: { includeQuickTask: canCreateWork },
      body: <SchedulesViewContent canCreateWork={canCreateWork} />,
    };
  },
});
