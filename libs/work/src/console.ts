import {
  DISPATCH_PIPELINES,
  humanNeededActionsSchema,
} from '@agent-lcars/dispatch-contracts';
import { oc } from '@orpc/contract';
import { openapi } from '@orpc/openapi';
import { z } from 'zod';

import { workReplyTextSchema } from './contract';

/** The Console's own HTTP interface (docs/console-api.md): the Inbox, and a
 * read of each view that has no Work API resource of its own. */

const consoleBase = oc
  .errors({
    UNAUTHORIZED: { message: 'Authentication required' },
    FORBIDDEN: { message: 'Console access or work.operator required' },
  })
  .meta(
    openapi({
      tags: ['console'],
      spec: (current) => ({ ...current, security: [{ bearerAuth: [] }] }),
    }),
  );

/** The page's `?item=`: a GitHub item, a native work item, or a local session
 * waiting on its operator (a telemetry session id). */
export const inboxItemKeySchema = z
  .string()
  .max(256)
  .regex(
    /^(?:[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*|work:[0-9A-Z]{26}|session:[A-Za-z0-9][A-Za-z0-9_.:-]{0,127})$/,
  );

export const inboxSignatureSchema = z.string().min(1).max(1024);

export const snoozeMinutesSchema = z.union([
  z.literal(15),
  z.literal(60),
  z.literal(1440),
  z.literal(10080),
]);

export const INBOX_REASONS = [
  'needs-human',
  'ready-for-agent',
  'run-failed',
  'review-requested',
  'post-deploy-action',
  'silent-error',
  'blocked',
  'report-ready',
  'session-blocked',
] as const;
export type InboxReason = (typeof INBOX_REASONS)[number];

export const INBOX_WINDOWS = ['1h', '24h', '7d'] as const;
export const INBOX_SORTS = ['priority', 'newest', 'oldest'] as const;

const repositorySchema = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u);
const findSchema = z.string().trim().min(1).max(128);
const pipelineSchema = z.enum(DISPATCH_PIPELINES);

export const inboxItemSchema = z.strictObject({
  item: inboxItemKeySchema,
  source: z.enum(['github', 'work', 'session']),
  /** `decision` waits on a person; `report` is finished and only read. */
  kind: z.enum(['decision', 'report']),
  title: z.string(),
  repository: z.string().optional(),
  agent: z.string().optional(),
  /** The item's page on GitHub, for a GitHub item. */
  url: z.string().optional(),
  reasons: z.array(z.enum(INBOX_REASONS)),
  updatedAt: z.string(),
  waitingSince: z.string(),
  /** Changes whenever the item does; a snooze binds to it. */
  signature: inboxSignatureSchema,
  /** The run that asked, or wrote the report. An answer names it. */
  runId: z.string().optional(),
  question: z
    .strictObject({ ask: z.string(), choices: z.array(z.string()) })
    .optional(),
  snoozedUntil: z.string().optional(),
  /** What this caller may do to the item now. */
  actions: z.array(z.enum(['answer', 'snooze', 'resolve'])),
});
export type InboxItem = z.infer<typeof inboxItemSchema>;

export const inboxItemDetailSchema = inboxItemSchema.extend({
  /** Sources that could not be read, so a missing field may be unknown. */
  warnings: z.array(z.string()),
  /** Listed in the Inbox now, snoozed or not. */
  queued: z.boolean(),
  /** The whole question, report or latest comment. */
  text: z.string().optional(),
  /** The GitHub item's description. */
  body: z.string().optional(),
  /** Answered with a form, through `POST /interactions`. */
  awaitingForm: z.boolean().optional(),
  humanNeededActions: humanNeededActionsSchema.optional(),
});
export type InboxItemDetail = z.infer<typeof inboxItemDetailSchema>;

const staleItem = {
  message: 'This item changed. Read it again before acting on it.',
};
const noSuchItem = { message: 'No such Inbox item' };
const unavailable = { message: 'The Inbox could not be read' };

const viewSchema = z.strictObject({
  view: z.string(),
  observedAt: z.string(),
  warnings: z.array(z.string()),
  /** The page's view model. It follows the page; it is not versioned. */
  data: z.record(z.string(), z.unknown()),
});
export type ConsoleView = z.infer<typeof viewSchema>;

/** Every Console destination and the resource that serves it. A page added
 * without a row here fails `console-views.test.ts`. */
export const CONSOLE_VIEWS = [
  { view: 'bridge', page: '/', path: '/views/bridge' },
  { view: 'inbox', page: '/inbox', path: '/inbox' },
  { view: 'agents', page: '/agents', path: '/views/agents' },
  { view: 'sessions', page: '/sessions', path: '/views/sessions' },
  { view: 'session', page: '/sessions/[id]', path: '/views/sessions/{id}' },
  { view: 'artifacts', page: '/artifacts', path: '/artifacts' },
  { view: 'shuttlebay', page: '/shuttlebay', path: '/views/shuttlebay' },
  { view: 'costs', page: '/costs', path: '/views/costs' },
  { view: 'settings', page: '/settings', path: '/views/settings' },
  { view: 'work', page: '/work', path: '/items' },
  { view: 'work-item', page: '/work/[id]', path: '/items/{id}' },
  {
    view: 'task',
    page: '/task/[owner]/[repo]/[issue]',
    path: '/views/tasks/{owner}/{repo}/{issue}',
  },
  { view: 'schedules', page: '/work/schedules', path: '/schedules' },
  { view: 'workflows', page: '/work/workflows', path: '/workflows' },
  { view: 'issues', page: '/work/issues', path: '/issues' },
  { view: 'jobs', page: '/work/jobs', path: '/jobs' },
  {
    view: 'credentials',
    page: '/work/jobs/credentials',
    path: '/credentials',
  },
  {
    view: 'performance',
    page: '/work/performance',
    path: '/views/performance',
  },
] as const;

const runFilters = {
  agent: pipelineSchema.optional(),
  q: findSchema.optional(),
};
const archiveFilters = {
  /** Whole days up to 90, or `1h`. */
  days: z
    .string()
    .regex(/^(?:1h|[1-9]|[1-8][0-9]|90)$/)
    .optional(),
  source: z.enum(['cli', 'issue-agent']).optional(),
  repo: repositorySchema.optional(),
  /** The session's harness, such as `claude-code`. */
  agent: z.string().min(1).max(64).optional(),
  issue: z.coerce.number().int().positive().optional(),
  q: findSchema.optional(),
};

const view = (name: string, path: `/${string}`, summary: string) =>
  consoleBase
    .meta(
      openapi({
        method: 'GET',
        path,
        operationId: `getConsole${name}`,
        summary,
      }),
    )
    .errors({
      BAD_REQUEST: { message: 'A filter names something unknown' },
      NOT_FOUND: { message: 'Not found' },
      SERVICE_UNAVAILABLE: { message: 'The view could not be read' },
    });

export const consoleContract = {
  inbox: {
    list: consoleBase
      .meta(
        openapi({
          method: 'GET',
          path: '/inbox',
          operationId: 'listInbox',
          summary: 'List the decisions and reports waiting in the Inbox',
        }),
      )
      .errors({
        BAD_REQUEST: { message: 'Repository is not watched' },
        SERVICE_UNAVAILABLE: unavailable,
      })
      .input(
        z.strictObject({
          reason: z
            .enum(['decisions', 'all', ...INBOX_REASONS])
            .default('decisions'),
          repo: repositorySchema.optional(),
          agent: pipelineSchema.optional(),
          window: z.enum(INBOX_WINDOWS).optional(),
          q: findSchema.optional(),
          sort: z.enum(INBOX_SORTS).default('priority'),
          snoozed: z.enum(['exclude', 'include', 'only']).default('exclude'),
        }),
      )
      .output(
        z.strictObject({
          observedAt: z.string(),
          /** False when a source could not be read in full. */
          complete: z.boolean(),
          warnings: z.array(z.string()),
          items: z.array(inboxItemSchema),
        }),
      ),
    get: consoleBase
      .meta(
        openapi({
          method: 'GET',
          path: '/inbox/item',
          operationId: 'getInboxItem',
          summary: 'Read one Inbox item with its whole question or report',
        }),
      )
      .errors({ NOT_FOUND: noSuchItem, SERVICE_UNAVAILABLE: unavailable })
      .input(z.strictObject({ item: inboxItemKeySchema }))
      .output(inboxItemDetailSchema),
    answer: consoleBase
      .meta(
        openapi({
          method: 'POST',
          path: '/inbox/answer',
          operationId: 'answerInboxItem',
          summary: 'Answer a parked question or follow up on a report',
        }),
      )
      .errors({
        BAD_REQUEST: { message: 'This item cannot be answered here' },
        FORBIDDEN: { message: 'Principal may not answer this item' },
        NOT_FOUND: noSuchItem,
        CONFLICT: staleItem,
      })
      .input(
        z
          .strictObject({
            item: inboxItemKeySchema,
            runId: z.string().min(1).max(256),
            text: workReplyTextSchema.optional(),
            /** The label of one of the item's offered choices. */
            choice: z.string().trim().min(1).max(120).optional(),
            /** Start a new session instead of resuming. */
            fresh: z.boolean().default(false),
          })
          .refine(
            ({ text, choice }) =>
              (text === undefined) !== (choice === undefined),
            'Send either text or choice.',
          ),
      )
      .output(
        z.strictObject({
          item: inboxItemKeySchema,
          /** The run admitted to act on the answer. */
          admittedRunId: z.string(),
          resumed: z.boolean(),
        }),
      ),
    snooze: consoleBase
      .meta(
        openapi({
          method: 'POST',
          path: '/inbox/snooze',
          operationId: 'snoozeInboxItem',
          summary: 'Hide an item until a time passes or the item changes',
        }),
      )
      .errors({
        NOT_FOUND: noSuchItem,
        CONFLICT: staleItem,
        SERVICE_UNAVAILABLE: { message: 'The snooze could not be saved' },
      })
      .input(
        z.strictObject({
          item: inboxItemKeySchema,
          signature: inboxSignatureSchema,
          minutes: snoozeMinutesSchema,
        }),
      )
      .output(
        z.strictObject({ item: inboxItemKeySchema, snoozedUntil: z.string() }),
      ),
    unsnooze: consoleBase
      .meta(
        openapi({
          method: 'POST',
          path: '/inbox/unsnooze',
          operationId: 'unsnoozeInboxItem',
          summary: 'Show a snoozed item again',
        }),
      )
      .errors({
        SERVICE_UNAVAILABLE: { message: 'The snooze could not be removed' },
      })
      .input(
        z.strictObject({
          item: inboxItemKeySchema,
          signature: inboxSignatureSchema,
        }),
      )
      .output(
        z.strictObject({
          item: inboxItemKeySchema,
          /** False when no snooze of this exact observation was active. */
          removed: z.boolean(),
        }),
      ),
    resolve: consoleBase
      .meta(
        openapi({
          method: 'POST',
          path: '/inbox/resolve',
          operationId: 'resolveInboxItem',
          summary: "Clear a GitHub item's status:needs-human without a reply",
        }),
      )
      .errors({
        BAD_REQUEST: { message: 'Only a GitHub item can be resolved' },
        NOT_FOUND: noSuchItem,
        CONFLICT: staleItem,
        SERVICE_UNAVAILABLE: { message: 'The label could not be cleared' },
      })
      .input(
        z.strictObject({
          item: inboxItemKeySchema,
          signature: inboxSignatureSchema,
        }),
      )
      .output(z.strictObject({ item: inboxItemKeySchema })),
  },
  views: {
    index: consoleBase
      .meta(
        openapi({
          method: 'GET',
          path: '/views',
          operationId: 'listConsoleViews',
          summary: 'List every Console view and the API path that serves it',
        }),
      )
      .output(
        z.strictObject({
          views: z.array(
            z.strictObject({
              view: z.string(),
              page: z.string(),
              path: z.string(),
            }),
          ),
        }),
      ),
    bridge: view('Bridge', '/views/bridge', 'Read the Bridge')
      .input(
        z.strictObject({ repo: repositorySchema.optional(), ...runFilters }),
      )
      .output(viewSchema),
    agents: view('Agents', '/views/agents', 'Read Agents')
      .input(z.strictObject(runFilters))
      .output(viewSchema),
    sessions: view('Sessions', '/views/sessions', 'Read the session archive')
      .input(
        z.strictObject({
          ...archiveFilters,
          host: z.string().min(1).max(253).optional(),
          /** `next` from the previous page. */
          cursor: z.string().min(1).max(512).optional(),
          limit: z.coerce.number().int().min(1).max(500).default(100),
        }),
      )
      .output(viewSchema),
    transcriptSearch: view(
      'TranscriptSearch',
      '/views/transcript-search',
      'Search the text of archived sessions',
    )
      .input(
        z.strictObject({
          /** Words, and exact phrases in double quotes. */
          q: z.string().trim().min(1).max(500),
          days: z.coerce.number().int().min(1).max(90).default(30),
          repo: repositorySchema.optional(),
          agent: archiveFilters.agent,
          /** A host's name, or `runner`. */
          host: z.string().min(1).max(253).optional(),
          kind: z
            .enum(['user', 'assistant', 'call', 'output', 'error', 'injected'])
            .optional(),
          tool: z.string().min(1).max(200).optional(),
          limit: z.coerce.number().int().min(1).max(50).default(10),
        }),
      )
      .output(viewSchema),
    session: view(
      'Session',
      '/views/sessions/{id}',
      'Read one session and its latest transcript page',
    )
      .input(z.strictObject({ id: z.string().min(1).max(256) }))
      .output(viewSchema),
    sessionFiles: consoleBase
      .meta(
        openapi({
          method: 'GET',
          path: '/views/sessions/{id}/files',
          operationId: 'listSessionFiles',
          summary: 'List the files the session archive keeps for one session',
        }),
      )
      .errors({
        NOT_FOUND: { message: 'No archived files' },
        GONE: { message: 'The transcript was deleted' },
        SERVICE_UNAVAILABLE: { message: 'The archive could not be read' },
      })
      .input(z.strictObject({ id: z.string().min(1).max(256) }))
      .output(
        z.strictObject({
          main: z.string(),
          uploadedAt: z.string(),
          expiresAt: z.string(),
          files: z.array(
            z.strictObject({ name: z.string(), bytes: z.number().int() }),
          ),
        }),
      ),
    requestTranscript: consoleBase
      .meta(
        openapi({
          method: 'POST',
          path: '/views/sessions/{id}/transcript',
          operationId: 'requestSessionTranscript',
          summary: "Ask a local session's host to archive its latest activity",
        }),
      )
      .errors({
        NOT_FOUND: { message: 'No such session' },
        SERVICE_UNAVAILABLE: { message: 'The session could not be read' },
      })
      .input(z.strictObject({ id: z.string().min(1).max(256) }))
      .output(
        z.strictObject({
          host: z.string().optional(),
          uploadedAt: z.string().optional(),
        }),
      ),
    deleteTranscript: consoleBase
      .meta(
        openapi({
          method: 'DELETE',
          path: '/views/sessions/{id}/transcript',
          operationId: 'deleteSessionTranscript',
          summary: 'Delete the archived files of a session marked as deleted',
        }),
      )
      .errors({
        CONFLICT: { message: 'The session is not marked as deleted' },
        SERVICE_UNAVAILABLE: { message: 'The archive could not be changed' },
      })
      .input(z.strictObject({ id: z.string().min(1).max(256) }))
      .output(z.strictObject({ files: z.number().int() })),
    shuttlebay: view('Shuttlebay', '/views/shuttlebay', 'Read Shuttlebay')
      .input(
        z.strictObject({ repo: repositorySchema.optional(), ...runFilters }),
      )
      .output(viewSchema),
    costs: view('Costs', '/views/costs', 'Read the cost ledger')
      .input(z.strictObject(archiveFilters))
      .output(viewSchema),
    performance: view(
      'Performance',
      '/views/performance',
      'Read Factory Performance',
    ).output(viewSchema),
    settings: view(
      'Settings',
      '/views/settings',
      'Read the fleet settings an admin sees',
    ).output(viewSchema),
    task: view(
      'Task',
      '/views/tasks/{owner}/{repo}/{issue}',
      'Read a GitHub item and its runs',
    )
      .input(
        z.strictObject({
          owner: z.string().min(1).max(100),
          repo: z.string().min(1).max(100),
          issue: z.coerce.number().int().positive(),
        }),
      )
      .output(viewSchema),
  },
};
