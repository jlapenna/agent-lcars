import { Stack, Table, Text } from '@mantine/core';

import { getQuotaWindows } from '../../lib/provider-quota';
import { Eyebrow } from '../eyebrow';
import { RelativeTime } from '../relative-time';
import { QuotaObservation } from './quota-observation';

const providers = { anthropic: 'Claude', openai: 'Codex' } as const;
const windowLabels = { five_hour: '5 hours', seven_day: '7 days' } as const;
const percent = new Intl.NumberFormat('en-US', {
  style: 'percent',
  maximumFractionDigits: 1,
});

export async function ProviderQuotaSection() {
  const readings = await getQuotaWindows();
  return (
    <Stack component="section" aria-label="Provider account quota" gap="xs">
      <Eyebrow>Provider account quota</Eyebrow>
      <Text size="sm" c="dimmed">
        Monitored account allowances across all activity, independent of ledger
        filters. Quota is unsupported for other providers.
      </Text>
      <Table.ScrollContainer
        minWidth={580}
        role="region"
        aria-label="Account quota readings"
        tabIndex={0}
      >
        <Table>
          <Table.Thead>
            <Table.Tr>
              <Table.Th scope="col">Allowance</Table.Th>
              <Table.Th scope="col">Window</Table.Th>
              <Table.Th scope="col">Used</Table.Th>
              <Table.Th scope="col">Reset</Table.Th>
              <Table.Th scope="col">Observation</Table.Th>
            </Table.Tr>
          </Table.Thead>
          <Table.Tbody>
            {Object.entries(providers).flatMap(([provider, label]) => {
              const matching = readings.filter(
                (reading) => reading.provider === provider,
              );
              if (matching.length === 0) {
                return (
                  <Table.Tr key={provider}>
                    <Table.Th scope="row">{label} account</Table.Th>
                    <Table.Td colSpan={4}>Quota reading unavailable</Table.Td>
                  </Table.Tr>
                );
              }
              return matching.map((reading) => (
                <Table.Tr
                  key={`${provider}/${reading.scope}/${reading.window}`}
                >
                  <Table.Th scope="row">
                    {label} {reading.scope === 'fable' ? 'Fable' : 'account'}
                  </Table.Th>
                  <Table.Td>{windowLabels[reading.window]}</Table.Td>
                  <Table.Td>
                    {reading.usedRatio === undefined
                      ? 'Unavailable'
                      : percent.format(reading.usedRatio)}
                  </Table.Td>
                  <Table.Td>
                    {reading.resetsAt ? (
                      <RelativeTime iso={reading.resetsAt} />
                    ) : (
                      'Unavailable'
                    )}
                  </Table.Td>
                  <Table.Td>
                    <QuotaObservation
                      observedAt={reading.observedAt}
                      staleAt={reading.staleAt}
                      stale={reading.stale}
                    />
                  </Table.Td>
                </Table.Tr>
              ));
            })}
          </Table.Tbody>
        </Table>
      </Table.ScrollContainer>
    </Stack>
  );
}
