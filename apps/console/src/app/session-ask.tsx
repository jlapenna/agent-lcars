import type { SessionBlock } from '@agent-lcars/telemetry';
import { Text } from '@mantine/core';

/** What a blocked session asks (docs/console-information-architecture.md,
 * "Blocked sessions in session lists"). It is text from the session, so it is
 * shown as written and never as Markdown. */
export function SessionAsk({
  blocked,
  lines,
}: {
  blocked?: SessionBlock;
  lines?: number;
}) {
  if (!blocked?.ask) return null;
  return (
    <Text
      size="sm"
      lineClamp={lines}
      data-testid="session-ask"
      style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
    >
      {blocked.ask}
    </Text>
  );
}
