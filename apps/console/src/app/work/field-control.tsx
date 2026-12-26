import type { FormValues, WorkField } from '@agent-lcars/work';
import {
  Checkbox,
  NativeSelect,
  Radio,
  Stack,
  Textarea,
  TextInput,
} from '@mantine/core';
import type { KeyboardEvent } from 'react';

// Enter in an input presses the form's first button, which on a screen with
// several is not a choice the person made.
function ignoreEnter(event: KeyboardEvent) {
  if (event.key === 'Enter') event.preventDefault();
}

/** One typed input of an agent question. It is uncontrolled: the owning form
 * reads every answer by the name `field-<id>` when it is submitted. */
export function FieldControl({
  field,
  disabled,
  initial,
  onScreen = false,
  long = false,
}: {
  field: WorkField;
  disabled: boolean;
  initial?: FormValues[string];
  /** On a screen, a choice shows every option and Enter does not submit. */
  onScreen?: boolean;
  long?: boolean;
}) {
  const name = 'field-' + field.id;
  const common = {
    name,
    label: field.label,
    required: field.required,
    disabled,
  };
  const onKeyDown = onScreen ? ignoreEnter : undefined;
  const text =
    typeof initial === 'string' || typeof initial === 'number' ? initial : '';
  if (field.kind === 'multiple' || (field.kind === 'choice' && onScreen)) {
    const single = field.kind === 'choice';
    return (
      <fieldset disabled={disabled}>
        <legend>
          {field.label}
          {field.required ? ' (required)' : ''}
        </legend>
        <Stack gap="xs">
          {field.options?.map((option) =>
            single ? (
              <Radio
                key={option}
                name={name}
                label={option}
                value={option}
                required={field.required}
                defaultChecked={initial === option}
                onKeyDown={onKeyDown}
              />
            ) : (
              <Checkbox
                key={option}
                name={name}
                label={option}
                value={option}
                defaultChecked={
                  Array.isArray(initial) && initial.includes(option)
                }
                onKeyDown={onKeyDown}
              />
            ),
          )}
        </Stack>
      </fieldset>
    );
  }
  switch (field.kind) {
    case 'boolean':
      return (
        <Checkbox
          name={name}
          label={field.label}
          disabled={disabled}
          defaultChecked={initial === true}
          onKeyDown={onKeyDown}
        />
      );
    case 'choice':
      return (
        <NativeSelect
          {...common}
          data={[{ label: 'Choose…', value: '' }, ...(field.options ?? [])]}
        />
      );
    default:
      return long ? (
        <Textarea
          {...common}
          defaultValue={text}
          autosize
          minRows={3}
          maxLength={500}
        />
      ) : (
        <TextInput
          {...common}
          defaultValue={text}
          type={field.kind}
          onKeyDown={onKeyDown}
          step={field.kind === 'number' ? 'any' : undefined}
          maxLength={500}
        />
      );
  }
}
