'use client';

import {
  type FormValues,
  type Interaction,
  type InteractionView,
  interactionViewSchema,
  invalidField,
  offersAction,
  ulid,
  type WorkForm,
} from '@agent-lcars/work';
import { Anchor, Button, Modal, Stack, Text } from '@mantine/core';
import { useRouter } from 'next/navigation';
import { type ReactNode, useEffect, useRef, useState } from 'react';

import { markdownText } from '../../lib/markdown-preview';
import { LazyConsoleMarkdown } from '../lazy-console-markdown';
import { OpsPanel } from '../ops-primitives';
import { useResolution } from '../work/triage';
import { AgentScreen } from './agent-screen';
import { FieldControl } from './field-control';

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
  type Read = {
    id: string;
    runId?: string;
    view?: InteractionView;
    status: 'loading' | 'error' | 'ready';
    reload?: () => void;
  };
  const initial: Read = { id, runId, status: runId ? 'loading' : 'ready' };
  const [read, setRead] = useState(initial);
  // Drop the previous draft before rendering a different item or round.
  if (read.id !== id || read.runId !== runId) setRead(initial);
  useEffect(() => {
    if (!runId) return;
    let request: AbortController | undefined;
    // A refresh from the previous round can overlap the current commit.
    function update(next: (previous: Read) => Read) {
      setRead((previous) =>
        previous.id === id && previous.runId === runId
          ? next(previous)
          : previous,
      );
    }
    function load() {
      request?.abort();
      if (request)
        update((previous) => ({
          ...previous,
          status: 'loading',
          reload: undefined,
        }));
      const controller = new AbortController();
      request = controller;
      void interact({ op: 'read', id }, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          if (result.id !== id || result.runId !== runId)
            throw new Error('Question changed');
          update(() => ({ id, runId, status: 'ready', view: result }));
        })
        .catch(() => {
          if (!controller.signal.aborted)
            update((previous) => ({
              ...previous,
              status: 'error',
              reload: load,
            }));
        });
    }
    load();
    window.addEventListener('lcars:work-refresh', load);
    return () => {
      request?.abort();
      window.removeEventListener('lcars:work-refresh', load);
    };
  }, [id, runId]);
  const unknown = read.status !== 'ready';
  const notice =
    read.status === 'error' ? (
      <Stack gap="xs">
        <Text role="alert">Couldn’t load the question</Text>
        <Button type="button" variant="default" onClick={read.reload}>
          Reload question
        </Button>
      </Stack>
    ) : unknown ? (
      <Text aria-live="polite">Loading question…</Text>
    ) : null;
  return {
    view: read.view,
    asked: openQuestion(read.view),
    /** No current read: nothing may be submitted. */
    unknown,
    /** No read of this round at all: there is nothing to show yet. A later
     * refresh keeps the controls mounted, so focus and dialogs survive it. */
    unread: unknown && read.view === undefined,
    failed: read.status === 'error',
    notice,
  };
}

/** The question while it still waits for its answer. An answered one stays on
 * the run, which may since have stopped for another reason. */
function openQuestion(view: InteractionView | undefined) {
  return view?.form && !view.answeredBy ? view : undefined;
}

function PublicUpdate({ view }: { view: InteractionView }) {
  if (!view.update && !view.presentation && !view.blocks?.length) return null;
  return (
    <Stack
      className="conversation"
      gap="xs"
      style={{ overflowWrap: 'anywhere' }}
    >
      {view.update && (
        <LazyConsoleMarkdown hideImages httpsOnly>
          {view.update}
        </LazyConsoleMarkdown>
      )}
      {view.presentation && (
        <div data-work-screen>
          <AgentScreen screen={view.presentation} />
        </div>
      )}
      {view.blocks?.map((block, index) => (
        <Stack gap={2} key={index}>
          <Text fw={600}>{block.title}</Text>
          {block.kind === 'summary' && (
            <LazyConsoleMarkdown hideImages httpsOnly>
              {block.text}
            </LazyConsoleMarkdown>
          )}
          {block.kind === 'checklist' && (
            <AgentScreen
              screen={{
                components: [
                  { id: 'root', component: 'Checklist', items: block.items },
                ],
              }}
            />
          )}
          {block.kind === 'comparison' && (
            <AgentScreen
              screen={{
                components: [
                  { id: 'root', component: 'Comparison', rows: block.rows },
                ],
              }}
            />
          )}
          {(block.kind === 'screenshot' || block.kind === 'deliverable') && (
            <>
              <LazyConsoleMarkdown hideImages httpsOnly>
                {block.kind === 'screenshot' ? block.alt : block.description}
              </LazyConsoleMarkdown>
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

export function hasInteractionContent(
  view: InteractionView | undefined,
): view is InteractionView {
  return Boolean(
    view &&
    (view.form || view.update || view.presentation || view.blocks?.length),
  );
}

export function ReadOnlyAgentInteraction({
  id,
  runId,
  panel = false,
}: {
  id: string;
  runId?: string;
  panel?: boolean;
}) {
  const { view } = useAgentQuestion(id, runId);
  if (!hasInteractionContent(view)) return null;
  const content = <AgentForm view={view} disabled />;
  return panel ? <OpsPanel title="Latest update">{content}</OpsPanel> : content;
}

export function AgentForm({
  view,
  disabled = false,
  notice,
}: {
  view: InteractionView;
  notice?: ReactNode;
  disabled?: boolean;
}) {
  const [answerFor, setAnswerFor] = useState<string>();
  const form = view.form;
  if (!form)
    return (
      <>
        {notice}
        <PublicUpdate view={view} />
      </>
    );
  const key = view.id + ':' + view.runId + ':' + form.requestId;
  const prompt = (
    <div
      className="conversation"
      style={{ fontWeight: 600, overflowWrap: 'anywhere' }}
    >
      <LazyConsoleMarkdown hideImages httpsOnly>
        {form.prompt}
      </LazyConsoleMarkdown>
    </div>
  );
  const pressed = form.actions?.find(({ name }) => name === view.action);
  return (
    <Stack gap="xs" data-work-screen={!!form.screen || undefined}>
      {answerFor !== key && notice}
      <PublicUpdate view={view} />
      {prompt}
      {view.answeredBy ? (
        <Text role="status">
          Answered by {view.answeredBy}
          {pressed && ` · ${pressed.label}`}
        </Text>
      ) : form.screen ? (
        <FormFields
          key={key}
          form={form}
          id={view.id}
          runId={view.runId}
          disabled={disabled}
        />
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
            title="Answer question"
            opened={answerFor === key}
            onClose={() => setAnswerFor(undefined)}
            keepMounted
          >
            <Stack gap="sm">
              {answerFor === key && notice}
              {answerFor === key && prompt}
              <FormFields
                form={form}
                id={view.id}
                runId={view.runId}
                disabled={disabled}
              />
            </Stack>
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
      aria-label={markdownText(form.prompt) || 'Answer question'}
      // Only a screen's primary button needs its required fields, so the
      // check below replaces the browser's.
      noValidate={!!form.screen}
      onSubmit={async (e) => {
        e.preventDefault();
        if (pending || disabled) return;
        const target = e.currentTarget;
        const submitter = (e.nativeEvent as SubmitEvent).submitter;
        const action =
          form.actions && submitter instanceof HTMLButtonElement
            ? submitter.value
            : undefined;
        if (!offersAction(form, action)) return;
        // FormData reads a mistyped number or date as blank, which would
        // drop it from the answer without a word.
        const mistyped = Array.from(target.querySelectorAll('input')).find(
          (input) => input.validity.badInput,
        );
        if (mistyped) {
          const field = form.fields.find(
            ({ id }) => mistyped.name === 'field-' + id,
          );
          setError('Check ' + field?.label + '.');
          mistyped.focus();
          return;
        }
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
        const bad = invalidField(form, values, action);
        if (bad) {
          setError(
            'Check ' + form.fields.find((f) => f.id === bad)?.label + '.',
          );
          target
            .querySelector<HTMLElement>('[name="field-' + bad + '"]')
            ?.focus();
          return;
        }
        const data = JSON.stringify([action, values]);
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
            ...(action ? { action } : {}),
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
        {form.screen ? (
          <AgentScreen
            form={form}
            screen={form.screen}
            disabled={disabled || pending}
          />
        ) : (
          form.fields.map((field) => (
            <FieldControl
              key={field.id}
              field={field}
              disabled={disabled || pending}
            />
          ))
        )}
        {error && <Text role="alert">{error}</Text>}
        {!form.screen && (
          <Button type="submit" disabled={disabled} loading={pending}>
            Submit answer
          </Button>
        )}
      </Stack>
    </form>
  );
}
