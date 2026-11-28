export interface EnvVars {
  PROJECT_ID: string;
  GCLOUD_PROJECT?: string;

  // Cloud Run
  K_SERVICE?: string;
  K_REVISION?: string;
  CLOUD_RUN_JOB?: string;

  // Standard
  NODE_ENV?: 'development' | 'production' | 'test';
  CI?: string;

  LOG_LEVEL?: string;

  AGENT_CONSOLE_GITHUB_API_BASE_URL?: string;
  AGENT_LCARS_ADMIN_GITHUB_LOGIN?: string;
  AGENT_LCARS_ADMIN_GITHUB_LOGINS?: string;
  // #1284: GitHub App credentials for minting short-lived, per-repo
  // installation tokens (see apps/console/src/lib/github-app-tokens.ts).
  // Both are required, everywhere the console calls GitHub - the singleton
  // Octokit client (github-client.ts's getGithubClient()) and the outbox
  // drain's dispatch provider (createDispatchTokenProvider). There is no
  // more long-lived ambient PAT fallback; construction fails fast if
  // either is unset.
  AGENT_LCARS_APP_CLIENT_ID?: string; // Secret
  AGENT_LCARS_APP_PRIVATE_KEY?: string; // Secret
  /** Base URL the share-media skill's files are served from. Required, no
   *  fallback (#1731) -- see `deployment.ts`'s `artifactShareBaseUrl`. */
  AGENT_LCARS_ARTIFACT_SHARE_BASE_URL?: string;
  /** JSON object from a session's host name to that host's Ovis base URL.
   *  Optional -- see `deployment.ts`'s `ovisUrlByHost`. */
  AGENT_LCARS_OVIS_URL_BY_HOST?: string;
  AGENT_LCARS_CODEX_CENTRAL_AUTH_OBJECT?: string;
  AGENT_LCARS_CONTROL_PLANE_REPOSITORY?: string;
  AGENT_LCARS_CONTROL_PLANE_REPOSITORIES?: string;
  AGENT_LCARS_FLEET_GITHUB_LOGIN?: string;
  /** JSON map from a native item's `origin.channel` to the outbound webhook
   *  target its settled outcomes are delivered to --
   *  `{"slack":{"url":"https://…","audience":"…"}}`. Absent, empty, or
   *  malformed (bad JSON, wrong shape, a missing `url`/`audience`) all mean
   *  the same thing: no channel has a target, so nothing is delivered --
   *  see `apps/console/src/lib/outcome-webhook.ts`'s `outcomeWebhookFor`. */
  AGENT_LCARS_OUTCOME_WEBHOOKS?: string;
  AGENT_LCARS_WEBHOOK_QUEUE?: string;
  AGENT_LCARS_WEBHOOK_QUEUE_LOCATION?: string;
  AGENT_LCARS_WEBHOOK_SECRET?: string; // Secret
  AGENT_LCARS_WATCHED_REPOS?: string;
  /** Audience the `lcars` CLI requests on Google ID tokens; the work API
   *  rejects any other audience. */
  AGENT_LCARS_WORK_AUDIENCE?: string;
  /** JSON grant list: [{ principal, subjects[], pipelines[], scopes[] }]. */
  AGENT_LCARS_WORK_GRANTS?: string;
  /** This console deployment's own public base URL, embedded in a native
   *  work item's `brief.anchor.html_url` for a direct-mode agent to read
   *  back (`runs-router.ts`'s `brief` handler), and the default `--origin`
   *  the `saved-session` CLI tools point at
   *  (`tools/saved-session/saved-session-lib.mjs`). Required, no fallback
   *  (#1731) -- see `deployment.ts`'s `consoleUrl`. */
  AGENT_LCARS_CONSOLE_URL?: string;
  /** Copy identifying this console deployment in metadata and auth surfaces
   *  (page `<title>`/`description`). Optional: falls back to a generic,
   *  deployment-neutral description -- see `deployment.ts`'s
   *  `consoleDescription`. */
  AGENT_LCARS_CONSOLE_DESCRIPTION?: string;
  DISPATCH_FIRESTORE_DATABASE_ID?: string;
  QUICK_TASK_EVIDENCE_BUCKET?: string;

  /** Server Secrets **/
  AUTH_SECRET?: string; // Secret
  AUTH_URL?: string;

  E2E_TESTING?: string;

  PORT?: string;

  FORCE_STRUCTURED_LOGGING?: string;
  MAINTENANCE_MODE?: string;

  /** Local Development only. */

  /** Dev only */
  FIRESTORE_EMULATOR_HOST?: string;

  // Agent telemetry runner finalize/resume and provider hooks. See
  // infra/terraform/main.tf for the dedicated Firestore database + writer
  // SA they authenticate as.
  /** JSON object of pre-rename `"owner/name"` -> `{owner, name}` entries
   * (issue #1732). A stale local `origin` remote can still report a repo's
   * pre-rename identity after GitHub renames it; this lets a deploying
   * fleet declare its own rename history so `resolveGitRepo` normalizes it.
   * No built-in default — every fleet's rename history differs, and most
   * have none. See `apps/telemetry-watcher/src/lib/git-repo.ts`. */
  AGENT_TELEMETRY_REPO_ALIASES?: string;
  /** Root of `~/.claude/projects` runner finalize/resume default to. */
  AGENT_TELEMETRY_CLAUDE_PROJECTS_DIR?: string;
  /** Root of Codex's date-partitioned rollout JSONL tree. */
  AGENT_TELEMETRY_CODEX_SESSIONS_DIR?: string;
  /** Overrides `os.hostname()` for the `host` field on shipped session docs. */
  AGENT_TELEMETRY_HOST?: string;
  /** GCP project the session store's Firestore database lives in; the database is
   * `AGENT_TELEMETRY_DATABASE_ID`, which defaults to the project's `(default)`. */
  AGENT_TELEMETRY_PROJECT_ID?: string;
  /** GCS bucket `runner finalize` (issue #24) archives session transcripts
   * to; defaults to `${AGENT_TELEMETRY_PROJECT_ID}-session-transcripts`. See
   * `apps/telemetry-watcher/src/lib/finalize.ts`. */
  AGENT_TELEMETRY_TRANSCRIPTS_BUCKET?: string;
  /** Raw JSON contents of the `AGENT_TELEMETRY_WRITER_KEY_JSON` GCP secret. */
  AGENT_TELEMETRY_WRITER_KEY_JSON?: string;
}
