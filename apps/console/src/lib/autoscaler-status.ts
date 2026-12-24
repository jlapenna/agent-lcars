import 'server-only';

import { logger } from '@agent-lcars/logging';
import type { QueueAdmissionStatus } from '@agent-lcars/orchestrator';
import {
  forClient,
  getAgentTelemetryReaderFirestore,
} from '@agent-lcars/telemetry/server';

import { type HistogramWindow, parseHistogramWindow } from './histogram-window';
import { parseRunnerWindow, type RunnerSample } from './runner-history';
import {
  ARC_UNBOUNDED_MAX_RUNNERS,
  RUNNER_STATUS_STALENESS_MS,
} from './runner-status-contract';

const RUNNER_STATUS_COLLECTION = 'runner-status';

/** Generic direct-executor health, separate from ARC GitHub runner capacity.
 * Queue lifecycle counts belong to orchestrator Run records, not
 * this host telemetry projection. */
export interface QueueExecutorStatus {
  schemaVersion: 2;
  kind: 'queue-executor';
  executor: 'queue';
  ready: boolean;
  activeRuns?: number;
  maxConcurrent: number;
  updatedAt: string;
  claims?: QueueClaimWindow;
  /** The executor's own Work API response times, when known. */
  workApiLatency?: HistogramWindow;
}

export interface QueueClaimWindow {
  claude: number;
  codex: number;
  opencode: number;
  agy?: number;
  pi?: number;
  windowStart: string;
  windowEnd: string;
}

/** One cluster node, as the queue executor's host inventory reports it:
 * what the pods on it request, and metrics-server's live usage when the
 * executor may read it. */
export interface FleetHost {
  name: string;
  ready: boolean;
  unschedulable: boolean;
  cpuMillis: number;
  memoryBytes: number;
  requestedCpuMillis: number;
  requestedMemoryBytes: number;
  /** Both present or both absent: a host is sampled whole or not at all. */
  usedCpuMillis?: number;
  usedMemoryBytes?: number;
  runnerPods: number;
  queueJobPods: number;
}

export const FLEET_RUNNER_STATES = [
  'starting',
  'idle',
  'busy',
  /** Up, but ARC's job assignment could not be read: idle or busy. */
  'online',
  'draining',
  'offline',
] as const;
export type FleetRunnerState = (typeof FLEET_RUNNER_STATES)[number];

/** The work item a direct runner runs, resolved by the console server. */
export interface RunnerWork {
  label: string;
  href: string;
  /** `owner/name`. */
  repo: string;
  pipeline: string;
}

/** One runner pod: an ARC ephemeral runner taking GitHub Actions jobs, or a
 * queue executor Job pod running one LCARS run. */
export interface FleetRunner {
  name: string;
  kind: 'arc' | 'direct';
  /** The ARC scale set, or `direct`. */
  lane: string;
  /** Absent until the pod is scheduled. */
  host?: string;
  state: FleetRunnerState;
  /** When the pod started. */
  since: string;
  requestedCpuMillis: number;
  requestedMemoryBytes: number;
  runId?: string;
  /** `owner/name` of the GitHub Actions job an ARC runner has taken. */
  jobRepository?: string;
  jobName?: string;
  workflowRunId?: number;
  work?: RunnerWork;
}

export interface FleetHostInventory {
  hosts: FleetHost[];
  /** Absent from an executor that predates per-runner rows, from a fleet
   * past its publication limit, or when a row is malformed. */
  runners?: FleetRunner[];
  /** False when ARC runners' jobs could not be read. */
  runnerJobsKnown?: boolean;
  updatedAt: string;
}

export interface AutoscalerStatusResult {
  lanes?: ArcLaneStatus[];
  /** Absent while no fresh, valid host inventory exists. */
  hostInventory?: FleetHostInventory;
  /** A configured lane is missing/stale/invalid, or its inventory is unknown. */
  lanesIncomplete?: boolean;
  queueExecutor?: QueueExecutorStatus;
  providerAdmission?: QueueAdmissionStatus;
  warnings: string[];
}

export interface ArcLaneStatus {
  schemaVersion: 3;
  kind: 'arc-lane';
  lane: string;
  /** Authoritative deployment inventory, repeated by each surviving producer. */
  expectedLanes?: string;
  registrationUrl: string;
  assignedJobs: number;
  runningJobs: number;
  pendingJobs: number;
  idleRunners: number;
  registeredRunners: number;
  desiredRunners: number;
  minRunners: number;
  /** Absent when the scale set configures no maximum. */
  maxRunners?: number;
  /** The listener's last 30 minutes of job-startup latency, when known. */
  jobStartup?: HistogramWindow;
  /** Registered and running counts a minute apart, last 30 minutes. */
  runnerHistory?: RunnerSample[];
  updatedAt: string;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : undefined;
}

function parseArcLane(value: unknown): ArcLaneStatus | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const status = value as Record<string, unknown>;
  const assignedJobs = nonNegativeInt(status['assignedJobs']);
  const runningJobs = nonNegativeInt(status['runningJobs']);
  const pendingJobs = nonNegativeInt(status['pendingJobs']);
  const idleRunners = nonNegativeInt(status['idleRunners']);
  const registeredRunners = nonNegativeInt(status['registeredRunners']);
  const desiredRunners = nonNegativeInt(status['desiredRunners']);
  const minRunners = nonNegativeInt(status['minRunners']);
  const maxRunners = nonNegativeInt(status['maxRunners']);
  if (
    status['schemaVersion'] !== 3 ||
    status['kind'] !== 'arc-lane' ||
    typeof status['lane'] !== 'string' ||
    typeof status['registrationUrl'] !== 'string' ||
    !/^https?:\/\//.test(status['registrationUrl']) ||
    typeof status['updatedAt'] !== 'string' ||
    assignedJobs === undefined ||
    runningJobs === undefined ||
    pendingJobs === undefined ||
    idleRunners === undefined ||
    registeredRunners === undefined ||
    desiredRunners === undefined ||
    minRunners === undefined ||
    maxRunners === undefined
  )
    return undefined;
  const jobStartup = parseHistogramWindow(status['jobStartup']);
  const runnerHistory = parseRunnerWindow(status['runnerHistory']);
  return {
    schemaVersion: 3,
    kind: 'arc-lane',
    lane: status['lane'],
    ...(typeof status['expectedLanes'] === 'string'
      ? { expectedLanes: status['expectedLanes'] }
      : {}),
    registrationUrl: status['registrationUrl'],
    assignedJobs,
    runningJobs,
    pendingJobs,
    idleRunners,
    registeredRunners,
    desiredRunners,
    minRunners,
    ...(maxRunners < ARC_UNBOUNDED_MAX_RUNNERS ? { maxRunners } : {}),
    ...(jobStartup === undefined ? {} : { jobStartup }),
    ...(runnerHistory === undefined ? {} : { runnerHistory }),
    updatedAt: status['updatedAt'],
  };
}

function parseQueueExecutor(value: unknown): QueueExecutorStatus | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const status = value as Record<string, unknown>;
  if (
    status['schemaVersion'] !== 2 ||
    status['kind'] !== 'queue-executor' ||
    status['executor'] !== 'queue' ||
    typeof status['ready'] !== 'boolean' ||
    (status['activeRuns'] !== undefined &&
      typeof status['activeRuns'] !== 'number') ||
    typeof status['maxConcurrent'] !== 'number' ||
    typeof status['updatedAt'] !== 'string'
  ) {
    return undefined;
  }
  const claims = parseClaimWindow(status['claims'], status['updatedAt']);
  const workApiLatency = parseHistogramWindow(status['workApiLatency']);
  return {
    schemaVersion: 2,
    kind: 'queue-executor',
    executor: 'queue',
    ready: status['ready'],
    ...(typeof status['activeRuns'] === 'number'
      ? { activeRuns: status['activeRuns'] }
      : {}),
    maxConcurrent: status['maxConcurrent'],
    updatedAt: status['updatedAt'],
    ...(claims === undefined ? {} : { claims }),
    ...(workApiLatency === undefined ? {} : { workApiLatency }),
  };
}

function parseClaimWindow(
  value: unknown,
  updatedAt: string,
): QueueClaimWindow | undefined {
  if (value === null || typeof value !== 'object') return undefined;
  const record = value as Record<string, unknown>;
  const start = record['windowStart'];
  const end = record['windowEnd'];
  if (typeof start !== 'string' || typeof end !== 'string') return undefined;
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (
    !Number.isFinite(startMs) ||
    !Number.isFinite(endMs) ||
    startMs >= endMs ||
    endMs - startMs > 15 * 60_000 ||
    endMs > Date.parse(updatedAt) ||
    Date.parse(updatedAt) - endMs > RUNNER_STATUS_STALENESS_MS
  )
    return undefined;
  const claude = nonNegativeInt(record['claude']);
  const codex = nonNegativeInt(record['codex']);
  const opencode = nonNegativeInt(record['opencode']);
  const pi =
    record['pi'] === undefined ? undefined : nonNegativeInt(record['pi']);
  const agy =
    record['agy'] === undefined ? undefined : nonNegativeInt(record['agy']);
  if (
    claude === undefined ||
    codex === undefined ||
    opencode === undefined ||
    (record['pi'] !== undefined && pi === undefined) ||
    (record['agy'] !== undefined && agy === undefined)
  )
    return undefined;
  return {
    claude,
    codex,
    opencode,
    ...(pi !== undefined ? { pi } : {}),
    ...(agy !== undefined ? { agy } : {}),
    windowStart: start,
    windowEnd: end,
  };
}

function parseHostInventory(value: unknown): FleetHostInventory | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const status = value as Record<string, unknown>;
  const inventory = status['inventory'] as Record<string, unknown> | undefined;
  const hosts = inventory?.['hosts'];
  if (
    status['schemaVersion'] !== 1 ||
    status['kind'] !== 'hosts' ||
    typeof status['updatedAt'] !== 'string' ||
    !Array.isArray(hosts) ||
    hosts.length > 64
  )
    return undefined;
  const parsed: FleetHost[] = [];
  for (const host of hosts) {
    if (!host || typeof host !== 'object') return undefined;
    const record = host as Record<string, unknown>;
    const cpuMillis = nonNegativeInt(record['cpuMillis']);
    const memoryBytes = nonNegativeInt(record['memoryBytes']);
    const requestedCpuMillis = nonNegativeInt(record['requestedCpuMillis']);
    const requestedMemoryBytes = nonNegativeInt(record['requestedMemoryBytes']);
    const runnerPods = nonNegativeInt(record['runnerPods']);
    const queueJobPods = nonNegativeInt(record['queueJobPods']);
    if (
      !isNodeName(record['name']) ||
      typeof record['ready'] !== 'boolean' ||
      typeof record['unschedulable'] !== 'boolean' ||
      cpuMillis === undefined ||
      memoryBytes === undefined ||
      requestedCpuMillis === undefined ||
      requestedMemoryBytes === undefined ||
      runnerPods === undefined ||
      queueJobPods === undefined
    )
      return undefined;
    const hasUsedCpu = record['usedCpuMillis'] != null;
    const hasUsedMemory = record['usedMemoryBytes'] != null;
    if (hasUsedCpu !== hasUsedMemory) return undefined;
    const usedCpuMillis = hasUsedCpu
      ? nonNegativeInt(record['usedCpuMillis'])
      : undefined;
    const usedMemoryBytes = hasUsedMemory
      ? nonNegativeInt(record['usedMemoryBytes'])
      : undefined;
    if (
      hasUsedCpu &&
      (usedCpuMillis === undefined || usedMemoryBytes === undefined)
    )
      return undefined;
    parsed.push({
      name: record['name'],
      ready: record['ready'],
      unschedulable: record['unschedulable'],
      cpuMillis,
      memoryBytes,
      requestedCpuMillis,
      requestedMemoryBytes,
      ...(usedCpuMillis !== undefined && usedMemoryBytes !== undefined
        ? { usedCpuMillis, usedMemoryBytes }
        : {}),
      runnerPods,
      queueJobPods,
    });
  }
  const runners = parseRunners(inventory?.['runners']);
  return {
    hosts: parsed,
    ...(runners === undefined
      ? {}
      : { runners, runnerJobsKnown: inventory?.['runnerJobsKnown'] === true }),
    updatedAt: status['updatedAt'],
  };
}

const MAX_RUNNERS = 128;

function optionalString(
  value: unknown,
  max = 256,
): value is string | undefined {
  return value == null || (typeof value === 'string' && value.length <= max);
}

function isFleetRunnerState(value: unknown): value is FleetRunnerState {
  return (FLEET_RUNNER_STATES as readonly unknown[]).includes(value);
}

/** Every row valid or none: a partial list would misstate the fleet. */
function parseRunners(value: unknown): FleetRunner[] | undefined {
  if (!Array.isArray(value) || value.length > MAX_RUNNERS) return undefined;
  const runners: FleetRunner[] = [];
  for (const row of value) {
    if (!row || typeof row !== 'object') return undefined;
    const r = row as Record<string, unknown>;
    const kind = r['kind'];
    const state = r['state'];
    const host = r['host'];
    const runId = r['runId'];
    const jobRepository = r['jobRepository'];
    const jobName = r['jobName'];
    const workflowRunId =
      r['workflowRunId'] == null ? undefined : positiveInt(r['workflowRunId']);
    const requestedCpuMillis = nonNegativeInt(r['requestedCpuMillis']);
    const requestedMemoryBytes = nonNegativeInt(r['requestedMemoryBytes']);
    if (
      typeof r['name'] !== 'string' ||
      r['name'].length === 0 ||
      r['name'].length > 253 ||
      (kind !== 'arc' && kind !== 'direct') ||
      typeof r['lane'] !== 'string' ||
      !isFleetRunnerState(state) ||
      typeof r['since'] !== 'string' ||
      !Number.isFinite(Date.parse(r['since'])) ||
      (host != null && !isNodeName(host)) ||
      !optionalString(runId) ||
      !optionalString(jobRepository) ||
      !optionalString(jobName) ||
      (r['workflowRunId'] != null && workflowRunId === undefined) ||
      requestedCpuMillis === undefined ||
      requestedMemoryBytes === undefined
    )
      return undefined;
    runners.push({
      name: r['name'],
      kind,
      lane: r['lane'],
      ...(host ? { host } : {}),
      state,
      since: r['since'],
      requestedCpuMillis,
      requestedMemoryBytes,
      ...(runId ? { runId } : {}),
      ...(jobRepository ? { jobRepository } : {}),
      ...(jobName ? { jobName } : {}),
      ...(workflowRunId !== undefined ? { workflowRunId } : {}),
    });
  }
  return runners;
}

/** Kubernetes node names are DNS subdomains (RFC 1123): dotted labels, up
 * to 253 characters, so `worker-1.example.internal` is valid. */
function isNodeName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    name.length <= 253 &&
    /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/.test(
      name,
    )
  );
}

function isFresh(updatedAt: string, now: number): boolean {
  const parsed = Date.parse(updatedAt);
  return Number.isFinite(parsed) && now - parsed <= RUNNER_STATUS_STALENESS_MS;
}

function isLaneName(name: unknown): name is string {
  return (
    typeof name === 'string' &&
    /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(name)
  );
}

/**
 * Projects raw `runner-status` documents into the client contract: only
 * schema-valid, fresh documents, and only primitive fields (never a
 * Firestore `Timestamp`), so the result can cross the server/client boundary
 * as a prop or as JSON.
 */
export function projectAutoscalerStatuses(
  records: readonly unknown[],
  now = Date.now(),
): AutoscalerStatusResult {
  const queueExecutor = records
    .map((record) => parseQueueExecutor(record))
    .find(
      (status): status is QueueExecutorStatus =>
        status !== undefined && isFresh(status.updatedAt, now),
    );
  const hostInventory = records
    .map(parseHostInventory)
    .find(
      (inventory): inventory is FleetHostInventory =>
        inventory !== undefined && isFresh(inventory.updatedAt, now),
    );
  const laneRecords = records
    .map(parseArcLane)
    .filter((status): status is ArcLaneStatus => status !== undefined);
  const lanes = laneRecords
    .filter((status) => isFresh(status.updatedAt, now))
    .sort((a, b) => a.lane.localeCompare(b.lane));
  const arcRecords = records.filter(
    (record): record is Record<string, unknown> =>
      record !== null &&
      typeof record === 'object' &&
      'kind' in record &&
      record.kind === 'arc-lane',
  );
  // Do not infer configured capacity from the documents that happened to
  // survive. Every fresh lane must attest the same bounded inventory, with
  // exactly one fresh record per expected lane. Old producers fail closed.
  const inventory = lanes[0]?.expectedLanes;
  const expected = inventory?.split(',') ?? [];
  const inventoryValid =
    expected.length > 0 &&
    expected.length <= 64 &&
    expected.every(isLaneName) &&
    new Set(expected).size === expected.length &&
    lanes.every((lane) => lane.expectedLanes === inventory);
  // Firestore TTL deletion is asynchronous. Only a valid unanimous current
  // inventory can prove that an expired, identifiable snapshot is retired.
  // Fresh unexpected producers and unidentifiable evidence still fail closed.
  const retired = (record: ArcLaneStatus | Record<string, unknown>) =>
    inventoryValid &&
    isLaneName(record['lane']) &&
    !expected.includes(record['lane']) &&
    typeof record['updatedAt'] === 'string' &&
    Number.isFinite(Date.parse(record['updatedAt'])) &&
    !isFresh(record['updatedAt'], now);
  const stale = laneRecords.some(
    (record) => !isFresh(record.updatedAt, now) && !retired(record),
  );
  const invalid = arcRecords.some(
    (record) => !retired(record) && parseArcLane(record) === undefined,
  );
  const missing =
    inventoryValid &&
    (expected.length !== lanes.length ||
      expected.some((name) => !lanes.some((lane) => lane.lane === name)));
  const inventoryUnknown = lanes.length > 0 && !inventoryValid;
  return {
    lanes,
    ...(stale || invalid || missing || inventoryUnknown
      ? { lanesIncomplete: true }
      : {}),
    ...(queueExecutor === undefined ? {} : { queueExecutor }),
    ...(hostInventory === undefined ? {} : { hostInventory }),
    warnings: [
      ...(stale ? ['ARC lane status is stale.'] : []),
      ...(invalid ? ['ARC lane status is invalid.'] : []),
      ...(inventoryUnknown
        ? ['ARC lane inventory is unavailable or inconsistent.']
        : []),
      ...(missing ? ['Configured ARC lane status is missing.'] : []),
    ],
  };
}

const UNAVAILABLE: AutoscalerStatusResult = {
  warnings: ['Runner autoscaler status unavailable (telemetry store failed).'],
};

/**
 * Reads the autoscaler's bounded current-state projection once, for the
 * server-rendered first paint. Deliberately uncached and separate from the
 * dashboard's GitHub fan-out; later changes arrive through
 * {@link subscribeAutoscalerStatuses}.
 */
export async function getAutoscalerStatuses(): Promise<AutoscalerStatusResult> {
  try {
    const firestore = await getAgentTelemetryReaderFirestore();
    const snapshot = await firestore.collection(RUNNER_STATUS_COLLECTION).get();
    return projectAutoscalerStatuses(
      snapshot.docs.map((doc) => forClient(doc.data())),
    );
  } catch (error) {
    logger.error('agent-lcars: failed to list autoscaler status:', error);
    return UNAVAILABLE;
  }
}

/**
 * Listens to the `runner-status` collection and calls `onResult` with a
 * fresh projection for the initial snapshot and for every change the
 * producer writes. The producer writes only on change or heartbeat, so this
 * replaces the browser's former fixed-interval poll. A failure to start or a
 * listener error is reported once as the unavailable result and ends the
 * subscription; the caller decides when to reconnect. Never rejects. Returns
 * the unsubscribe function.
 */
export async function subscribeAutoscalerStatuses(
  onResult: (result: AutoscalerStatusResult) => void,
): Promise<() => void> {
  let firestore: Awaited<ReturnType<typeof getAgentTelemetryReaderFirestore>>;
  try {
    firestore = await getAgentTelemetryReaderFirestore();
  } catch (error) {
    logger.error('agent-lcars: autoscaler status listener failed:', error);
    onResult(UNAVAILABLE);
    return () => undefined;
  }
  return firestore.collection(RUNNER_STATUS_COLLECTION).onSnapshot(
    (snapshot) => {
      onResult(
        projectAutoscalerStatuses(
          snapshot.docs.map((doc) => forClient(doc.data())),
        ),
      );
    },
    (error) => {
      logger.error('agent-lcars: autoscaler status listener failed:', error);
      onResult(UNAVAILABLE);
    },
  );
}
