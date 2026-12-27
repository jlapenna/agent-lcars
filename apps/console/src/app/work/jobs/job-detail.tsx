'use client';

import { Button, Checkbox, NativeSelect, TextInput } from '@mantine/core';
import { useEffect, useRef, useState } from 'react';

import type { CatalogJob, JobOccurrence } from '@/lib/repository-job-store';

import { StateMark } from '../../ops-primitives';
import { jobsApi, jobSchedule, jobTitle, RunResult } from './job-presentation';
import styles from './jobs.module.css';
import { ScheduledWorkflow } from './scheduled-workflow';

export function JobDetail({
  job,
  busy,
  focus,
  back,
  parameters,
  setParameters,
  occurrence,
  onOccurrence,
  act,
  openSource,
}: {
  job: CatalogJob;
  busy: boolean;
  focus: boolean;
  back: () => void;
  parameters: Record<string, string>;
  setParameters: (value: Record<string, string>) => void;
  occurrence?: JobOccurrence;
  onOccurrence: (value: JobOccurrence) => void;
  act: (operation?: () => Promise<unknown>, success?: string) => Promise<void>;
  openSource: () => void;
}) {
  const [tab, setTab] = useState('overview');
  const [reviewed, setReviewed] = useState(false);
  const [run, setRun] = useState(false);
  const [profiles, setProfiles] = useState<string[]>();
  const [profile, setProfile] = useState<string | null>(null);
  const [profileError, setProfileError] = useState('');
  const [latest, setLatest] = useState<JobOccurrence>();
  const [readError, setReadError] = useState('');
  const [reading, setReading] = useState(false);
  const [reload, setReload] = useState(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const definition = job.definition;
  const latestId = job.latest ?? occurrence?.id;
  useEffect(() => {
    if (focus) heading.current?.focus();
  }, [focus]);
  useEffect(() => {
    if (tab === 'definition' && !run) reviewHeading.current?.focus();
  }, [tab, run]);
  useEffect(() => {
    let active = true;
    if (tab !== 'latest' || !latestId) {
      setLatest(undefined);
      setReadError('');
      return;
    }
    setReading(true);
    setReadError('');
    void jobsApi<JobOccurrence>(`/occurrences/${latestId}`)
      .then((value) => {
        if (active) setLatest(value);
      })
      .catch((reason: Error) => {
        if (active) setReadError(reason.message);
      })
      .finally(() => {
        if (active) setReading(false);
      });
    return () => {
      active = false;
    };
  }, [tab, latestId, reload]);
  useEffect(() => {
    if (!run) return;
    let active = true;
    setProfiles(undefined);
    setProfile(null);
    setProfileError('');
    void jobsApi<string[]>(`/${job.id}/profiles`)
      .then((value) => {
        if (active) setProfiles(value);
      })
      .catch((error: Error) => {
        if (active) setProfileError(error.message);
      });
    return () => {
      active = false;
    };
  }, [run, job.id]);
  const result =
    latest &&
    latest.id === latestId &&
    (!occurrence || latest.createdAt >= occurrence.createdAt)
      ? latest
      : occurrence;
  const manualOnlyReady = Boolean(
    definition?.job.triggers.manual &&
    !definition.job.triggers.schedule &&
    !job.vetoedBy &&
    !job.error,
  );
  const canRunManually = Boolean(
    definition?.job.triggers.manual &&
    !job.error &&
    (job.enabled || manualOnlyReady),
  );
  const selectedProfile = profile ?? definition?.job.execution.profile;
  const canUseSelectedProfile =
    selectedProfile !== undefined && profiles?.includes(selectedProfile);
  return (
    <section className={styles.detail} aria-labelledby="job-detail-title">
      <Button className={styles.back} variant="light" onClick={back}>
        All jobs
      </Button>
      <header className={styles.detailHead}>
        <span className={styles.repo}>{job.repository}</span>
        <h2 id="job-detail-title" ref={heading} tabIndex={-1}>
          {jobTitle(job.name)}
        </h2>
        <div className={styles.actions}>
          <StateMark tone={job.enabled ? 'ok' : 'idle'}>
            {job.enabled ? 'Enabled' : 'Disabled'}
          </StateMark>
          {/* A disabled job without a veto reactivates on its next healthy
              refresh, so the veto stays available while it is off. */}
          {job.enabled || !job.vetoedBy ? (
            <Button
              variant="light"
              disabled={busy}
              onClick={() =>
                void act(
                  () =>
                    jobsApi(`/${job.id}/enable`, {
                      digest: definition?.digest ?? '',
                      enabled: false,
                    }),
                  'Job disabled until an operator enables it. Existing Work continues.',
                )
              }
            >
              {job.enabled ? 'Disable' : 'Keep disabled'}
            </Button>
          ) : null}
          {definition?.job.triggers.manual && !run ? (
            <Button
              disabled={busy || !canRunManually}
              onClick={() => setRun(true)}
            >
              Run now
            </Button>
          ) : null}
        </div>
        {!job.enabled ? (
          <p className={styles.muted}>
            {job.vetoedBy
              ? `Disabled by ${job.vetoedBy}. Repository changes do not re-enable it; review and enable it to resume.`
              : job.error
                ? 'This job activates again after a successful source refresh.'
                : manualOnlyReady
                  ? 'Manual-only job. Authorized operators can run it on demand without enabling a schedule.'
                  : 'Its execution profile does not admit automatic activation. Review and enable it before it can run.'}
          </p>
        ) : null}
      </header>
      {job.error ? (
        <div className={styles.notice}>
          <StateMark tone="warn">Source needs attention</StateMark>
          <p>{job.error}</p>
          <Button variant="light" onClick={openSource}>
            Review repository source
          </Button>
        </div>
      ) : null}
      <nav className={styles.tabs} aria-label="Selected job sections">
        {[
          ['overview', 'Overview'],
          ['definition', 'Definition & recipe'],
          ['latest', 'Latest run'],
        ].map(([key, title]) => (
          <button
            key={key}
            aria-pressed={tab === key && !run}
            onClick={() => {
              setTab(key);
              setRun(false);
            }}
          >
            {title}
          </button>
        ))}
      </nav>
      {run && definition ? (
        <form
          className={styles.section}
          onSubmit={(event) => {
            event.preventDefault();
            void act(async () => {
              const admitted = await jobsApi<JobOccurrence>(
                `/${job.id}/invoke`,
                {
                  digest: definition.digest,
                  requestId: crypto.randomUUID(),
                  parameters,
                  ...(profile ? { profile } : {}),
                },
              );
              onOccurrence(admitted);
              setRun(false);
              setTab('latest');
            });
          }}
        >
          <h3>Run once</h3>
          <p className={styles.muted}>
            Start this installed recipe with the parameters below. The schedule
            stays unchanged.
          </p>
          <NativeSelect
            label="Execution profile"
            description="Choose the credentials and identity for this run. The schedule keeps its configured profile."
            value={canUseSelectedProfile ? selectedProfile : ''}
            onChange={(event) => setProfile(event.currentTarget.value)}
            disabled={busy || !profiles}
            error={profileError || undefined}
          >
            {!canUseSelectedProfile && (
              <option value="" disabled>
                {selectedProfile}
              </option>
            )}
            {profiles?.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </NativeSelect>
          {definition.parameters.map((parameter) => (
            <TextInput
              key={parameter.key}
              label={parameter.key}
              description={parameter.description}
              maxLength={2048}
              required={
                parameter.requirement === 'required' &&
                parameter.default === undefined
              }
              value={parameters[parameter.key] ?? parameter.default ?? ''}
              disabled={busy}
              onChange={(event) =>
                setParameters({
                  ...parameters,
                  [parameter.key]: event.currentTarget.value,
                })
              }
            />
          ))}
          {!definition.parameters.length ? (
            <p>No parameters required.</p>
          ) : null}
          <div className={styles.actions}>
            <Button
              type="submit"
              loading={busy}
              disabled={!canRunManually || !canUseSelectedProfile}
            >
              Start run
            </Button>
            <Button
              variant="light"
              disabled={busy}
              onClick={() => setRun(false)}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : tab === 'overview' ? (
        <div className={styles.section}>
          <p>
            {definition?.job.description ??
              'Refresh the repository source to load this job’s definition.'}
          </p>
          <dl className={styles.facts}>
            <div>
              <dt>Schedule</dt>
              <dd>{jobSchedule(job)}</dd>
            </div>
            <div>
              <dt>Manual run</dt>
              <dd>
                {definition
                  ? definition.job.triggers.manual
                    ? 'Available when enabled'
                    : 'Not configured'
                  : 'Unavailable'}
              </dd>
            </div>
            <div>
              <dt>Activity</dt>
              <dd>
                {job.active
                  ? 'Run active'
                  : job.latest
                    ? 'Latest run available'
                    : 'No runs recorded'}
              </dd>
            </div>
            {definition ? (
              <>
                <div>
                  <dt>Run timeout</dt>
                  <dd>
                    {definition.job.execution.timeout.replace('m', ' minutes')}
                  </dd>
                </div>
                <div>
                  <dt>Overlapping runs</dt>
                  <dd>Skip while another run is active</dd>
                </div>
              </>
            ) : null}
          </dl>
          {!job.error && definition?.workflow ? (
            <details>
              <summary>Steps inside the run</summary>
              <p className={styles.muted}>
                {definition.workflow.description}. One Claude run splits this
                into subagents.
              </p>
              <ol>
                {definition.workflow.phases.map(({ title, detail }) => (
                  <li key={title}>
                    <strong>{title}</strong>
                    {detail ? ` · ${detail}` : null}
                  </li>
                ))}
              </ol>
            </details>
          ) : null}
          {!job.error && definition?.job.triggers.schedule && (
            <ScheduledWorkflow definition={definition} />
          )}
          {!job.enabled && definition ? (
            <Button onClick={() => setTab('definition')}>
              Review to enable
            </Button>
          ) : null}
        </div>
      ) : tab === 'definition' ? (
        <div className={styles.section}>
          <h3 ref={reviewHeading} tabIndex={-1}>
            Review definition and recipe
          </h3>
          {job.error ? (
            <p>Refresh the repository source before enabling this job.</p>
          ) : !job.enabled ? (
            <p className={styles.muted}>
              Read the definition and recipe below, then confirm your review to
              enable this job.
            </p>
          ) : null}
          {definition ? (
            <>
              <dl className={styles.facts}>
                <div>
                  <dt>Job key</dt>
                  <dd>{job.name}</dd>
                </div>
                {definition.builtin ? (
                  <div>
                    <dt>Built-in job</dt>
                    <dd>
                      <a
                        href={`https://github.com/jlapenna/agent-lcars/tree/main/apps/console/builtin-jobs/${definition.builtin}`}
                      >
                        {definition.builtin}
                      </a>
                    </dd>
                  </div>
                ) : null}
                <div>
                  <dt>Commit</dt>
                  <dd>
                    <a
                      href={`https://github.com/${job.repository}/commit/${definition.revision}`}
                    >
                      {definition.revision.slice(0, 12)}
                    </a>
                  </dd>
                </div>
                <div>
                  <dt>Definition digest</dt>
                  <dd className={styles.digest}>{definition.digest}</dd>
                </div>
              </dl>
              <details open>
                <summary>Job definition</summary>
                <pre>{JSON.stringify(definition.job, null, 2)}</pre>
              </details>
              <details open>
                <summary>
                  {definition.workflow
                    ? 'Workflow script'
                    : 'harness' in definition.job.execution
                      ? 'Prompt'
                      : 'Recipe'}
                </summary>
                <pre>{definition.recipeText}</pre>
              </details>
              {!job.enabled ? (
                <>
                  <Checkbox
                    label="I reviewed this definition and recipe"
                    checked={reviewed}
                    onChange={(event) =>
                      setReviewed(event.currentTarget.checked)
                    }
                    disabled={busy || Boolean(job.error)}
                  />
                  <p className={styles.muted}>
                    Enabling permits{' '}
                    {definition.job.triggers.schedule ? 'scheduled' : 'manual'}{' '}
                    runs. It does not start a run now.
                  </p>
                  <Button
                    disabled={busy || !reviewed || Boolean(job.error)}
                    onClick={() =>
                      void act(
                        () =>
                          jobsApi(`/${job.id}/enable`, {
                            digest: definition.digest,
                            enabled: true,
                          }),
                        'Reviewed definition enabled.',
                      )
                    }
                  >
                    Enable reviewed definition
                  </Button>
                </>
              ) : null}
            </>
          ) : (
            <p>
              No valid definition is available. Refresh the repository source.
            </p>
          )}
        </div>
      ) : (
        <div className={styles.section}>
          {readError ? <p role="alert">{readError}</p> : null}
          {reading || (latestId && !latest && !readError) ? (
            <p role="status">Loading latest run…</p>
          ) : result ? (
            <RunResult occurrence={result} title={jobTitle(job.name)} />
          ) : (
            <p className={styles.muted}>
              {job.latest
                ? 'Latest run could not be loaded.'
                : 'No runs recorded for this job.'}
            </p>
          )}
          {latestId ? (
            <Button
              variant="light"
              disabled={reading}
              onClick={() => setReload((value) => value + 1)}
            >
              Refresh run
            </Button>
          ) : null}
        </div>
      )}
    </section>
  );
}
