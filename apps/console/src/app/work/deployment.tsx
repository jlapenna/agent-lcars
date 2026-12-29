'use client';

import { Button } from '@mantine/core';
import { type ReactNode, useState, useTransition } from 'react';

import type { deliveryProgress } from './delivery-progress';
import { inspectDeployment } from './deployment-action';
import { safeHttpUrl } from './safe-url';

const descriptions = {
  Verified: 'Console serving check passed after rollout.',
  Reported:
    'GitHub reports a successful production deployment. No serving check verified.',
  'Workflow failed':
    'The console deployment workflow failed. Production availability is unknown.',
  Failed: 'Deployment or verification failed.',
  'In progress': 'Deployment in progress.',
  Inactive: 'This deployment is no longer active.',
  Unverified: 'No verified deployment found for this merge.',
  Unavailable:
    'Could not read deployment evidence. Check GitHub access or try again.',
};

export function Deployment({
  repo,
  number,
  steps,
  merged,
  recorded,
  hasRecordedRuns,
  children,
}: {
  repo: string;
  number: number;
  steps: ReturnType<typeof deliveryProgress>;
  merged: boolean;
  recorded?: string;
  hasRecordedRuns: boolean;
  children?: ReactNode;
}) {
  const [pending, start] = useTransition();
  const [result, setResult] =
    useState<Awaited<ReturnType<typeof inspectDeployment>>>();
  const href = safeHttpUrl(result?.href);
  // A fresh result supersedes an empty history message, never a workflow link.
  const showHistory =
    hasRecordedRuns ||
    !result ||
    result.state === 'Unavailable' ||
    result.state === 'Unverified';
  return (
    <>
      <ol className="desk-stages" aria-label="Pull request stages">
        {Object.entries({
          ...steps,
          Deployment: merged
            ? (result?.state ?? recorded ?? 'Unverified')
            : steps.Merge === 'Closed'
              ? 'Not merged'
              : steps.Merge === 'Unknown'
                ? 'Unknown'
                : 'Awaiting merge',
        }).map(([name, value]) => (
          <li key={name} data-state={value}>
            <small>{name}</small>
            <strong>{value}</strong>
          </li>
        ))}
      </ol>
      {showHistory && children}
      {merged && (
        <div>
          <Button
            variant="default"
            size="compact-sm"
            loading={pending}
            onClick={() =>
              start(async () => {
                try {
                  setResult(await inspectDeployment(repo, number));
                } catch {
                  setResult({ state: 'Unavailable' });
                }
              })
            }
          >
            {result ? 'Check again' : 'Verify deployment'}
          </Button>
        </div>
      )}
      {result && (
        <div className="desk-proof" role="status">
          <strong>{result.state}</strong> · {descriptions[result.state]}{' '}
          {result.sha && <code>{result.sha.slice(0, 10)}</code>}{' '}
          {result.at && (
            <time dateTime={result.at}>
              {new Date(result.at).toLocaleString('en-US', {
                timeZone: 'UTC',
                timeZoneName: 'short',
              })}
            </time>
          )}{' '}
          {href && (
            <a href={href} target="_blank" rel="noreferrer">
              Deployment evidence ↗
            </a>
          )}
        </div>
      )}
    </>
  );
}
