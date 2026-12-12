import { Stack, Table, Text } from '@mantine/core';

import {
  CODEX_TOKEN_FIELDS,
  type CodexSessionUsage,
} from '../../lib/codex-session-usage';
import { Eyebrow } from '../eyebrow';

export function CodexTokenBreakdown({ groups }: { groups: CodexSessionUsage }) {
  if (
    !groups.some((group) => group.tokens.some((field) => field.measured > 0))
  ) {
    return (
      <Text size="sm" c="dimmed">
        Structured Codex token usage is unavailable for the selected sessions.
      </Text>
    );
  }
  return (
    <Stack component="section" aria-label="Codex tokens by work type" gap="xs">
      <Eyebrow>Codex tokens by work type</Eyebrow>
      <Text size="sm" c="dimmed">
        Whole-session counts for the selected sessions. Coverage is shown for
        each token field.
      </Text>
      <Table.ScrollContainer
        minWidth={640}
        role="region"
        aria-label="Token usage totals"
        tabIndex={0}
      >
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th scope="col">Work type</Table.Th>
              {CODEX_TOKEN_FIELDS.map(([field, label]) => (
                <Table.Th key={field} scope="col">
                  {label}
                </Table.Th>
              ))}
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {groups.map(({ label, sessions, tokens }) => (
              <Table.Tr key={label}>
                <Table.Th scope="row">{label}</Table.Th>
                {tokens.map(({ field, measured, total }) => (
                  <Table.Td key={field}>
                    {measured === 0
                      ? 'Unavailable'
                      : total.toLocaleString('en-US')}
                    <Text size="xs" c="dimmed">
                      {measured}/{sessions} sessions
                    </Text>
                  </Table.Td>
                ))}
              </Table.Tr>
            ))}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
    </Stack>
  );
}
