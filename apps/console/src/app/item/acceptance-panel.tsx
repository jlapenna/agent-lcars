'use client';

import { Button, Group, Modal, Stack, Text } from '@mantine/core';
import Link from 'next/link';
import { useState, useTransition } from 'react';

import { regressionSpec } from '@/lib/regression';

import { OpsPanel } from '../ops-primitives';
import { createItem } from '../work/actions';
import { inspectAcceptance } from './acceptance-action';

type Result = Awaited<ReturnType<typeof inspectAcceptance>>;

export function AcceptancePanel({
  repo,
  number,
  anchor,
  inDelivery = false,
  workId,
}: {
  repo: string;
  number: number;
  anchor?: string;
  /** The surrounding delivery already links the PR. */
  inDelivery?: boolean;
  workId?: string;
}) {
  const [result, setResult] = useState<Result>();
  const [pending, start] = useTransition();
  const [draft, setDraft] = useState('');
  const [saved, setSaved] = useState('');
  const [error, setError] = useState('');
  const base = 'https://github.com/' + repo;
  const pr = base + '/pull/' + number;
  const current = result?.history[0];
  const verified =
    current && !current.stale
      ? current.rows.filter((row) => row.status === 'passed').length
      : 0;
  function inspect() {
    start(async () => {
      try {
        setResult(await inspectAcceptance(repo, number, workId));
      } catch {
        setResult(null);
      }
    });
  }
  function save(head: string) {
    start(async () => {
      try {
        const [err, item] = await createItem({
          id: draft,
          spec: regressionSpec(repo, number, head),
        });
        if (err) {
          setError(err.message);
          return;
        }
        setSaved(item.id);
        setDraft('');
      } catch {
        setError(
          'Could not confirm creation. Retry to check the same request.',
        );
      }
    });
  }
  return (
    <div id={anchor ?? 'acceptance'}>
      <OpsPanel
        title="Acceptance"
        actions={
          <Button
            variant="default"
            size="compact-sm"
            loading={pending && !draft}
            onClick={inspect}
          >
            {result === undefined ? 'Check evidence' : 'Refresh evidence'}
          </Button>
        }
      >
        <Stack gap="xs" style={{ overflowWrap: 'anywhere' }}>
          {!inDelivery && (
            <Text size="sm">
              <a href={pr}>
                {repo}#{number}
              </a>
            </Text>
          )}
          {result && <Text size="sm">Head · {result.head.slice(0, 12)}</Text>}
          {result === null && (
            <Text role="alert">Acceptance evidence is unavailable.</Text>
          )}
          {result && (
            <>
              <Text role="status">
                {current && !current.stale && current.rows.length
                  ? verified + ' of ' + current.rows.length + ' verified'
                  : 'No current acceptance evidence'}
              </Text>
              {result.verification && (
                <Link href={'/work/' + result.verification}>
                  Automatic verification report
                </Link>
              )}
              {result.history.map((review) => (
                <details key={review.id} open={!review.stale}>
                  <summary>
                    {review.stale ? 'Stale' : 'Current'} ·{' '}
                    {review.commit.slice(0, 12)} · {review.rows.length} criteria
                  </summary>
                  <Stack gap="xs">
                    {review.rows.map((row) => (
                      <div key={row.criterion}>
                        <Text fw={600}>
                          {row.status} · {row.criterion}
                        </Text>
                        <Text size="sm">Reviewer · {row.evidence}</Text>
                        {row.observed && (
                          <Text size="sm">
                            Agent-reported test ·{' '}
                            {row.observed.checkId ? (
                              <a href={base + '/runs/' + row.observed.checkId}>
                                CI
                              </a>
                            ) : (
                              'Isolated'
                            )}{' '}
                            · {row.observed.test}
                          </Text>
                        )}
                        {row.check && (
                          <Text size="sm">
                            {row.checkId ? (
                              <a href={base + '/runs/' + row.checkId}>
                                {row.check}
                              </a>
                            ) : (
                              row.check + ' · No current check result'
                            )}
                          </Text>
                        )}
                      </div>
                    ))}
                    <a href={pr + '#pullrequestreview-' + review.id}>
                      Read LCARS review
                    </a>
                  </Stack>
                </details>
              ))}
              {result.regressionId && (
                <Group>
                  {saved ? (
                    <Link href={'/work/' + saved}>
                      Open regression case Work
                    </Link>
                  ) : (
                    <Button
                      variant="default"
                      size="compact-sm"
                      disabled={pending}
                      onClick={() => {
                        setError('');
                        if (result.regressionId) setDraft(result.regressionId);
                      }}
                    >
                      Save as regression case
                    </Button>
                  )}
                </Group>
              )}
              <Modal
                opened={!!draft}
                title="Save as regression case"
                onClose={() => {
                  if (!pending) setDraft('');
                }}
              >
                <Stack>
                  <Text>
                    {repo}#{number} · {result.head.slice(0, 12)}
                  </Text>
                  <Text>
                    Start background Codex work to reproduce the correction and
                    propose a redacted test or skill evaluation through a
                    protected PR. Only the repository, PR number and revision
                    are supplied.
                  </Text>
                  {error && <Text role="alert">{error}</Text>}
                  <Button loading={pending} onClick={() => save(result.head)}>
                    Create regression work
                  </Button>
                </Stack>
              </Modal>
            </>
          )}
        </Stack>
      </OpsPanel>
    </div>
  );
}
