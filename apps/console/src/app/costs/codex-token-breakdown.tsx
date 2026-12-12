import {
  Stack,
  Table,
  TableScrollContainer,
  TableTbody,
  TableTd,
  TableTh,
  TableThead,
  TableTr,
  Text,
} from '@mantine/core';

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
      <TableScrollContainer
        minWidth={640}
        role="region"
        aria-label="Token usage totals"
        tabIndex={0}
      >
        <Table>
          <TableThead>
            <TableTr>
              <TableTh scope="col">Work type</TableTh>
              {CODEX_TOKEN_FIELDS.map(([field, label]) => (
                <TableTh key={field} scope="col">
                  {label}
                </TableTh>
              ))}
            </TableTr>
          </TableThead>
          <TableTbody>
            {groups.map(({ label, sessions, tokens }) => (
              <TableTr key={label}>
                <TableTh scope="row">{label}</TableTh>
                {tokens.map(({ field, measured, total }) => (
                  <TableTd key={field}>
                    {measured === 0
                      ? 'Unavailable'
                      : total.toLocaleString('en-US')}
                    <Text size="xs" c="dimmed">
                      {measured}/{sessions} sessions
                    </Text>
                  </TableTd>
                ))}
              </TableTr>
            ))}
          </TableTbody>
        </Table>
      </TableScrollContainer>
    </Stack>
  );
}
