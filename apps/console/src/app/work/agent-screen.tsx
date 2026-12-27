import {
  type FormValues,
  type ScreenComponent,
  screenPath,
  type WorkForm,
} from '@agent-lcars/work';
import {
  Anchor,
  Button,
  Code,
  Group,
  Stack,
  Text,
  VisuallyHidden,
} from '@mantine/core';
import type { ReactNode } from 'react';

import { LazyConsoleMarkdown } from '../lazy-console-markdown';
import { FieldControl } from './field-control';

const wrap = { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } as const;

/** Draws an agent's interactive screen or presentation surface with Console
 * controls. Markdown renders without raw HTML or images, and buttons can only
 * submit the form around them. */
export function AgentScreen({
  form,
  screen,
  disabled = false,
}: {
  form?: WorkForm;
  screen: {
    components: readonly ScreenComponent[];
    initial?: FormValues;
  };
  disabled?: boolean;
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
          <div style={{ overflowWrap: 'anywhere' }}>
            <LazyConsoleMarkdown hideImages httpsOnly>
              {component.text}
            </LazyConsoleMarkdown>
          </div>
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
                <dd
                  style={{
                    margin: 0,
                    marginBottom: 'var(--mantine-spacing-xs)',
                  }}
                >
                  <LazyConsoleMarkdown hideImages httpsOnly>
                    {row.detail}
                  </LazyConsoleMarkdown>
                </dd>
              </div>
            ))}
          </dl>
        );
      case 'Checklist':
        return (
          <Stack gap={4} style={{ overflowWrap: 'anywhere' }}>
            {component.items.map((item, index) => (
              <Group key={index} gap="xs" align="flex-start" wrap="nowrap">
                <Text component="span" size="sm" aria-hidden="true">
                  {item.done ? '☑' : '☐'}
                </Text>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <VisuallyHidden>
                    {item.done ? 'Complete: ' : 'Pending: '}
                  </VisuallyHidden>
                  <LazyConsoleMarkdown hideImages httpsOnly>
                    {item.text}
                  </LazyConsoleMarkdown>
                </div>
              </Group>
            ))}
          </Stack>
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
        if (!form) return null;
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
        if (!form) return null;
        const id = screenPath(component);
        const field = form.fields.find((f) => f.id === id);
        return field ? (
          <FieldControl
            field={field}
            initial={screen.initial?.[id]}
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
