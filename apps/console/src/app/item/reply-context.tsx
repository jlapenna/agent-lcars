import { Text } from '@mantine/core';

import { LazyConsoleMarkdown } from '../lazy-console-markdown';

export function AgentOptions({ options }: { options: string[] }) {
  if (!options.length) return null;
  return (
    <ul aria-label="Options from the agent">
      {options.map((option) => (
        <li key={option}>{option}</li>
      ))}
    </ul>
  );
}

/** Show the same bounded, read-only context in Reply and Follow up. */
export function ReplyContext({
  message,
  options,
}: {
  message?: string;
  options?: string[];
}) {
  if (!message && !options?.length) return null;
  return (
    <Text
      component="div"
      className="conversation"
      size="sm"
      style={{ maxHeight: '25dvh', overflow: 'auto' }}
    >
      {message && (
        <LazyConsoleMarkdown hideImages>{message}</LazyConsoleMarkdown>
      )}
      {options && <AgentOptions options={options} />}
    </Text>
  );
}
