'use client';

import type { WorkSpec } from '@agent-lcars/work';
import { Button, Modal } from '@mantine/core';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';

import {
  type CreateScheduleAction,
  ScheduleCreateForm,
} from './schedule-create-form';

/** Opens the schedule creation form in a dialog instead of taking up the top of
 *  `/work/schedules` ahead of the schedules list. */
export function ScheduleCreateButton({
  create,
  defaultRepo,
  pipelines,
}: {
  create: CreateScheduleAction;
  defaultRepo: string;
  pipelines: readonly WorkSpec['pipeline'][];
}) {
  const router = useRouter();
  const [ready, setReady] = useState(false);
  const [opened, setOpened] = useState(false);
  const [pending, setPending] = useState(false);
  useEffect(() => {
    setReady(true);
  }, []);

  return (
    <>
      <Button size="sm" disabled={!ready} onClick={() => setOpened(true)}>
        New schedule
      </Button>
      <Modal
        opened={opened}
        onClose={() => {
          if (!pending) setOpened(false);
        }}
        closeOnClickOutside={!pending}
        closeOnEscape={!pending}
        withCloseButton={!pending}
        title="New schedule"
      >
        {opened && (
          <ScheduleCreateForm
            create={create}
            defaultRepo={defaultRepo}
            pipelines={pipelines}
            onPendingChange={setPending}
            onSaved={() => {
              setOpened(false);
              router.refresh();
            }}
          />
        )}
      </Modal>
    </>
  );
}
