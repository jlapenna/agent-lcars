'use client';

import {
  type FormValues,
  type Interaction,
  type InteractionView,
  interactionViewSchema,
  invalidField,
  ulid,
  type WorkForm,
} from '@agent-lcars/work';
import {
  Anchor,
  Button,
  Checkbox,
  Modal,
  NativeSelect,
  Stack,
  Text,
  TextInput,
} from '@mantine/core';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { useResolution } from '../work/triage';

async function interact(body: Interaction, signal?: AbortSignal) {
  const response = await fetch('/api/work/v1/interactions', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok)
    throw new Error(
      response.status === 409
        ? 'This question changed. Refresh to see the current answer.'
        : 'Unable to save the answer. Check your access and retry.',
    );
  return interactionViewSchema.parse(await response.json());
}

export function useAgentQuestion(id: string, runId?: string) {
  const [view, setView] = useState<InteractionView>();
  useEffect(() => {
    if (!runId || !runId.startsWith('work:')) return;
    let request: AbortController | undefined;
    function load() {
      request?.abort();
      const controller = new AbortController();
      request = controller;
      void interact({ op: 'read', id }, controller.signal)
        .then((result) => {
          if (!controller.signal.aborted) setView(result);
        })
        .catch(() => {
          /* Keep a draft across a transient disconnect. */
        });
    }
    load();
    window.addEventListener('lcars:work-refresh', load);
    return () => {
      request?.abort();
      window.removeEventListener('lcars:work-refresh', load);
    };
  }, [id, runId]);
  return view?.id === id && view.runId === runId ? view : undefined;
}

function PublicUpdate({ view }: { view: InteractionView }) {
  if (!view.update) return null;
  return (
    <Stack gap="xs" style={{ overflowWrap: 'anywhere' }}>
      <Text style={{ whiteSpace: 'pre-wrap' }}>{view.update}</Text>
      {view.blocks?.map((block, index) => (
        <Stack gap={2} key={index}>
          <Text fw={600}>{block.title}</Text>
          {block.kind === 'summary' && <Text>{block.text}</Text>}
          {block.kind === 'checklist' &&
            block.items.map((item, i) => (
              <Text key={i}>
                {item.done ? '☑ Complete' : '☐ Pending'} · {item.text}
              </Text>
            ))}
          {block.kind === 'comparison' &&
            block.rows.map((row, i) => (
              <Text key={i}>
                <strong>{row.label}</strong> — {row.detail}
              </Text>
            ))}
          {(block.kind === 'screenshot' || block.kind === 'deliverable') && (
            <>
              <Text>
                {block.kind === 'screenshot' ? block.alt : block.description}
              </Text>
              <Anchor href={block.url} rel="noreferrer" target="_blank">
                {block.kind === 'screenshot'
                  ? 'View screenshot'
                  : 'View deliverable'}
              </Anchor>
            </>
          )}
        </Stack>
      ))}
    </Stack>
  );
}

export function AgentForm({
  view,
  disabled = false,
}: {
  view: InteractionView;
  disabled?: boolean;
}) {
  const [answerFor, setAnswerFor] = useState<string>();
  const form = view.form;
  if (!form) return <PublicUpdate view={view} />;
  const key = view.id + ':' + view.runId + ':' + form.requestId;
  return (
    <Stack gap="xs">
      <PublicUpdate view={view} />
      <Text fw={600}>{form.prompt}</Text>
      {view.answeredBy ? (
        <Text role="status">Answered by {view.answeredBy}</Text>
      ) : (
        <>
          <Button
            aria-haspopup="dialog"
            disabled={disabled}
            onClick={() => setAnswerFor(key)}
          >
            Answer question
          </Button>
          <Modal
            key={key}
            title={form.prompt}
            opened={answerFor === key}
            onClose={() => setAnswerFor(undefined)}
            keepMounted
          >
            <FormFields
              form={form}
              id={view.id}
              runId={view.runId}
              disabled={disabled}
            />
          </Modal>
        </>
      )}
    </Stack>
  );
}

function FormFields({
  id,
  runId,
  form,
  disabled,
}: {
  id: string;
  runId: string;
  form: WorkForm;
  disabled: boolean;
}) {
  const router = useRouter();
  const resolve = useResolution();
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState('');
  const last = useRef<{ data: string; key: string } | null>(null);
  if (saved) return <Text role="status">{saved}</Text>;
  return (
    <form
      aria-label={form.prompt}
      onSubmit={async (e) => {
        e.preventDefault();
        if (pending || disabled) return;
        const target = e.currentTarget;
        const raw = new FormData(target);
        const values: FormValues = {};
        for (const field of form.fields) {
          const inputs = raw
            .getAll('field-' + field.id)
            .map(String)
            .filter(Boolean);
          const value = inputs[0];
          if (field.kind === 'boolean') values[field.id] = !!value;
          else if (value !== undefined)
            values[field.id] =
              field.kind === 'multiple'
                ? inputs
                : field.kind === 'number'
                  ? Number(value)
                  : value;
        }
        const bad = invalidField(form, values);
        if (bad) {
          setError(
            'Check ' + form.fields.find((f) => f.id === bad)?.label + '.',
          );
          target
            .querySelector<HTMLElement>('[name="field-' + bad + '"]')
            ?.focus();
          return;
        }
        const data = JSON.stringify(values);
        if (last.current?.data !== data) last.current = { data, key: ulid() };
        setPending(true);
        setError('');
        try {
          const answer = await interact({
            op: 'answer',
            id,
            runId,
            questionId: form.requestId,
            requestId: last.current.key,
            values,
          });
          setSaved(
            answer.continuation
              ? 'Answer saved. Continuation queued.'
              : 'Answer saved for the agent.',
          );
          if (!resolve(id)) router.refresh();
        } catch (err) {
          setError(err instanceof Error ? err.message : 'Unable to submit.');
        } finally {
          setPending(false);
        }
      }}
    >
      <Stack gap="sm">
        {form.fields.map((f) => {
          const name = 'field-' + f.id;
          const common = {
            name,
            label: f.label,
            required: f.required,
            disabled: disabled || pending,
          };
          switch (f.kind) {
            case 'multiple':
              return (
                <fieldset key={name} disabled={disabled || pending}>
                  <legend>
                    {f.label}
                    {f.required ? ' (required)' : ''}
                  </legend>
                  <Stack gap="xs">
                    {f.options?.map((option) => (
                      <Checkbox
                        key={option}
                        name={name}
                        label={option}
                        value={option}
                      />
                    ))}
                  </Stack>
                </fieldset>
              );
            case 'boolean':
              return (
                <Checkbox
                  key={name}
                  name={name}
                  label={f.label}
                  disabled={disabled || pending}
                />
              );
            case 'choice':
              return (
                <NativeSelect
                  key={name}
                  {...common}
                  data={[{ label: 'Choose…', value: '' }, ...(f.options ?? [])]}
                />
              );
            default:
              return (
                <TextInput
                  key={name}
                  {...common}
                  type={f.kind}
                  step={f.kind === 'number' ? 'any' : undefined}
                  maxLength={500}
                />
              );
          }
        })}
        {error && <Text role="alert">{error}</Text>}
        <Button type="submit" disabled={disabled} loading={pending}>
          Submit answer
        </Button>
      </Stack>
    </form>
  );
}
