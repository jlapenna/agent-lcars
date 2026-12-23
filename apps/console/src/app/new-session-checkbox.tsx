'use client';

import { Checkbox } from '@mantine/core';

export function NewSessionCheckbox({
  checked,
  onChange,
  disabled,
  item,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled: boolean;
  item?: string;
}) {
  return (
    <Checkbox
      label="Start a new session"
      aria-label={item ? `Start a new session for ${item}` : undefined}
      description="Skip the previous agent conversation."
      checked={checked}
      disabled={disabled}
      onChange={(event) => onChange(event.currentTarget.checked)}
    />
  );
}
