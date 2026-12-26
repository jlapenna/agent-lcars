import {
  type ScreenComponent,
  screenPath,
  type WorkForm,
} from '@agent-lcars/work';
import { Anchor, Button, Code, Group, Stack, Text } from '@mantine/core';
import type { ReactNode } from 'react';

import { FieldControl } from './field-control';

const wrap = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } as const;

/** Draws an agent's screen with Console controls. Its text is untrusted and
 * always literal, and its buttons can only submit the form around it. */
export function AgentScreen({
  form,
  screen,
  disabled,
}: {
  form: WorkForm;
  screen: NonNullable<WorkForm['screen']>;
  disabled: boolean;
}) {
  const byId = new Map(screen.components.map((c) => [c.id, c]));
  const draw = (id: string): ReactNode => {
    const component = byId.get(id);
    return component ? <div key={id}>{body(component)}</div> : null;
  };
  const body = (component: ScreenComponent): ReactNode => {
    switch (component.component) {
      case 'Column':
        return <Stack gap="sm">{component.children.map(draw)}</Stack>;
      case 'Row':
        return <Group gap="sm">{component.children.map(draw)}</Group>;
      case 'Text':
        return (
          <Text size="sm" style={wrap}>
            {component.text}
          </Text>
        );
      case 'Code':
        return (
          <Code block style={wrap}>
            {component.text}
          </Code>
        );
      case 'Comparison':
        return (
          <dl style={{ margin: 0, overflowWrap: 'anywhere' }}>
            {component.rows.map((row, index) => (
              <div key={index}>
                <Text component="dt" size="sm" fw={600}>
                  {row.label}
                </Text>
                <Text component="dd" size="sm" m={0} mb="xs">
                  {row.detail}
                </Text>
              </div>
            ))}
          </dl>
        );
      case 'Link':
        return (
          <Anchor
            href={component.url}
            rel="noreferrer"
            target="_blank"
            size="sm"
          >
            {component.text} ({new URL(component.url).host})
          </Anchor>
        );
      case 'Button': {
        const { name } = component.action.event;
        const action = form.actions?.find((a) => a.name === name);
        if (!action) return null;
        return (
          <Button
            type="submit"
            value={name}
            variant={action.primary ? 'filled' : 'default'}
            disabled={disabled}
          >
            {action.label}
          </Button>
        );
      }
      default: {
        const id = screenPath(component);
        const field = form.fields.find((f) => f.id === id);
        return field ? (
          <FieldControl
            field={field}
            initial={screen.initial[id]}
            disabled={disabled}
            long={
              component.component === 'TextField' &&
              component.variant === 'longText'
            }
            onScreen
          />
        ) : null;
      }
    }
  };
  return draw('root');
}
