# Quick Task screenshot evidence contract

This document defines the interface and runtime contract for the optional
screenshot picker in Quick Tasks (`QuickTaskScreenshotField` in
`apps/console/src/app/quick-task-dialog.tsx`), backed by the active GCS
evidence bucket (`google_storage_bucket.quick_task_evidence` in
`infra/terraform/main.tf`, bound via `QUICK_TASK_EVIDENCE_BUCKET` in
`apps/console/apphosting.yaml`) and served through the `GET`/`HEAD` gateway
route (`apps/console/src/app/api/quick-task-evidence/v1/[evidenceId]/route.ts`).

## Submission and binding

Native Work creation with an attached screenshot submits `FormData` to the
authenticated `createItemWithEvidence` Server Action
(`apps/console/src/app/work/actions.ts`), invoked by `QuickTaskScreenshotField`
in `apps/console/src/app/quick-task-dialog.tsx`, with two fields: `intent`
(strict JSON) and `evidence` (the image file). The intent contains the
`workId`, Quick Task request UUID, a separate evidence UUID, repository
owner/name, pipeline, priority, optional fallback pipelines and deliverable,
description, and captured source context. Unknown intent fields are rejected.

The server validates the selected watched repository, resolves its immutable
numeric GitHub repository ID and current visibility, and binds the normalized
object to that numeric ID, request UUID, evidence UUID, normalized SHA-256,
object generation, schema version, and upload-time visibility. Owner/name is
for routing and display only; a rename or transfer preserves the binding.
Reusing an ID with any mismatched binding fails closed with `409` without
disclosing the existing binding.

Input is static PNG, JPEG, or WebP only: at most 10 MiB encoded, 25 million
pixels, 10,000 pixels in either dimension, and 16 MiB normalized output. The
normalizer applies orientation, strips source metadata, and emits static
lossless WebP. SVG, GIF/animation, empty, corrupt, polyglot, and decoder-bomb
inputs are rejected before issue creation.

## URL and read behavior

The server alone creates this Markdown, using an HTTPS origin from trusted
deployment configuration rather than the request Host header:

```md
![Screenshot](https://lcars.example.net/api/quick-task-evidence/v1/<uuid-v4>)
```

The public `GET` and `HEAD` route accepts only the opaque UUID and reads only
`objects/v1/<uuid>.webp`; it never lists storage. Valid reads return fixed
`image/webp`, inline disposition, `nosniff`, and `no-cache, max-age=0`
headers. Public access expires 30 days after GCS's immutable `timeCreated`
timestamp, including at the exact expiry boundary. The client capture timestamp
in the existing replay binding cannot renew access. Both methods read server
creation metadata before any bytes; missing, malformed, non-UTC or future
timestamps fail closed. Expiry does not delete objects, alter the
create/replay binding, or change terminal revocation. Malformed, missing,
expired, revoked, and unreadable IDs all receive the same
`404` response and no repository, visibility, request, hash, generation, or
storage metadata. `GET` and `HEAD` share this status/header contract; `HEAD`
returns no response body.

## Lifecycle and operations

For native Work creation, `createItemWithEvidence` validates the operator
session and repository visibility, prepares and uploads the normalized object
through `createQuickTaskEvidenceLifecycle`, and then creates the Work item via
`workRouter.create`. Once uploaded, the generation is retained for retry and
reconciliation rather than deleted on a later create error, because a
concurrent exact-binding retry can recover that same generation and mint the
Work item first.

The earlier GitHub `issues.create` claim-tag lifecycle (running after a Quick
Task claim win and deleting the created generation with
`delete-created-generation-and-release-claim` on a definitive GitHub create
failure) is retired and superseded by native Work creation (#1866, #1902);
existing stored objects and markers remain readable under the same gateway
contract.

Revocation is terminal: write `revocations/v1/<uuid>` with a create-only
precondition before generation-matched byte deletion. Tombstones have no TTL;
the public read route checks them first so stale retries cannot restore access.
The audit tool is read-only and reports `unknown`, never deletion eligibility,
for partial, unreadable, removed, or unresolved repositories. It uses numeric
repository ID and the Quick Task marker, and it never prints full private
evidence URLs or IDs in ordinary output.

Public routes use opaque errors with only these statuses: `400`, `401`, `404`,
`409`, `413`, `415`, `422`, and `503`. Evidence IDs and URLs must not enter
application logs, traces, metric labels, analytics, user-facing errors, or
public verification notes.

### Revoke one evidence object

Revocation is an operator-only storage action; there is no public revocation
HTTP route. `tools/quick-task-evidence-revoke.mjs` is dry-run by default and
refuses to proceed unless the schema version, evidence ID, request ID, numeric
repository ID, and object generation all match the object's stored binding.
Run it from a private terminal and keep every identifier, output, and error
file in a private temporary directory; never publish them.

1. Obtain the repository ID and the observed object generation privately:

   ```
   TMP_DIR="$(mktemp -d)"
   trap 'rm -rf -- "$TMP_DIR"' EXIT
   BASE_URL='https://lcars.jlapenna.net'
   BUCKET='agent-lcars-quick-task-evidence'
   REPOSITORY_ID="$(gh api "repos/$REPOSITORY_OWNER/$REPOSITORY_NAME" --jq .id)"
   GENERATION="$(gcloud storage objects describe "gs://$BUCKET/objects/v1/$EVIDENCE_ID.webp" --format='value(generation)')"
   ```

   The request ID comes from the object's stored request binding; do not infer
   or invent any identifier.

2. Run the audit/dry-run, omitting `--apply`:

   ```
   node tools/quick-task-evidence-revoke.mjs --bucket "$BUCKET" --repository-id "$REPOSITORY_ID" --request-id "$REQUEST_ID" --evidence-id "$EVIDENCE_ID" --generation "$GENERATION" > "$TMP_DIR/revoke-dry-run.json" 2> "$TMP_DIR/revoke-dry-run.err"
   ```

   The result includes the request ID, repository ID, generation, and action;
   only the evidence ID is redacted. A binding or generation mismatch is a
   hard stop: do not use `--apply` or delete the object by hand.

3. After the dry-run passes and the maintainer has approved mutation, run the
   same command once with `--apply` (writing to `revoke-apply.json` and
   `revoke-apply.err`). It writes the permanent tombstone with a create-only
   precondition, then deletes only the observed generation. A repeated
   tombstone write is safe only when the existing tombstone has the exact
   binding; do not rerun after a successful deletion.

4. Verify both unauthenticated routes now return the same empty `404` as a
   malformed or missing ID:

   ```
   curl -sS -D "$TMP_DIR/revoked-get.headers" -o "$TMP_DIR/revoked-get.body" "$BASE_URL/api/quick-task-evidence/v1/$EVIDENCE_ID"
   curl -sS -I "$BASE_URL/api/quick-task-evidence/v1/$EVIDENCE_ID" > "$TMP_DIR/revoked-head.headers"
   ```

   This read-after-revocation check confirms the public route checks the
   tombstone before reading the object.

## Deployment boundary

The bucket is private with uniform bucket-level access and public-access
prevention. Runtime access is bucket-scoped object create/get/delete only; no
listing, update, bucket administration, IAM mutation, signing, or public
principal is permitted. One deployment and bucket span all watched
repositories, so mutually distrustful tenants need separate deployment,
storage, and runtime-identity boundaries.

The storage bucket (`google_storage_bucket.quick_task_evidence`), custom
runtime IAM role (`quick_task_evidence_runtime`), and App Hosting
`QUICK_TASK_EVIDENCE_BUCKET` runtime binding are provisioned and active. The
gateway route and evidence lifecycle remain covered by unit tests rather than
live GCS E2E runs.
