'use client';

import {
  fitsWorkDescription,
  WORK_DESCRIPTION_TOO_LARGE,
} from '@agent-lcars/dispatch-contracts';
import { WORK_TITLE_MAX } from '@agent-lcars/work';
import {
  Alert,
  Button,
  Group,
  Modal,
  Stack,
  Textarea,
  TextInput,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { useRouter } from 'next/navigation';
import { useState, useTransition } from 'react';

import { OpsPanel } from '../ops-primitives';
import { showErrorToast } from '../show-error-toast';

export type UpdateActionResult = readonly [
  { code: string; message: string } | null,
  unknown,
];
export type UpdateAction = (input: {
  id: string;
  title: string;
  description: string;
  expected: { title: string; description: string };
}) => Promise<UpdateActionResult>;

function useDraftField(label: string, saved: string) {
  const [edit, setEdit] = useState<{ base: string; value: string }>();
  // Once both writers agree, subsequent refreshes should flow through.
  if (edit?.value === saved) setEdit(undefined);
  const conflict = edit && edit.base !== saved && edit.value !== saved;
  return {
    value: edit?.value ?? saved,
    change: (value: string) =>
      setEdit(
        value === saved ? undefined : { base: edit?.base ?? saved, value },
      ),
    reset: () => setEdit(undefined),
    warning: conflict ? (
      <Alert title={label + ' changed elsewhere'} color="yellow">
        <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
          Saved {label.toLowerCase()}: {saved}
        </div>
        <Group gap="xs">
          <Button
            size="compact-sm"
            variant="default"
            onClick={() => setEdit(undefined)}
          >
            Use saved {label.toLowerCase()}
          </Button>
          <Button
            size="compact-sm"
            variant="default"
            onClick={() => setEdit({ ...edit, base: saved })}
          >
            Keep my {label.toLowerCase()}
          </Button>
        </Group>
      </Alert>
    ) : null,
  };
}

type EditProps = {
  id: string;
  title: string;
  description: string;
  running: boolean;
  update: UpdateAction;
};

export function EditWork(props: EditProps) {
  return <ItemEditor key={props.id} {...props} />;
}

function ItemEditor({ id, title, description, running, update }: EditProps) {
  const router = useRouter();
  const [isPending, startTransition] = useTransition();
  const [editing, setEditing] = useState(false);
  const draftTitle = useDraftField('Title', title);
  const draftDescription = useDraftField('Description', description);

  // A refresh after a refused save can show a new run. Dismiss the
  // dialog but keep both draft fields mounted for the same item.
  if (running) {
    if (editing) setEditing(false);
    return null;
  }

  const discard = () => {
    draftTitle.reset();
    draftDescription.reset();
    setEditing(false);
  };
  const nextTitle = draftTitle.value.trim();
  const nextDescription = draftDescription.value.trim();
  const unchanged = nextTitle === title && nextDescription === description;
  // A description has no character cap, only the serialized byte budget
  // the Work API enforces; say so instead of silently stopping input.
  const descriptionTooLarge = !fitsWorkDescription(nextDescription);
  const invalid =
    !!draftTitle.warning ||
    !!draftDescription.warning ||
    nextTitle.length === 0 ||
    nextTitle.length > WORK_TITLE_MAX ||
    nextDescription.length === 0 ||
    descriptionTooLarge;

  const save = () => {
    startTransition(async () => {
      try {
        const [err] = await update({
          expected: { title, description },
          id,
          title: nextTitle,
          description: nextDescription,
        });
        if (err) {
          showErrorToast(err.message);
          if (err.code === 'CONFLICT') router.refresh();
          return;
        }
      } catch {
        showErrorToast(
          'Could not confirm the save. Review the latest text and try again.',
        );
        router.refresh();
        return;
      }
      notifications.show({ message: 'Saved', color: 'green' });
      discard();
      router.refresh();
    });
  };

  return (
    <OpsPanel title="Source">
      <Group>
        <Button
          aria-haspopup="dialog"
          variant="default"
          size="compact-sm"
          onClick={() => setEditing(true)}
        >
          Edit
        </Button>
      </Group>
      <Modal
        opened={editing}
        onClose={() => setEditing(false)}
        title="Edit work item"
        closeButtonProps={{ 'aria-label': 'Close' }}
        size="lg"
      >
        <Stack gap="xs">
          <TextInput
            data-autofocus
            label="Title"
            disabled={isPending}
            value={draftTitle.value}
            maxLength={WORK_TITLE_MAX}
            onChange={(event) => draftTitle.change(event.currentTarget.value)}
          />
          {draftTitle.warning}
          <Textarea
            label="Description"
            disabled={isPending}
            value={draftDescription.value}
            error={
              descriptionTooLarge
                ? `Description ${WORK_DESCRIPTION_TOO_LARGE}`
                : undefined
            }
            autosize
            minRows={4}
            onChange={(event) =>
              draftDescription.change(event.currentTarget.value)
            }
          />
          {draftDescription.warning}
          <Group gap="xs">
            <Button
              size="compact-sm"
              disabled={isPending || invalid || unchanged}
              loading={isPending}
              onClick={save}
            >
              Save
            </Button>
            <Button
              variant="subtle"
              size="compact-sm"
              disabled={isPending}
              onClick={discard}
            >
              Cancel edit
            </Button>
          </Group>
        </Stack>
      </Modal>
    </OpsPanel>
  );
}
